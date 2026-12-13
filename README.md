# Nest Protect for Homey

Real-time smoke, CO and heat alarms from Nest Protect on Homey Pro.

> **Safety notice.** Nest Protect sounds locally and interconnects with its
> siblings regardless of this app. Treat Homey as notification and automation
> on top of that, never as part of the safety chain.

## Get it

- **Homey app:** [Nest Protect on the Homey App Store](https://homey.app/a/com.thomastorp.nest-protect/)
- **Setup helper (Firefox add-on):** one click to copy the two sign-in values the
  app needs — [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/nest-protect-for-homey/).
  It is optional — the [manual setup](#authentication) works too. Use Firefox, not
  Chrome or Edge; see below for why.

## Why this exists

Google's Smart Device Management API — the supported, documented way to reach
Nest devices — **does not cover Nest Protect at all.** It exposes thermostats,
cameras, doorbells and displays. Smoke alarms have never been included.

The only route left is the legacy Nest API that the Nest app itself uses. This
app takes that route, and does one thing with it: Protect, properly.

The key difference from polling-based integrations is `subscribe`. Nest holds
the connection open and answers the moment something changes, so an alarm
reaches Homey in the same second the unit starts sounding — not at the next
poll interval.

## Capabilities

| Capability | Source |
| --- | --- |
| `alarm_smoke` | `smoke_status` at emergency level |
| `alarm_co` | `co_status` at emergency level |
| `alarm_heat` | `heat_status` at emergency level |
| `alarm_battery` | Nest's own `battery_health_state` |
| `alarm_tamper` | `removed_from_base` |
| `measure_voltage` | `battery_level`, in volts |
| `presence` (Home) | the house's Home/Away state (`structure.away`), mains-powered units only |

Nest reports three levels per hazard: clear, heads-up, and emergency. Only
emergency raises the alarm capability. Heads-up is surfaced separately, so a
flow that unlocks a door on fire does not fire on a wisp of steam.

Battery is reported as **voltage, not percentage.** Nest gives millivolts
without stating what empty means, and an invented percentage scale would look
more precise than it is. `alarm_battery` carries Nest's own verdict on when it
matters.

Home is a house-level signal, not motion and not per room. It follows Nest's own
Home/Away state for the whole home, which Nest decides from phone locations and
the mains-powered Protects, so only those units carry the tile. Nest waits about
an hour without activity before switching to Away, and is quick back to Home.
Flow cards fire when the house becomes Home or Away. Nest sends no real-time
motion from a Protect through this API.

## Nest Temperature Sensors

Since 1.5.0, Nest Temperature Sensors can be added as their own devices, with
`measure_temperature` and `measure_battery`. They arrive through the same
connection as the Protects, in Nest's `kryptonite` bucket, and are kept entirely
apart from the alarm logic.

Nest keeps serving a sensor's last reading after it stops reporting, for
example on a flat battery. The app reads `last_updated_at` and marks a sensor
unavailable once it has been silent for six hours, rather than showing a frozen
temperature as if it were live. The limit is deliberately generous until real
reporting intervals are known.

## Authentication

Google removed API-key access, so the only way in is a session cookie plus the
`issueToken` URL, both extracted manually from a signed-in browser session.

**The cookie is a full Google account session credential, not a Nest-scoped
token.** Anyone holding it holds the account. Keep it out of screenshots,
version control and bug reports. It stops working if you sign out of that
browser session or change your password.

**Use Firefox.** Since 2026, Chrome and Edge on Windows bind Google sessions
to the computer's TPM (Device Bound Session Credentials). The short-lived
`__Secure-3PSIDTS` cookie can then only be renewed by that browser, so values
copied from it stop working after about two and a half hours — reliably on the
third hourly renewal. The app cannot renew it, and stripping the cookie makes
Google reject the session at once (tried in 1.3.5, reverted in 1.3.6). Firefox
does not implement DBSC. Copy the values right after signing in, then close the
window without signing out.

Use a Firefox profile you don't browse with every day (`about:profiles`).
A capture from a profile that is also used for Gmail, YouTube and the like has
been reported to drop within hours, while one from an otherwise idle profile
was still running after a month. Firefox refreshes the session itself while
you browse, and the copy in Homey seems not to survive that.

The app writes rotated cookies back to its settings automatically — Google
rotates them on every sign-in, and a client that keeps sending the original
gets logged out within a few cycles.

## Development

```bash
npm test
```

Tests run against real device payloads captured from live hardware, with
identifiers anonymised. No network access required.

## Credits

Protocol research from [iMicknl/ha-nest-protect](https://github.com/iMicknl/ha-nest-protect)
(MIT), which builds on [chrisjshull/homebridge-nest](https://github.com/chrisjshull/homebridge-nest).
This is an independent JavaScript implementation for Homey.

Unofficial and undocumented. Not affiliated with Google or Nest. The endpoints
can change or disappear without warning.

## License

MIT — see [LICENSE](LICENSE).
