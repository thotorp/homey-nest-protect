'use strict';

(() => {
  const { hasSessionCookie, hasWebCookies, cookieNames } = self.NestSetup;
  const $ = (id) => document.getElementById(id);
  const api = globalThis.browser || globalThis.chrome;
  const isFirefox = navigator.userAgent.includes('Firefox/');
  const HOSTS = {
    origins: [
      'https://accounts.google.com/*',
      'https://home.nest.com/*',
      'https://home.google.com/*',
      'https://googlehomefoyer-pa.clients6.google.com/*',
    ],
  };
  const KEYS = ['issueToken', 'cookie', 'capturedAt', 'apiKey', 'googleCookie', 'googleCapturedAt'];

  // Firefox lar brukeren trekke tilbake nettstedstilgang etter installasjon.
  // Uten den ser utvidelsen aldri forespørselen, og popupen ville stått og
  // ventet for alltid uten å si hvorfor.
  async function hasHostAccess() {
    try {
      return await api.permissions.contains(HOSTS);
    } catch (error) {
      return true;
    }
  }

  // En forespørsel uten økt-cookie betyr som regel at siden gjenbrukte sin egen
  // innlogging i stedet for å spørre Google. Å tømme nettstedsdata tvinger en ny
  // innlogging. Rådet var tidligere å slå av sporingsbeskyttelsen, men en bruker
  // fikk en innloggingsløkke av det, og begge våre egne fangster virket med den på.
  const FIREFOX_ETP_HINT = ' In Firefox, click the shield in the address bar on home.nest.com, '
    + 'choose Clear cookies and site data, reload and sign in again. Keep Enhanced Tracking Protection on.';

  // Google roterer delene av cookien i løpet av minutter. En fangst som har
  // ligget en stund kan allerede være foreldet, så alderen vises og brukeren
  // bes laste siden på nytt når den blir gammel.
  const STALE_MS = 5 * 60 * 1000;

  function problem(text) {
    $('problem').textContent = text;
    $('problem').hidden = !text;
  }

  function show(ready) {
    $('waiting').hidden = ready;
    $('ready').hidden = !ready;
  }

  async function captured() {
    return api.storage.session.get(KEYS);
  }

  // To fangster kan finnes side om side. Fra home.nest.com kommer issueToken og
  // en cookie som virker for begge veiene inn; fra home.google.com kommer
  // API-nøkkelen og en cookie som bare virker sammen med den. Finnes begge,
  // brukes cookien fra home.nest.com, så appen kan bruke begge veiene.
  function choose(values) {
    const nest = Boolean(values.issueToken) && hasSessionCookie(values.cookie);
    const google = Boolean(values.apiKey) && hasWebCookies(values.googleCookie);
    return {
      nest,
      google,
      issueToken: nest ? values.issueToken : '',
      cookie: nest ? values.cookie : (google ? values.googleCookie : ''),
      apiKey: values.apiKey || '',
      capturedAt: nest ? values.capturedAt : values.googleCapturedAt,
    };
  }

  // Kopier-knappene gjorde tidligere ingenting når verdien manglet eller
  // utklippstavla nektet: feilen havnet i en uhåndtert promise og brukeren så
  // ingenting. Nå sier knappen alltid hva som skjedde.
  async function copy(text, what, missing) {
    if (!text) {
      $('status').textContent = missing;
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      $('status').textContent = `${what} copied.`;
    } catch (error) {
      $('status').textContent = `Could not copy the ${what.toLowerCase()}: ${error.message}`;
    }
  }

  async function render() {
    const values = await captured();
    const { issueToken, cookie } = values;
    const chosen = choose(values);
    problem('');

    const access = await hasHostAccess();
    $('grant').hidden = access;
    if (!access) {
      show(false);
      problem('The extension is not allowed to see google.com, home.nest.com and home.google.com yet.');
      return;
    }

    if (!issueToken && !chosen.google) {
      show(false);
      return;
    }

    // Tokenet ble fanget, så siden har lastet. Mangler økt-cookien likevel, er
    // det ikke utlogging utvidelsen kan se — derfor listes navnene, aldri
    // verdiene, så feilen forklarer seg selv. Har vi en brukbar fangst fra
    // home.google.com, er den nok, og da er det ingen grunn til å stoppe her.
    if (!chosen.nest && !chosen.google) {
      show(false);
      const names = cookieNames(cookie);
      const hint = isFirefox ? FIREFOX_ETP_HINT : '';
      problem(names.length
        ? `The request had no Google session cookie. Cookies sent: ${names.join(', ')}.${hint}`
        : `The request carried no cookies at all. Sign in to Google on home.nest.com and reload the page.${hint}`);
      return;
    }

    show(true);
    $('tokenRow').hidden = !chosen.nest;
    $('keyRow').hidden = !chosen.apiKey;
    $('keyNote').hidden = !chosen.apiKey;
    const { capturedAt } = chosen;
    const minutes = Math.round((Date.now() - (capturedAt || 0)) / 60000);
    $('age').textContent = Date.now() - capturedAt > STALE_MS
      ? `Captured ${minutes} min ago. Reload the page for fresh values.`
      : `Captured ${minutes < 1 ? 'just now' : `${minutes} min ago`}.`;
  }

  $('open').addEventListener('click', () => api.tabs.create({ url: 'https://home.nest.com/' }));
  const openGoogle = () => api.tabs.create({ url: 'https://home.google.com/' });
  $('openGoogle').addEventListener('click', openGoogle);

  // Må kalles direkte fra klikket; Firefox godtar bare tillatelsesforespørsler
  // som følger av en brukerhandling.
  $('grant').addEventListener('click', async () => {
    await api.permissions.request(HOSTS);
    render();
  });

  $('copyToken').addEventListener('click', async () => {
    const { issueToken } = choose(await captured());
    await copy(issueToken, 'Issue token',
      'No issue token yet. Only home.nest.com makes one; from home.google.com the cookie is enough.');
  });

  $('copyCookie').addEventListener('click', async () => {
    const { cookie } = choose(await captured());
    await copy(cookie, 'Cookie', 'No usable cookie yet. Reload the page and open this window again.');
  });

  $('copyKey').addEventListener('click', async () => {
    const { apiKey } = choose(await captured());
    await copy(apiKey, 'Google Home API key', 'No API key yet. Open home.google.com and wait for your home.');
  });

  $('clear').addEventListener('click', async () => {
    await api.storage.session.remove(KEYS);
    await navigator.clipboard.writeText('');
    $('status').textContent = '';
    render();
  });

  // Oppdager en ny fangst når Nest-siden lastes på nytt mens vinduet står åpent.
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (changes.issueToken || changes.cookie || changes.apiKey || changes.googleCookie)) render();
  });

  render().catch((error) => problem(`Something went wrong: ${error.message}`));
})();
