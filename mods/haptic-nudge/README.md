# haptic-nudge

English | [繁體中文](README_tw.md)

haptic-nudge vibrates your Mac's trackpad when Claude needs you: when it asks for a permission, asks you a question or proposes a plan, and when it stops after a stretch of work. It drives the trackpad through the local API of [Feel My Mac](https://feelmymac.thehighjack.it/developers/).

> [!IMPORTANT]
> haptic-nudge is an independent integration, not an official Feel My Mac plugin.

Requires Claude Code **2.1.351** or later.

## Before you install

- **Feel My Mac 1.2.0 or later, with a purchased license.** The free demo cannot turn on the local API.
- In Feel My Mac, turn on **Settings → Lab → Use Local API** and **Haptic feedback**, and keep the app running.
- macOS 15.1 or later, and a trackpad that supports haptics.

You only feel the vibration while a finger is on the trackpad. That is why, by default, a wait is signalled again a few times.

## Installation

```
/plugin install haptic-nudge --marketplace eugenechen0514/claude-code-mods
```

Then run `/haptic` to check that Feel My Mac answers, and `/haptic test` to feel it.

## When it vibrates

| When | Default style |
| --- | --- |
| **Claude waits on you**: a permission prompt, a question, a plan or goal proposal, a sandbox or worker request | `buzz`, then again every 30 seconds, up to 3 times, until you answer |
| **Claude is done**: the session goes idle after at least 10 seconds of work | `taps` |

- A dialog you opened yourself (such as `/config`) does not count.
- Short replies (under 10 seconds of work) do not vibrate when they finish, so you are not buzzed while you watch the screen.
- If Feel My Mac is closed or its local API is off, the mod skips the vibration quietly and Claude carries on. `/haptic` shows the last error.

## Styles

| Style | Feel |
| --- | --- |
| `taps` | three quick crisp taps |
| `double` | two natural taps |
| `knock` | a firm tap, then a soft one |
| `pulse` | a short continuous buzz (0.3 s) |
| `buzz` | a long continuous buzz (0.8 s) |
| `chime` | two tones, high then low, like a doorbell (Feel My Mac beta) |
| `rise` | two tones, low then high (Feel My Mac beta) |

`chime` and `rise` make the trackpad vibrate at a pitch, so you may also hear them faintly. They use Feel My Mac's beta tones API: if Feel My Mac rejects them (say a later version changes or removes tones), the mod vibrates with `buzz` for waits or `taps` for finished work instead, and `/haptic` shows why.

## Commands

| Command | What it does |
| --- | --- |
| `/haptic` | show the settings and whether Feel My Mac can vibrate |
| `/haptic test [attention\|done\|<style>]` | vibrate once now |
| `/haptic style attention\|done <style>` | pick the style for waits or for finished work |
| `/haptic styles` | list the styles |
| `/haptic on\|off` | turn the vibrations on or off |
| `/haptic intensity <0.1–1>` | overall strength (default 0.6) |
| `/haptic done <seconds\|off>` | vibrate when Claude stops after at least this much work (default 10) |
| `/haptic repeat <seconds\|off> [times]` | while Claude waits, vibrate again every N seconds, up to `times` (default 30, 3) |
| `/haptic endpoint [<url>\|default]` | show or set where Feel My Mac's local API listens (default `http://127.0.0.1:59723`) |

Settings are shared by every session on this machine.

### A different API endpoint

By default the mod talks to `http://127.0.0.1:59723`. Change it when Feel My Mac listens on another port, or when you reach it through a port forward or a reverse proxy (say Claude Code runs on another machine and you forward a port back to your Mac):

```
/haptic endpoint http://127.0.0.1:8080
/haptic endpoint https://mac.example.com/fmm
/haptic endpoint default
```

- The URL must be `http` or `https`. It may carry a port and a path prefix, but no user name, password, query or fragment.
- Setting it also checks that Feel My Mac answers there, and `/haptic endpoint` alone shows the current one.
- The mod sends its requests, with the client UUID, to whatever you set: only point it at a host you trust.

## How it works

- The mod watches the session's state (`busy`, `waiting` and what it waits on, `idle`) and decides from each change.
- It sends `POST /v1/sequences`, `/v1/resonance` or `/v1/tones` to the endpoint (`http://127.0.0.1:59723` unless you changed it), with one client UUID kept per machine in the mod's store (`X-FMM-Client`).
- Feel My Mac's local API has no authentication: while it is on, any program on your Mac can make the trackpad vibrate.
