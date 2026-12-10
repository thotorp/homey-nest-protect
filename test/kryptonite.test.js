'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const Module = require('module');

const {
  STALE_AFTER_MS, isSensorBucket, parseKryptonite, isStale, ageMinutes,
} = require('../lib/kryptonite');

// Feltnavnene er de ha-nest-protect leser. Ingen av oss har en slik sensor, så
// dette er det nærmeste vi kommer en ekte bøtte før testbrukeren melder seg.
const NOW = Date.parse('2026-12-10T12:00:00Z');
const sensorBucket = (value = {}, key = 'kryptonite.18B430ABCDEF') => ({
  object_key: key,
  object_revision: 7,
  object_timestamp: NOW,
  value: {
    serial_number: '22AA01AC1234ABCD',
    description: 'Soverom',
    where_id: 'where-bedroom',
    model: 'T1',
    current_temperature: 21.4567,
    battery_level: 87,
    last_updated_at: (NOW - 5 * 60 * 1000) / 1000,
    ...value,
  },
});

// ---- parseren ----

test('leser temperatur, batteri og siste rapport', () => {
  const state = parseKryptonite(sensorBucket());
  assert.equal(state.id, '22AA01AC1234ABCD');
  assert.equal(state.temperature, 21.46);
  assert.equal(state.battery, 87);
  assert.equal(state.lastUpdatedAt, '2026-12-10T11:55:00.000Z');
  assert.equal(state.name, 'Soverom');
});

test('uten serienummer brukes objektnøkkelen som id', () => {
  const state = parseKryptonite(sensorBucket({ serial_number: undefined }));
  assert.equal(state.id, '18B430ABCDEF');
});

test('manglende felt blir ukjent, ikke null grader', () => {
  const state = parseKryptonite(sensorBucket({
    current_temperature: undefined, battery_level: null, last_updated_at: '',
  }));
  assert.equal(state.temperature, null);
  assert.equal(state.battery, null);
  assert.equal(state.lastUpdatedAt, null);
});

test('batteriet klemmes inn i 0–100', () => {
  assert.equal(parseKryptonite(sensorBucket({ battery_level: 140 })).battery, 100);
  assert.equal(parseKryptonite(sensorBucket({ battery_level: -3 })).battery, 0);
});

test('bare kryptonite-bøtter regnes som sensorer', () => {
  assert.equal(isSensorBucket(sensorBucket()), true);
  assert.equal(isSensorBucket({ object_key: 'topaz.123' }), false);
  assert.equal(isSensorBucket({}), false);
});

test('en fersk måling er ikke gammel, en eldre enn grensen er det', () => {
  const fresh = parseKryptonite(sensorBucket());
  assert.equal(isStale(fresh, NOW), false);
  assert.equal(ageMinutes(fresh, NOW), 5);

  const old = parseKryptonite(sensorBucket({ last_updated_at: (NOW - STALE_AFTER_MS - 60000) / 1000 }));
  assert.equal(isStale(old, NOW), true);
});

test('ukjent rapporttid gjør ikke sensoren gammel', () => {
  const state = parseKryptonite(sensorBucket({ last_updated_at: undefined }));
  assert.equal(isStale(state, NOW), null);
});

// ---- appen: sensorene holdes unna varslerne ----

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {}, Device: class {}, Driver: class {} };
  return originalLoad.call(this, request, ...rest);
};
const NestProtectApp = require('../app');
const SensorDevice = require('../drivers/temperature_sensor/device');
Module._load = originalLoad;

function makeApp() {
  const app = new NestProtectApp();
  app.homey = { setTimeout: () => 0, clearTimeout() {} };
  app.protect = new EventEmitter();
  app.log = () => {};
  app.error = () => {};
  app._buckets = [];
  app._sensorBuckets = [];
  app._states = new Map();
  app._sensorStates = new Map();
  app._whereMap = new Map([['where-bedroom', 'Bedroom']]);
  app._structure = null;
  app._away = null;
  app._anyAlarms = null;
  app._reauths = 0;
  app._anyStarted = { trigger: async () => {} };
  app._anyStopped = { trigger: async () => {} };
  return app;
}

test('en sensorendring publiserer sensorer, ikke varslere', async () => {
  const app = makeApp();
  const events = [];
  app.protect.on('states', () => events.push('states'));
  app.protect.on('sensors', (sensors) => events.push(['sensors', sensors.size]));

  const client = {
    subscribe: async () => ({ buckets: [sensorBucket()] }),
  };
  await app._listen(client);

  assert.deepEqual(events, [['sensors', 1]]);
  const [entry] = app.sensors().values();
  assert.equal(entry.label, 'Bedroom (Soverom)');
  assert.equal(app.states().size, 0, 'sensoren skal aldri havne blant varslerne');
});

test('sensorbøttene er med i det subscriben lytter på', async () => {
  const app = makeApp();
  app._sensorBuckets = [sensorBucket()];
  let watched = null;
  await app._listen({
    subscribe: async (objects) => { watched = objects; return { buckets: [] }; },
  });
  assert.deepEqual(watched.map((o) => o.object_key), ['kryptonite.18B430ABCDEF']);
});

test('en delvis sensoroppdatering beholder feltene den ikke sendte', async () => {
  const app = makeApp();
  app._sensorBuckets = [sensorBucket()];
  await app._listen({
    subscribe: async () => ({
      buckets: [{ object_key: 'kryptonite.18B430ABCDEF', object_revision: 8, value: { current_temperature: 19 } }],
    }),
  });
  const [entry] = app.sensors().values();
  assert.equal(entry.state.temperature, 19);
  assert.equal(entry.state.battery, 87);
});

// ---- enheten ----

function makeDevice(app, id = '22AA01AC1234ABCD') {
  const device = new SensorDevice();
  const values = {};
  device.available = true;
  device.unavailableReason = null;
  device.settings = {};
  device.fired = [];
  device.homey = {
    app,
    __: (key) => key,
    setInterval: (fn) => { device.tick = fn; return 1; },
    clearInterval() {},
    flow: {
      getDeviceTriggerCard: (card) => ({
        trigger: async (dev, tokens) => { device.fired.push([card, tokens]); },
      }),
    },
    i18n: { getLanguage: () => 'en' },
    clock: { getTimezone: () => 'Europe/Oslo' },
  };
  device.getData = () => ({ id });
  device.getName = () => 'Bedroom';
  device.log = () => {};
  device.error = () => {};
  device.setCapabilityValue = async (cap, value) => { values[cap] = value; };
  device.setAvailable = async () => { device.available = true; device.unavailableReason = null; };
  device.setUnavailable = async (reason) => { device.available = false; device.unavailableReason = reason; };
  device.getAvailable = () => device.available;
  device.getSetting = (key) => device.settings[key];
  device.setSettings = async (s) => Object.assign(device.settings, s);
  device.values = values;
  return device;
}

function sensorMap(bucket) {
  const state = parseKryptonite(bucket);
  return new Map([[state.id, { state, label: 'Bedroom' }]]);
}

test('enheten skriver temperatur og batteri fra en fersk måling', async () => {
  const app = makeApp();
  app.devicesOnline = () => true;
  const fresh = sensorBucket({ last_updated_at: Date.now() / 1000 });
  app._sensorStates = sensorMap(fresh);

  const device = makeDevice(app);
  await device.onInit();
  await device._chain;

  assert.equal(device.values.measure_temperature, 21.46);
  assert.equal(device.values.measure_battery, 87);
  assert.equal(device.available, true);
  assert.equal(device.settings.serial, '22AA01AC1234ABCD');
});

test('en gammel måling gjør enheten utilgjengelig', async () => {
  const app = makeApp();
  app.devicesOnline = () => true;
  const old = sensorBucket({ last_updated_at: (Date.now() - STALE_AFTER_MS - 60000) / 1000 });
  app._sensorStates = sensorMap(old);

  const device = makeDevice(app);
  await device.onInit();
  await device._chain;

  assert.equal(device.available, false);
  assert.equal(device.unavailableReason, 'error.sensorStale');
});

test('en sensor som forsvinner fra kontoen blir utilgjengelig', async () => {
  const app = makeApp();
  app.devicesOnline = () => true;
  const device = makeDevice(app);
  await device.onInit();
  app.protect.emit('sensors', new Map());
  await device._chain;

  assert.equal(device.available, false);
  assert.equal(device.unavailableReason, 'error.deviceGone');
});

test('mistet forbindelse og tilbake gjør enheten tilgjengelig igjen', async () => {
  const app = makeApp();
  app.devicesOnline = () => true;
  app._sensorStates = sensorMap(sensorBucket({ last_updated_at: Date.now() / 1000 }));
  const device = makeDevice(app);
  await device.onInit();

  app.protect.emit('connection', false);
  await device._chain;
  assert.equal(device.unavailableReason, 'error.disconnected');

  app.protect.emit('connection', true);
  await device._chain;
  assert.equal(device.available, true);
});

// ---- flow-kortene ----

const freshMap = () => sensorMap(sensorBucket({ last_updated_at: Date.now() / 1000 }));
const staleMap = () => sensorMap(sensorBucket({ last_updated_at: (Date.now() - STALE_AFTER_MS - 60000) / 1000 }));

async function onlineDevice(app, initial) {
  app.devicesOnline = () => true;
  app._sensorStates = initial;
  const device = makeDevice(app);
  await device.onInit();
  await device._chain;
  return device;
}

test('en sensor som dør mens appen kjører, fyrer «sluttet å rapportere» én gang', async () => {
  const app = makeApp();
  const device = await onlineDevice(app, freshMap());

  // Samme måling, men nå eldre enn grensen: slik ser en død sensor ut.
  device._state = staleMap().values().next().value.state;
  device.tick();
  await device._chain;
  device.tick();
  await device._chain;

  assert.deepEqual(device.fired.map(([card]) => card), ['sensor_stopped_reporting']);
  assert.equal(device.isReporting(), false);
});

test('en ny måling etter stillhet fyrer «rapporterer igjen»', async () => {
  const app = makeApp();
  const device = await onlineDevice(app, freshMap());
  device._state = staleMap().values().next().value.state;
  device.tick();
  await device._chain;

  app.protect.emit('sensors', freshMap());
  await device._chain;

  assert.deepEqual(device.fired.map(([card]) => card), ['sensor_stopped_reporting', 'sensor_reporting_again']);
  assert.equal(device.available, true);
});

test('en sensor som alt var død ved oppstart, fyrer ingenting', async () => {
  const app = makeApp();
  const device = await onlineDevice(app, staleMap());
  device.tick();
  await device._chain;

  assert.deepEqual(device.fired, []);
  assert.equal(device.available, false);
});

test('et langt brudd mot Nest fyrer ingen kort for en sensor som aldri sluttet', async () => {
  const app = makeApp();
  const device = await onlineDevice(app, freshMap());

  app.protect.emit('connection', false);
  await device._chain;
  // Etter bruddet er den lagrede målingen gammel fordi vi ikke har hørt fra
  // Nest, ikke fordi sensoren er død.
  device._state = staleMap().values().next().value.state;
  app.protect.emit('connection', true);
  await device._chain;
  app.protect.emit('sensors', freshMap());
  await device._chain;

  assert.deepEqual(device.fired, []);
  assert.equal(device.available, true);
});

test('temperaturbetingelsen sammenligner siste måling og svarer aldri null', () => {
  const app = makeApp();
  const listeners = {};
  app.homey.flow = {
    getTriggerCard: () => ({ registerRunListener() {}, trigger: async () => {} }),
    getDeviceTriggerCard: () => ({ registerRunListener() {}, trigger: async () => {} }),
    getConditionCard: (id) => ({ registerRunListener(fn) { listeners[id] = fn; } }),
    getActionCard: () => ({ registerRunListener() {} }),
  };
  app.registerFlowCards();

  const deviceWith = (value) => ({ getCapabilityValue: () => value });
  const above = listeners.sensor_temperature_above;
  assert.equal(above({ device: deviceWith(21.5), threshold: 21 }), true);
  assert.equal(above({ device: deviceWith(21), threshold: 21 }), false);
  assert.equal(above({ device: deviceWith(null), threshold: -50 }), false);

  const reporting = listeners.sensor_is_reporting;
  assert.equal(reporting({ device: { isReporting: () => true } }), true);
});
