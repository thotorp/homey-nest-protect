'use strict';

const Homey = require('homey');
const { isStale } = require('../../lib/kryptonite');

// Hvor ofte sensoren sjekker om målingen har blitt for gammel. Nest sier ikke
// fra når en sensor dør, så uten egen sjekk ville en sensor med flatt batteri
// stått tilgjengelig med en frossen temperatur for alltid.
const STALE_CHECK_MS = 10 * 60 * 1000;

class TemperatureSensorDevice extends Homey.Device {
  async onInit() {
    this._id = String(this.getData().id);
    this._state = null;
    this._connected = true;

    // I kø, som for varslerne: to tette oppdateringer skal ikke overlappe.
    this._chain = Promise.resolve();
    this._onSensors = (sensors) => {
      this._chain = this._chain
        .then(() => this._apply(sensors))
        .catch((error) => this.error('Could not update', error));
    };

    this._onConnection = (connected) => {
      this._connected = connected;
      this._chain = this._chain
        .then(() => this._refreshAvailability())
        .catch((error) => this.error('Could not update availability', error));
    };

    this.homey.app.protect.on('sensors', this._onSensors);
    this.homey.app.protect.on('connection', this._onConnection);

    this._staleTimer = this.homey.setInterval(() => {
      this._chain = this._chain
        .then(() => this._refreshAvailability())
        .catch((error) => this.error('Could not check staleness', error));
    }, STALE_CHECK_MS);

    // Appen kan ha hentet data, eller mistet forbindelsen, før enheten startet.
    if (this.homey.app.devicesOnline() === false) this._connected = false;
    const known = this.homey.app.sensors();
    if (known.size > 0) this._onSensors(known);
    else if (!this._connected) this._onConnection(false);

    this.log(`${this.getName()} ready`);
  }

  async onUninit() {
    this.homey.app.protect.off('sensors', this._onSensors);
    this.homey.app.protect.off('connection', this._onConnection);
    if (this._staleTimer) this.homey.clearInterval(this._staleTimer);
  }

  async onDeleted() {
    await this.onUninit();
  }

  async _apply(sensors) {
    const entry = sensors.get(this._id);

    if (!entry) {
      // Borte fra kontoen. Utilgjengelig, ikke slettet, så flowene består.
      this._state = null;
      await this.setUnavailable(this.homey.__('error.deviceGone'));
      return;
    }

    this._state = entry.state;
    const { temperature, battery } = entry.state;

    // Ukjent betyr urørt. En manglende verdi skal ikke bli null grader.
    if (temperature !== null) {
      await this.setCapabilityValue('measure_temperature', temperature)
        .catch((error) => this.error('Could not set measure_temperature', error));
    }
    if (battery !== null) {
      await this.setCapabilityValue('measure_battery', battery)
        .catch((error) => this.error('Could not set measure_battery', error));
    }

    await this._applyInfo(entry.state);
    await this._refreshAvailability();
  }

  // Tilgjengelig bare når forbindelsen er oppe, sensoren finnes, og målingen
  // ikke er for gammel. Kalles både ved ny data og fra timeren.
  async _refreshAvailability() {
    if (!this._connected) {
      await this.setUnavailable(this.homey.__('error.disconnected'));
      return;
    }
    if (!this._state) return;

    if (isStale(this._state) === true) {
      if (this.getAvailable()) {
        this.log(`${this.getName()} has not reported since ${this._state.lastUpdatedAt}`);
      }
      await this.setUnavailable(this.homey.__('error.sensorStale'));
      return;
    }

    await this.setAvailable();
  }

  async _applyInfo(state) {
    const when = state.lastUpdatedAt
      ? new Date(state.lastUpdatedAt).toLocaleString(
        this.homey.i18n.getLanguage() === 'no' ? 'nb-NO' : 'en-GB',
        { dateStyle: 'short', timeStyle: 'short', timeZone: this.homey.clock.getTimezone() },
      )
      : '—';

    const wanted = {
      serial: state.id || '—',
      model: state.model || '—',
      lastReport: when,
    };

    const changed = Object.entries(wanted)
      .filter(([key, value]) => this.getSetting(key) !== value);

    if (changed.length === 0) return;
    await this.setSettings(Object.fromEntries(changed))
      .catch((error) => this.error('Could not update device info', error));
  }
}

module.exports = TemperatureSensorDevice;
