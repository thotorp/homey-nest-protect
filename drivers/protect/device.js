'use strict';

const Homey = require('homey');
const { toCapabilities, warnings } = require('../../lib/topaz');
const { capabilitiesFor } = require('../../lib/protect-config');

class ProtectDevice extends Homey.Device {
  async onInit() {
    this._id = String(this.getData().id);
    // Bevisst ukjent, ikke «alt rolig». Startet appen mens et varsel allerede
    // pågikk, ville alt-usant fått den første avlesningen til å se ut som en
    // ny overgang og utløst kortet uten at noe hadde skjedd.
    this._warnings = null;

    // Appen holder én forbindelse for alle enhetene. Vi lytter i stedet for å
    // hente selv.
    // Oppdateringene settes i kø. Kommer to påfølgende svar fra Nest tett nok,
    // ville to _apply-kjøringer overlappet — og siden varselsporingen leser og
    // skriver samme felt, kunne den ene låst seg til en foreldet verdi og
    // stilnet neste ekte varsel.
    this._chain = Promise.resolve();
    this._onStates = (states) => {
      this._chain = this._chain
        .then(() => this._apply(states))
        .catch((error) => this.error('Could not update', error));
    };

    this._onConnection = (connected) => {
      if (!connected) {
        this.setUnavailable(this.homey.__('error.disconnected'))
          .catch((error) => this.error('Could not mark the device unavailable', error));
        return;
      }
      // Tilkoblet igjen betyr ikke at akkurat denne varsleren er tilbake. Er
      // den fjernet fra Nest-kontoen, skal den forbli utilgjengelig i stedet
      // for å blinke tilgjengelig til neste avlesning oppdager det på nytt.
      if (this.homey.app.states().has(this._id)) {
        this.setAvailable()
          .catch((error) => this.error('Could not mark the device available', error));
      }
    };

    this.homey.app.protect.on('states', this._onStates);
    this.homey.app.protect.on('connection', this._onConnection);

    // Appen kan ha hentet data — eller mistet forbindelsen — før enheten rakk
    // å starte. Uten dette går enheten glipp av en overgang som allerede har
    // skjedd, og blir stående tilgjengelig med gamle verdier mens appen i
    // virkeligheten ikke har kontakt.
    const known = this.homey.app.states();
    if (known.size > 0) this._onStates(known);
    else if (this.homey.app.devicesOnline() === false) this._onConnection(false);

    this.log(`${this.getName()} ready`);
  }

  async onUninit() {
    this.homey.app.protect.off('states', this._onStates);
    this.homey.app.protect.off('connection', this._onConnection);
  }

  async _apply(states) {
    const entry = states.get(this._id);

    if (!entry) {
      // Varsleren er borte fra kontoen. Enheten gjøres utilgjengelig, ikke
      // slettet: å fjerne den ville tatt med seg flowene den er brukt i.
      await this.setUnavailable(this.homey.__('error.deviceGone'));
      return;
    }

    await this.setAvailable();

    const { state } = entry;
    // Fra Google Home vet vi for lite til å legge til eller fjerne
    // capabilities. Et feiltolket felt der skulle ikke kunne ta Hjemme-flisen
    // og historikken dens med seg.
    if (state.source !== 'foyer') await this._migrate(state);

    const caps = toCapabilities(state);

    for (const [capability, value] of Object.entries(caps)) {
      if (!this.hasCapability(capability)) continue;
      // Homey stempler bare når verdien faktisk endrer seg, så det koster
      // ingenting å skrive samme verdi om igjen.
      await this.setCapabilityValue(capability, value)
        .catch((error) => this.error(`Could not set ${capability}`, error));
    }

    // Hjemme/Borte er hus-nivå (structure.away), ikke et topaz-felt — derfor
    // leses det her fra appen, ikke fra caps. Bare nettdrevne varslere har
    // flisen (Nest bruker bare dem til Home/Away-deteksjon). null = ennå ukjent.
    if (state.wired && this.hasCapability('presence')) {
      const home = this.homey.app.isHome();
      if (home !== null) {
        const before = this.getCapabilityValue('presence');
        await this.setCapabilityValue('presence', home)
          .catch((error) => this.error('Could not set presence', error));
        this._firePresence(before, home);
      }
    }

    await this._applyWarnings(state);
    await this._applyInfo(state);
    await this._applyEnergy(state);
  }

  // Flow-kort for tilstedeværelse: fyrer bare på overgangen, og bare når vi
  // faktisk har et nytt boolsk svar. null før (enheten hadde ikke flisen ennå,
  // eller ingen tidligere avlesning) teller ikke som en overgang, og en
  // uendret verdi fyrer ikke. Device-trigger-kortene matcher selv hvilken
  // varsler det gjelder, så her sendes bare enheten med.
  _firePresence(before, after) {
    if (typeof after !== 'boolean' || before === after || before === null) return;
    const card = after ? 'presence_detected' : 'presence_cleared';
    this.homey.flow.getDeviceTriggerCard(card).trigger(this)
      .catch((error) => this.error(`Could not fire ${card}`, error));
  }

  // Manifestet må oppgi batterier fordi alarm_battery brukes, og der står den
  // batteridrevne modellen med sine seks AA. De nettdrevne har bare tre, som
  // reserve — så de rettes opp her i stedet for å påstå dobbelt forbruk.
  async _applyEnergy(state) {
    if (state.wired === null || state.wired === undefined) return;
    const batteries = state.wired ? ['AA', 'AA', 'AA'] : ['AA', 'AA', 'AA', 'AA', 'AA', 'AA'];
    const current = this.getEnergy() || {};
    if (JSON.stringify(current.batteries) === JSON.stringify(batteries)) return;

    await this.setEnergy({ ...current, batteries })
      .catch((error) => this.error('Could not set the energy profile', error));
  }

  // Enheter paret før en capability fantes får den lagt til her, i stedet for
  // at du må fjerne og pare dem på nytt — det ville tatt med seg flowene de
  // er brukt i.
  async _migrate(state) {
    const desired = capabilitiesFor(state);

    for (const capability of desired) {
      if (this.hasCapability(capability)) continue;
      await this.addCapability(capability)
        .then(() => this.log(`Added ${capability}`))
        .catch((error) => this.error(`Could not add ${capability}`, error));
    }

    // Fjern capabilities som ikke lenger hører hjemme. Konkret: alarm_motion,
    // som er erstattet av presence. Uten dette ville den gamle, misvisende
    // «Bevegelsesalarm»-flisen blitt stående på enheter paret før byttet — og
    // den sto død, fordi auto_away var fastlåst. capabilitiesFor gir hele det
    // ønskede settet, så alt utenfor det er trygt å fjerne.
    for (const capability of this.getCapabilities()) {
      if (desired.includes(capability)) continue;
      await this.removeCapability(capability)
        .then(() => this.log(`Removed ${capability}`))
        .catch((error) => this.error(`Could not remove ${capability}`, error));
    }
  }

  // Varselnivået («heads up») har ingen capability, fordi Homey ikke skiller
  // det fra full alarm. Vi utløser flow-kortet på overgangen i stedet.
  async _applyWarnings(state) {
    const current = warnings(state);

    // Første avlesning etter oppstart er et utgangspunkt, ikke en hendelse.
    if (this._warnings === null) {
      this._warnings = current;
      return;
    }

    for (const hazard of ['smoke', 'co', 'heat']) {
      const before = this._warnings[hazard];
      const now = current[hazard];

      // Bare en ekte overgang fra kjent rolig til varsel teller. Er noen av
      // dem ukjent, vet vi ikke om noe endret seg, og da varsler vi ikke.
      if (now === true && before === false) {
        await this.homey.app.triggerWarning(this, hazard);
      }

      // Ukjent nå betyr at vi beholder det vi visste sist, slik at et hull i
      // dataene ikke i seg selv blir en overgang neste runde.
      if (now !== null) this._warnings[hazard] = now;
    }
  }

  // Opplysninger som hører hjemme i enhetsinnstillingene, ikke som
  // capabilities: de endres nesten aldri og skal ikke lage grafer.
  async _applyInfo(state) {
    // Samme fem sjekker som Nest-appen viser under «Last checked», så de to
    // kan sammenlignes direkte når noe ser rart ut.
    // Tre utfall, ikke to. En sjekk Nest ikke har sagt noe om skal stå som
    // ukjent, ikke som bestått og ikke som feilet.
    const mark = (ok) => {
      if (ok === true) return `✓ ${this.homey.__('settings.ok')}`;
      if (ok === false) return `✗ ${this.homey.__('settings.failed')}`;
      return '—';
    };
    const checks = state.checks || {};

    // Lokal tid, ikke ISO. Denne leses av et menneske som vil vite om det var
    // nylig, ikke av en maskin.
    const when = (iso) => (iso
      ? new Date(iso).toLocaleString(this.homey.i18n.getLanguage() === 'no' ? 'nb-NO' : 'en-GB', {
        dateStyle: 'short', timeStyle: 'short', timeZone: this.homey.clock.getTimezone(),
      })
      : '—');

    const wanted = {
      serial: state.id || '—',
      model: state.model || '—',
      power: this.homey.__(state.wired ? 'settings.wired' : 'settings.battery'),
      software: state.softwareVersion || '—',
      replaceBy: state.replaceBy ? state.replaceBy.slice(0, 10) : '—',
      lastTest: when(state.lastManualTest),
      lastSelfTest: when(state.lastAudioSelfTest),
      reportedAt: when(state.reportedAt),
      checkSensors: mark(checks.sensors),
      checkAlarm: mark(checks.alarm),
      checkVoice: mark(checks.voice),
      checkBattery: mark(checks.battery),
      checkWifi: mark(checks.wifi),
    };

    // Google Home vet ikke serienummer, modell, testene eller når Nest sist
    // skrev noe. Der oppdateres bare det den faktisk oppgir, så resten av
    // opplysningene fra home.nest.com blir stående i stedet for å bli «—».
    const fromFoyer = ['software', 'replaceBy', 'checkBattery', 'power'];
    const changed = Object.entries(wanted)
      .filter(([key]) => state.source !== 'foyer' || fromFoyer.includes(key))
      .filter(([key, value]) => this.getSetting(key) !== value);

    if (changed.length === 0) return;
    await this.setSettings(Object.fromEntries(changed))
      .catch((error) => this.error('Could not update device info', error));
  }
}

module.exports = ProtectDevice;
