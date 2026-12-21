'use strict';

// Datoformat for tidspunktene i enhetsinnstillingene. Homey oppgir bare
// språket, ikke regionen, så hvert språk får regionen flest brukere har.
// Arabisk får vestlige sifre, som resten av appen bruker.
const DATE_LOCALES = {
  en: 'en-GB',
  nl: 'nl-NL',
  de: 'de-DE',
  fr: 'fr-FR',
  it: 'it-IT',
  sv: 'sv-SE',
  no: 'nb-NO',
  es: 'es-ES',
  da: 'da-DK',
  ru: 'ru-RU',
  pl: 'pl-PL',
  ko: 'ko-KR',
  ar: 'ar-u-nu-latn',
};

function dateLocale(language) {
  return DATE_LOCALES[language] || DATE_LOCALES.en;
}

function formatWhen(value, language, timeZone) {
  if (!value) return '—';
  return new Date(value).toLocaleString(dateLocale(language), {
    dateStyle: 'short', timeStyle: 'short', timeZone,
  });
}

module.exports = { DATE_LOCALES, dateLocale, formatWhen };
