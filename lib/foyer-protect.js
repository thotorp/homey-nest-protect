'use strict';

// Oversetter en Protect slik Foyer beskriver den til samme tilstand som
// parseTopaz() gir, så enhetene, alarmkortene og «en eller annen»-logikken
// virker uendret uansett hvilken vei dataene kom.
//
// Foyer vet mindre enn topaz-bøtta: røyk, CO, batteri, utløpsdato og om den
// er tilkoblet. Varme, «tatt av braketten», manuell test, komponenttestene og
// forvarsel finnes ikke. De blir null, og null betyr i hele appen «urørt»:
// forrige kjente verdi blir stående i stedet for å bli overskrevet med «alt
// i orden».

const { STATUS_OK, STATUS_EMERGENCY } = require('./topaz');

// Verdiene Google Home bruker for SmokeLevel og CarbonMonoxideLevel. «high» er
// alarm i begge, som i Homebridge sin tolkning; «low» og «medium» finnes bare
// for CO og er under alarmgrensen.
const SMOKE_ALARM = ['smoke detected', 'high'];
const SMOKE_CLEAR = ['no smoke detected'];
const CO_ALARM = ['carbon monoxide detected', 'high'];
const CO_CLEAR = ['no carbon monoxide detected', 'low', 'medium'];

const BATTERY_LOW = ['low', 'critically_low'];
const BATTERY_FINE = ['full', 'high', 'medium'];

function isProtect(device) {
  return Boolean(device)
    && String(device.idType || '').startsWith('nest')
    && String(device.type || '').endsWith('SMOKE_DETECTOR');
}

// «DEVICE_18B4300000A01665» → «18B4300000A01665», samme nummer som står etter
// «topaz.» i home.nest.com-bøttene. Det er broen mellom de to verdenene.
function deviceKey(device) {
  const phx = (device.otherIds || []).find((entry) => entry.type === 'PHX');
  const raw = phx && phx.id ? String(phx.id) : null;
  return raw ? raw.replace(/^DEVICE_/, '') : null;
}

function level(value, alarm, clear) {
  if (alarm.includes(value)) return STATUS_EMERGENCY;
  if (clear.includes(value)) return STATUS_OK;
  return null;
}

function sensorStates(traits) {
  const list = (traits && traits.sensorState && traits.sensorState.currentSensorStateData) || [];
  const byName = {};
  for (const entry of Array.isArray(list) ? list : []) {
    if (entry && entry.name) byName[entry.name] = entry;
  }
  return byName;
}

function secondsToIso(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

// serials: Map fra enhetsnøkkel (18B430…) til serienummeret Homey-enheten har
// som id. Lagret mens home.nest.com fortsatt svarte. Mangler koblingen (en
// helt ny installasjon etter stengingen), brukes nøkkelen selv som id.
function foyerState(device, traits, serials = new Map()) {
  const key = deviceKey(device);
  const sensors = sensorStates(traits);
  const smoke = sensors.SmokeLevel || {};
  const co = sensors.CarbonMonoxideLevel || {};
  const charging = (traits && traits.charging) || {};
  const status = (traits && traits.deviceStatus) || {};
  const energy = device.attributes && device.attributes.supportedEnergySources;

  const descriptive = charging.descriptiveCapacityRemaining;
  let batteryHealth = null;
  if (BATTERY_LOW.includes(descriptive)) batteryHealth = 1;
  else if (BATTERY_FINE.includes(descriptive)) batteryHealth = 0;

  const silence = [smoke.alarmSilenceState, co.alarmSilenceState];
  let hushed = null;
  if (silence.includes('SILENCED')) hushed = true;
  else if (silence.every((state) => state === 'DISALLOWED')) hushed = false;

  return {
    id: (key && serials.get(key)) || key,
    objectKey: key ? `topaz.${key}` : null,
    source: 'foyer',
    revision: null,
    timestamp: null,
    reportedAt: null,

    name: device.name || null,
    room: device.room || null,
    model: device.model || null,
    softwareVersion: device.softwareVersion || null,

    smoke: level(smoke.currentSensorState, SMOKE_ALARM, SMOKE_CLEAR),
    co: level(co.currentSensorState, CO_ALARM, CO_CLEAR),
    heat: null,

    batteryHealth,
    batteryMillivolt: null,
    batteryPercent: Number.isFinite(charging.capacityRemainingPercentage)
      ? Math.round(charging.capacityRemainingPercentage) : null,

    // Ukjent hvis Foyer ikke sier noe. Enheten skal da ikke legge til eller
    // fjerne Hjemme-flisen på et gjett.
    wired: Array.isArray(energy) ? energy.includes('WIRE') : null,
    linePowerPresent: null,
    online: typeof status.online === 'boolean' ? status.online : null,

    hushed,
    removedFromBase: null,
    lastManualTest: null,
    lastManualTestCancelled: false,
    manualTestActive: null,
    lastAudioSelfTest: null,
    replaceBy: secondsToIso(device.attributes && device.attributes.expiryDate),

    wifiIp: null,
    wifiMac: null,
    structureId: null,

    checks: {
      sensors: null, alarm: null, voice: null, battery: batteryHealth === null ? null : batteryHealth === 0, wifi: null,
    },
    componentsHealthy: null,
  };
}

module.exports = {
  isProtect, deviceKey, foyerState,
};
