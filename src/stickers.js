import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { readBody, readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";

/** What the file says it is, not what the sender says. */
export function imageType(data) {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("latin1"))) return "image/gif";
  return null;
}

/**
 * Pictures and GIFs that a room shares as stickers, the messages that carry them, and each person's own circle.
 *
 * `art` is what a message or stamp shows: an emoji, `feeling:<name>`, or `sticker:<id>`.
 */
export function createStickers({ db, now, dataDir, allow, requireMember, canSendToRoom, blockedEitherWay, appendEvent, sharedRoom }) {
  const find = (stickerId) => db.prepare("SELECT * FROM stickers WHERE id = ?").get(stickerId);
  const file = (sticker) => join(dataDir, "stickers", sticker.id);
  const shown = (sticker) => ({ id: sticker.id, ownerId: sticker.owner_id, animated: sticker.type === "image/gif", createdAt: sticker.created_at });
  const rooms = (userId) => db.prepare("SELECT room_id FROM memberships WHERE user_id = ?").all(userId).map((row) => row.room_id);

  /** Undefined when it is not allowed, null when there is none. */
  function readArt(value, roomIds) {
    const art = String(value || "").trim();
    if (!art) return null;
    if (art.startsWith("sticker:")) return roomIds.includes(find(art.slice(8))?.room_id) ? art : undefined;
    if (art.startsWith("feeling:")) return /^feeling:[a-z]{1,20}$/.test(art) ? art : undefined;
    return art.length <= 16 ? art : undefined;
  }

  /** Undefined when something in it is not allowed. */
  function readMessage(body, roomIds, userId) {
    const text = String(body?.text || "").trim().slice(0, 80);
    const art = readArt(body?.art, roomIds);
    const haptic = body?.haptic ? String(body.haptic) : null;
    if (art === undefined || (haptic && !config.allowedHaptics.includes(haptic)) || (!text && !art)) return undefined;
    // Only a recording of one's own. Someone else's is left out when their message is sent back.
    const sound = body?.voice ? findSound(String(body.voice)) : null;
    return { text, art, haptic, ...(sound?.owner_id === userId ? { voice: sound.id, voiceMs: sound.ms } : {}) };
  }

  /** `tint` shows the picture in the colours of the owner's app. It is not sent with the message. */
  function readPlace(place, roomIds, userId) {
    const message = readMessage(place, roomIds, userId);
    return message?.art && place.tint === true ? { ...message, tint: true } : message;
  }

  const findSound = (soundId) => db.prepare("SELECT * FROM sounds WHERE id = ?").get(soundId);
  const soundFile = (soundId) => join(dataDir, "sounds", soundId);

  /** A few spoken words that belong to a place in the circle. */
  async function handleSound({ req, res, method, path, user }) {
    if (method === "POST" && path === "/v1/sounds") {
      if (!allow(`sound:${user.id}`, config.mediaRateLimit)) {
        sendError(res, 429, "rate_limited", "Slow down a little.");
        return true;
      }
      const data = await readBody(req, 600_000);
      const ms = Math.round(Number(req.headers["x-duration-ms"]) || 0);
      if (data.length < 100 || data.subarray(4, 8).toString("latin1") !== "ftyp" || ms < 200 || ms > config.soundMaxMs) {
        sendError(res, 400, "invalid_sound", "Record up to 15 seconds.");
        return true;
      }
      const soundId = id();
      db.vault.writeFile(soundFile(soundId), data);
      db.prepare("INSERT INTO sounds (id, owner_id, ms, created_at) VALUES (?, ?, ?, ?)").run(soundId, user.id, ms, now());
      send(res, 201, { voice: soundId, voiceMs: ms });
      return true;
    }
    const match = path.match(/^\/v1\/sounds\/([^/]+)$/);
    if (method !== "GET" || !match) return false;
    const sound = findSound(match[1]);
    // Only where it was sent. The same words can be in the circle for someone in another room.
    const mayHear = sound && (sound.owner_id === user.id || (!blockedEitherWay(user.id, sound.owner_id)
      && db.prepare("SELECT room_id FROM sound_rooms WHERE sound_id = ?").all(sound.id).some((row) => sharedRoom(user.id, sound.owner_id, row.room_id))));
    try {
      if (!mayHear) throw new Error("not for this person");
      const data = db.vault.readFile(soundFile(sound.id));
      res.writeHead(200, { "content-type": "audio/mp4", "cache-control": "private, max-age=31536000", "x-content-type-options": "nosniff" });
      res.end(data);
    } catch { sendError(res, 404, "not_found", "This recording was deleted."); }
    return true;
  }

  function removeFile(sticker) {
    try { unlinkSync(file(sticker)); } catch { /* already gone */ }
  }

  async function handle({ req, res, method, path, user }) {
    if (path.startsWith("/v1/sounds")) return handleSound({ req, res, method, path, user });
    const list = path.match(/^\/v1\/rooms\/([^/]+)\/(stickers|messages)$/);
    if (list) {
      const [, roomId, what] = list;
      if (!requireMember(res, roomId, user.id)) return true;
      if (method === "GET" && what === "stickers") {
        const stickers = db.prepare("SELECT * FROM stickers WHERE room_id = ? ORDER BY created_at DESC").all(roomId)
          .filter((sticker) => !blockedEitherWay(user.id, sticker.owner_id));
        send(res, 200, { stickers: stickers.map(shown) });
        return true;
      }
      if (method !== "POST") return false;
      if (!canSendToRoom(roomId, user.id)) {
        sendError(res, 403, "blocked", "This room is blocked.");
        return true;
      }
      if (what === "messages") {
        if (!allow(`react:${user.id}`, config.reactionRateLimit)) {
          sendError(res, 429, "rate_limited", "Slow down a little.");
          return true;
        }
        const message = readMessage(await readJson(req), [roomId], user.id);
        if (!message) {
          sendError(res, 400, "invalid_message", "Add a picture or a few words first.");
          return true;
        }
        if (message.voice) db.prepare("INSERT OR IGNORE INTO sound_rooms (sound_id, room_id) VALUES (?, ?)").run(message.voice, roomId);
        send(res, 201, { event: appendEvent(roomId, user.id, "message", message) });
        return true;
      }
      const data = await readBody(req, config.stickerMaxBytes);
      const type = imageType(data);
      if (!type) {
        sendError(res, 400, "invalid_sticker", "Use a picture or a GIF.");
        return true;
      }
      if (db.prepare("SELECT count(*) AS count FROM stickers WHERE room_id = ?").get(roomId).count >= config.stickersPerRoom) {
        sendError(res, 409, "too_many_stickers", "There are too many stickers. Delete some first.");
        return true;
      }
      const sticker = { id: id(), room_id: roomId, owner_id: user.id, type, created_at: now() };
      db.vault.writeFile(file(sticker), data);
      db.prepare("INSERT INTO stickers (id, room_id, owner_id, type, created_at) VALUES (?, ?, ?, ?, ?)").run(...Object.values(sticker));
      appendEvent(roomId, user.id, "stickers.changed", {});
      send(res, 201, { sticker: shown(sticker) });
      return true;
    }

    const match = path.match(/^\/v1\/stickers\/([^/]+)$/);
    if (match) {
      const sticker = find(match[1]);
      if (!sticker || blockedEitherWay(user.id, sticker.owner_id)) {
        sendError(res, 404, "not_found", "This sticker was deleted.");
        return true;
      }
      if (!requireMember(res, sticker.room_id, user.id)) return true;
      if (method === "GET") {
        let data;
        try { data = db.vault.readFile(file(sticker)); } catch {
          sendError(res, 404, "not_found", "This sticker was deleted.");
          return true;
        }
        res.writeHead(200, { "content-type": sticker.type, "cache-control": "private, max-age=31536000", "x-content-type-options": "nosniff" });
        res.end(data);
        return true;
      }
      if (method === "DELETE") {
        db.prepare("DELETE FROM stickers WHERE id = ?").run(sticker.id);
        removeFile(sticker);
        appendEvent(sticker.room_id, user.id, "stickers.changed", {});
        send(res, 200, { ok: true });
        return true;
      }
      return false;
    }

    // The eight places around the heart. An empty place shows its usual feeling.
    if (path === "/v1/circle") {
      if (method === "PUT") {
        const body = await readJson(req);
        const roomIds = rooms(user.id);
        const places = Array.isArray(body.places) ? body.places.slice(0, 8).map((place) => (place ? readPlace(place, roomIds, user.id) : null)) : [undefined];
        if (places.includes(undefined)) {
          sendError(res, 400, "invalid_circle", "Something in the circle cannot be used.");
          return true;
        }
        db.prepare("INSERT INTO circles (user_id, places) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET places = excluded.places")
          .run(user.id, db.seal(JSON.stringify(places)));
      } else if (method !== "GET") {
        return false;
      }
      const row = db.prepare("SELECT places FROM circles WHERE user_id = ?").get(user.id);
      const places = row ? JSON.parse(row.places) : [];
      const roomIds = rooms(user.id);
      const usable = (place) => place && (!place.art?.startsWith("sticker:") || roomIds.includes(find(place.art.slice(8))?.room_id));
      send(res, 200, { places: Array.from({ length: 8 }, (_, index) => (usable(places[index]) ? places[index] : null)) });
      return true;
    }
    return false;
  }

  /** Before an account goes, its pictures go too. */
  function forget(userId) {
    for (const sticker of db.prepare("SELECT * FROM stickers WHERE owner_id = ?").all(userId)) removeFile(sticker);
    for (const sound of db.prepare("SELECT id FROM sounds WHERE owner_id = ?").all(userId)) {
      try { unlinkSync(soundFile(sound.id)); } catch { /* already gone */ }
    }
  }

  return { handle, forget };
}
