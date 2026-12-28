import { reduceCanvas } from "./canvas.js";
import { readJson, send, sendError } from "./http.js";
import { id } from "./ids.js";

const MAX_DRAWINGS = 300;
const EMPTY = { strokes: [], stamps: [] };

/**
 * The current canvas and the drawings kept from earlier.
 *
 * The canvas is the events since `canvas_bases.revision`, drawn on top of the drawing stored there.
 * Keeping a drawing starts an empty base, and opening one makes it the base.
 */
export function createDrawings({ db, now, requireMember, canSendToRoom, blockedEitherWay, appendEvent }) {
  const isEmpty = (canvas) => !canvas.strokes.length && !canvas.stamps.length;
  const find = (drawingId) => db.prepare("SELECT * FROM drawings WHERE id = ?").get(drawingId);
  const base = (roomId) => db.prepare("SELECT * FROM canvas_bases WHERE room_id = ?").get(roomId);

  const visible = (canvas, viewerId) => {
    const seen = (item) => !viewerId || item.authorId === viewerId || !blockedEitherWay(viewerId, item.authorId);
    return { strokes: canvas.strokes.filter(seen), stamps: canvas.stamps.filter(seen) };
  };

  function current(roomId, viewerId) {
    const start = base(roomId);
    const events = db.prepare(`
      SELECT * FROM events
      WHERE room_id = ? AND revision > ?
        AND (type LIKE 'stroke.%' OR type IN ('stamp', 'stamp.update', 'stamp.erase', 'undo', 'redo', 'clear'))
      ORDER BY revision ASC
    `).all(roomId, start?.revision ?? 0)
      .filter((row) => !viewerId || row.actor_id === viewerId || !blockedEitherWay(viewerId, row.actor_id))
      .map((row) => ({ actorId: row.actor_id, type: row.type, payload: JSON.parse(row.payload) }));
    return reduceCanvas(events, visible(start ? JSON.parse(start.canvas) : EMPTY, viewerId));
  }

  /** Keeps the canvas. One that was opened from the archive goes back to its own place. */
  function keep(roomId, userId, title) {
    const canvas = current(roomId);
    if (isEmpty(canvas)) return null;
    const opened = base(roomId)?.drawing_id;
    if (opened && find(opened)) {
      db.prepare("UPDATE drawings SET canvas = ?, title = coalesce(?, title), kept_at = ? WHERE id = ?").run(db.seal(JSON.stringify(canvas)), title ? db.seal(title) : null, now(), opened);
      return opened;
    }
    const drawingId = id();
    db.prepare("INSERT INTO drawings (id, room_id, title, kept_by, canvas, kept_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(drawingId, roomId, title ? db.seal(title) : "", userId, db.seal(JSON.stringify(canvas)), now());
    return drawingId;
  }

  function start(roomId, userId, canvas, drawingId) {
    const event = appendEvent(roomId, userId, "canvas.changed", {});
    db.prepare(`
      INSERT INTO canvas_bases (room_id, revision, canvas, drawing_id) VALUES (?, ?, ?, ?)
      ON CONFLICT (room_id) DO UPDATE SET revision = excluded.revision, canvas = excluded.canvas, drawing_id = excluded.drawing_id
    `).run(roomId, event.revision, db.seal(JSON.stringify(canvas)), drawingId);
  }

  const shown = (row) => ({ id: row.id, title: row.title, keptAt: row.kept_at, keptBy: row.kept_by });

  async function handle({ req, res, method, path, user }) {
    const list = path.match(/^\/v1\/rooms\/([^/]+)\/drawings$/);
    if (list) {
      const roomId = list[1];
      if (!requireMember(res, roomId, user.id)) return true;
      if (method === "GET") {
        const open = base(roomId)?.drawing_id;
        const rows = db.prepare("SELECT * FROM drawings WHERE room_id = ? ORDER BY kept_at DESC").all(roomId)
          .filter((row) => !row.kept_by || !blockedEitherWay(user.id, row.kept_by));
        // The one on the canvas right now is not in the archive until it is kept again.
        send(res, 200, { drawings: rows.filter((row) => row.id !== open).map(shown) });
        return true;
      }
      if (method === "POST") {
        if (!canSendToRoom(roomId, user.id)) return refuse(res);
        const { title } = await readJson(req);
        if (db.prepare("SELECT count(*) AS count FROM drawings WHERE room_id = ?").get(roomId).count >= MAX_DRAWINGS) {
          sendError(res, 409, "too_many_drawings", "The archive is full. Delete some drawings first.");
          return true;
        }
        const kept = keep(roomId, user.id, String(title || "").trim().slice(0, 60));
        if (!kept) {
          sendError(res, 409, "empty_canvas", "The canvas is empty.");
          return true;
        }
        start(roomId, user.id, EMPTY, null);
        send(res, 201, { drawing: shown(find(kept)) });
        return true;
      }
      return false;
    }

    const match = path.match(/^\/v1\/drawings\/([^/]+)(\/open)?$/);
    if (!match) return false;
    const drawing = find(match[1]);
    if (!drawing) {
      sendError(res, 404, "not_found", "This drawing was deleted.");
      return true;
    }
    if (!requireMember(res, drawing.room_id, user.id)) return true;
    if (method === "GET" && !match[2]) {
      send(res, 200, { canvas: visible(JSON.parse(drawing.canvas), user.id) });
      return true;
    }
    if (!canSendToRoom(drawing.room_id, user.id)) return refuse(res);
    if (method === "POST" && match[2]) {
      // What is on the canvas now is kept first, so opening never loses a drawing.
      if (base(drawing.room_id)?.drawing_id !== drawing.id) {
        keep(drawing.room_id, user.id, "");
        start(drawing.room_id, user.id, JSON.parse(drawing.canvas), drawing.id);
      }
      send(res, 200, { ok: true });
      return true;
    }
    if (method === "PATCH" && !match[2]) {
      const { title } = await readJson(req);
      db.prepare("UPDATE drawings SET title = ? WHERE id = ?").run(db.seal(String(title || "").trim().slice(0, 60)), drawing.id);
    } else if (method === "DELETE" && !match[2]) {
      db.prepare("DELETE FROM drawings WHERE id = ?").run(drawing.id);
    } else {
      return false;
    }
    appendEvent(drawing.room_id, user.id, "canvas.changed", {});
    send(res, 200, { ok: true });
    return true;
  }

  /** Takes a person's strokes out of every stored drawing when their account is deleted. */
  function forget(userId) {
    const without = (text) => {
      const canvas = JSON.parse(text);
      const others = (item) => item.authorId !== userId;
      return JSON.stringify({ strokes: canvas.strokes.filter(others), stamps: canvas.stamps.filter(others) });
    };
    for (const row of db.prepare("SELECT id, canvas FROM drawings").all().filter((row) => row.canvas.includes(userId))) {
      db.prepare("UPDATE drawings SET canvas = ? WHERE id = ?").run(db.seal(without(row.canvas)), row.id);
    }
    for (const row of db.prepare("SELECT room_id, canvas FROM canvas_bases").all().filter((row) => row.canvas.includes(userId))) {
      db.prepare("UPDATE canvas_bases SET canvas = ? WHERE room_id = ?").run(db.seal(without(row.canvas)), row.room_id);
    }
  }

  return { handle, current, forget };
}

function refuse(res) {
  sendError(res, 403, "blocked", "This room is blocked.");
  return true;
}
