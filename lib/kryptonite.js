'use strict';

// Et `kryptonite`-objekt er Nests interne navn på Nest Temperature Sensor, den
// lille batteridrevne sensoren som rapporterer til en Nest-termostat. Den kommer
// gjennom samme forbindelse som varslerne, bare i en egen bøtte-type. ha-nest-
// protect leser de samme tre feltene: temperatur, batteri og når sensoren sist
// meldte seg.
//
// Ingen av utviklerne har en slik sensor selv. Feltnavnene er hentet fra
// ha-nest-protect, og alt her er derfor skrevet for å tåle at et felt mangler.

// Hvor gammel en måling kan bli før sensoren regnes som død. Nest fortsetter å
// servere siste temperatur etter at sensoren har sluttet å rapportere, for
// eksempel på flatt batteri, og da ville Homey vist en frossen verdi som om den
// var fersk. Grensen er foreløpig romslig: vi vet ennå ikke om Nest oppdaterer
// tidsstempelet når temperaturen står stille, og en sensor som blinker
// utilgjengelig i et rom med jevn temperatur er verre enn en som melder dødsfall
// litt sent. Testversjonen logger alderen, så tallet kan strammes inn.
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isSensorBucket(bucket) {
  return String((bucket && bucket.object_key) || '').startsWith('kryptonite.');
}

function parseKryptonite(bucket) {
  const value = (bucket && bucket.value) || {};
  const objectKey = (bucket && bucket.object_key) || null;

  const temperature = num(value.current_temperature);
  const battery = num(value.battery_level);
  // Sekunder hos Nest, millisekunder hos oss.
  const lastUpdated = num(value.last_updated_at);

  return {
    // Serienummeret hvis Nest sender det, ellers objektnøkkelen. Begge følger
    // sensoren, men bare serienummeret overlever at den fjernes og legges til
    // på nytt i Nest-appen.
    id: value.serial_number || (objectKey ? objectKey.replace(/^kryptonite\./, '') : null),
    objectKey,
    name: value.description || null,
    model: value.model || null,

    // To desimaler, som ha-nest-protect. Nest sender flere, men sensoren er
    // ikke så nøyaktig, og Homey viser uansett én.
    temperature: temperature === null ? null : Math.round(temperature * 100) / 100,
    // Prosent direkte fra Nest, i motsetning til varslerne, som sender
    // millivolt. Klemt inn i 0–100 i tilfelle et avvik.
    battery: battery === null ? null : Math.min(100, Math.max(0, Math.round(battery))),
    lastUpdatedAt: lastUpdated === null ? null : new Date(lastUpdated * 1000).toISOString(),
  };
}

// true når målingen er for gammel til å stole på, false når den er fersk, og
// null når Nest ikke har sagt når den kom. Ukjent skal ikke gjøre sensoren
// utilgjengelig: det ville rammet alle sensorer hvis feltet en dag forsvant.
function isStale(state, now = Date.now()) {
  if (!state || !state.lastUpdatedAt) return null;
  return now - Date.parse(state.lastUpdatedAt) > STALE_AFTER_MS;
}

// Minutter siden sensoren sist meldte seg, til loggen. Testversjonen trenger
// dette for å finne ut hvor ofte en sensor faktisk rapporterer.
function ageMinutes(state, now = Date.now()) {
  if (!state || !state.lastUpdatedAt) return null;
  return Math.round((now - Date.parse(state.lastUpdatedAt)) / 60000);
}

module.exports = {
  STALE_AFTER_MS, isSensorBucket, parseKryptonite, isStale, ageMinutes,
};
