'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const {
  sapisidHash, webAuthorization, webCookieHeader, hasWebCookies, isValidApiKey, DEFAULT_API_KEY,
} = require('../lib/google-web');
const { validate, readSettings } = require('../lib/protect-config');
const { NestClient } = require('../lib/nest-client');

const COOKIE = 'SID=s; HSID=h; SSID=ss; APISID=a; SAPISID=sap; __Secure-1PSID=p1; __Secure-3PSID=p3; '
  + '__Secure-1PAPISID=sap1; __Secure-3PAPISID=sap3; SIDCC=cc; LSID=l; __Host-1PLSID=hl; NID=n';
const API_KEY = `AIza${'x'.repeat(35)}`;
const ISSUE_TOKEN = 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&login_hint=x&client_id=y';

test('SAPISIDHASH: tidsstempel, understrek og sha1 av «tid cookie opphav»', () => {
  const expected = crypto.createHash('sha1').update('1700000000 sap https://home.google.com').digest('hex');
  assert.equal(sapisidHash('sap', 'https://home.google.com', 1700000000), `1700000000_${expected}`);
});

test('signaturen har én del per cookie, og hopper over de som mangler', () => {
  const full = webAuthorization(COOKIE, { nowSeconds: 1700000000 });
  assert.deepEqual(full.split(' ').filter((_, i) => i % 2 === 0), ['SAPISIDHASH', 'SAPISID1PHASH', 'SAPISID3PHASH']);
  assert.ok(full.includes(sapisidHash('sap1', undefined, 1700000000)), '1P-delen lages av __Secure-1PAPISID');

  const onlyMain = webAuthorization('SAPISID=sap; __Secure-3PSID=p3', { nowSeconds: 1700000000 });
  assert.equal(onlyMain, `SAPISIDHASH ${sapisidHash('sap', undefined, 1700000000)}`);
});

test('cookie-headeren har bare det en nettleser sender til clients6', () => {
  const header = webCookieHeader(COOKIE);
  assert.ok(header.startsWith('SID=s; HSID=h'));
  assert.ok(header.includes('SIDCC=cc'));
  for (const name of ['LSID', '__Host-1PLSID', 'NID']) assert.ok(!header.includes(`${name}=`), name);
});

test('cookie-veien krever SAPISID og øktnøkkelen', () => {
  assert.equal(hasWebCookies(COOKIE), true);
  assert.equal(hasWebCookies('__Secure-3PSID=p3'), false);
  assert.equal(hasWebCookies('SAPISID=sap'), false);
});

test('API-nøkkelen sjekkes på formen', () => {
  assert.equal(isValidApiKey(API_KEY), true);
  assert.equal(isValidApiKey(` ${API_KEY} `), true);
  assert.equal(isValidApiKey(API_KEY.slice(0, -1)), false);
  assert.equal(isValidApiKey('AIzaSy'), false);
  assert.equal(isValidApiKey(''), false);
});

test('gyldige oppsett: issueToken + cookie, med eller uten nøkkel, og cookie + nøkkel alene', () => {
  assert.deepEqual(validate({ issueToken: ISSUE_TOKEN, cookie: COOKIE }), []);
  assert.deepEqual(validate({ issueToken: ISSUE_TOKEN, cookie: COOKIE, apiKey: API_KEY }), []);
  assert.deepEqual(validate({ issueToken: '', cookie: COOKIE, apiKey: API_KEY }), []);
});

test('ugyldige oppsett får en beskjed som peker på det som mangler', () => {
  assert.deepEqual(validate({ issueToken: '', cookie: COOKIE, apiKey: '' }), ['missingIssueToken']);
  assert.deepEqual(validate({ issueToken: '', cookie: COOKIE, apiKey: 'AIzaSy' }), ['badApiKey']);
  // Uten issueToken må cookien kunne signere: den fra en Chrome-fangst uten SAPISID duger ikke.
  assert.deepEqual(validate({ issueToken: '', cookie: '__Secure-3PSID=p3', apiKey: API_KEY }), ['badWebCookie']);
  // Med issueToken er SAPISID ikke påkrevd; home.nest.com-veien trenger den ikke.
  assert.deepEqual(validate({ issueToken: ISSUE_TOKEN, cookie: '__Secure-3PSID=p3', apiKey: API_KEY }), []);
});

test('cookies Google setter på cookie-veien lagres i samme krukke', async () => {
  const saved = [];
  const client = new NestClient({
    issueToken: '', cookie: COOKIE, onCredentials: async (update) => saved.push(update),
  });
  await client.absorbSetCookies(['SIDCC=ny; Path=/; Domain=.google.com', '__Secure-3PSIDCC=ny3; Secure']);
  assert.ok(client.cookie.includes('SIDCC=ny'));
  assert.ok(client.cookie.includes('__Secure-3PSID=p3'), 'øktnøkkelen blir stående');
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].rotated, ['SIDCC', '__Secure-3PSIDCC']);

  // Uendret krukke skrives ikke.
  await client.absorbSetCookies(['SIDCC=ny; Path=/']);
  assert.equal(saved.length, 1);

  // Sletter Google øktnøkkelen, beholdes den gamle krukka.
  await client.absorbSetCookies(['__Secure-3PSID=; Max-Age=0']);
  assert.ok(client.cookie.includes('__Secure-3PSID=p3'));
  assert.equal(saved.length, 1);
});

test('den innebygde nøkkelen brukes når feltet er tomt, og en egen nøkkel vinner', () => {
  assert.equal(isValidApiKey(DEFAULT_API_KEY), true);
  const settings = (values) => ({ get: (key) => values[key] });

  const builtin = readSettings(settings({ cookie: COOKIE }));
  assert.equal(builtin.apiKey, DEFAULT_API_KEY);
  assert.equal(builtin.apiKeyOverride, '', 'skjemaene viser ikke den innebygde');

  const custom = readSettings(settings({ cookie: COOKIE, googleApiKey: ` ${API_KEY} ` }));
  assert.equal(custom.apiKey, API_KEY);
  assert.equal(custom.apiKeyOverride, API_KEY);

  // Med den innebygde nøkkelen er cookien alene nok til ren Google Home-modus.
  assert.deepEqual(validate({ issueToken: '', cookie: COOKIE, apiKey: builtin.apiKey }), []);
});

