'use strict';

// Innlogging slik home.google.com selv gjør det: Google-cookiene, en signatur
// laget av én av dem (SAPISIDHASH) og nettsidens API-nøkkel. Ingen issueToken
// og ingen home.nest.com, så dette er veien som overlever stengingen
// 25.01.2027 også om issueToken-adressen dør med den.
//
// Verifisert 13.12.2026 mot googlehomefoyer-pa.clients6.google.com:
//   - cookien appen allerede har fra home.nest.com-fangsten slipper inn, så
//     eksisterende brukere trenger bare API-nøkkelen;
//   - uten API-nøkkel svarer Google 403 «unregistered callers»;
//   - __Secure-1PSIDTS/3PSIDTS, x-server-token og klientmiljøet trengs ikke.

const crypto = require('crypto');

const WEB_ORIGIN = 'https://home.google.com';

// Cookiene en nettleser sender til clients6.google.com. Krukka fra
// issueToken-fangsten har også cookies som bare gjelder accounts.google.com
// (LSID, __Host-…); dem sender ikke nettleseren hit, og ikke vi heller.
const WEB_COOKIES = [
  'SID', 'HSID', 'SSID', 'APISID', 'SAPISID',
  '__Secure-1PSID', '__Secure-3PSID', '__Secure-1PAPISID', '__Secure-3PAPISID',
  '__Secure-1PSIDTS', '__Secure-3PSIDTS',
  'SIDCC', '__Secure-1PSIDCC', '__Secure-3PSIDCC',
];

// Uten disse kan signaturen ikke lages, eller økten finnes ikke.
const REQUIRED_WEB_COOKIES = ['SAPISID', '__Secure-3PSID'];

// Hver signatur er laget av sin egen cookie. Mangler en av de to siste,
// sendes signaturen uten den delen, slik en nettleser gjør.
const HASH_PARTS = [
  ['SAPISIDHASH', 'SAPISID'],
  ['SAPISID1PHASH', '__Secure-1PAPISID'],
  ['SAPISID3PHASH', '__Secure-3PAPISID'],
];

function cookieJar(cookie) {
  const jar = new Map();
  for (const part of String(cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return jar;
}

function hasWebCookies(cookie) {
  const jar = cookieJar(cookie);
  return REQUIRED_WEB_COOKIES.every((name) => jar.get(name));
}

// sha1 av «tidsstempel cookie opphav», med tidsstempelet foran. Google godtar
// signaturen en stund, men vi lager en ny for hvert kall.
function sapisidHash(secret, origin = WEB_ORIGIN, nowSeconds = Math.floor(Date.now() / 1000)) {
  const digest = crypto.createHash('sha1').update(`${nowSeconds} ${secret} ${origin}`).digest('hex');
  return `${nowSeconds}_${digest}`;
}

function webAuthorization(cookie, { origin = WEB_ORIGIN, nowSeconds } = {}) {
  const jar = cookieJar(cookie);
  return HASH_PARTS
    .filter(([, name]) => jar.get(name))
    .map(([label, name]) => `${label} ${sapisidHash(jar.get(name), origin, nowSeconds)}`)
    .join(' ');
}

function webCookieHeader(cookie) {
  const jar = cookieJar(cookie);
  return WEB_COOKIES.filter((name) => jar.get(name)).map((name) => `${name}=${jar.get(name)}`).join('; ');
}

// Nøkkelen home.google.com selv bruker, hentet fra sidens egne kall
// 13.12.2026. Den er ikke hemmelig: Google sender den til hver nettleser som
// åpner siden, og den gir ingen tilgang alene. Bygget inn slik at eksisterende
// brukere går over til cookie-veien av seg selv om issueToken dør med
// home.nest.com, uten å måtte hente noe. Bytter Google den, legger brukeren
// inn en ny i innstillingene, og den vinner over denne.
const DEFAULT_API_KEY = 'AIzaSyCMqap8NH88PrhvoBwY1W8ChRUJRjIOJXM';

// Formen på Googles nettleser-API-nøkler. Bare formen sjekkes; om nøkkelen
// gjelder Google Home, vet vi først når Google svarer.
const API_KEY_PATTERN = /^AIza[0-9A-Za-z_-]{35}$/;

function isValidApiKey(value) {
  return API_KEY_PATTERN.test(String(value || '').trim());
}

module.exports = {
  WEB_ORIGIN,
  WEB_COOKIES,
  REQUIRED_WEB_COOKIES,
  cookieJar,
  hasWebCookies,
  sapisidHash,
  webAuthorization,
  webCookieHeader,
  isValidApiKey,
  DEFAULT_API_KEY,
};
