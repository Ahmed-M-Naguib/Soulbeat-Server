import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { readBody, readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";

const TRACKS = ["front", "back", "mic"];
const HOUR = 60 * 60 * 1000;
/** Someone who took the phone must not be able to remove the evidence at once. */
const KEEP_AT_LEAST_MS = 24 * HOUR;
const LONGEST_MS = 12 * HOUR;
const SILENT_AFTER_MS = 20_000;
const TICKET_MS = 6 * HOUR;

/**
 * A person in danger sends their place, sound, and cameras to people they chose before.
 *
 * It can only be started by a device of that person. Nobody can start or ask for it from outside.
 * Recordings arrive in pieces of about a second. Each one is on the disk before the phone gets its answer,
 * so everything up to the last second is safe when the phone is lost.
 */
export function createSafety({ db, dataDir, now, allow, blockedEitherWay, appendEvent, sharedRoom, publishTo, alert }) {
  const { vault } = db;
  const find = (sosId) => db.prepare("SELECT * FROM sos WHERE id = ?").get(sosId);
  const folder = (sosId) => join(dataDir, "sos", sosId);
  const file = (sosId, track, seq) => join(folder(sosId), `${track}-${seq}.m4s`);
  const tickets = new Map();

  const viewersOf = (sos) => JSON.parse(sos.viewers);
  const maySee = (sos, userId) => sos.user_id === userId || (viewersOf(sos).includes(userId) && Boolean(sharedRoom(sos.user_id, userId)) && !blockedEitherWay(sos.user_id, userId));
  const roomWith = (sos, viewerId) => sharedRoom(sos.user_id, viewerId);

  function contacts(userId) {
    const row = db.prepare("SELECT viewers FROM sos_contacts WHERE user_id = ?").get(userId);
    return (row ? JSON.parse(row.viewers) : []).filter((viewer) => sharedRoom(userId, viewer) && !blockedEitherWay(userId, viewer));
  }

  function shown(sos) {
    const tracks = db.prepare("SELECT track, count(*) AS pieces, sum(ms) AS ms, max(at) AS last FROM sos_segments WHERE sos_id = ? GROUP BY track").all(sos.id);
    return {
      id: sos.id, userId: sos.user_id, practice: Boolean(sos.practice), startedAt: sos.started_at, endedAt: sos.ended_at, lastAt: sos.last_at, battery: sos.battery,
      // Nothing has come for a while, but nobody ended it.
      silent: !sos.ended_at && now() - sos.last_at > SILENT_AFTER_MS,
      tracks: tracks.map((row) => ({ track: row.track, ms: row.ms, lastAt: row.last })),
    };
  }

  const places = (sosId, after = 0) => db.prepare("SELECT place, at FROM sos_places WHERE sos_id = ? AND at > ? ORDER BY at").all(sosId, after)
    .map((row) => ({ ...JSON.parse(row.place), at: row.at }));

  /** What the person in danger has not felt yet. */
  function takeFelt(sosId) {
    const felt = db.prepare("SELECT rowid AS id, phrase FROM sos_felt WHERE sos_id = ? AND taken_at IS NULL ORDER BY rowid").all(sosId);
    for (const row of felt) db.prepare("UPDATE sos_felt SET taken_at = ? WHERE rowid = ?").run(now(), row.id);
    return felt.map((row) => row.phrase);
  }

  function tell(sos, type, payload = {}) {
    for (const viewer of viewersOf(sos)) {
      const roomId = roomWith(sos, viewer);
      if (roomId && !blockedEitherWay(sos.user_id, viewer)) appendEvent(roomId, sos.user_id, type, { ...payload, sosId: sos.id, to: viewer, practice: Boolean(sos.practice) });
    }
  }

  const lastTold = new Map();
  /** Passing news for viewers: something new can be fetched. */
  function nudge(sos) {
    if (now() - (lastTold.get(sos.id) || 0) < 900) return;
    lastTold.set(sos.id, now());
    for (const viewer of viewersOf(sos)) {
      const roomId = roomWith(sos, viewer);
      if (roomId) publishTo(roomId, sos.user_id, viewer, "sos.moved");
    }
  }

  const touch = (sos) => db.prepare("UPDATE sos SET last_at = ? WHERE id = ?").run(now(), sos.id);

  function end(sos) {
    if (sos.ended_at) return;
    db.prepare("UPDATE sos SET ended_at = ? WHERE id = ?").run(now(), sos.id);
    tell(sos, "sos.ended");
  }

  async function handle({ req, res, method, path, url, user }) {
    if (path === "/v1/safety/contacts") {
      if (method === "PUT") {
        const { viewers } = await readJson(req);
        const chosen = [...new Set(Array.isArray(viewers) ? viewers.map(String) : [])].filter((viewer) => viewer !== user.id && sharedRoom(user.id, viewer)).slice(0, 5);
        db.prepare("INSERT INTO sos_contacts (user_id, viewers) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET viewers = excluded.viewers").run(user.id, JSON.stringify(chosen));
      } else if (method !== "GET") return false;
      send(res, 200, { viewers: contacts(user.id) });
      return true;
    }

    if (path === "/v1/safety") {
      if (method === "GET") {
        const all = db.prepare("SELECT * FROM sos ORDER BY started_at DESC LIMIT 200").all().filter((sos) => maySee(sos, user.id));
        send(res, 200, { items: all.slice(0, 50).map(shown) });
        return true;
      }
      if (method !== "POST") return false;
      const body = await readJson(req);
      const viewers = contacts(user.id);
      if (!viewers.length) {
        sendError(res, 409, "no_contacts", "Choose who is told first.");
        return true;
      }
      // Pressed again, or the app started again: the same recording goes on.
      const open = db.prepare("SELECT * FROM sos WHERE user_id = ? AND ended_at IS NULL ORDER BY started_at DESC").get(user.id);
      if (open && now() - open.started_at < LONGEST_MS && Boolean(open.practice) === Boolean(body.practice)) {
        const next = Object.fromEntries(TRACKS.map((track) => [track, (db.prepare("SELECT max(seq) AS last FROM sos_segments WHERE sos_id = ? AND track = ?").get(open.id, track).last ?? -1) + 1]));
        touch(open);
        send(res, 200, { item: shown(open), next });
        return true;
      }
      if (open) end(open);
      const sosId = id();
      db.prepare("INSERT INTO sos (id, user_id, viewers, practice, started_at, last_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sosId, user.id, JSON.stringify(viewers), body.practice ? 1 : 0, now(), now());
      const sos = find(sosId);
      tell(sos, "sos.started");
      if (!sos.practice) void alert();
      send(res, 201, { item: shown(sos), next: { front: 0, back: 0, mic: 0 } });
      return true;
    }

    const match = path.match(/^\/v1\/safety\/([^/]+)(?:\/(segment|place|end|ticket|felt|places))?$/);
    if (!match) return false;
    const sos = find(match[1]), what = match[2];
    if (!sos || !maySee(sos, user.id)) {
      sendError(res, 404, "not_found", "This was deleted.");
      return true;
    }
    const isMine = sos.user_id === user.id;

    if (method === "GET" && !what) {
      send(res, 200, { item: shown(sos), places: places(sos.id, Number(url.searchParams.get("after")) || 0) });
      return true;
    }
    if (method === "GET" && what === "ticket") {
      // The system's player cannot sign in, so it gets an address of its own for a while.
      for (const [key, ticket] of tickets) if (ticket.until < now()) tickets.delete(key);
      const ticket = randomBytes(24).toString("base64url");
      tickets.set(ticket, { sosId: sos.id, userId: user.id, until: now() + TICKET_MS });
      send(res, 200, { ticket });
      return true;
    }
    if (method === "POST" && what === "felt" && !isMine) {
      const phrase = String((await readJson(req)).phrase || "here");
      if (!config.allowedHaptics.includes(phrase) || !allow(`sos-felt:${user.id}`, { windowMs: 10_000, max: 10 })) {
        sendError(res, 400, "invalid_touch", "This touch cannot be sent now.");
        return true;
      }
      db.prepare("INSERT INTO sos_felt (sos_id, phrase, sent_at) VALUES (?, ?, ?)").run(sos.id, phrase, now());
      send(res, 201, { ok: true });
      return true;
    }
    if (!isMine) {
      sendError(res, 403, "forbidden", "Only the person who started this can do that.");
      return true;
    }
    if (method === "DELETE" && !what) {
      if (!sos.practice && (!sos.ended_at || now() - sos.ended_at < KEEP_AT_LEAST_MS)) {
        sendError(res, 409, "too_early", "A safety recording can be deleted one day after it ended.");
        return true;
      }
      remove(sos.id);
      send(res, 200, { ok: true });
      return true;
    }
    if (method !== "POST") return false;
    if (what === "end") {
      end(sos);
      send(res, 200, { item: shown(find(sos.id)) });
      return true;
    }
    if (sos.ended_at || now() - sos.started_at > LONGEST_MS) {
      end(sos);
      sendError(res, 409, "ended", "This has ended.");
      return true;
    }
    if (what === "segment") {
      const track = url.searchParams.get("track"), seq = Number(url.searchParams.get("seq")), ms = Math.min(30_000, Math.max(0, Math.round(Number(url.searchParams.get("ms")) || 0)));
      if (!TRACKS.includes(track) || !Number.isInteger(seq) || seq < 0 || seq > 1_000_000) {
        sendError(res, 400, "invalid_segment", "Unknown kind of data.");
        return true;
      }
      const data = await readBody(req, config.sosSegmentMaxBytes);
      if (!db.prepare("SELECT 1 FROM sos_segments WHERE sos_id = ? AND track = ? AND seq = ?").get(sos.id, track, seq)) {
        vault.writeFile(file(sos.id, track, seq), data);
        db.prepare("INSERT INTO sos_segments (sos_id, track, seq, head, ms, at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(sos.id, track, seq, url.searchParams.get("head") === "1" ? 1 : 0, ms, now());
      }
      touch(sos);
      nudge(sos);
      send(res, 201, { felt: takeFelt(sos.id) });
      return true;
    }
    if (what === "place") {
      const body = await readJson(req);
      const latitude = Number(body.latitude), longitude = Number(body.longitude);
      if (body.battery != null) db.prepare("UPDATE sos SET battery = ? WHERE id = ?").run(Math.min(1, Math.max(0, Number(body.battery) || 0)), sos.id);
      if (body.latitude != null && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
        const place = { latitude, longitude, accuracy: Math.max(0, Number(body.accuracy) || 0), speed: Math.max(0, Number(body.speed) || 0) };
        db.prepare("INSERT INTO sos_places (sos_id, place, at) VALUES (?, ?, ?)").run(sos.id, vault.seal(JSON.stringify(place)), Math.min(now(), Number(body.at) || now()));
      }
      touch(sos);
      nudge(sos);
      send(res, 201, { felt: takeFelt(sos.id) });
      return true;
    }
    return false;
  }

  /** Playlists and pieces for the player: /v1/safety-stream/<ticket>/<track>.m3u8, /<track>/<seq>.m4s, /<track>.mp4 */
  function stream(res, method, path) {
    const match = path.match(/^\/v1\/safety-stream\/([\w-]+)\/(front|back|mic)(?:\.(m3u8|mp4)|\/(\d+)\.m4s)$/);
    const ticket = match && tickets.get(match[1]);
    const sos = ticket && ticket.until > now() ? find(ticket.sosId) : null;
    if (method !== "GET" || !sos || !maySee(sos, ticket.userId)) return void sendError(res, 404, "not_found", "This address is no longer valid.");
    const [, , track, kind, seq] = match;
    if (seq != null) {
      try {
        const data = vault.readFile(file(sos.id, track, Number(seq)));
        res.writeHead(200, { "content-type": "video/mp4", "cache-control": "private, max-age=86400" });
        return void res.end(data);
      } catch { return void sendError(res, 404, "not_found", "This piece is missing."); }
    }
    const rows = db.prepare("SELECT seq, head, ms FROM sos_segments WHERE sos_id = ? AND track = ? ORDER BY seq").all(sos.id, track);
    if (kind === "mp4") {
      // Each start of the camera is a film of its own. The longest one is offered as a file.
      const films = [];
      for (const row of rows) { if (row.head) films.push([]); films.at(-1)?.push(row); }
      const film = films.sort((a, b) => b.length - a.length)[0] || [];
      res.writeHead(200, { "content-type": "video/mp4", "cache-control": "no-store", "content-disposition": `attachment; filename="soulbeat-${track}.mp4"` });
      for (const row of film) { try { res.write(vault.readFile(file(sos.id, track, row.seq))); } catch { /* missing */ } }
      return void res.end();
    }
    const longest = Math.max(1, ...rows.map((row) => Math.ceil(row.ms / 1000)));
    const lines = ["#EXTM3U", "#EXT-X-VERSION:7", `#EXT-X-TARGETDURATION:${longest}`, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:EVENT"];
    let films = 0;
    for (const row of rows) {
      if (row.head) {
        if (films) lines.push("#EXT-X-DISCONTINUITY");
        films += 1;
        lines.push(`#EXT-X-MAP:URI="${track}/${row.seq}.m4s"`);
      } else if (films) lines.push(`#EXTINF:${(row.ms / 1000).toFixed(3)},`, `${track}/${row.seq}.m4s`);
    }
    if (sos.ended_at) lines.push("#EXT-X-ENDLIST");
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" });
    res.end(`${lines.join("\n")}\n`);
  }

  function remove(sosId) {
    db.prepare("DELETE FROM sos WHERE id = ?").run(sosId);
    rmSync(folder(sosId), { recursive: true, force: true });
  }

  /** Before an account goes, its recordings go too. */
  function forget(userId) {
    for (const row of db.prepare("SELECT id FROM sos WHERE user_id = ?").all(userId)) remove(row.id);
  }

  const toldSilent = new Set();
  /** Says so when a phone stops sending, and clears what is over. */
  function sweep() {
    for (const sos of db.prepare("SELECT * FROM sos WHERE ended_at IS NULL").all()) {
      if (now() - sos.last_at > LONGEST_MS || now() - sos.started_at > LONGEST_MS) end(sos);
      else if (now() - sos.last_at <= SILENT_AFTER_MS) toldSilent.delete(sos.id);
      else if (!toldSilent.has(sos.id)) {
        toldSilent.add(sos.id);
        tell(sos, "sos.silent");
      }
    }
    for (const row of db.prepare("SELECT id FROM sos WHERE practice = 1 AND started_at < ?").all(now() - 24 * HOUR)) remove(row.id);
  }

  return { handle, stream, forget, sweep };
}
