# Радио «Маяк» — Soviet Radio

A bakelite-and-amber Soviet-era shortwave radio web app with **real** HTML5 internet radio streams.

![stack](https://img.shields.io/badge/React_19-Vite_6-amber) ![audio](https://img.shields.io/badge/HTML5_Audio-SomaFM-red) [![CI](https://github.com/billyx86/soviet-radio/actions/workflows/ci.yml/badge.svg)](https://github.com/billyx86/soviet-radio/actions/workflows/ci.yml)

## Quick start

Requires **Node.js** (with `npm`) and **`curl`** (used by `startup.sh` for pre-start port checks and post-start readiness probes; `startup.sh` exits immediately with an error if `curl` is missing).

```bash
git clone https://github.com/billyx86/soviet-radio.git
cd soviet-radio
npm install
chmod +x startup.sh && ./startup.sh
# or: npm run dev   →  http://0.0.0.0:8080
```

`startup.sh` serves the **production build** (`vite preview`) when one exists or
can be built, and falls back to the **dev server** if the build fails. See
*Running in production* below for the explicit mode overrides.

## Running in production

`startup.sh` builds and serves the production bundle by default:

```bash
./startup.sh                 # auto: prod build if possible, else dev
```

Control it with six environment variables:

| Variable | Default | Meaning |
|----------|---------|---------|
| `SOVIET_RADIO_MODE` | `auto` | `auto` = production build if `dist/` exists or can be built, else dev server; `dev` = always the Vite dev server (hot reload); `prod` = always the production build, hard-fail if it cannot be built (allowed: `auto\|dev\|prod`; invalid values fail fast with exit 1, issue #29) |
| `SOVIET_RADIO_LOG` | `/tmp/soviet-radio.log` | Where the server logs are written |
| `SOVIET_RADIO_PORT` | `8080` | Port the server listens on and the port-busy check probes (must be an integer in `1`–`65535`; invalid values fail fast with exit 1, issue #29) |
| `SOVIET_RADIO_PID` | `/tmp/soviet-radio.<port>.pid` | Where `startup.sh` records the backgrounded server PID and `stop.sh` reads it from |
| `SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS` | `15` | Maximum seconds `startup.sh` waits in its post-start readiness loop (polled every `SOVIET_RADIO_POLL_INTERVAL_SECONDS`, default `0.5s` = 30 checks; must be a positive integer) |
| `SOVIET_RADIO_POLL_INTERVAL_SECONDS` | `0.5` | Seconds `startup.sh` sleeps between post-start readiness probes (positive number, e.g. `0.5`, `1`, `2`; invalid values fail fast with exit 1, issue #33) |

```bash
SOVIET_RADIO_MODE=dev ./startup.sh          # force dev server
SOVIET_RADIO_MODE=prod ./startup.sh         # force prod, fail loudly on build error
SOVIET_RADIO_LOG=/var/log/radio.log ./startup.sh
```

Both modes listen on `0.0.0.0:8080`. If something is already listening on
the port, `startup.sh` does not start a second server — it **verifies who
owns the port and announces the situation**: a notice on stdout (and in
the `SOVIET_RADIO_LOG` file) naming the port and, best-effort, the PID
that owns it (e.g. `lsof -i :8080` to see for yourself). The check looks
for the app's own title marker in the served HTML, so the two cases are
distinguished (issue #14, issue #18):

- **soviet-radio itself** is already serving → "soviet-radio is already
  up, nothing started", **exit 0** (orchestrators that treat "port busy"
  as "already running" keep working).
- **some other service** owns the port → "port N is held by an unknown
  service (pid …) - soviet-radio was NOT started", **exit 1**, so a
  no-op is no longer reported as success (previously any listener on the
  port — e.g. an unrelated service — produced a false
  "assuming soviet-radio is up" notice, exit 0).

The port is fixed at 8080 by default; set `SOVIET_RADIO_PORT` to override
it (used by the CI guard, `src/lib/startup-sh.test.ts`, which runs
`startup.sh` against a stub responder on an ephemeral port). `startup.sh`
runs a preflight check for `curl` before probing the port or starting the
server and exits 1 with an explicit error if `curl` is not in `PATH`
(issue #27). The post-start
readiness wait loop applies the same `"Soviet Radio"` marker check so a
foreign HTTP 200 appearing after startup cannot pass readiness (issue #20),
and its duration and cadence can be tuned via
`SOVIET_RADIO_STARTUP_TIMEOUT_SECONDS` (default `15` seconds; issue #24)
and `SOVIET_RADIO_POLL_INTERVAL_SECONDS` (default `0.5` seconds; issue #33).

## Stopping the server

`startup.sh` records the backgrounded server PID in `/tmp/soviet-radio.<port>.pid`
(overridable via `SOVIET_RADIO_PID`) and automatically terminates the child
and removes the PID file if startup fails to become ready (issue #21).

To stop a running server started by `startup.sh`:

```bash
chmod +x stop.sh && ./stop.sh
# or with custom port / PID file overrides:
SOVIET_RADIO_PORT=9000 ./stop.sh
SOVIET_RADIO_PID=/var/run/soviet-radio.pid ./stop.sh
```

`stop.sh` reads the recorded PID, verifies the running process looks like
soviet-radio's backgrounded Vite server before signaling (issue #23),
terminates it (escalating to `SIGKILL` if it does not exit promptly), and
removes the PID file. If the PID file is missing or points to a process that
is no longer running, `stop.sh` cleans up any stale PID file and exits 0. If
the PID is alive but belongs to an unrelated process (for example, a recycled
PID from a stale PID file), `stop.sh` refuses to signal it, prints a notice
to stderr, removes the stale PID file, and exits 1.

`startup.sh` launches the backgrounded server in its own session and process
group via `setsid` (when available) so `SIGTERM`/`SIGKILL` reaches both the
`npx` wrapper and its underlying `vite` child (issue #30). After signaling,
both `startup.sh` (on readiness-failure cleanup) and `stop.sh` re-probe
`http://127.0.0.1:<port>/` for the `"Soviet Radio"` marker and warn/fail loudly
(exit 1, preserving the PID file in `stop.sh`) if the app is still being served.

## Features

- **Bakelite / wood chassis** aesthetic (charcoal, steel, aged ivory, signal red, amber valve)
- **Physical knobs** — drag vertically (touch-friendly) for volume & tuning
- **Power switch** with red pilot lamp + glowing valve tube
- **Band selector** — ДВ / СВ / КВ / УКВ (LW / MW / SW / FM)
- **Amber frequency dial** with scale, pointer, callsign readout
- **S-meter** with live needle sway while playing; when the needle is a
  **simulated fallback** (no WebAudio tap available, or a CORS-tainted
  stream), the meter is labelled `СИМ / SIM` so a dead analyser never
  masquerades as a real reading (issue #15)
- **Speaker grille** visual
- **Your own stations** — add, remove and tune user-defined stations per
  band; they merge into the channel list and the TUNING dial and persist
  across reloads (issue #16, see *User stations*)
- **Cyrillic + English** panel labels
- **Volume & last dial-in remembered** across reloads (localStorage)
- **12 working stations** via SomaFM HTTPS streams, presented as Soviet shortwave channels
- **CI** — typecheck, tests and build on every push/PR

## How to use

1. Flip **СЕТЬ / POWER** on
2. Pick a band (СВ, КВ, УКВ…)
3. Tap a channel in the list **or** drag the **НАСТРОЙКА** knob
4. Adjust **ГРОМКОСТЬ**

## User stations

The built-in 12-station catalogue is seed data — your own dial-ins live on
top of it:

- **Add** — power on, open `＋ Своя станция · Add station` under the channel
  list, enter a name, band and frequency (per-band dial range is enforced),
  and an `http(s)` stream URL. The new station is saved, tagged `СВОЯ`, and
  the dial jumps straight to it.
- **Tune** — user stations are part of the band list, so the **НАСТРОЙКА**
  knob and band switching walk them exactly like built-ins.
- **Remove** — the `✕` on a `СВОЯ` row deletes it. Removing the currently
  selected station falls back to the band's first station so the dial never
  strands on a dead id.
- **Merge policy** — within a band, a user station whose frequency collides
  with a built-in *replaces* the built-in (your dial-in wins); all other
  entries are inserted frequency-sorted.
- **Persistence** — user stations are stored under the localStorage key
  `soviet-radio-user-stations`; your last selected station, band, tuning and
  power-on state survive a reload (including when they point at a user
  station).

## Stack

- React 19 + TypeScript
- Vite 6
- TanStack Router
- Tailwind CSS v4
- Zustand
- HTML5 Audio

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Dev server on `0.0.0.0:8080` |
| `npm run build` | Production build (emits `dist/`) |
| `npm run preview` | Serve the production build on `0.0.0.0:8080` |
| `npm run typecheck` | TypeScript check |
| `./startup.sh` | Serve prod build (or fall back to dev) on `0.0.0.0:8080`; if 8080 is already taken it announces the owner PID instead of no-oping silently, and records the server PID to `/tmp/soviet-radio.<port>.pid`. See *Running in production* |
| `./stop.sh` | Stop the backgrounded server recorded in `SOVIET_RADIO_PID` (default `/tmp/soviet-radio.<port>.pid`) and remove the PID file. See *Stopping the server* |

## Streams

Stations use reliable SomaFM HTTPS MP3 endpoints (Groove Salad, Drone Zone, Space Station, DEF CON, Lush, etc.), re-skinned with Soviet callsigns like `РВ-01 МАЯК`, `КОСМОС-7`, `ЗАЩИТА-88`.
