'use strict';

const Homey = require('homey');
const EventEmitter = require('events');

const { NestClient, subscribeObjects, mergeBuckets } = require('./lib/nest-client');
const { NestAuthError } = require('./lib/nest-auth');
const { parseTopaz, alarms, combinedAlarms } = require('./lib/topaz');
const { buildWhereMap, deviceLabel, whereIdOf } = require('./lib/where');
const { FoyerClient, FoyerError } = require('./lib/foyer');
const { isProtect, deviceKey, foyerState } = require('./lib/foyer-protect');
const { isSensorBucket, parseKryptonite, ageMinutes } = require('./lib/kryptonite');
const { hasWebCookies, DEFAULT_API_KEY } = require('./lib/google-web');
const {
  SETTING_ISSUE_TOKEN, SETTING_COOKIE, SETTING_API_KEY, readSettings, validate, backoffMs,
} = require('./lib/protect-config');

// Navnene og romstrukturen endres sjelden, men de endres. En hel ny henting i
// timen koster lite og fanger opp varslere som er lagt til eller flyttet.
const RELAUNCH_INTERVAL_MS = 60 * 60 * 1000;

// Hvor lenge forbindelsen må være nede før det er verdt å vekke noen. Et
// kritisk varsel skal bety «gjør noe nå», og et nettverkshikk på fem sekunder
// gjør ikke det — kommer de for ofte, slutter man å reagere på dem, og da
// virker de ikke den dagen det gjelder. Appen fornyer innloggingen omtrent
// hvert 50. minutt, så et brudd som overlever en time har overlevd appens eget
// forsøk på å reparere seg selv.
const OFFLINE_ALERT_MS = 60 * 60 * 1000;

// Hvor lenge vi venter før vi prøver på nytt etter at Google har avvist
// innloggingen. Lenge, fordi en trukket cookie ikke fikser seg selv og det
// ikke er noe poeng i å mase. Men ikke aldri: en 401 kan også komme av at
// Google strammer inn et øyeblikk, og en app som gir opp for godt på grunn av
// det er ubrukelig som røykvarsler.
const REAUTH_RETRY_MS = 30 * 60 * 1000;

// Innstillingssiden og reparasjonen lagrer issue token og cookie som to
// separate innstillinger. Startet appen innloggingen på den første, logget den
// inn med ny adresse og gammel cookie, fikk USER_LOGGED_OUT og la seg til å
// vente en halvtime. Sett i en diagnoserapport: en riktig reparasjon som så
// utlogget ut til brukeren trykket oppdater. Kort nok til at ingen merker det,
// langt nok til at begge verdiene rekker å lande.
const SETTINGS_SETTLE_MS = 1500;

// Hvor lenge et nettverksbrudd får vare før enhetene merkes utilgjengelige.
// Et brudd mot Nest varer som regel noen minutter og løser seg selv, og en
// bruker som så alle varslerne blinke utilgjengelig meldte det som at appen
// «kobler fra etter 15 minutter». Innloggingsfeil venter ikke: de krever at
// brukeren gjør noe, og da skal det synes med en gang.
const UNAVAILABLE_GRACE_MS = 5 * 60 * 1000;

// Hvor mange feil på rad før vi mistenker at det ikke er nettverket, men
// adressen vi ringer. Nest flytter transport-verten mellom czfeNN-maskiner
// uten forvarsel, og en subscribe mot en vert som er tatt ut av drift feiler
// like trofast hver gang. Uten dette prøver appen mot den samme døde adressen
// helt til den timeplanlagte app_launch kommer og gir oss en ny — opptil en
// time senere.
const RELAUNCH_AFTER_FAILURES = 3;

// Korteste tid mellom to subscribe-runder. Normalt henger forespørselen åpen i
// minutter, men den kan også returnere med en gang — ved tidsavbrudd, avbrudd,
// utløpt økt eller et tomt svar. Uten en bunn her ville løkka i den situasjonen
// spinne så fort maskinen orker og hamre Nest.
const MIN_SUBSCRIBE_GAP_MS = 2000;

// Hvor lenge vi venter når kontoen svarer riktig, men ikke har noen Protect.
// Uten dette ville løkka kalt app_launch om og om igjen uten pause, fordi
// «ingen bøtter» ser ut som «ikke hentet ennå».
const EMPTY_ACCOUNT_RETRY_MS = 5 * 60 * 1000;

// Hvor lenge vi selv lar en subscribe stå før vi bryter den. Nest lukker
// vanligvis først, men uten en egen frist kan en forbindelse som verken svarer
// eller lukkes bli hengende til undici gir opp — og da som en uventet feil i
// stedet for en normal runde.
const SUBSCRIBE_DEADLINE_MS = 4 * 60 * 1000;

// Hvor mange ganger på rad Nest får be om ny innlogging før vi regner det som
// en feil og går i backoff. Én er normalt når et JWT utløper midt i en åpen
// forbindelse; flere på rad betyr at noe ikke fester seg.
const MAX_CONSECUTIVE_REAUTHS = 3;

// ---- Google Home (Foyer) ----
//
// Google stenger home.nest.com 25.01.2027. Appen henter fortsatt alt derfra så
// lenge det svarer, fordi long-pollen der gir alarmer på sekundet og mer data.
// Slutter det å svare, går appen over til Google Homes egen backend med det
// samme Google-tokenet, og prøver home.nest.com igjen en gang i timen.
//
// Har brukeren lagt inn API-nøkkelen fra home.google.com, har Google Home en
// vei til: samme cookie, signert slik nettsiden gjør det. Den tas i bruk når
// issueToken avvises, og er eneste vei for den som setter opp uten
// issueToken (det må alle etter stengingen).

// Hvor ofte alarmtilstanden hentes fra Google Home. Foyer har ingen long-poll,
// så dette er forsinkelsen på et varsel i Homey. Varslerne selv uler uansett
// med en gang og varsler hverandre.
const FOYER_POLL_MS = 15 * 1000;

// Enhetslista endres sjelden og koster mer å hente enn tilstanden.
const FOYER_DEVICES_INTERVAL_MS = 60 * 60 * 1000;

// Hvor mange feil mot home.nest.com på rad før vi prøver Google Home. Lavt nok
// til at byttet skjer innen et par minutter, høyt nok til at et kort
// nettverkshikk ikke flytter appen over.
const FOYER_AFTER_FAILURES = 3;

// Hvor ofte vi prøver home.nest.com igjen fra Google Home-modus.
const NEST_RETRY_MS = 60 * 60 * 1000;

// Innstillingen som tvinger Google Home-modus, til testing før stengingen.
// 'auto' (standard) eller 'googlehome'. Ingen knapp i innstillingene ennå.
const SETTING_CONNECTION_MODE = 'connectionMode';

// Koblingen fra enhetsnøkkel (18B430…) til serienummeret Homey-enhetene har
// som id. Lagres mens home.nest.com svarer, siden Foyer ikke oppgir
// serienummeret, og uten den ville varslerne blitt nye enheter i Homey og
// tatt flowene og historikken med seg.
const SETTING_DEVICE_KEYS = 'deviceKeys';

class NestProtectApp extends Homey.App {
  async onInit() {
    // Én forbindelse for hele appen. Sju enheter som hver holdt sin egen
    // subscribe åpen ville vært sju ganger belastningen for samme svar.
    this.protect = new EventEmitter();
    this.protect.setMaxListeners(0);

    this._client = null;
    this._buckets = [];
    // Structure-bøtta (Home/Away) og den utledede away-tilstanden. null =
    // ennå ukjent, så flisen ikke skrives på et gjett.
    this._structure = null;
    this._away = null;
    this._whereMap = new Map();
    this._states = new Map();
    // Temperatursensorene holdes helt adskilt fra varslerne. Alarmlogikken skal
    // aldri se dem, og en sensor uten røykfelt skal ikke kunne leses som en
    // varsler med ukjent alarmtilstand.
    this._sensorBuckets = [];
    this._sensorStates = new Map();
    // Ukjent, ikke frakoblet. Startet vi med `false`, ville den aller første
    // mislykkede tilkoblingen ikke telle som en overgang — setConnected
    // returnerer tidlig på uendret verdi. Da ble enhetene aldri merket
    // utilgjengelige, timeren for frakoblet-varsel ble aldri startet, og
    // varslerne ble stående med sist lagrede verdier som om alt var i orden.
    // Nettopp den situasjonen oppstår når cookien er utløpt og Homey starter
    // på nytt.
    this._connected = null;
    this._lastError = null;
    this._lastUpdate = null;
    this._offlineTimer = null;
    this._offlineSince = null;
    this._offlineReported = false;
    this._stopped = false;
    this._launchedAt = 0;
    this._reauths = 0;
    // Samlet alarmtilstand for hele huset. Ukjent til første henting, av
    // samme grunn som _connected: uten det ville den aller første avlesningen
    // sett ut som en overgang, og «gikk ut av alarm» hadde fyrt ved hver
    // oppstart — midt i en pågående alarm ville det stanset flowen som
    // håndterte den.
    this._anyAlarms = null;

    // Hvor ofte og når Google sist roterte cookien. Bor her og ikke i klienten,
    // fordi klienten nullstilles etter en avvist innlogging — og det er nettopp
    // da tallene trengs.
    this._cookieRotations = 0;
    this._cookieRotatedAt = null;

    // Hvilken vei dataene kommer: 'nest' (home.nest.com) eller 'foyer'
    // (Google Home). Starter alltid på home.nest.com, se FOYER_AFTER_FAILURES.
    this._mode = 'nest';
    this._foyer = null;
    this._foyerDevices = [];
    this._foyerDevicesAt = 0;
    this._nestRetryAt = 0;

    this.registerFlowCards();

    // Nye verdier krever ny innlogging. Vi river ned og bygger opp igjen i
    // stedet for å forsøke å reparere en økt som tilhører en annen konto.
    this.homey.settings.on('set', (key) => {
      if (key === SETTING_CONNECTION_MODE || key === SETTING_API_KEY) {
        this.scheduleRestart();
        return;
      }
      if (key !== SETTING_ISSUE_TOKEN && key !== SETTING_COOKIE) return;
      // Vår egen roterte cookie er ikke en endring brukeren gjorde, og skal
      // ikke rive ned en fungerende økt.
      if (key === SETTING_COOKIE
        && this.homey.settings.get(SETTING_COOKIE) === this._writtenCookie) return;
      this.scheduleRestart();
    });

    this.start();
    this.log(`Nest Protect v${this.manifest.version} started`);
  }

  async onUninit() {
    this._stopped = true;
    if (this._abort) this._abort.abort();
    if (this._offlineTimer) this.homey.clearTimeout(this._offlineTimer);
    if (this._sleepTimer) this.homey.clearTimeout(this._sleepTimer);
    if (this._restartTimer) this.homey.clearTimeout(this._restartTimer);
    if (this._unavailableTimer) this.homey.clearTimeout(this._unavailableTimer);
    this.wake();
  }

  // Venter til begge verdiene er lagret før appen logger inn på nytt; se
  // SETTINGS_SETTLE_MS. Hver ny lagring skyver starten litt fram.
  scheduleRestart() {
    if (this._restartTimer) this.homey.clearTimeout(this._restartTimer);
    this._restartTimer = this.homey.setTimeout(() => {
      this._restartTimer = null;
      this.restart();
    }, SETTINGS_SETTLE_MS);
  }

  // ---- tilkobling ----

  client() {
    if (this._client) return this._client;

    const { issueToken, cookie, apiKey } = readSettings(this.homey.settings);
    const problems = validate({ issueToken, cookie, apiKey });
    if (problems.length > 0) {
      const error = new Error(this.homey.__(`error.${problems[0]}`));
      // Manglende verdier løser seg ikke av seg selv; enhetene skal vise det
      // med en gang i stedet for å vente ut nettverksfristen.
      error.needsUser = true;
      throw error;
    }

    this._client = new NestClient({
      issueToken,
      cookie,
      log: (...args) => this.log('[nest]', ...args),
      // Google roterer cookien ved hver innlogging. Uten at den skrives
      // tilbake, overlever ikke innloggingen en omstart av appen.
      onCredentials: async ({ cookie: rotated, rotated: names = [] }) => {
        // Verdien huskes slik at lytteren kan kjenne igjen vår egen skriving.
        // Et flagg rundt await-en holdt ikke: hendelsen kommer når den kommer,
        // og hadde flagget rukket å bli falskt igjen, ville appen startet på
        // nytt hver gang Google roterte cookien — altså ved hver innlogging.
        this._writtenCookie = rotated;
        await this.homey.settings.set(SETTING_COOKIE, rotated);
        this._cookieRotations += 1;
        this._cookieRotatedAt = new Date().toISOString();
        // Bare navnene. Verdiene er Google-økten og hører ikke hjemme i en logg.
        this.log(`Cookie rotated by Google and saved (${names.join(', ') || 'unknown'})`);
      },
    });

    return this._client;
  }

  // Tvungen ny innhenting. Uten denne må man vente på at Nest sender noe av
  // seg selv, og det kan ta timer når alt er i orden — som er nettopp når man
  // vil forsikre seg om at kjeden virker.
  async refreshNow() {
    this._launchedAt = 0;
    // Bryter en subscribe som ellers kunne stått i minutter til, og vekker
    // løkka hvis den sover i et gjenforsøksintervall.
    if (this._abort) this._abort.abort();
    this.wake();
    this.log('Forced refresh requested');
  }

  restart() {
    this.log('Settings changed, reconnecting');
    this._client = null;
    this._buckets = [];
    this._structure = null;
    this._away = null;
    this._sensorBuckets = [];
    this._sensorStates = new Map();
    this._launchedAt = 0;
    this._reauths = 0;
    this._mode = 'nest';
    this._foyer = null;
    this._foyerDevices = [];
    this._foyerDevicesAt = 0;
    this._nestRetryAt = 0;

    // Nye innstillinger kan peke på en annen Nest-konto. Da hører hverken
    // enhetene eller romnavnene hjemme lenger, og de må ut før den nye
    // hentingen kommer — ellers ville en varsler fra forrige konto stått
    // igjen som tilgjengelig med sine gamle verdier.
    this._states = new Map();
    this._whereMap = new Map();
    this._lastUpdate = null;
    // Ny konto, ny grunnlinje. Å ta med seg forrige kontos alarmtilstand hit
    // ville laget en overgang som aldri skjedde.
    this._anyAlarms = null;
    this.protect.emit('states', this._states);
    if (this._abort) this._abort.abort();
    // Nye verdier skal virke med en gang, ikke etter at et halvtimes
    // gjenforsøksintervall har gått ut.
    this.wake();
  }

  start() {
    if (this._loop) return;
    this._loop = this._run().catch((error) => this.error('Main loop stopped unexpectedly', error));
  }

  // Hovedløkka. Henter alt én gang, og henger deretter på subscribe som svarer
  // i det øyeblikket noe endrer seg. Alt annet i appen er lyttere på denne.
  async _run() {
    let attempt = 0;

    while (!this._stopped) {
      try {
        const client = this.client();

        if (this._usingFoyer()) {
          // En gang i timen ser vi om home.nest.com er tilbake. Den gir
          // alarmer på sekundet, så den er å foretrekke når den svarer.
          if (this._nestPossible() && Date.now() >= this._nestRetryAt) {
            this._nestRetryAt = Date.now() + NEST_RETRY_MS;
            try {
              await this._launch(client);
              this._mode = 'nest';
              this.log('home.nest.com answers again, switching back from Google Home');
              attempt = 0;
              this.setConnected(true);
              continue;
            } catch (error) {
              this.log(`home.nest.com still unavailable (${error.message}), staying on Google Home`);
            }
          }
          await this._pollFoyer(client);
          attempt = 0;
          this.setConnected(true);
          await this._sleep(FOYER_POLL_MS);
          continue;
        }

        const stale = Date.now() - this._launchedAt > RELAUNCH_INTERVAL_MS;
        if (this._buckets.length === 0 || stale) {
          await this._launch(client);
          // En konto uten Protect er ikke en feil, men den må ikke bli en tett
          // løkke: uten bøtter treffer vi denne grenen igjen med en gang.
          if (this._buckets.length === 0) {
            this.setConnected(true);
            await this._sleep(EMPTY_ACCOUNT_RETRY_MS);
            continue;
          }
        } else {
          const started = Date.now();
          await this._listen(client);
          const elapsed = Date.now() - started;
          if (elapsed < MIN_SUBSCRIBE_GAP_MS) await this._sleep(MIN_SUBSCRIBE_GAP_MS - elapsed);
        }

        attempt = 0;
        this.setConnected(true);
      } catch (error) {
        attempt += 1;
        this.setConnected(false, error);

        // Avviser Google issueToken for godt, men cookie-veien til Google Home
        // er satt opp, prøver vi den før vi legger oss til å vente. Det er
        // slik appen overlever at issueToken-adressen dør med home.nest.com.
        if (this._mode === 'nest' && this._client && this._webRoute()
          && error instanceof NestAuthError && error.retryable === false) {
          try {
            await this._pollFoyer(this._client);
            this._mode = 'foyer';
            this._nestRetryAt = Date.now() + NEST_RETRY_MS;
            this.log(`The issue token was refused (${error.message}); switched to Google Home via the cookie`);
            attempt = 0;
            this.setConnected(true);
            await this._sleep(FOYER_POLL_MS);
            continue;
          } catch (foyerError) {
            this.error(`Google Home is not reachable either (${foyerError.message})`);
          }
        }

        // En trukket eller utløpt cookie løser seg sjelden ved å prøve igjen
        // med en gang, så vi venter lenge. Men vi gir aldri helt opp: en app
        // som stopper for godt fordi Google svarte 401 én gang, er en app som
        // stille slutter å varsle om brann. Klienten nullstilles så
        // innstillingene leses på nytt — kanskje har de blitt fikset i mellomtiden.
        if (error instanceof NestAuthError && error.retryable === false) {
          this.error(
            `Google rejected the sign-in (${error.message}). `
            + `Retrying in ${REAUTH_RETRY_MS / 60000} min.`,
          );
          this._client = null;
          attempt = 0;
          await this._sleep(REAUTH_RETRY_MS);
          continue;
        }

        // Svarer ikke home.nest.com etter noen forsøk, men Google gir oss
        // fortsatt et token, prøver vi Google Home. Det er slik appen
        // overlever stengingen 25.01.2027 uten at noen må gjøre noe.
        if (this._mode === 'nest' && attempt >= FOYER_AFTER_FAILURES && this._client) {
          try {
            await this._pollFoyer(this._client);
            this._mode = 'foyer';
            this._nestRetryAt = Date.now() + NEST_RETRY_MS;
            this.log(`home.nest.com failed ${attempt} times in a row (${error.message}); switched to Google Home`);
            attempt = 0;
            this.setConnected(true);
            await this._sleep(FOYER_POLL_MS);
            continue;
          } catch (foyerError) {
            this.error(`Google Home is not reachable either (${foyerError.message})`);
          }
        }

        // Feiler Google Home med avvist innlogging, hentes tokenet på nytt
        // neste runde i stedet for å bruke det samme avviste igjen.
        if (error instanceof FoyerError && error.auth && this._client) this._client.invalidate();

        // Etter noen feil på rad slutter vi å stole på transport-verten og
        // henter alt på nytt. app_launch gir en fersk adresse, og det er den
        // eneste veien ut når den gamle er tatt ut av drift.
        if (attempt >= RELAUNCH_AFTER_FAILURES && this._launchedAt !== 0) {
          this.error(`${attempt} failures in a row, fetching a new transport host on the next attempt`);
          this._launchedAt = 0;
          // Klienten finnes ikke hvis feilen kom av manglende innstillinger.
          if (this._client) this._client.invalidate();
        }

        const wait = backoffMs(attempt);
        this.error(`Attempt ${attempt} failed (${error.message}), retrying in ${wait / 1000}s`);
        await this._sleep(wait);
      }
    }
  }

  // ---- Google Home (Foyer) ----

  _foyerForced() {
    return this.homey.settings.get(SETTING_CONNECTION_MODE) === 'googlehome';
  }

  // Uten issueToken finnes ingen vei til home.nest.com; da er Google Home alt.
  _webOnly() {
    return !readSettings(this.homey.settings).issueToken;
  }

  // Om det er noe poeng i å prøve home.nest.com igjen.
  _nestPossible() {
    return !this._foyerForced() && !this._webOnly();
  }

  _usingFoyer() {
    return this._foyerForced() || this._webOnly() || this._mode === 'foyer';
  }

  // Cookie-veien krever API-nøkkelen og en cookie som kan signere kallene.
  _webRoute() {
    const { cookie, apiKey } = readSettings(this.homey.settings);
    return Boolean(apiKey) && hasWebCookies(cookie);
  }

  _foyerClient(client) {
    if (!this._foyer || this._foyer.nestClient !== client) {
      const { issueToken, apiKey } = readSettings(this.homey.settings);
      this._foyer = new FoyerClient({
        getAccessToken: issueToken ? () => client.googleAccessToken() : null,
        // Cookien leses fra klienten for hvert kall, så rotasjoner fra
        // issueToken-veien og fra Google Home havner i samme krukke.
        web: this._webRoute() ? {
          apiKey,
          getCookie: () => client.cookie,
          onSetCookies: (setCookies) => client.absorbSetCookies(setCookies),
        } : null,
        log: (...args) => this.log('[googlehome]', ...args),
      });
      this._foyer.nestClient = client;
    }
    return this._foyer;
  }

  // Én runde mot Google Home: enhetslista når den er gammel, tilstanden hver
  // gang. Kaster ved feil, som _launch og _listen, så løkka håndterer det likt.
  async _pollFoyer(client) {
    const foyer = this._foyerClient(client);

    if (this._foyerDevices.length === 0 || Date.now() - this._foyerDevicesAt > FOYER_DEVICES_INTERVAL_MS) {
      const devices = (await foyer.devices()).filter(isProtect);
      this._foyerDevices = devices;
      this._foyerDevicesAt = Date.now();
      // Home/Away finnes ikke i Foyer ennå. Ukjent er ærligere enn å la
      // forrige kjente verdi stå som om den var fersk.
      this._away = null;
      this.log(`Google Home: ${devices.length} alarm(s) via ${foyer.via}`);
    }

    if (this._foyerDevices.length === 0) {
      this.publishFoyer(new Map());
      return;
    }

    const traits = await foyer.traits(this._foyerDevices.map((device) => device.uuid));
    this.publishFoyer(traits);
  }

  publishFoyer(traits) {
    const serials = new Map(Object.entries(this.homey.settings.get(SETTING_DEVICE_KEYS) || {}));
    const states = new Map();

    for (const device of this._foyerDevices) {
      // Mangler tilstanden for en enhet i dette svaret, hopper vi over den
      // heller enn å melde den borte: et hull i ett svar er ikke en fjernet
      // varsler.
      if (!traits.has(device.uuid)) {
        const objectKey = `topaz.${deviceKey(device)}`;
        const known = [...this._states.values()].find(({ state }) => state.objectKey === objectKey);
        if (known) states.set(known.state.id, known);
        continue;
      }
      const state = foyerState(device, traits.get(device.uuid), serials);
      if (!state.id) continue;
      states.set(state.id, { state, label: state.name || state.room || state.id });
    }

    this._states = states;
    this._lastUpdate = new Date().toISOString();
    this._applyAnyAlarms();
    this.protect.emit('states', this._states);
  }

  // Husker hvilket serienummer hver enhetsnøkkel hører til, mens home.nest.com
  // fortsatt gir oss begge. Skriver bare når noe faktisk er nytt.
  _rememberDeviceKeys() {
    const known = this.homey.settings.get(SETTING_DEVICE_KEYS) || {};
    const next = { ...known };
    for (const { state } of this._states.values()) {
      const key = String(state.objectKey || '').replace(/^topaz\./, '');
      if (key && state.id && next[key] !== state.id) next[key] = state.id;
    }
    if (Object.keys(next).length === Object.keys(known).length
      && Object.entries(next).every(([key, value]) => known[key] === value)) return;
    this.homey.settings.set(SETTING_DEVICE_KEYS, next);
  }

  async _launch(client) {
    const all = await client.appLaunch();
    this._whereMap = buildWhereMap(all);
    this._buckets = all.filter((b) => String(b.object_key || '').startsWith('topaz.'));
    // Structure-bøtta holdes for seg: den bærer Home/Away, og må være med i
    // revisjonslista slik at en Home/Away-endring også vekker subscriben.
    this._structure = all.find((b) => String(b.object_key || '').startsWith('structure.')) || null;
    this._captureStructure(all);
    this._sensorBuckets = all.filter(isSensorBucket);
    this._launchedAt = Date.now();
    this.log(`Fetched ${this._buckets.length} alarm(s)`);
    if (this._sensorBuckets.length > 0) {
      this.log(`Fetched ${this._sensorBuckets.length} temperature sensor(s)`);
      // Bare feltnavnene, ikke verdiene. Ingen av oss har en slik sensor, så
      // dette er det første ekte innsynet i hva bøtta inneholder.
      for (const bucket of this._sensorBuckets) {
        this.log(`[sensor] ${bucket.object_key} fields: ${Object.keys(bucket.value || {}).sort().join(', ')}`);
      }
    }
    this.publish();
    this.publishSensors();
  }

  // Plukker structure-bøtta ut av en samling bøtter og oppdaterer Home/Away.
  // Feltet `away` er boligens tilstand: true = borte, false = hjemme. Nest
  // avgjør den fra telefonplassering og de nettdrevne varslernes bevegelse.
  // Returnerer true hvis away endret seg, slik at løkka vet at enhetene må
  // oppdateres selv om ingen topaz-bøtte kom med.
  _captureStructure(buckets) {
    const structure = (buckets || []).find(
      (b) => String(b.object_key || '').startsWith('structure.'),
    );
    if (!structure || !structure.value) return false;
    const away = structure.value.away === true;
    if (this._away === away) return false;
    this._away = away;
    this.log(`Home/Away: ${away ? 'Away' : 'Home'}`);
    return true;
  }

  // Hjemme/Borte for hele boligen, utledet av structure.away. null til vi har
  // hørt fra Nest første gang — en flis skal ikke skrives på et gjett.
  isHome() {
    return this._away === null ? null : !this._away;
  }

  async _listen(client) {
    // Egen abort-kontroller slik at endrede innstillinger kan bryte en
    // subscribe som ellers ville hengt i minutter til. Fristen legges på vår
    // egen kontroller, ikke som et konkurrerende signal: klienten bruker det
    // vi sender inn i stedet for sitt eget, så uten dette hadde ingen frist
    // vært i kraft i det hele tatt.
    this._abort = new AbortController();
    const deadline = this.homey.setTimeout(() => this._abort.abort(), SUBSCRIBE_DEADLINE_MS);

    let result;
    try {
      // Structure-bøtta er med i revisjonslista slik at en Home/Away-endring
      // også vekker subscriben — ellers ville Nest aldri fortalt oss at huset
      // ble borte.
      // Sensorbøttene er med av samme grunn: uten dem ville en ny temperatur
      // aldri vekket subscriben.
      const watched = [
        ...this._buckets,
        ...(this._structure ? [this._structure] : []),
        ...this._sensorBuckets,
      ];
      result = await client.subscribe(subscribeObjects(watched), {
        signal: this._abort.signal,
      });
    } finally {
      this.homey.clearTimeout(deadline);
    }

    if (result.timedOut || result.aborted) return;

    if (result.reauthenticated) {
      this._reauths += 1;
      // Én ny innlogging er normalt: JWT-et varer en time, og en subscribe kan
      // stå åpen når den utløper. Flere på rad betyr at innloggingen ikke
      // fester seg, og da må det behandles som en feil — ellers blir det en
      // løkke av innlogginger med bare sekunder mellom.
      if (this._reauths >= MAX_CONSECUTIVE_REAUTHS) {
        throw new Error(`Nest keeps rejecting the session (${this._reauths} times in a row)`);
      }
      this.log('Session expired while listening, signing in again');
      return;
    }

    this._reauths = 0;
    if (result.buckets.length === 0) return;

    // Skill alarmendringer (topaz) fra Home/Away-endringer (structure). En
    // Home/Away-endring alene skal også oppdatere enhetene, siden flisen
    // leses derfra.
    const topazChanges = result.buckets.filter((b) => String(b.object_key || '').startsWith('topaz.'));
    const structureChanges = result.buckets.filter((b) => String(b.object_key || '').startsWith('structure.'));

    const sensorChanges = result.buckets.filter(isSensorBucket);

    let awayChanged = false;
    if (structureChanges.length) {
      this._structure = mergeBuckets(this._structure ? [this._structure] : [], structureChanges)[0];
      awayChanged = this._captureStructure(structureChanges);
    }

    // Sensorene publiseres for seg, uten å røre varslerne.
    if (sensorChanges.length) {
      this._sensorBuckets = mergeBuckets(this._sensorBuckets, sensorChanges);
      this.publishSensors();
    }

    if (topazChanges.length === 0) {
      // Ingen alarmendring, men ble huset borte/hjemme må flisene oppdateres.
      if (awayChanged) this.publish();
      else if (sensorChanges.length === 0) this.log(`${result.buckets.length} non-alarm change(s) received`);
      return;
    }

    this._buckets = mergeBuckets(this._buckets, topazChanges);
    this.log(`${topazChanges.length} change(s) received`);
    this.publish();
  }

  // Ventingen kan avbrytes. Uten det ville nye innstillinger eller et trykk på
  // «hent nå» blitt liggende ubrukt i opptil en halvtime, fordi løkka sov i
  // gjenforsøksintervallet etter en avvist innlogging.
  _sleep(ms) {
    // En vekking som kom mens løkka var opptatt, gjelder denne søvnen.
    if (this._wakePending) {
      this._wakePending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._wake = () => {
        this.homey.clearTimeout(this._sleepTimer);
        this._sleepTimer = null;
        this._wake = null;
        resolve();
      };
      this._sleepTimer = this.homey.setTimeout(() => {
        this._sleepTimer = null;
        this._wake = null;
        resolve();
      }, ms);
    });
  }

  // Vekker løkka hvis den sover, ellers huskes vekkingen til neste søvn.
  // Uten det gikk en vekking tapt hvis den kom midt i en innlogging, og løkka
  // la seg etterpå til å sove en halvtime selv om nye verdier lå klare.
  wake() {
    if (this._wake) this._wake();
    else this._wakePending = true;
  }

  // ---- tilstand ut til enhetene ----

  publish() {
    this._states = new Map();

    for (const bucket of this._buckets) {
      const state = parseTopaz(bucket);
      if (!state.id) continue;
      this._states.set(state.id, {
        state,
        label: deviceLabel(state, this._whereMap, whereIdOf(bucket)),
      });
    }

    this._lastUpdate = new Date().toISOString();
    this._rememberDeviceKeys();
    this._applyAnyAlarms();
    this.protect.emit('states', this._states);
  }

  // «En eller annen varsler» vurderes her, ikke per enhet. Sju enheter som
  // hver for seg skulle blitt enige om hvem som var sist ute ville krevd at de
  // snakket sammen; appen ser hele huset i én oversikt allerede.
  _applyAnyAlarms() {
    const entries = [...this._states.values()];
    const current = combinedAlarms(entries.map(({ state }) => state));

    // Første avlesning er et utgangspunkt, ikke en hendelse.
    if (this._anyAlarms === null) {
      this._anyAlarms = current;
      return;
    }

    for (const hazard of ['smoke', 'co', 'heat', 'any']) {
      const before = this._anyAlarms[hazard];
      const now = current[hazard];

      if (now === true && before === false) {
        // Navnet på en varsler som faktisk uler nå. Er de flere, er det
        // vilkårlig hvilken — kortet handler om huset, ikke om enheten.
        const source = entries.find(({ state }) => alarms(state)[hazard] === true);
        this._anyStarted
          .trigger({ device_name: (source && source.label) || '' }, { hazard })
          .catch((error) => this.error('Could not trigger the house-wide alarm card', error));
      } else if (now === false && before === true) {
        this._anyStopped
          .trigger({}, { hazard })
          .catch((error) => this.error('Could not trigger the house-wide all-clear card', error));
      }

      // Ukjent nå betyr at vi beholder det vi visste sist, slik at et hull i
      // dataene ikke i seg selv blir en overgang neste runde.
      if (now !== null) this._anyAlarms[hazard] = now;
    }
  }

  states() {
    return this._states;
  }

  // Samme mønster som publish(), men for temperatursensorene og på en egen
  // hendelse, så varslerne aldri får en sensor i fanget.
  publishSensors() {
    this._sensorStates = new Map();

    for (const bucket of this._sensorBuckets) {
      const state = parseKryptonite(bucket);
      if (!state.id) continue;
      const label = deviceLabel(state, this._whereMap, whereIdOf(bucket));
      this._sensorStates.set(state.id, { state, label });
      // Testversjon: alderen er det vi trenger for å sette grensen for når en
      // sensor regnes som død. Temperatur og batteri er ikke hemmelige.
      this.log(`[sensor] ${label}: ${state.temperature} °C, battery ${state.battery} %, `
        + `reported ${ageMinutes(state)} min ago`);
    }

    this.protect.emit('sensors', this._sensorStates);
  }

  sensors() {
    return this._sensorStates;
  }

  // true, false, eller null før første forsøk er gjort. Enhetene spør om denne
  // når de starter, siden de ellers går glipp av en tilkoblingsovergang som
  // skjedde før de rakk å lytte.
  isConnected() {
    return this._connected;
  }

  // Det enhetene har fått beskjed om, som henger etter isConnected() under et
  // kort nettverksbrudd. true, false, eller null før noe er meldt.
  devicesOnline() {
    return this._announced === undefined ? null : this._announced;
  }

  setConnected(connected, error = null) {
    this._lastError = connected ? null : (error && error.message) || 'unknown error';
    // Før den tidlige returen: et nettverksbrudd som går over i en
    // innloggingsfeil, er fortsatt «frakoblet», men skal nå vises med en gang.
    this._updateAvailability(connected, error);
    if (this._connected === connected) return;

    this._connected = connected;
    this.log(connected ? 'Connected to Nest' : `Connection lost: ${this._lastError}`);

    if (connected) this._connectionRestored();
    else this._connectionLost();
  }

  // Når enhetene skal merkes utilgjengelige; se UNAVAILABLE_GRACE_MS.
  _updateAvailability(connected, error) {
    const needsUser = Boolean(error && (error.needsUser
      || (error instanceof NestAuthError && error.retryable === false)));

    if (connected || needsUser) {
      if (this._unavailableTimer) {
        this.homey.clearTimeout(this._unavailableTimer);
        this._unavailableTimer = null;
      }
      this._announce(connected);
      return;
    }

    if (this._unavailableTimer || this._announced === false) return;
    this._unavailableTimer = this.homey.setTimeout(() => {
      this._unavailableTimer = null;
      if (this._connected === false) this._announce(false);
    }, UNAVAILABLE_GRACE_MS);
  }

  _announce(online) {
    if (this._announced === online) return;
    this._announced = online;
    this.protect.emit('connection', online);
  }

  _connectionLost() {
    if (this._offlineTimer) return;

    this._offlineSince = Date.now();
    this._offlineTimer = this.homey.setTimeout(() => {
      this._offlineTimer = null;
      // Kan ha kommet seg i mellomtiden uten at timeren ble ryddet.
      if (this._connected) return;

      this._offlineReported = true;
      this.log(`Still disconnected after ${Math.round(OFFLINE_ALERT_MS / 60000)} min, alerting`);
      this._connectionTrigger
        .trigger({}, { state: 'offline' })
        .catch((err) => this.error('Could not trigger the connection card', err));
    }, OFFLINE_ALERT_MS);
  }

  _connectionRestored() {
    if (this._offlineTimer) {
      this.homey.clearTimeout(this._offlineTimer);
      this._offlineTimer = null;
    }

    const downMs = this._offlineSince ? Date.now() - this._offlineSince : 0;
    this._offlineSince = null;

    // Bare hvis du faktisk ble varslet om bruddet. En gladmelding om et
    // problem man aldri hørte om er bare støy.
    if (!this._offlineReported) {
      if (downMs > 0) this.log(`Back after ${Math.round(downMs / 1000)}s, too short to alert`);
      return;
    }

    this._offlineReported = false;
    this._connectionTrigger
      .trigger({}, { state: 'online' })
      .catch((err) => this.error('Could not trigger the connection card', err));
  }

  // Alt innstillingssiden trenger, i ett kall.
  status() {
    const { issueToken, cookie, apiKey } = readSettings(this.homey.settings);
    const problems = validate({ issueToken, cookie, apiKey });

    return {
      configured: problems.length === 0,
      problems,
      connected: this._connected,
      lastError: this._lastError,
      lastUpdate: this._lastUpdate,
      // Siden varselet er forsinket, må siden kunne vise at noe er galt akkurat
      // nå selv om telefonen ennå ikke har fått beskjed.
      offlineSince: this._offlineSince ? new Date(this._offlineSince).toISOString() : null,
      offlineReported: this._offlineReported,
      // Synlig i innstillingene, så en bruker med USER_LOGGED_OUT kan se om
      // rotasjonen faktisk gikk sin gang fram til bruddet.
      cookieRotations: this._cookieRotations,
      cookieRotatedAt: this._cookieRotatedAt,
      // 'nest' eller 'googlehome', så en diagnoserapport viser hvilken vei
      // dataene kom etter stengingen av home.nest.com.
      backend: this._usingFoyer() ? 'googlehome' : 'nest',
      // Hvilken vei inn til Google Home ('token' eller 'cookie'), og om
      // cookie-veien i det hele tatt er satt opp. Aldri selve nøkkelen.
      googleHomeVia: this._usingFoyer() && this._foyer ? this._foyer.via : null,
      googleHomeCookieRoute: this._webRoute(),
      googleHomeKey: readSettings(this.homey.settings).apiKeyOverride ? 'custom' : 'builtin',
      devices: [...this._states.values()].map(({ state, label }) => ({
        id: state.id,
        label,
        model: state.model,
        wired: state.wired,
        voltage: state.batteryMillivolt ? state.batteryMillivolt / 1000 : null,
        replaceBy: state.replaceBy,
      })),
      sensors: [...this._sensorStates.values()].map(({ state, label }) => ({
        id: state.id,
        label,
        model: state.model,
        battery: state.battery,
        lastUpdatedAt: state.lastUpdatedAt,
      })),
    };
  }

  // Brukes av innstillingssiden før lagring, slik at brukeren får vite med en
  // gang om verdiene duger i stedet for å lure på hvorfor det er stille.
  //
  // Med issueToken prøves home.nest.com først. Svarer den ikke, eller finnes
  // det ikke noe issueToken, prøves Google Home via cookien. Etter stengingen
  // er det den siste som avgjør.
  async testCredentials({ issueToken, cookie, apiKey: typedKey = '' }) {
    // Tomt felt betyr den innebygde nøkkelen, som ellers i appen.
    const apiKey = typedKey || DEFAULT_API_KEY;
    const problems = validate({ issueToken, cookie, apiKey });
    if (problems.length > 0) throw new Error(this.homey.__(`error.${problems[0]}`));

    let nestError = null;
    if (issueToken) {
      try {
        const client = new NestClient({ issueToken, cookie });
        const buckets = await client.appLaunch();
        const protects = buckets.filter((b) => String(b.object_key || '').startsWith('topaz.'));
        return { deviceCount: protects.length, via: 'nest' };
      } catch (error) {
        nestError = error;
      }
    }

    if (!apiKey || !hasWebCookies(cookie)) throw nestError;

    // Rotasjoner fra testen lagres ikke: verdiene er ikke lagret ennå, og
    // lagringen etterpå skriver den innlimte cookien uansett.
    const foyer = new FoyerClient({ web: { apiKey, getCookie: () => cookie } });
    try {
      const devices = (await foyer.devices()).filter(isProtect);
      return { deviceCount: devices.length, via: 'googlehome' };
    } catch (foyerError) {
      // Avviser begge veiene innloggingen, er økten selv borte. Da er
      // beskjeden fra issueToken-steget den som sier hva brukeren skal gjøre
      // («lim inn ferske verdier»); Google Homes egen tekst gjør ikke det.
      if (nestError && foyerError.auth) throw nestError;
      throw foyerError;
    }
  }

  registerFlowCards() {
    this._connectionTrigger = this.homey.flow.getTriggerCard('connection_changed');
    this._connectionTrigger.registerRunListener(
      (args, state) => args.connection_state === state.state,
    );

    this.homey.flow
      .getConditionCard('is_connected')
      // Eksplisitt boolsk: tilstanden er ukjent til første forsøk er gjort, og
      // et flow-kort skal ikke få null tilbake.
      .registerRunListener(() => this._connected === true);

    this.homey.flow
      .getActionCard('refresh_now')
      .registerRunListener(() => this.refreshNow());

    // Tilstedeværelse-betingelsen. Enheten velges i kortet; vi leser bare den
    // valgte varslerens flis. Eksplisitt === true: er flisen ennå ukjent, skal
    // betingelsen svare «ikke til stede», ikke gi null tilbake.
    this.homey.flow
      .getConditionCard('is_present')
      .registerRunListener((args) => args.device.getCapabilityValue('presence') === true);

    // Temperatursensorene. Homey lager selv kort for «endret seg» og «blir
    // høyere/lavere enn», men ingen betingelse for temperatur, og «sluttet å
    // rapportere» er appens eget begrep. Ingen måling ennå regnes som ikke
    // over, av samme grunn som over: et kort skal ikke svare null.
    this.homey.flow
      .getConditionCard('sensor_temperature_above')
      .registerRunListener((args) => {
        const value = args.device.getCapabilityValue('measure_temperature');
        return typeof value === 'number' && value > Number(args.threshold);
      });

    this.homey.flow
      .getConditionCard('sensor_is_reporting')
      .registerRunListener((args) => args.device.isReporting());

    // Varselnivået har ingen capability å henge på, siden Homey ikke skiller
    // «nesten» fra «nå». Enheten utløser kortet selv når nivået endrer seg.
    // getDeviceTriggerCard, ikke getTriggerCard: kortet har et device-argument
    // i manifestet, og Homey velger kortklasse etter hvilken henter som
    // brukes — ikke etter manifestet. Som vanlig trigger blir signaturen
    // trigger(tokens, state), så enheten havnet i tokens, state ble tomt, og
    // farevalget forsvant. Kortet kunne dermed aldri fyre, stille.
    // Vanlige triggere, ikke device-triggere: kortene har ikke noe
    // device-argument, fordi hele poenget er at det er likegyldig hvilken
    // varsler det er.
    this._anyStarted = this.homey.flow.getTriggerCard('any_alarm_started');
    this._anyStarted.registerRunListener((args, state) => args.hazard === state.hazard);

    this._anyStopped = this.homey.flow.getTriggerCard('any_alarm_stopped');
    this._anyStopped.registerRunListener((args, state) => args.hazard === state.hazard);

    this._warningTrigger = this.homey.flow.getDeviceTriggerCard('hazard_warning');
    this._warningTrigger.registerRunListener(
      (args, state) => args.hazard === state.hazard,
    );
  }

  triggerWarning(device, hazard) {
    return this._warningTrigger
      .trigger(device, {}, { hazard })
      .catch((error) => this.error('Could not trigger the alarm card', error));
  }
}

module.exports = NestProtectApp;
