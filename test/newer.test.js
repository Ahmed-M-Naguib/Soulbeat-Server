import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createAlerts } from "../src/alerts.js";
import { createApp } from "../src/app.js";
import { openDatabase } from "../src/db.js";
import { runRetention } from "../src/retention.js";
import { createSafety } from "../src/safety.js";
import { openVault } from "../src/vault.js";

let server, base, dataDir;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);

async function call(path, { method = "GET", token, body, raw, type, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, body: raw ?? (body ? JSON.stringify(body) : undefined),
    headers: { "content-type": type || "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
  const data = Buffer.from(await response.arrayBuffer());
  let payload = null;
  try { payload = JSON.parse(data); } catch { /* not JSON */ }
  return { status: response.status, payload, data, headers: response.headers };
}

async function person(name) {
  const { payload } = await call("/v1/auth/dev", { method: "POST", body: { displayName: name } });
  return { id: payload.user.id, token: payload.session.accessToken };
}

async function pair() {
  const [a, b] = [await person("Ann"), await person("Ben")];
  const room = (await call("/v1/rooms", { method: "POST", token: a.token, body: {} })).payload.room.id;
  const { payload } = await call(`/v1/rooms/${room}/invites`, { method: "POST", token: a.token, body: {} });
  const accepted = await call("/v1/invites/accept", { method: "POST", token: b.token, body: { code: payload.invite?.code ?? payload.code } });
  assert.ok(accepted.status < 300, JSON.stringify(accepted.payload));
  return { a, b, room };
}

const events = async (room, who) => (await call(`/v1/rooms/${room}/events?after=0`, { token: who.token })).payload.events;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "soulbeat-new-"));
  ({ server } = createApp({ dataDir, reach: { key: "k" } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

test("what people share is encrypted on the disk", async () => {
  const { a, b, room } = await pair();
  await call(`/v1/rooms/${room}/notes`, { method: "POST", token: a.token, body: { title: "Secret-Title", items: ["Secret-Item"] } });
  await call(`/v1/rooms/${room}/messages`, { method: "POST", token: a.token, body: { text: "Secret-Message" } });
  await call(`/v1/rooms/${room}/media?text=Secret-Words`, { method: "POST", token: a.token, raw: PNG, type: "image/png" });
  const notes = (await call(`/v1/rooms/${room}/notes`, { token: b.token })).payload.notes;
  assert.deepEqual([notes[0].title, notes[0].items[0].text], ["Secret-Title", "Secret-Item"]);
  const files = readdirSync(dataDir, { recursive: true }).filter((name) => /sqlite|media\//.test(name)).map((name) => readFileSync(join(dataDir, name)));
  for (const secret of ["Secret-Title", "Secret-Item", "Secret-Message", "Secret-Words"]) assert.ok(files.every((file) => !file.includes(secret)), secret);
  assert.ok(files.every((file) => !file.includes(PNG)));
});

test("data from before encryption is encrypted once and stays readable", () => {
  const folder = mkdtempSync(join(tmpdir(), "soulbeat-old-"));
  openDatabase(folder);
  const plain = new DatabaseSync(join(folder, "soulbeat.sqlite"));
  plain.exec(`INSERT INTO rooms (id, name, created_at) VALUES ('r', 'Us', 1); INSERT INTO users (id, display_name, created_at) VALUES ('u', 'U', 1);
    INSERT INTO events (room_id, actor_id, type, payload, created_at) VALUES ('r', 'u', 'message', '{"text":"Old-Words"}', 1);
    INSERT INTO body_log (owner_id, kind, day, value, added_by, added_at) VALUES ('u', 'weight', '2026-01-01', 64.5, 'u', 1);`);
  plain.close();
  mkdirSync(join(folder, "media"), { recursive: true });
  writeFileSync(join(folder, "media", "old"), "Old-File");
  const db = openDatabase(folder);
  assert.equal(JSON.parse(db.prepare("SELECT payload FROM events").get().payload).text, "Old-Words");
  assert.equal(Number(db.prepare("SELECT value FROM body_log").get().value), 64.5);
  assert.equal(db.vault.readFile(join(folder, "media", "old")).toString(), "Old-File");
  for (const name of ["soulbeat.sqlite", "media/old"]) assert.ok(!/Old-(Words|File)/.test(readFileSync(join(folder, name), "latin1")));
  assert.equal(openDatabase(folder).prepare("SELECT count(*) AS count FROM events").get().count, 1);
  // Typing the marker is not an error, and a file cannot be swapped for another.
  db.prepare("UPDATE rooms SET name = 'sb1:x'").run();
  assert.equal(db.prepare("SELECT name FROM rooms").get().name, "sb1:x");
  const vault = openVault(folder);
  vault.appendFile(join(folder, "one"), Buffer.from("a"), 0);
  vault.appendFile(join(folder, "one"), Buffer.from("b"), 1);
  assert.equal(vault.readFile(join(folder, "one")).toString(), "ab");
  writeFileSync(join(folder, "two"), readFileSync(join(folder, "one")));
  assert.throws(() => vault.readFile(join(folder, "two")));
});

test("a picture travels with its drawing and voice", async () => {
  const { a, b, room } = await pair();
  const voice = Buffer.from("voice-of-ann");
  const marks = [
    { kind: "line", at: 10, color: "you", width: 0.02, points: [[0.1, 0.1, 0], [0.2, 0.3, 40]] },
    { kind: "sticker", at: 900, art: "❤️", x: 0.5, y: 0.5, size: 0.2, turn: 0.1 },
    { kind: "touch", at: 1200, gesture: "tap", phase: "begin", x: 0.4, y: 0.4, force: 0.8 },
  ];
  const parcel = (about, picture = PNG) => {
    const head = Buffer.from(JSON.stringify({ text: "Look", width: 30, height: 40, voiceBytes: voice.length, voiceMs: 1500, marks, ...about }));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(head.length);
    return Buffer.concat([size, head, picture, voice]);
  };
  const post = (raw) => call(`/v1/rooms/${room}/media`, { method: "POST", token: a.token, raw, type: "application/x-soulbeat-parcel" });
  const { status, payload: { item } } = await post(parcel({}));
  assert.equal(status, 201);
  assert.deepEqual([item.picture, item.video, item.marked, item.voiceMs, item.text, item.width], [true, false, true, 1500, "Look", 30]);
  assert.deepEqual((await call(`/v1/media/${item.id}/marks`, { token: b.token })).payload.marks, marks);
  assert.equal((await call(`/v1/media/${item.id}/voice`, { token: b.token })).data.toString(), "voice-of-ann");
  assert.ok((await call(`/v1/media/${item.id}`, { token: b.token })).data.equals(PNG));
  for (const bad of [parcel({ marks: [{ kind: "sticker", art: "sticker:nope", at: 0 }] }), parcel({ voiceBytes: 1e9 }), Buffer.from([255, 255, 255, 255, 1]), parcel({}, Buffer.from("text"))]) assert.equal((await post(bad)).status, 400);
  const eve = await person("Eve");
  for (const part of ["", "/marks", "/voice"]) assert.equal((await call(`/v1/media/${item.id}${part}`, { token: eve.token })).status, 403);
  await call(`/v1/media/${item.id}`, { method: "DELETE", token: a.token });
  assert.ok(!readdirSync(join(dataDir, "media")).some((name) => name.startsWith(item.id)));
});

test("a film arrives in parts, also when one is sent twice", async () => {
  const { a, b, room } = await pair();
  const { id } = (await call(`/v1/rooms/${room}/media/films`, { method: "POST", token: a.token, body: { width: 540, height: 960, durationMs: 4000 } })).payload;
  const put = (part, raw, who = a) => call(`/v1/rooms/${room}/media/films/${id}?part=${part}`, { method: "PUT", token: who.token, raw });
  assert.equal((await put(0, Buffer.from("film-"))).payload.next, 1);
  assert.equal((await put(0, Buffer.from("film-"))).payload.next, 1);
  assert.equal((await put(1, Buffer.from("end"))).payload.next, 2);
  assert.equal((await put(2, Buffer.from("x"), b)).status, 404);
  await put("poster", PNG);
  assert.equal((await call(`/v1/rooms/${room}/media`, { token: b.token })).payload.items.length, 0);
  const { item } = (await call(`/v1/rooms/${room}/media/films/${id}`, { method: "POST", token: a.token })).payload;
  assert.deepEqual([item.video, item.picture, item.durationMs], [true, false, 4000]);
  const film = await call(`/v1/media/${id}`, { token: b.token });
  assert.deepEqual([film.data.toString(), film.headers.get("content-type")], ["film-end", "video/mp4"]);
  assert.ok((await call(`/v1/media/${id}/poster`, { token: b.token })).data.equals(PNG));
});

test("live video: a second camera, one stage for all, a held picture, and recording", async () => {
  const { a, b, room } = await pair();
  const at = `/v1/rooms/${room}/call`;
  for (const who of [a, b]) await call(`${at}/join`, { method: "POST", token: who.token, body: { camera: true } });
  let state = (await call(`${at}/state`, { method: "POST", token: a.token, body: { share: true, recording: true } })).payload;
  assert.deepEqual(state.stage, { userId: a.id, kind: "share" });
  assert.deepEqual(state.people.map((person) => [person.camera, person.share, person.recording]), [[true, true, true], [true, false, false]]);
  const parts = async (who, after) => {
    const { data } = await call(`${at}/chunks?after=${after}`, { token: who.token });
    const found = [];
    for (let spot = 0; spot < data.length;) {
      const size = data.readUInt32BE(spot), head = JSON.parse(data.subarray(spot + 4, spot + 4 + size));
      const length = data.readUInt32BE(spot + 4 + size);
      found.push([head.kind, data.subarray(spot + 8 + size, spot + 8 + size + length).toString()]);
      spot += 8 + size + length;
    }
    return found;
  };
  await parts(b, 0);
  const push = (who, kind, raw) => call(`${at}/chunk?kind=${kind}`, { method: "POST", token: who.token, raw });
  assert.equal((await push(a, "video", "face")).payload.key, true);
  assert.equal((await push(a, "share", "thing")).payload.key, true);
  await push(a, "still", "held");
  await push(b, "view", "close");
  assert.deepEqual(await parts(b, 0), [["video", "face"], ["share", "thing"], ["still", "held"], ["view", "close"]]);
  state = (await call(`${at}/state`, { method: "POST", token: b.token, body: { stage: { userId: b.id, kind: "video" } } })).payload;
  assert.equal(state.stage.userId, b.id);
  await call(`${at}/state`, { method: "POST", token: a.token, body: { share: false } });
  assert.ok(!(await parts(b, 0)).some(([kind]) => kind === "share"));
  await call(`${at}/leave`, { method: "POST", token: b.token });
  assert.equal((await call(at, { token: a.token })).payload.stage, null);
});

test("a place in the circle can carry a voice, but only one's own", async () => {
  const { a, b, room } = await pair();
  const sound = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypM4A "), Buffer.alloc(200, 5)]);
  const record = (raw, ms) => call("/v1/sounds", { method: "POST", token: a.token, raw, type: "audio/mp4", headers: { "x-duration-ms": String(ms) } });
  assert.equal((await record(sound, 60_000)).status, 400);
  assert.equal((await record(Buffer.alloc(300), 1000)).status, 400);
  const { voice } = (await record(sound, 2400)).payload;
  const place = { text: "Miss you", art: "❤️", haptic: null, voice };
  const { places } = (await call("/v1/circle", { method: "PUT", token: a.token, body: { places: [place] } })).payload;
  assert.deepEqual([places[0].voice, places[0].voiceMs], [voice, 2400]);
  const sent = (await call(`/v1/rooms/${room}/messages`, { method: "POST", token: a.token, body: places[0] })).payload.event;
  assert.deepEqual([sent.payload.voice, sent.payload.voiceMs], [voice, 2400]);
  assert.ok((await call(`/v1/sounds/${voice}`, { token: b.token })).data.equals(sound));
  const back = (await call(`/v1/rooms/${room}/messages`, { method: "POST", token: b.token, body: places[0] })).payload.event;
  assert.equal(back.payload.voice, undefined);
  const eve = await person("Eve");
  assert.equal((await call(`/v1/sounds/${voice}`, { token: eve.token })).status, 404);
  const db = openDatabase(dataDir);
  runRetention(db, dataDir, Date.now() + 8 * 24 * 60 * 60_000);
  assert.equal((await call(`/v1/sounds/${voice}`, { token: b.token })).status, 200);
  await call("/v1/circle", { method: "PUT", token: a.token, body: { places: [] } });
  runRetention(db, dataDir, Date.now() + 8 * 24 * 60 * 60_000);
  assert.equal((await call(`/v1/sounds/${voice}`, { token: b.token })).status, 404);
});

test("a recorded conversation is a longer voice message", async () => {
  const { a, b, room } = await pair();
  await call(`/v1/rooms/${room}/voice`, { method: "POST", token: a.token, raw: Buffer.alloc(3_000_000, 1), type: "audio/mp4", headers: { "x-kind": "conversation", "x-duration-ms": "600000" } });
  const [clip] = (await call(`/v1/rooms/${room}/voice`, { token: b.token })).payload.clips;
  assert.deepEqual([clip.kind, clip.durationMs], ["conversation", 600_000]);
  assert.equal((await call(`/v1/voice/${clip.id}`, { token: b.token })).data.length, 3_000_000);
});

test("safety: pieces are kept at once, and only the chosen person can see them", async () => {
  const { a, b, room } = await pair();
  const eve = await person("Eve");
  const start = (body = {}) => call("/v1/safety", { method: "POST", token: a.token, body });
  assert.equal((await start()).status, 409);
  await call("/v1/safety/contacts", { method: "PUT", token: a.token, body: { viewers: [b.id, eve.id, a.id] } });
  assert.deepEqual((await call("/v1/safety/contacts", { token: a.token })).payload.viewers, [b.id]);
  const { item } = (await start()).payload;
  const at = `/v1/safety/${item.id}`;
  const told = (await events(room, b)).filter((event) => event.type === "sos.started");
  assert.deepEqual([told.length, told[0].payload.sosId, told[0].payload.to], [1, item.id, b.id]);
  const piece = (track, seq, text, head = 0) => call(`${at}/segment?track=${track}&seq=${seq}&ms=${head ? 0 : 1000}&head=${head}`, { method: "POST", token: a.token, raw: text });
  await piece("front", 0, "HEAD", 1);
  await piece("front", 1, "one");
  assert.equal((await piece("front", 1, "again")).status, 201);
  // Felt by the one in danger with the next answer, once.
  await call(`${at}/felt`, { method: "POST", token: b.token, body: { phrase: "here" } });
  assert.deepEqual((await call(`${at}/place`, { method: "POST", token: a.token, body: { latitude: 52.5, longitude: 13.4, accuracy: 8, battery: 0.4 } })).payload.felt, ["here"]);
  assert.deepEqual((await piece("front", 2, "two")).payload.felt, []);
  // Started again after a crash: it goes on where it was.
  assert.deepEqual((await start()).payload.next, { front: 3, back: 0, mic: 0 });
  const seen = (await call(at, { token: b.token })).payload;
  assert.deepEqual([seen.places.length, seen.places[0].latitude, seen.item.battery, seen.item.tracks[0].ms], [1, 52.5, 0.4, 2000]);
  const { ticket } = (await call(`${at}/ticket`, { token: b.token })).payload;
  // Also from outside, without the server key.
  const list = await call(`/v1/safety-stream/${ticket}/front.m3u8`, { headers: { "x-forwarded-for": "1.2.3.4" } });
  assert.match(list.data.toString(), /#EXT-X-MAP:URI="front\/0\.m4s"\n#EXTINF:1\.000,\nfront\/1\.m4s\n#EXTINF:1\.000,\nfront\/2\.m4s\n$/);
  assert.equal((await call(`/v1/safety-stream/${ticket}/front/1.m4s`)).data.toString(), "one");
  assert.equal((await call(`/v1/safety-stream/${ticket}/front.mp4`)).data.toString(), "HEADonetwo");
  assert.ok(!readFileSync(join(dataDir, "sos", item.id, "front-1.m4s")).includes("one"));
  assert.equal((await call("/v1/safety-stream/wrong/front.m3u8")).status, 404);
  for (const [who, path, method] of [[eve, at, "GET"], [eve, `${at}/ticket`, "GET"], [eve, `${at}/felt`, "POST"]]) assert.equal((await call(path, { method, token: who.token })).status, 404);
  assert.equal((await call(`${at}/end`, { method: "POST", token: b.token })).status, 403);
  // Whoever took the phone cannot delete it at once.
  assert.equal((await call(at, { method: "DELETE", token: a.token })).status, 409);
  await call(`${at}/end`, { method: "POST", token: a.token });
  assert.equal((await call(at, { method: "DELETE", token: a.token })).status, 409);
  assert.equal((await piece("front", 3, "late")).status, 409);
  // Blocking ends every right to look, also with an address from before.
  await call("/v1/blocks", { method: "POST", token: a.token, body: { userId: b.id } });
  assert.equal((await call(at, { token: b.token })).status, 404);
  assert.equal((await call(`/v1/safety-stream/${ticket}/front.m3u8`)).status, 404);
});

test("safety: a phone that goes silent is noticed, and a practice does not alarm anyone else", async () => {
  const folder = mkdtempSync(join(tmpdir(), "soulbeat-sos-"));
  const db = openDatabase(folder);
  let time = 1_000_000;
  const told = [], alarms = [];
  db.prepare("INSERT INTO users (id, display_name, created_at) VALUES ('a', 'A', 1), ('b', 'B', 1)").run();
  const safety = createSafety({
    db, dataDir: folder, now: () => time, allow: () => true, blockedEitherWay: () => false, sharedRoom: () => "room", publishTo() {},
    appendEvent: (room, actor, type) => told.push(type), alert: () => alarms.push(time),
  });
  const run = async (method, path, body) => {
    let answer;
    const req = (async function* () { yield Buffer.from(JSON.stringify(body || {})); })();
    const res = { writeHead() {}, end(text) { answer = JSON.parse(text); } };
    await safety.handle({ req, res, method, path, url: new URL(path, "http://x"), user: { id: "a" } });
    return answer;
  };
  await run("PUT", "/v1/safety/contacts", { viewers: ["b"] });
  await run("POST", "/v1/safety", { practice: true });
  assert.equal(alarms.length, 0);
  await run("POST", "/v1/safety", {});
  assert.equal(alarms.length, 1);
  assert.deepEqual(told.splice(0), ["sos.started", "sos.ended", "sos.started"]);
  time += 30_000;
  safety.sweep();
  safety.sweep();
  assert.deepEqual(told.splice(0), ["sos.silent"]);
  time += 13 * 60 * 60_000;
  safety.sweep();
  assert.deepEqual(told, ["sos.ended"]);
});

test("a safety alert can also go to other addresses, without saying who", async () => {
  const folder = mkdtempSync(join(tmpdir(), "soulbeat-alert-"));
  const sent = [];
  const alert = createAlerts({ dataDir: folder, send: async (url, options) => { sent.push([url, options]); return { ok: true }; } });
  await alert();
  assert.equal(sent.length, 0);
  writeFileSync(join(folder, "settings.json"), JSON.stringify({ alertUrls: ["https://ntfy.sh/x", "file:///etc/passwd"] }));
  await alert();
  assert.deepEqual(sent.map(([url]) => url), ["https://ntfy.sh/x"]);
  assert.equal(sent[0][1].headers.priority, "urgent");
});

test("the terms are accepted by version", async () => {
  const a = await person("Ann");
  const before = (await call("/v1/terms", { token: a.token })).payload;
  assert.equal(before.accepted, null);
  assert.equal((await call("/v1/terms", { method: "POST", token: a.token, body: { version: "old" } })).status, 409);
  assert.equal((await call("/v1/terms", { method: "POST", token: a.token, body: { version: before.version } })).payload.accepted, before.version);
});

test("voice messages survive a move of the data folder", () => {
  const first = mkdtempSync(join(tmpdir(), "before-")), second = mkdtempSync(join(tmpdir(), "after-"));
  const db = openDatabase(first);
  db.exec("PRAGMA foreign_keys = OFF");
  const add = db.prepare("INSERT INTO voice_clips (id, room_id, author_id, duration_ms, path, created_at) VALUES (?, 'r', 'a', 1, ?, 1)");
  add.run("one", join(first, "voice", "one.m4a"));
  add.run("two", "C:\\Users\\x\\voice\\two.m4a");
  db.close();
  cpSync(first, second, { recursive: true });
  const moved = openDatabase(second);
  assert.deepEqual(moved.prepare("SELECT path FROM voice_clips ORDER BY id").all().map((row) => row.path), [join(second, "voice", "one.m4a"), join(second, "voice", "two.m4a")]);
  moved.close();
});
