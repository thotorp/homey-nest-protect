'use strict';

// Akkurat nok protobuf til Foyer-kallene. Et fullt bibliotek (protobufjs) ville
// trukket inn hundrevis av kilobyte og et skjema som må lastes ved oppstart, på
// en Homey som allerede går med noen få prosent ledig minne. Vi trenger tre små
// forespørsler og to svar, og leser svarene felt for felt.
//
// Wire-formatet: hvert felt er en nøkkel (feltnummer << 3 | type) fulgt av
// verdien. Type 0 er varint, 1 er 64 bit, 2 er lengdeprefiks (strenger,
// bytes og undermeldinger), 5 er 32 bit.

const VARINT = 0;
const FIXED64 = 1;
const LENGTH = 2;
const FIXED32 = 5;

// ---- koding ----

function varint(value) {
  const bytes = [];
  let rest = value >>> 0;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

function key(field, type) {
  return varint((field << 3) | type);
}

function encodeVarint(field, value) {
  return Buffer.concat([key(field, VARINT), varint(value)]);
}

function encodeBytes(field, buffer) {
  return Buffer.concat([key(field, LENGTH), varint(buffer.length), buffer]);
}

function encodeString(field, text) {
  return encodeBytes(field, Buffer.from(String(text), 'utf8'));
}

function encodeMessage(field, parts) {
  return encodeBytes(field, Buffer.concat(parts));
}

// ---- dekoding ----

// Leser en varint og returnerer [verdi, ny posisjon]. Verdier over 2^53 trengs
// ikke her (Foyer sender store tall som strenger), så vanlig tallaritmetikk
// holder, og uten bitoperatorer som ville kuttet ved 32 bit.
function readVarint(buffer, offset) {
  let result = 0;
  let multiplier = 1;
  let position = offset;
  for (;;) {
    if (position >= buffer.length) throw new Error('Truncated varint');
    const byte = buffer[position];
    position += 1;
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return [result, position];
    multiplier *= 128;
    if (multiplier > 2 ** 63) throw new Error('Varint too long');
  }
}

// Alle felt i en melding, gruppert på feltnummer. Lengdefelt beholdes som
// Buffer, så den som kaller bestemmer om det er tekst eller en undermelding.
// Felt vi ikke kjenner hoppes over på riktig lengde, så nye felt fra Google
// aldri ødelegger lesingen av de vi bruker.
function decode(buffer) {
  const fields = new Map();
  const add = (field, value) => {
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  };

  let offset = 0;
  while (offset < buffer.length) {
    const [tag, afterKey] = readVarint(buffer, offset);
    const field = Math.floor(tag / 8);
    const type = tag % 8;
    offset = afterKey;

    if (type === VARINT) {
      const [value, next] = readVarint(buffer, offset);
      add(field, value);
      offset = next;
    } else if (type === FIXED64) {
      if (offset + 8 > buffer.length) throw new Error('Truncated fixed64');
      add(field, buffer.subarray(offset, offset + 8));
      offset += 8;
    } else if (type === LENGTH) {
      const [length, start] = readVarint(buffer, offset);
      if (start + length > buffer.length) throw new Error('Truncated length-delimited field');
      add(field, buffer.subarray(start, start + length));
      offset = start + length;
    } else if (type === FIXED32) {
      if (offset + 4 > buffer.length) throw new Error('Truncated fixed32');
      add(field, buffer.subarray(offset, offset + 4));
      offset += 4;
    } else {
      throw new Error(`Unsupported wire type ${type}`);
    }
  }
  return fields;
}

// ---- JSPB (application/json+protobuf) ----
//
// Cookie-veien til Google Home (clients6.google.com) godtar bare JSON-varianten
// av protobuf, ikke det binære formatet. Den er en ren omskriving: en melding
// er en liste der felt n står på plass n-1, en undermelding er en ny liste og
// et repeated-felt er en liste av verdier. Feltnumrene er de samme, så
// tolkerne under kan lese begge formatene når vi gir dem samme form.
//
// Høye feltnumre kan stå i et objekt bakerst i lista ({"100": …}). Vi har
// ikke sett det i Foyer-svarene, men tar det med, så et slikt svar ikke
// forskyver alt.
class JspbFields extends Map {}

function fromJspb(array) {
  const fields = new JspbFields();
  if (!Array.isArray(array)) return fields;
  array.forEach((value, index) => {
    if (value === null || value === undefined) return;
    if (index === array.length - 1 && typeof value === 'object' && !Array.isArray(value)) {
      for (const [field, extra] of Object.entries(value)) {
        if (extra !== null && extra !== undefined && /^\d+$/.test(field)) fields.set(Number(field), [extra]);
      }
      return;
    }
    fields.set(index + 1, [value]);
  });
  return fields;
}

const isJspb = (fields) => fields instanceof JspbFields;

// Hjelpere for å plukke ut verdier. Alle tåler at feltet mangler, og alle
// leser både binære felt (Buffer) og JSPB-felt (tekst, tall og lister).
const first = (fields, field) => (fields.get(field) || [])[0];
const all = (fields, field) => fields.get(field) || [];
const text = (fields, field) => {
  const value = first(fields, field);
  if (isJspb(fields)) return typeof value === 'string' ? value : null;
  return Buffer.isBuffer(value) ? value.toString('utf8') : null;
};
const message = (fields, field) => {
  const value = first(fields, field);
  if (isJspb(fields)) return Array.isArray(value) ? fromJspb(value) : null;
  return Buffer.isBuffer(value) ? decode(value) : null;
};
// I JSPB er et repeated-felt én liste med alle elementene; binært er det ett
// felt per element.
const messages = (fields, field) => {
  if (isJspb(fields)) {
    const value = first(fields, field);
    return Array.isArray(value) ? value.filter(Array.isArray).map(fromJspb) : [];
  }
  return all(fields, field).filter(Buffer.isBuffer).map(decode);
};
const double = (fields, field) => {
  const value = first(fields, field);
  if (isJspb(fields)) {
    // JSON har ikke NaN og uendelig; JSPB skriver dem som tekst.
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value !== '' && !Number.isNaN(Number(value))) return Number(value);
    return null;
  }
  return Buffer.isBuffer(value) && value.length === 8 ? value.readDoubleLE(0) : null;
};
// Binært er en bool varint 1. JSPB skriver 1 i Foyer-svarene, men true er
// like gyldig.
const bool = (fields, field) => {
  const value = first(fields, field);
  return value === 1 || value === true;
};

module.exports = {
  encodeVarint,
  encodeString,
  encodeBytes,
  encodeMessage,
  decode,
  fromJspb,
  JspbFields,
  first,
  all,
  text,
  message,
  messages,
  double,
  bool,
};
