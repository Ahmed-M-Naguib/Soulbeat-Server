import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { config } from "./config.js";
import { readBody, readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";
import { quietText } from "./quiet.js";

const TRACKS = ["front", "back", "mic"];
const HOUR = 60 * 60 * 1000;
/** Someone who took the phone must not be able to remove the evidence at once. */
const KEEP_AT_LEAST_MS = 24 * HOUR;
const LONGEST_MS = 12 * HOUR;
const SILENT_AFTER_MS = 20_000;
const TICKET_MS = 6 * HOUR;
const REPEAT_MS = 45_000;
const REPEAT_TIMES = 12;
/** After this long without anything from the phone, pressing the button again is a new cry for help. */
const CALL_AGAIN_MS = 2 * 60_000;

/**
 * A person in danger sends their place, sound, and cameras to people they chose before.
 *
 * It can only be started by a device of that person. Nobody can start or ask for it from outside.
 * Recordings arrive in pieces of about a second. Each one is on the disk before the phone gets its answer,
 * so everything up to the last second is safe when the phone is lost.
 */
export function createSafety({ db, dataDir, now, allow, blockedEitherWay, appendEvent, sharedRoom, publishTo, alerts, notify = null, ring = null }) {
  const { vault } = db;
  const find = (sosId) => db.prepare("SELECT * FROM sos WHERE id = ?").get(sosId);
  const folder = (sosId) => join(dataDir, "sos", sosId);
  const file = (sosId, track, seq) => join(folder(sosId), `${track}-${seq}.m4s`);
  const tickets = new Map();

  const viewersOf = (sos) => JSON.parse(sos.viewers);
  const maySee = (sos, userId) => sos.user_id === userId || (viewersOf(sos).includes(userId) && Boolean(roomWith(sos, userId)) && !blockedEitherWay(sos.user_id, userId));
  /** An alert belongs to the room it was meant for. Nobody hears of it in another one. */
  const roomWith = (sos, viewerId) => sharedRoom(sos.user_id, viewerId, sos.room_id);

  function contacts(userId) {
    const row = db.prepare("SELECT viewers, room_id FROM sos_contacts WHERE user_id = ?").get(userId);
    const viewers = (row ? JSON.parse(row.viewers) : []).filter((viewer) => sharedRoom(userId, viewer, row.room_id) && !blockedEitherWay(userId, viewer));
    return { viewers, roomId: viewers.length ? row.room_id ?? sharedRoom(userId, viewers[0]) : null };
  }

  function shown(sos) {
    // Sound and cameras start at different moments. Without the time from the phone, the piece that arrived fastest tells it best.
    const tracks = db.prepare(`
      SELECT track, sum(ms) AS ms, max(at) AS last, coalesce(min(began), min(CASE WHEN head = 0 THEN at - passed END)) AS began
      FROM (SELECT *, sum(ms) OVER (PARTITION BY track ORDER BY seq) AS passed FROM sos_segments WHERE sos_id = ?) GROUP BY track
    `).all(sos.id);
    return {
      id: sos.id, userId: sos.user_id, practice: Boolean(sos.practice), startedAt: sos.started_at, endedAt: sos.ended_at,
      // The person ended it, with Face ID or their code. Otherwise it stopped by itself.
      confirmed: sos.ended_at ? !sos.end_reason : null,
      lastAt: sos.last_at, battery: sos.battery,
      // Nothing has come for a while, but nobody ended it.
      silent: !sos.ended_at && now() - sos.last_at > SILENT_AFTER_MS,
      tracks: tracks.map((row) => ({ track: row.track, ms: row.ms, lastAt: row.last, began: row.began })),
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

  function outside(userId) {
    const row = db.prepare("SELECT * FROM sos_outside WHERE user_id = ?").get(userId);
    return { server: alerts.server(), topic: row?.topic ?? null, everything: Boolean(row?.everything ?? 1), heard: Boolean(row?.heard) };
  }

  /** What the person wants to hear about, whether a test arrived, and when it has to be quiet. */
  function changeOutside(userId, { everything, heard, quiet }) {
    if (typeof everything === "boolean") db.prepare("UPDATE sos_outside SET everything = ? WHERE user_id = ?").run(everything ? 1 : 0, userId);
    if (typeof heard === "boolean") db.prepare("UPDATE sos_outside SET heard = ? WHERE user_id = ?").run(heard ? 1 : 0, userId);
    if (quiet === undefined) return;
    db.prepare("UPDATE sos_outside SET quiet = ? WHERE user_id = ?").run(quietText(quiet), userId);
  }

  const topicOf = (userId) => db.prepare("SELECT topic FROM sos_outside WHERE user_id = ?").get(userId)?.topic ?? null;
  const reachable = (sos) => viewersOf(sos).filter((viewer) => roomWith(sos, viewer) && !blockedEitherWay(sos.user_id, viewer));

  /** Also reaches people whose app is closed, if they set that up. */
  function tellOutside(sos, kind, viewers = reachable(sos)) {
    const topics = viewers.map(topicOf).filter(Boolean);
    void alerts.alert({ kind: sos.practice ? "practice" : kind, topics });
  }

  /**
   * Who has opened a running alert (`looked`), who hung up (`declined`), and how often and when the others were told again.
   * Whoever hung up is not rung any more, and the notifications go on until they look. Stored, because a restart must not ring them again.
   */
  const answersTo = (sos) => ({ looked: [], declined: [], times: 0, at: sos.started_at, ...JSON.parse(sos.answers || "{}") });
  const keepAnswers = (sos, answers) => db.prepare("UPDATE sos SET answers = ? WHERE id = ?").run(answers && JSON.stringify(answers), sos.id);
  function noteAnswer(sos, kind, userId) {
    const answers = answersTo(sos);
    if (sos.ended_at || answers[kind].includes(userId)) return;
    answers[kind].push(userId);
    keepAnswers(sos, answers);
  }

  /** Tells everyone who was chosen, in every way there is. */
  function cry(sos) {
    tell(sos, "sos.started");
    for (const viewer of reachable(sos)) ring?.(viewer, sos, roomWith(sos, viewer));
    tellOutside(sos, "started");
  }

  /** Nobody should miss the one notification that counts, so it comes again until they look. */
  function remind(sos) {
    if (sos.practice) return;
    const last = answersTo(sos);
    if (last.times >= REPEAT_TIMES || now() - last.at < REPEAT_MS) return;
    const missing = reachable(sos).filter((viewer) => !last.looked.includes(viewer));
    if (!missing.length) return;
    keepAnswers(sos, { ...last, at: now(), times: last.times + 1 });
    for (const viewer of missing) {
      notify?.(viewer, sos);
      if (!last.declined.includes(viewer)) ring?.(viewer, sos, roomWith(sos, viewer));
    }
    const topics = missing.map(topicOf).filter(Boolean);
    if (topics.length) void alerts.alert({ kind: "started", topics });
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

  /** `reason` is there when nobody confirmed that all is well: the app was closed, or it went on for too long. */
  function end(sos, reason = null) {
    if (sos.ended_at) return;
    db.prepare("UPDATE sos SET ended_at = ?, end_reason = ? WHERE id = ?").run(now(), reason, sos.id);
    tell(sos, "sos.ended", { confirmed: !reason });
    // Nobody needs to hear about the end of a practice twice.
    if (!sos.practice) tellOutside(sos, reason ? "unconfirmed" : "ended");
    keepAnswers(sos, null);
  }

  async function handle({ req, res, method, path, url, user }) {
    if (path === "/v1/safety/contacts") {
      if (method === "PUT") {
        const { viewers, roomId: wanted = null } = await readJson(req);
        const list = (Array.isArray(viewers) ? viewers.map(String) : []).filter((viewer) => sharedRoom(user.id, viewer, wanted));
        // All of them are in one room.
        const roomId = list.length ? sharedRoom(user.id, list[0], wanted) : null;
        const chosen = [...new Set(list)].filter((viewer) => sharedRoom(user.id, viewer, roomId)).slice(0, 5);
        db.prepare("INSERT INTO sos_contacts (user_id, viewers, room_id) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET viewers = excluded.viewers, room_id = excluded.room_id").run(user.id, JSON.stringify(chosen), roomId);
      } else if (method !== "GET") return false;
      send(res, 200, contacts(user.id));
      return true;
    }

    if (path === "/v1/safety/outside" || path === "/v1/safety/outside/test") {
      if (path.endsWith("test")) {
        if (method !== "POST" || !topicOf(user.id)) return false;
        if (!allow(`outside:${user.id}`, { windowMs: 60_000, max: 5 })) {
          sendError(res, 429, "rate_limited", "Wait a minute and try again.");
          return true;
        }
        send(res, 200, { ok: await alerts.alert({ kind: "test", topics: [topicOf(user.id)] }) });
        return true;
      }
      // Hard to guess, because whoever knows the name can listen.
      if (method === "POST" && !topicOf(user.id)) db.prepare("INSERT INTO sos_outside (user_id, topic) VALUES (?, ?)").run(user.id, `sb${randomBytes(16).toString("hex")}`);
      else if (method === "DELETE") db.prepare("DELETE FROM sos_outside WHERE user_id = ?").run(user.id);
      else if (method === "PATCH") changeOutside(user.id, await readJson(req));
      else if (method !== "GET" && method !== "POST") return false;
      send(res, 200, outside(user.id));
      return true;
    }

    if (path === "/v1/safety") {
      if (method === "GET") {
        const all = db.prepare("SELECT * FROM sos WHERE user_id = ? OR instr(viewers, ?) > 0 ORDER BY started_at DESC LIMIT 200").all(user.id, user.id).filter((sos) => maySee(sos, user.id));
        const roomId = url.searchParams.get("roomId");
        // One's own is shown everywhere while it is running, so that it can be ended, and after leaving its room, so that it is not lost.
        const isHome = (sos) => Boolean(db.prepare("SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?").get(sos.room_id, user.id));
        const here = all.filter((sos) => !roomId || !sos.room_id || sos.room_id === roomId || (sos.user_id === user.id && (!sos.ended_at || !isHome(sos))));
        send(res, 200, { items: here.slice(0, 50).map(shown) });
        return true;
      }
      if (method !== "POST") return false;
      const body = await readJson(req);
      const { viewers, roomId } = contacts(user.id);
      if (!viewers.length) {
        sendError(res, 409, "no_contacts", "Choose who is told first.");
        return true;
      }
      // Pressed again, or the app started again: the same recording goes on.
      const open = db.prepare("SELECT * FROM sos WHERE user_id = ? AND ended_at IS NULL ORDER BY started_at DESC").get(user.id);
      if (open && now() - open.started_at < LONGEST_MS && Boolean(open.practice) === Boolean(body.practice)) {
        const next = Object.fromEntries(TRACKS.map((track) => [track, (db.prepare("SELECT max(seq) AS last FROM sos_segments WHERE sos_id = ? AND track = ?").get(open.id, track).last ?? -1) + 1]));
        touch(open);
        if (!open.practice && now() - open.last_at > CALL_AGAIN_MS) {
          keepAnswers(open, { at: now() });
          cry(open);
        }
        send(res, 200, { item: shown(open), next });
        return true;
      }
      if (open) end(open, now() - open.started_at < LONGEST_MS ? null : "time");
      const sosId = id();
      db.prepare("INSERT INTO sos (id, user_id, viewers, practice, started_at, last_at, room_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(sosId, user.id, JSON.stringify(viewers), body.practice ? 1 : 0, now(), now(), roomId);
      const sos = find(sosId);
      cry(sos);
      send(res, 201, { item: shown(sos), next: { front: 0, back: 0, mic: 0 } });
      return true;
    }

    const match = path.match(/^\/v1\/safety\/([^/]+)(?:\/(segment|place|end|ticket|felt|places|declined))?$/);
    if (!match) return false;
    const sos = find(match[1]), what = match[2];
    if (!sos || !maySee(sos, user.id)) {
      sendError(res, 404, "not_found", "This was deleted.");
      return true;
    }
    const isMine = sos.user_id === user.id;

    if (method === "GET" && !what) {
      if (!isMine) noteAnswer(sos, "looked", user.id);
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
    if (method === "POST" && what === "declined" && !isMine) {
      noteAnswer(sos, "declined", user.id);
      send(res, 200, { ok: true });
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
      end(sos, (await readJson(req)).reason === "closed" ? "closed" : null);
      send(res, 200, { item: shown(find(sos.id)) });
      return true;
    }
    if (sos.ended_at || now() - sos.started_at > LONGEST_MS) {
      end(sos, "time");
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
        const head = url.searchParams.get("head") === "1" ? 1 : 0, began = Math.round(Number(url.searchParams.get("began"))) || null;
        db.prepare("INSERT INTO sos_segments (sos_id, track, seq, head, ms, at, began) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(sos.id, track, seq, head, ms, now(), head ? null : began);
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
  function stream(req, res, method, path) {
    const match = path.match(/^\/v1\/safety-stream\/([\w-]+)\/(front|back|mic)(?:\.(m3u8|mp4)|\/(\d+)\.m4s)$/);
    const ticket = match && tickets.get(match[1]);
    const sos = ticket && ticket.until > now() ? find(ticket.sosId) : null;
    if (method !== "GET" || !sos || !maySee(sos, ticket.userId)) return void sendError(res, 404, "not_found", "This address is no longer valid.");
    const [, , track, kind, seq] = match;
    if (seq != null) {
      try {
        const data = vault.readFile(file(sos.id, track, Number(seq)));
        res.writeHead(200, { "content-type": track === "mic" ? "audio/mp4" : "video/mp4", "cache-control": "private, max-age=86400" });
        return void res.end(data);
      } catch { return void sendError(res, 404, "not_found", "This piece is missing."); }
    }
    const type = track === "mic" ? "audio/mp4" : "video/mp4";
    const rows = db.prepare("SELECT seq, head, ms FROM sos_segments WHERE sos_id = ? AND track = ? ORDER BY seq").all(sos.id, track);
    if (kind === "mp4") {
      // Each start of the camera is a film of its own. The longest one is offered as a file.
      const films = [];
      for (const row of rows) { if (row.head) films.push([]); films.at(-1)?.push(row); }
      const film = films.sort((a, b) => b.length - a.length)[0] || [];
      res.writeHead(200, { "content-type": type, "cache-control": "no-store", "content-disposition": `attachment; filename="soulbeat-${track}.${track === "mic" ? "m4a" : "mp4"}"` });
      for (const row of film) { try { res.write(vault.readFile(file(sos.id, track, row.seq))); } catch { /* missing */ } }
      return void res.end();
    }
    // To the nearest second, as HLS wants it. Players stay three times this far behind, so a piece of 1.03 seconds must not count as 2.
    const longest = Math.max(1, ...rows.map((row) => Math.round(row.ms / 1000)));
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
    const list = `${lines.join("\n")}\n`;
    // The player fetches the whole list again every second, and it grows as long as the recording goes on.
    const packed = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store", vary: "accept-encoding", ...(packed && { "content-encoding": "gzip" }) });
    res.end(packed ? gzipSync(list) : list);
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
      if (now() - sos.last_at > LONGEST_MS || now() - sos.started_at > LONGEST_MS) end(sos, "time");
      else {
        remind(sos);
        if (now() - sos.last_at <= SILENT_AFTER_MS) toldSilent.delete(sos.id);
        else if (!toldSilent.has(sos.id)) {
          toldSilent.add(sos.id);
          tell(sos, "sos.silent");
          if (!sos.practice) tellOutside(sos, "silent");
        }
      }
    }
    for (const row of db.prepare("SELECT id FROM sos WHERE practice = 1 AND started_at < ?").all(now() - 24 * HOUR)) remove(row.id);
  }

  return { handle, stream, forget, sweep };
}
