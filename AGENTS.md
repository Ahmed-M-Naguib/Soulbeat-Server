# AGENTS.md

Guidance for coding agents and people who work on this server. `CLAUDE.md` imports this file.

This repository may be shared with everyone. Never put anything into it that belongs to the source of the apps, or private data: names, addresses, keys, or a data folder.

## Overview

- Node 22.13 or newer, SQLite through `node:sqlite`, no framework, and one process. The server itself has no dependencies. `qrcode` is only for the connect code; Electron and electron-builder are only for the tray app.
- `src/app.js` matches paths by hand for accounts, rooms, invites, and presence, then hands over to `features.js` and one file per topic. Handlers return `true` once they have answered.
- Everything has to work on macOS, Windows, and Linux. Make paths with `node:path` and `fileURLToPath`, never with `URL.pathname`. Set no variables in npm scripts.

## One event log

`appendEvent` in `app.js` writes to the table `events` with a growing `revision` and tells the connected devices. They follow over SSE (`/stream`) or long poll (`/poll`). `presence`, `health`, `receipt`, `nearness`, and `sos.moved` are passed on but not stored. An event with `to` in its payload is only for that person.

Connections, rate limits, live voice, and live video are in memory, so they assume one process.

The schema is in `db.js`. A new column in an existing table also needs an entry in its list of added columns.

## Rules that must hold

- **Encryption** (`vault.js`): content is sealed with AES-256-GCM before it is written, and opened by the database wrapper when it is read. A new column or file with content must be added to the list there. The content cannot be searched with SQL.
- **Blocking** works in both directions. Respect `visibleTo`, `blockedEitherWay`, and `canSendToRoom`.
- **Health** is shared per value and person, and off until allowed.
- **Positions** never leave the server as distance (`nearness.js`). The one exception is a safety recording, and only for the people whom its owner chose.
- **Safety** (`safety.js`): a recording can be started only by its owner's device, never from afar. Pieces are stored at once and served as HLS through a short-lived ticket. A real one can be deleted one day after it ended.
- **Access** (`access.js`): accounts with only a name are not verified, so requests from outside need the server key. `TEST_ACCOUNTS=0` turns off both, for a public server where everyone signs in with Apple. Never turn off only one of them.
- **Push** (`apns.js`): what goes to Apple holds the name and the kind of news, never words, places, or health values. Quiet times are kept per device; safety alerts ignore them.
- `retention.js` and the text of `/v1/privacy` state the same periods. Change them together.
- `config.termsVersion` has to match the version in the app. Otherwise nobody is asked to agree.

## Tray app

`desktop/main.js` is the menu and the window, `desktop/server.js` starts `src/index.js` as a process of its own and reads its `@status` lines. The server stops when its input closes. Do not await `app.whenReady()` at the top level: the app then never becomes ready.

`SOULBEAT_CHECK=/tmp/window.png npm run app` opens the connect window, saves a picture of it, and quits. Use another `PORT` and `DATA_DIR` for this, so that it does not touch a real server.

The icons in `desktop/icons` have the shape of the app icon. Files that end in `Template` are for macOS, which colors them itself.

## Evidence

The tray app was run on macOS only. Windows and Linux are covered by the checks in `.github/workflows/check.yml`, once the repository is on GitHub.
