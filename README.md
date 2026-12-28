# Soulbeat Server

Run your own server for the Soulbeat app, on macOS, Windows, or Linux. Your messages, pictures, and recordings stay on your computer.

You can run it as an app with an icon in the menu bar or system tray, or without a screen on a small computer such as a Raspberry Pi.

## Quick start

You need [Node.js](https://nodejs.org) 24 or newer and Git.

```bash
git clone https://github.com/Ahmed-M-Naguib/Soulbeat-Server.git soulbeat-server
cd soulbeat-server
npm install
npm run app
```

1. The Soulbeat icon appears in the menu bar (macOS) or system tray (Windows, Linux). Two small lines at its top right mean that the server is running.
2. Click the icon and choose **Connect a Phone…**
3. Scan the code with the iPhone camera and open it in Soulbeat. The Apple Watch follows its iPhone.
4. Do the same on the second iPhone.

Now both phones reach the server while they are on the same network as the computer. For everywhere else, see the next step.

### Reach it from anywhere

The app opens a free [Cloudflare tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/) by itself when the program `cloudflared` is installed. You need no account and no changes to your router.

| System | Install it with |
| --- | --- |
| macOS | `brew install cloudflared` |
| Windows | `winget install Cloudflare.cloudflared` |
| Linux | [packages from Cloudflare](https://pkg.cloudflare.com) |

Then choose **Stop Server** and **Start Server** once. The menu says "Reachable from anywhere" when it works.

The address of a free tunnel is new after every start. Phones learn it by themselves when Soulbeat is opened at home. A phone that is away at that moment needs the code or link again. For an address that stays, see [Your own domain](#your-own-domain).

**An address that stays**, if you own a domain at Cloudflare:

1. In the [Cloudflare dashboard](https://one.dash.cloudflare.com/), open Networks, Tunnels, and create a tunnel of the type Cloudflared. Copy its token.
2. Add a public hostname to it, such as `home.example.com`, with the service `http://localhost:8787`.
3. Add both to `settings.json` in the data folder and restart the server: `{ "tunnelUrl": "https://home.example.com", "tunnelToken": "…" }`

The server runs the tunnel itself, so you need no command. It uses the free address until yours works, and then changes over by itself.

Keep the token secret. The computer still has to be on.

### Let friends use your server

Normally, everyone needs the server key from your connect code. With an address that stays, you can also let people in who have only the address. Add this to `settings.json` and restart the server:

```json
{ "openToApple": true }
```

They enter the address in Soulbeat, or scan a code with it, and sign in with Apple. Accounts with only a name still need the key. Anyone who learns the address can then make an account and use your computer's space, so send it only to people you know. They never get the server key or your home address.

Every pair has a room of its own. A room belongs to two people. Nobody sees anything of another room, not even someone who is in both: no messages, health values, distance, or safety alerts, and not when the other person is there. Nobody new can join a room that two people have already shared. When two people have no room together any more, their health summaries, limits, and permissions for each other are deleted.

### Make an installer

`npm run build` makes an installer for the system you are on, in the folder `dist`. It has no signature, so macOS and Windows warn at the first start.

- **macOS:** Open it once, then choose System Settings, Privacy & Security, **Open Anyway**.
- **Windows:** Choose **More info**, then **Run anyway**.
- **Linux:** On GNOME, the tray icon needs the extension [AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/).

## Without a screen

```bash
npm install --omit=dev
TUNNEL=1 npm start
```

In a second terminal, `npm run link` shows the code for a phone.

On Windows, set the variable first: `$env:TUNNEL=1; npm start`.

### Docker

```bash
docker build -t soulbeat-server .
docker run -d --name soulbeat --restart unless-stopped -p 127.0.0.1:8787:8787 -v soulbeat-data:/data -e PUBLIC_URL=https://love.example.org soulbeat-server
docker exec soulbeat node src/link.js
```

The image has no tunnel, so use it with your own domain. Backups must include the volume `soulbeat-data`.

### Your own domain

Put a web server with HTTPS in front, and tell Soulbeat the address with `PUBLIC_URL`. Every request then needs the server key. With [Caddy](https://caddyserver.com), this is the whole configuration:

```
love.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

Allow request bodies of at least 20 MB, and do not let the proxy hold back or cut requests that wait for up to 30 seconds.

## Settings

| Variable | Meaning | Default |
| --- | --- | --- |
| `PORT` | Port of the server | `8787` |
| `HOST` | Address it listens on. `127.0.0.1` allows only this computer | `0.0.0.0` |
| `DATA_DIR` | Folder for all data | see below |
| `TUNNEL` | `1` opens the free tunnel. The tray app always does | off |
| `PUBLIC_URL` | Your own HTTPS address, instead of the tunnel | none |
| `TEST_ACCOUNTS` | `0` for a public server: everyone signs in with Apple, and no server key is needed | on |

### Notifications for a closed app

An open Soulbeat app shows everything at once. A closed one is told by a notification, within seconds. There are two ways.

**Apple's push**, if you build the apps yourself with a paid Apple Developer account:

1. On [developer.apple.com](https://developer.apple.com/account/resources/authkeys/list), create a key with **Apple Push Notifications service (APNs)** for Sandbox and Production, and with **Sign in with Apple** for the main app ID. Apple lets you download it only once.
2. Put the file `AuthKey_XXXXXXXXXX.p8` into the data folder, without changing its name.
3. Create `settings.json` in the same folder with your team ID, or add it there: `{ "appleTeam": "XXXXXXXXXX" }`

The server notices this without a restart. Keep the key secret: whoever has it can send notifications to your apps. Apple learns the sender's name and what kind of thing happened. The devices get words, pictures, and readings from this server.

**The free app [ntfy](https://ntfy.sh)**, if there is no key. Each person turns it on in Soulbeat under Settings, Notifications, and subscribes to the secret name shown there.

The messages pass through the service of ntfy, so they contain no names, words, places, or health values. The one exception is a care alert: it says who it is about, the reading, and the limit, once that person has accepted the terms that explain this. Before that, it only says what kind of alert it is. ntfy.sh takes 250 messages a day from one server. Soulbeat uses at most 180 for everyday news and keeps the rest for safety alerts. To use a notification server of your own, add to `settings.json`:

```json
{ "alertServer": "https://ntfy.example.org" }
```

Either way, a safety alert comes again until they open it. With Apple's push, the iPhone also rings like a phone call.

## Your data

| Way to run it | Folder |
| --- | --- |
| App on macOS | `~/Library/Application Support/Soulbeat Server` |
| App on Windows | `%APPDATA%\Soulbeat Server` |
| App on Linux | `~/.config/Soulbeat Server` |
| `npm start` | `data` in this folder |

The menu item **Show Data Folder** opens it.

- **Back up the whole folder** while the server is stopped. The file `data-key` belongs to it: without it, nobody can read the data again. Keep a copy of `data-key` in a safe place, apart from the other backups.
- What you share is encrypted before it is written to the disk. This protects a lost disk or backup **without** `data-key`. It does not hide anything from the person who runs the server, and names and times are not encrypted.
- `server-key` is part of the connect link. Whoever has the link can reach your server and create an account on it. Share it only with your person. To shut everyone out who has the old link, stop the server, delete `server-key`, start it again, and connect your phones with the new code.
- On your home network, the app talks to the server without HTTPS, and no key is needed. Run it only in a network that you trust.

## Updating

Stop the server and back up the data folder. Then:

```bash
git pull
npm install
npm run app
```

## Problems

| What you see | What helps |
| --- | --- |
| "Port 8787 is already in use" | Another Soulbeat server is running. Quit it, or choose another `PORT` |
| "cloudflared is not installed" | Install it (see above), then stop and start the server |
| The phone does not connect at home | Both must be in the same network, not a guest network. Allow Soulbeat Server in the firewall |
| It worked yesterday, but not today away from home | The free tunnel has a new address. Open the app at home once, or send the link from **Copy Connect Link** |
| The computer sleeps | Turn on **Keep Computer Awake While Running**. A closed laptop still sleeps |

More is in `server.log` in the data folder.

## What you are responsible for

If you run a server, you decide who uses it, and you are responsible for its data: its protection, backups, and the law where you live. The makers of Soulbeat have no access to it and cannot restore anything.

The safety button is no emergency service. It can fail, for example when this computer is off.

The software comes as is, without any warranty. You may use and change it for anything that is not commercial. [LICENSE](LICENSE) has the exact terms.

## Working on it

```bash
npm test                                                       # all tests
node --test --test-name-pattern="health check" test/api.test.js   # one test, by name
```

[AGENTS.md](AGENTS.md) explains how the code is organized.
