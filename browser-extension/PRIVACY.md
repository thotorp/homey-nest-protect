# Privacy policy — Nest Protect for Homey setup helper

Last updated: 13 December 2026

This browser add-on exists for one purpose: to let you copy the values the
Nest Protect app for Homey needs, the issue token, the cookie and the Google Home
API key, from your own signed-in browser, so you don't have to find them in the
developer tools.

## What the extension reads

When you open home.nest.com, the page asks Google for a token. The extension
observes that single request, to `accounts.google.com/o/oauth2/iframerpc`, and
reads two things from it:

- the request address, which contains an opaque Google account identifier
  (`login_hint`) and is what the Homey app calls the issue token
- the Cookie header the browser sends with that request, which contains your Google
  session cookies

When you open home.google.com, the page talks to Google Home through
`googlehomefoyer-pa.clients6.google.com`. The extension observes those requests
and reads two things from them:

- the `X-Goog-Api-Key` header, which is the public key home.google.com itself
  uses and which the Homey app calls the Google Home API key
- the Cookie header the browser sends with the request, which contains your
  Google session cookies

home.nest.com closes on 25 January 2027. After that, the values from
home.google.com are the only way to set up the Homey app.

It reads nothing else: no other requests, no page content, no browsing history.

## Where it is kept

The values are held in the browser's session storage, which lives in memory only.
They are never written to disk, and they are erased when you close the browser or
press "Forget these values" in the extension.

## What it does with them

Nothing, unless you press a Copy button. Then it places that one value on your
clipboard so you can paste it into the Homey app yourself.

The extension makes no network requests of its own. It does not send, sell, or
share any data with the developer or anyone else, contains no analytics or
tracking, and runs no remotely hosted code.

## Your responsibility

The cookie is a full Google account session credential. Anyone holding it holds
your account. Only paste it into the Homey app, and keep it out of screenshots,
messages, and bug reports.

## Contact

Questions or concerns: https://github.com/thotorp/homey-nest-protect/issues
