'use strict';

const Homey = require('homey');

// Samme venting som varslerne: appen har som regel hentet alt før paringen
// åpnes, og ellers venter vi på første henting i stedet for å hente selv.
const WAIT_TIMEOUT_MS = 30000;

class TemperatureSensorDriver extends Homey.Driver {
  async onInit() {
    this.log('Nest Temperature Sensor driver started');
  }

  async onPairListDevices() {
    const app = this.homey.app;

    if (!app.status().configured) throw new Error(this.homey.__('error.notConfigured'));

    const sensors = await this._waitForSensors(app);

    if (sensors.size === 0) {
      const status = app.status();
      if (!status.connected) throw new Error(this.homey.__('error.pairNoConnection'));
      throw new Error(this.homey.__('error.noSensors'));
    }

    this.log(`Pairing found ${sensors.size} temperature sensor(s)`);

    return [...sensors.values()].map(({ state, label }) => ({
      name: label,
      data: { id: state.id },
      settings: {
        serial: state.id,
        model: state.model || '—',
      },
    }));
  }

  // Har appen alt publisert, er svaret klart. Ellers venter vi på hendelsen,
  // med en frist så paringen ikke henger.
  _waitForSensors(app) {
    const known = app.sensors();
    if (known.size > 0 || app.status().lastUpdate) return Promise.resolve(known);

    return new Promise((resolve) => {
      let settled = false;

      const finish = (sensors) => {
        if (settled) return;
        settled = true;
        app.protect.off('sensors', onSensors);
        this.homey.clearTimeout(timer);
        resolve(sensors);
      };

      const onSensors = (sensors) => finish(sensors);
      const timer = this.homey.setTimeout(() => finish(app.sensors()), WAIT_TIMEOUT_MS);

      app.protect.on('sensors', onSensors);
    });
  }
}

module.exports = TemperatureSensorDriver;
