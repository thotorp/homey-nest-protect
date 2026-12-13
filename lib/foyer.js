'use strict';

// Google Homes egen backend, «Foyer» (googlehomefoyer-pa.googleapis.com). Det
// er den home.google.com og Google Home-appen bruker, og veien videre når
// Google stenger home.nest.com 25.01.2027. Verifisert 12.12.2026: det samme
// Google-tilgangstokenet appen allerede henter via issueToken slipper inn, uten
// ekstra scope, og alle varslerne kommer med røyk, CO og batteri.
//
// Foyer har ingen long-poll som home.nest.com. Appen spør i stedet med fast
// intervall; Googles push-kanal er en mulig forbedring senere.
//
// Protokollen er vanlig gRPC over HTTP/2. Meldingsnumrene er hentet fra
// foyer.proto i homebridge-nest-accfactory (Apache-2.0), som var først ute.

const http2 = require('http2');
const crypto = require('crypto');
const wire = require('./protowire');

const FOYER_HOST = 'https://googlehomefoyer-pa.googleapis.com';
const PREFIX = 'google.internal.home.foyer.v1.';
const TIMEOUT_MS = 20000;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Version/27.2 Safari/605.1.15';

// Foyer skjuler Nest-enheter med mindre man ber om dem eksplisitt.
const DEVICE_TYPE_TOPAZ = 1;
const DEVICE_TYPE_KRYPTONITE = 2;

// gRPC-statuskoder vi behandler for seg.
const GRPC_OK = 0;
const GRPC_PERMISSION_DENIED = 7;
const GRPC_UNAUTHENTICATED = 16;

// Hvilken klient vi utgir oss for. Foyer bestemmer hvilke trekk den viser ut
// fra klientversjonen; dette er Google Home-appens, som Homebridge bruker.
// Feltene: platform = 1 (Android), androidClientInfo.appReleaseVersion.
function clientEnvironment() {
  const android = wire.encodeString(2, '4.41.28.1');
  return Buffer.concat([wire.encodeVarint(1, 1), wire.encodeBytes(2, android)]).toString('base64');
}

class FoyerError extends Error {
  constructor(message, { status = null, auth = false } = {}) {
    super(message);
    this.name = 'FoyerError';
    this.status = status;
    // Avvist innlogging. Den som kaller skal hente nytt token, ikke bare prøve igjen.
    this.auth = auth;
  }
}

// ---- forespørsler ----

function homeGraphRequest(requestId = crypto.randomUUID()) {
  // Feltet er repeated enum, sendt pakket slik proto3 gjør det.
  const types = Buffer.from([DEVICE_TYPE_TOPAZ, DEVICE_TYPE_KRYPTONITE]);
  return Buffer.concat([wire.encodeString(3, requestId), wire.encodeBytes(10, types)]);
}

function traitsRequest(uuids) {
  return Buffer.concat(uuids.map((uuid) => wire.encodeMessage(1, [wire.encodeString(1, uuid)])));
}

// ---- transport ----

function frame(payload) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

// Én forbindelse per kall. Kallene er få (en gang i kvarteret eller sjeldnere
// per type), og en åpen HTTP/2-sesjon som Google lukker i stillhet er en
// kilde til hengende kall vi ikke trenger.
function call(service, method, payload, accessToken, { timeoutMs = TIMEOUT_MS, host = FOYER_HOST } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let session = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (session) session.close();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      if (session) session.destroy();
      finish(new FoyerError(`Foyer ${method} timed out`));
    }, timeoutMs);

    try {
      session = http2.connect(host);
    } catch (error) {
      finish(new FoyerError(`Could not reach Google Home (${error.code || error.message})`));
      return;
    }
    session.on('error', (error) => finish(new FoyerError(`Could not reach Google Home (${error.code || error.message})`)));

    const request = session.request({
      ':method': 'POST',
      ':path': `/${PREFIX}${service}/${method}`,
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/grpc',
      'user-agent': USER_AGENT,
      te: 'trailers',
      'request-id': crypto.randomUUID(),
      referer: 'https://home.google.com',
      origin: 'https://home.google.com',
      'foyer-gha-environment': clientEnvironment(),
      'grpc-timeout': `${Math.ceil(timeoutMs / 1000)}S`,
    });

    const chunks = [];
    let status = null;
    let grpcMessage = null;
    let httpStatus = null;
    const readStatus = (headers) => {
      if (headers['grpc-status'] !== undefined) status = Number(headers['grpc-status']);
      if (headers['grpc-message']) {
        try { grpcMessage = decodeURIComponent(headers['grpc-message']); } catch { grpcMessage = headers['grpc-message']; }
      }
    };
    request.on('response', (headers) => { httpStatus = headers[':status']; readStatus(headers); });
    request.on('trailers', readStatus);
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('error', (error) => finish(new FoyerError(`Foyer ${method} failed (${error.code || error.message})`)));
    request.on('end', () => {
      if (status === GRPC_UNAUTHENTICATED || status === GRPC_PERMISSION_DENIED || httpStatus === 401) {
        finish(new FoyerError(`Google Home rejected the sign-in (${grpcMessage || `status ${status}`})`, { status, auth: true }));
        return;
      }
      if (status !== GRPC_OK) {
        finish(new FoyerError(`Foyer ${method} failed (${grpcMessage || `status ${status}, HTTP ${httpStatus}`})`, { status }));
        return;
      }
      const data = Buffer.concat(chunks);
      if (data.length < 5) {
        finish(null, Buffer.alloc(0));
        return;
      }
      const length = data.readUInt32BE(1);
      finish(null, data.subarray(5, 5 + length));
    });
    request.end(frame(payload));
  });
}

// ---- dekoding: google.protobuf.Struct / Value ----

function structValue(fields) {
  if (!fields) return null;
  if (fields.has(1)) return null;
  if (fields.has(2)) return wire.double(fields, 2);
  if (fields.has(3)) return wire.text(fields, 3);
  if (fields.has(4)) return wire.first(fields, 4) === 1;
  if (fields.has(5)) return struct(wire.message(fields, 5));
  if (fields.has(6)) return wire.messages(wire.message(fields, 6), 1).map(structValue);
  return null;
}

function struct(fields) {
  const result = {};
  if (!fields) return result;
  for (const entry of wire.messages(fields, 1)) {
    const name = wire.text(entry, 1);
    if (name) result[name] = structValue(wire.message(entry, 2));
  }
  return result;
}

// ---- dekoding: enhetslista ----

function device(fields, room) {
  const id = wire.message(fields, 1) || new Map();
  const thirdParty = wire.message(id, 2) || new Map();
  const hardware = wire.message(fields, 17) || new Map();
  const otherIds = wire.message(fields, 39);
  const others = otherIds ? wire.messages(otherIds, 1).map((entry) => ({
    type: wire.text(entry, 1), id: wire.text(entry, 2),
  })) : [];

  return {
    uuid: wire.text(id, 1),
    idType: wire.text(thirdParty, 1),
    type: wire.text(fields, 6),
    name: wire.text(fields, 4),
    room,
    model: wire.text(hardware, 2),
    softwareVersion: wire.text(hardware, 4),
    attributes: struct(wire.message(fields, 20)),
    otherIds: others,
  };
}

function parseHomeGraph(buffer) {
  const response = wire.decode(buffer);
  const devices = [];
  for (const home of wire.messages(response, 2)) {
    for (const entry of wire.messages(home, 7)) devices.push(device(entry, null));
    for (const room of wire.messages(home, 6)) {
      const roomName = wire.text(room, 3);
      for (const entry of wire.messages(room, 5)) devices.push(device(entry, roomName));
    }
  }
  for (const entry of wire.messages(response, 3)) devices.push(device(entry, null));

  // Samme enhet står både i hjemmets liste, med alle detaljer, og i rommet,
  // som bare en referanse med id. Vi slår dem sammen felt for felt og lar et
  // tomt felt aldri overskrive et kjent, ellers ville romreferansen visket ut
  // navn og type.
  const byUuid = new Map();
  for (const entry of devices) {
    if (!entry.uuid) continue;
    const known = byUuid.get(entry.uuid) || {};
    const merged = { ...known };
    for (const [name, value] of Object.entries(entry)) {
      const empty = value === null || value === undefined
        || (Array.isArray(value) && value.length === 0)
        || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
      if (!empty || !(name in merged)) merged[name] = value;
    }
    byUuid.set(entry.uuid, merged);
  }
  return [...byUuid.values()];
}

// ---- dekoding: tilstand ----

function scalar(fields) {
  if (!fields) return null;
  if (fields.has(1)) return null;
  if (fields.has(2)) return wire.double(fields, 2);
  if (fields.has(3)) return wire.text(fields, 3);
  if (fields.has(4)) return wire.first(fields, 4) === 1;
  if (fields.has(5)) return properties(wire.message(fields, 5));
  if (fields.has(6)) return wire.messages(wire.message(fields, 6), 1).map(scalar);
  return null;
}

function properties(fields) {
  const result = {};
  if (!fields) return result;
  for (const property of wire.messages(fields, 1)) {
    const name = wire.text(property, 1);
    if (name) result[name] = scalar(wire.message(property, 2));
  }
  return result;
}

// Map fra enhetens uuid til { kategori: { trekk: verdi } }.
function parseTraits(buffer) {
  const response = wire.decode(buffer);
  const result = new Map();
  for (const state of wire.messages(response, 1)) {
    const wrapper = wire.message(state, 1);
    const uuid = wrapper ? wire.text(wrapper, 1) : null;
    if (!uuid) continue;
    const categories = {};
    for (const category of wire.messages(state, 2)) {
      const name = wire.text(category, 1);
      if (!name) continue;
      const traits = {};
      for (const property of wire.messages(category, 2)) {
        const traitName = wire.text(property, 1);
        if (traitName) traits[traitName] = scalar(wire.message(property, 2));
      }
      categories[name] = traits;
    }
    result.set(uuid, categories);
  }
  return result;
}

class FoyerClient {
  // getAccessToken: async () => Google-tilgangstoken. Appen henter det samme
  // tokenet den alltid har hentet, via issueToken og cookie.
  constructor({ getAccessToken, host = FOYER_HOST }) {
    this._getAccessToken = getAccessToken;
    this._host = host;
  }

  async _call(service, method, payload) {
    const token = await this._getAccessToken();
    return call(service, method, payload, token, { host: this._host });
  }

  async devices() {
    return parseHomeGraph(await this._call('StructuresService', 'GetHomeGraph', homeGraphRequest()));
  }

  async traits(uuids) {
    if (uuids.length === 0) return new Map();
    return parseTraits(await this._call('HomeControlService', 'GetTraits', traitsRequest(uuids)));
  }
}

module.exports = {
  FoyerClient,
  FoyerError,
  FOYER_HOST,
  homeGraphRequest,
  traitsRequest,
  parseHomeGraph,
  parseTraits,
  call,
};
