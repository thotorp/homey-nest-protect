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

// Hjelpere for å plukke ut verdier. Alle tåler at feltet mangler.
const first = (fields, field) => (fields.get(field) || [])[0];
const all = (fields, field) => fields.get(field) || [];
const text = (fields, field) => {
  const value = first(fields, field);
  return Buffer.isBuffer(value) ? value.toString('utf8') : null;
};
const message = (fields, field) => {
  const value = first(fields, field);
  return Buffer.isBuffer(value) ? decode(value) : null;
};
const messages = (fields, field) => all(fields, field).filter(Buffer.isBuffer).map(decode);
const double = (fields, field) => {
  const value = first(fields, field);
  return Buffer.isBuffer(value) && value.length === 8 ? value.readDoubleLE(0) : null;
};

module.exports = {
  encodeVarint,
  encodeString,
  encodeBytes,
  encodeMessage,
  decode,
  first,
  all,
  text,
  message,
  messages,
  double,
};
