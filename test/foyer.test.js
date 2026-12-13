'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const Module = require('module');

const wire = require('../lib/protowire');
const {
  parseHomeGraph, parseTraits, homeGraphRequest, traitsRequest,
} = require('../lib/foyer');
const { isProtect, deviceKey, foyerState } = require('../lib/foyer-protect');
const { toCapabilities, alarms, STATUS_EMERGENCY } = require('../lib/topaz');

// Svarene bygges her felt for felt etter foyer.proto. Formen er den samme som
// en ekte GetHomeGraph og GetTraits mot en konto med sju Protect ga 12.12.2026,
// men uten ekte navn, id-er eller adresse.

const s = wire.encodeString;
const m = wire.encodeMessage;
const v = wire.encodeVarint;
const double = (field, value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value, 0);
  return Buffer.concat([Buffer.from([(field << 3) | 1]), bytes]);
};

// google.protobuf.Struct med strenger og lister av strenger.
const structField = (name, value) => m(1, [
  s(1, name),
  m(2, [Array.isArray(value) ? m(6, value.map((item) => m(1, [s(3, item)]))) : s(3, value)]),
]);

const protectDevice = ({
  uuid, name, phx, wired = false, expiry = '1976857200',
}) => [
  m(1, [s(1, uuid), m(2, [s(1, 'nest-home-assistant-prod'), s(2, `z.2.2.${uuid}`)])]),
  s(4, name),
  s(6, 'action.devices.types.SMOKE_DETECTOR'),
  s(7, 'action.devices.traits.SensorState'),
  m(17, [s(1, 'NEST'), s(2, 'Nest Protect'), s(4, '5.0rc38')]),
  m(20, [
    structField('expiryDate', expiry),
    structField('supportedEnergySources', wired ? ['WIRE', 'BATTERY'] : ['BATTERY']),
  ]),
  m(39, [m(1, [s(1, 'PHX'), s(2, `DEVICE_${phx}`)])]),
];

// En Homey-enhet delt med Google: samme type-familie, men ikke Nest.
const sharedHomeyDevice = [
  m(1, [s(1, 'homey-1'), m(2, [s(1, 'athom-cloud-assistant-devices'), s(2, 'abc')])]),
  s(4, 'Stuesensor'),
  s(6, 'action.devices.types.SENSOR'),
];

const graph = Buffer.concat([
  m(2, [
    s(1, 'home-1'),
    s(2, 'Hjemme'),
    m(7, protectDevice({ uuid: 'p-hall', name: 'Hallway', phx: '18B4300000000001', wired: true })),
    m(7, protectDevice({ uuid: 'p-kitchen', name: 'Matbod', phx: '18B4300000000002' })),
    m(7, sharedHomeyDevice),
    // Rommene har bare referanser, ikke detaljer.
    m(6, [s(1, 'room-1'), s(3, 'Gang'), m(5, [m(1, [s(1, 'p-hall')])])]),
  ]),
]);

const sensor = (name, state, silence = 'DISALLOWED') => m(5, [
  m(1, [s(1, 'name'), m(2, [s(3, name)])]),
  m(1, [s(1, 'currentSensorState'), m(2, [s(3, state)])]),
  m(1, [s(1, 'alarmState'), m(2, [s(3, 'IDLE')])]),
  m(1, [s(1, 'alarmSilenceState'), m(2, [s(3, silence)])]),
]);

// Lista over sensorer er en ScalarValue med en array av properties.
const sensorList = (smoke, co) => m(2, [s(1, 'currentSensorStateData'), m(2, [m(6, [
  m(1, [sensor('SmokeLevel', smoke)]),
  m(1, [sensor('CarbonMonoxideLevel', co)]),
])])]);

const traitsFor = (uuid, opts = {}) => m(1, [
  m(1, [s(1, uuid)]),
  m(2, [s(1, 'charging'),
    m(2, [s(1, 'descriptiveCapacityRemaining'), m(2, [s(3, opts.battery || 'full')])]),
    m(2, [s(1, 'capacityRemainingPercentage'), m(2, [double(2, 51)])])]),
  m(2, [s(1, 'deviceStatus'), m(2, [s(1, 'online'), m(2, [v(4, 1)])])]),
  m(2, [s(1, 'sensorState'),
    sensorList(opts.smoke || 'no smoke detected', opts.co || 'no carbon monoxide detected')]),
]);

// ---- protobuf ----

test('protobuf: lange varinter og ukjente felt leses riktig', () => {
  const buffer = Buffer.concat([v(1, 300), s(2, 'hei'), double(9, 1.5), s(3, 'x')]);
  const fields = wire.decode(buffer);
  assert.equal(wire.first(fields, 1), 300);
  assert.equal(wire.text(fields, 2), 'hei');
  assert.equal(wire.double(fields, 9), 1.5);
  assert.equal(wire.text(fields, 3), 'x');
});

test('protobuf: avkortet svar kaster i stedet for å gi halve data', () => {
  const buffer = s(2, 'hei hei');
  assert.throws(() => wire.decode(buffer.subarray(0, buffer.length - 2)), /Truncated/);
});

test('forespørslene ber om skjulte Nest-typer og riktige enheter', () => {
  const request = wire.decode(homeGraphRequest('req-1'));
  assert.equal(wire.text(request, 3), 'req-1');
  assert.deepEqual([...wire.first(request, 10)], [1, 2]);

  const traits = wire.decode(traitsRequest(['a', 'b']));
  assert.deepEqual(wire.messages(traits, 1).map((ref) => wire.text(ref, 1)), ['a', 'b']);
});

// ---- enhetslista ----

test('enhetslista: Protect finnes, rommet kommer fra romreferansen', () => {
  const devices = parseHomeGraph(graph);
  const protects = devices.filter(isProtect);
  assert.equal(protects.length, 2, 'den delte Homey-enheten er ikke en Protect');

  const hall = protects.find((d) => d.uuid === 'p-hall');
  assert.equal(hall.name, 'Hallway', 'romreferansen uten navn skal ikke viske ut navnet');
  assert.equal(hall.room, 'Gang');
  assert.equal(deviceKey(hall), '18B4300000000001');
  assert.deepEqual(hall.attributes.supportedEnergySources, ['WIRE', 'BATTERY']);
});

// ---- tilstand ----

test('tilstanden: røyk, CO, batteri og tilkobling', () => {
  const traits = parseTraits(Buffer.concat([traitsFor('p-hall')]));
  const t = traits.get('p-hall');
  assert.equal(t.charging.capacityRemainingPercentage, 51);
  assert.equal(t.deviceStatus.online, true);
  assert.equal(t.sensorState.currentSensorStateData[0].currentSensorState, 'no smoke detected');
});

test('Foyer-tilstand gir samme capabilities som home.nest.com der den vet noe', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const traits = parseTraits(traitsFor('p-hall')).get('p-hall');
  const serials = new Map([['18B4300000000001', '06CA01AC00000001']]);
  const state = foyerState(hall, traits, serials);

  assert.equal(state.id, '06CA01AC00000001', 'samme id som Homey-enheten, via lagret kobling');
  assert.equal(state.wired, true);
  assert.equal(state.replaceBy, '2032-08-23T07:00:00.000Z');

  const caps = toCapabilities(state);
  assert.deepEqual(caps, { alarm_smoke: false, alarm_co: false, alarm_battery: false });
  assert.equal('alarm_heat' in caps, false, 'varme er ukjent i Foyer og skal stå urørt');
  assert.equal('alarm_tamper' in caps, false);
  assert.equal('measure_voltage' in caps, false);
});

test('røyk eller «high» er full alarm; lavt batteri gir batterialarm', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const smoke = foyerState(hall, parseTraits(traitsFor('p-hall', { smoke: 'smoke detected' })).get('p-hall'));
  assert.equal(smoke.smoke, STATUS_EMERGENCY);
  const co = foyerState(hall, parseTraits(traitsFor('p-hall', { co: 'high', battery: 'low' })).get('p-hall'));
  assert.equal(co.co, STATUS_EMERGENCY);
  assert.equal(toCapabilities(co).alarm_battery, true);
  const medium = foyerState(hall, parseTraits(traitsFor('p-hall', { co: 'medium' })).get('p-hall'));
  assert.equal(medium.co, 0, 'medium CO er under alarmgrensen');
});

test('ukjent tekst fra Google blir ukjent, ikke «ingen alarm»', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const state = foyerState(hall, parseTraits(traitsFor('p-hall', { smoke: 'something new' })).get('p-hall'));
  assert.equal(state.smoke, null);
  assert.equal('alarm_smoke' in toCapabilities(state), false);
});

test('uten lagret kobling brukes enhetsnøkkelen som id', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  assert.equal(foyerState(hall, {}).id, '18B4300000000001');
});

test('«alarmen er over» virker i Foyer selv om varme er ukjent', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const state = foyerState(hall, parseTraits(traitsFor('p-hall')).get('p-hall'));
  assert.equal(alarms(state).any, false);
  assert.equal(alarms({ ...state, source: undefined }).any, null, 'home.nest.com-tilstand med ukjent varme er fortsatt ukjent');
});

// ---- appen ----

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {}, Device: class {}, Driver: class {} };
  return originalLoad.call(this, request, ...rest);
};
const NestProtectApp = require('../app');
const ProtectDevice = require('../drivers/protect/device');
Module._load = originalLoad;

function makeApp(settings = {}) {
  const store = { ...settings };
  const app = new NestProtectApp();
  app.homey = {
    setTimeout: () => 0,
    clearTimeout() {},
    settings: { get: (key) => store[key], set: (key, value) => { store[key] = value; } },
  };
  app.store = store;
  app.protect = new EventEmitter();
  app.log = () => {};
  app.error = () => {};
  app._states = new Map();
  app._foyerDevices = [];
  app._foyerDevicesAt = 0;
  app._anyAlarms = null;
  app._mode = 'nest';
  app._anyStarted = { trigger: async () => {} };
  app._anyStopped = { trigger: async () => {} };
  return app;
}

test('appen husker koblingen nøkkel → serienummer mens home.nest.com svarer', () => {
  const app = makeApp();
  app._buckets = [{
    object_key: 'topaz.18B4300000000001',
    value: { serial_number: '06CA01AC00000001', smoke_status: 0 },
  }];
  app._whereMap = new Map();
  app.publish();
  assert.deepEqual(app.store.deviceKeys, { '18B4300000000001': '06CA01AC00000001' });
});

test('en Google Home-runde publiserer varslerne under samme id som før', async () => {
  const app = makeApp({ deviceKeys: { '18B4300000000001': '06CA01AC00000001' } });
  const fake = {
    devices: async () => parseHomeGraph(graph),
    traits: async () => parseTraits(Buffer.concat([traitsFor('p-hall'), traitsFor('p-kitchen')])),
  };
  const client = {};
  app._foyer = fake;
  app._foyer.nestClient = client;

  const published = [];
  app.protect.on('states', (states) => published.push([...states.keys()]));
  await app._pollFoyer(client);

  assert.deepEqual(published, [['06CA01AC00000001', '18B4300000000002']]);
  assert.equal(app.isHome(), null, 'Hjemme/Borte er ukjent i Google Home');
});

test('tvunget Google Home-modus via innstillingen', () => {
  assert.equal(makeApp({ connectionMode: 'googlehome' })._usingFoyer(), true);
  assert.equal(makeApp()._usingFoyer(), false);
});

// ---- enheten ----

test('en Protect i Google Home-modus fjerner ingen capabilities og visker ikke ut info', async () => {
  const device = new ProtectDevice();
  const settings = { serial: '06CA01AC00000001', model: 'Topaz-2.7', checkSensors: '✓ ok', software: '4.0' };
  let removed = 0;
  device.homey = {
    app: { isHome: () => null },
    __: (key) => key,
    i18n: { getLanguage: () => 'en' },
    clock: { getTimezone: () => 'Europe/Oslo' },
    flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) },
  };
  device._id = '06CA01AC00000001';
  device._warnings = null;
  device.log = () => {};
  device.error = () => {};
  device.setAvailable = async () => {};
  device.setUnavailable = async () => {};
  device.hasCapability = () => true;
  device.getCapabilities = () => ['alarm_smoke', 'presence', 'measure_voltage'];
  device.removeCapability = async () => { removed += 1; };
  device.addCapability = async () => {};
  device.setCapabilityValue = async () => {};
  device.getCapabilityValue = () => null;
  device.getEnergy = () => ({ batteries: ['AA', 'AA', 'AA'] });
  device.setEnergy = async () => {};
  device.getSetting = (key) => settings[key];
  device.setSettings = async (next) => Object.assign(settings, next);

  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const state = foyerState(hall, parseTraits(traitsFor('p-hall')).get('p-hall'),
    new Map([['18B4300000000001', '06CA01AC00000001']]));
  await device._apply(new Map([[state.id, { state, label: 'Hallway' }]]));

  assert.equal(removed, 0);
  assert.equal(settings.model, 'Topaz-2.7', 'modellen fra home.nest.com blir stående');
  assert.equal(settings.checkSensors, '✓ ok', 'sjekkene fra home.nest.com blir stående');
  assert.equal(settings.software, '5.0rc38', 'det Google Home faktisk vet, oppdateres');
});

// ---- byttet ----

test('når home.nest.com slutter å svare, går appen over til Google Home', async () => {
  const app = makeApp({ deviceKeys: { '18B4300000000001': '06CA01AC00000001' } });
  app._connectionTrigger = { trigger: async () => {} };
  app._buckets = [];
  app._launchedAt = 0;
  app._reauths = 0;
  app._lastUpdate = null;
  app._sleep = async () => {};

  let launches = 0;
  const client = {
    // Slik ser det ut når home.nest.com er borte: Google gir token, Nest svarer ikke.
    appLaunch: async () => { launches += 1; throw new Error('Fetching devices from Nest failed (HTTP 404)'); },
    invalidate() {},
  };
  app._client = client;
  app._foyer = {
    nestClient: client,
    devices: async () => parseHomeGraph(graph),
    traits: async () => {
      app._stopped = true;
      return parseTraits(Buffer.concat([traitsFor('p-hall'), traitsFor('p-kitchen')]));
    },
  };

  await app._run();

  assert.equal(launches, 3, 'tre forsøk mot home.nest.com før byttet');
  assert.equal(app._mode, 'foyer');
  assert.equal(app.isConnected(), true);
  assert.ok(app.states().has('06CA01AC00000001'));
});
