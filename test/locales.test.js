'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { DATE_LOCALES, dateLocale, formatWhen } = require('../lib/locale');

// Språkene Homey selv har brukergrensesnitt på.
const HOMEY_LANGUAGES = ['en', 'nl', 'de', 'fr', 'it', 'sv', 'no', 'es', 'da', 'ru', 'pl', 'ko', 'ar'];
const ROOT = path.join(__dirname, '..');
const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const marks = (s) => [...s.matchAll(/__\w+__|\[\[\w+\]\]|!\{\{/g)].map((m) => m[0]).sort().join(',');

function flatten(o, p = '', out = {}) {
  for (const [k, v] of Object.entries(o)) {
    const q = p ? `${p}.${k}` : k;
    if (typeof v === 'string') out[q] = v; else flatten(v, q, out);
  }
  return out;
}

test('every Homey language has a locale file with the same keys and placeholders as English', () => {
  const en = flatten(read('locales/en.json'));
  for (const lang of HOMEY_LANGUAGES) {
    const other = flatten(read(`locales/${lang}.json`));
    assert.deepStrictEqual(Object.keys(other).sort(), Object.keys(en).sort(), lang);
    for (const [key, text] of Object.entries(en)) {
      assert.ok(other[key].trim(), `${lang} ${key} is empty`);
      assert.strictEqual(marks(other[key]), marks(text), `${lang} ${key}`);
    }
  }
});

test('every translatable text in app.json exists in every Homey language', () => {
  const missing = [];
  (function walk(o, p) {
    if (Array.isArray(o)) return o.forEach((v, i) => walk(v, `${p}/${i}`));
    if (!o || typeof o !== 'object') return;
    if (typeof o.en === 'string') {
      for (const lang of HOMEY_LANGUAGES) {
        if (typeof o[lang] !== 'string' || !o[lang].trim()) missing.push(`${p} ${lang}`);
        else if (marks(o[lang]) !== marks(o.en)) missing.push(`${p} ${lang} placeholders`);
      }
      return;
    }
    for (const [k, v] of Object.entries(o)) walk(v, `${p}/${k}`);
  })(read('app.json'), '');
  assert.deepStrictEqual(missing, []);
});

test('every Homey language has a store description and the latest changelog', () => {
  const changelog = read('.homeychangelog.json');
  const latest = changelog[Object.keys(changelog).pop()];
  for (const lang of HOMEY_LANGUAGES) {
    const readme = lang === 'en' ? 'README.txt' : `README.${lang}.txt`;
    assert.ok(fs.readFileSync(path.join(ROOT, readme), 'utf8').trim(), readme);
    assert.ok(latest[lang], `changelog ${lang}`);
  }
});

test('dates follow the Homey language, with English as the fallback', () => {
  for (const lang of HOMEY_LANGUAGES) assert.ok(DATE_LOCALES[lang], lang);
  assert.strictEqual(dateLocale('xx'), 'en-GB');
  assert.strictEqual(formatWhen(null, 'de', 'Europe/Oslo'), '—');
  const iso = '2026-12-10T17:05:00Z';
  assert.match(formatWhen(iso, 'de', 'Europe/Oslo'), /10\.12\.26.*18:05/);
  assert.match(formatWhen(iso, 'no', 'Europe/Oslo'), /10\.12\.2026.*18:05/);
  assert.match(formatWhen(iso, 'ar', 'Europe/Oslo'), /10.*12.*2026.*6:05/);
});
