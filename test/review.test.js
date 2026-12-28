import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createPushSender } from "../src/apns.js";
import { createApp } from "../src/app.js";
import { createSafety } from "../src/safety.js";

/** Alerts that must reach someone, and news that must not get lost. */
let server, db, base;
const MINUTE = 60_000;

async function call(who, path, body, { method = body ? "POST" : "GET", headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body), headers: { ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers } });
  return { status: response.status, ...await response.json().catch(() => ({})) };
}
async function person(displayName) {
  const { user, session } = await call(null, "/v1/auth/dev", { displayName });
  return { id: user.id, token: session.accessToken };
}
async function pair(a, b) {
  const room = (await call(a, "/v1/rooms", {})).room.id;
  await call(b, "/v1/invites/accept", { code: (await call(a, `/v1/rooms/${room}/invites`, {})).invite.code });
  return room;
}

before(async () => {
  ({ server, db } = createApp({ dataDir: mkdtempSync(join(tmpdir(), "soulbeat-review-")), reach: { key: "k", openToApple: true } }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });

/** The safety part alone, with a clock that can be moved. Made again, it is a server that was restarted. */
async function alarm() {
  const [a, b] = [await person("Ann"), await person("Ben")];
  const room = await pair(a, b), clock = { at: Date.now() }, told = [];
  await call(a, "/v1/safety/contacts", { viewers: [b.id], roomId: room }, { method: "PUT" });
  const make = () => createSafety({
    db, dataDir: mkdtempSync(join(tmpdir(), "soulbeat-review-")), now: () => clock.at, allow: () => true, blockedEitherWay: () => false, sharedRoom: () => room, publishTo() {},
    alerts: { alert: async () => true, server: () => "" }, appendEvent: (_room, _actor, type) => told.push(type), notify: () => told.push("notice"), ring: () => told.push("bell"),
  });
  const ask = async (safety, who, method, path, body) => {
    let answer;
    await safety.handle({ req: Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), res: { writeHead() {}, end(text) { answer = JSON.parse(text); } }, method, path, url: new URL(path, base), user: who });
    return answer;
  };
  /** What people are told while time passes. The phone keeps sending, unless it is `silent`. */
  const pass = (safety, minutes, silent = false) => {
    told.length = 0;
    for (let step = 0; step < minutes * 6; step += 1) {
      clock.at += 10_000;
      if (!silent) db.prepare("UPDATE sos SET last_at = ? WHERE user_id = ? AND ended_at IS NULL").run(clock.at, a.id);
      safety.sweep();
    }
    return [...told];
  };
  return { a, b, told, make, ask, pass };
}

test("the button pressed again, after nothing came for a while, is a new cry for help", async () => {
  const { a, b, told, make, ask, pass } = await alarm(), safety = make();
  const { item } = await ask(safety, a, "POST", "/v1/safety", { practice: false });
  assert.deepEqual(told, ["sos.started", "bell"]);
  await ask(safety, b, "GET", `/v1/safety/${item.id}`);
  assert.deepEqual(pass(safety, 5), []);
  // The app started again at once: the same recording goes on, and nobody has to hear of it.
  assert.equal((await ask(safety, a, "POST", "/v1/safety", { practice: false })).item.id, item.id);
  assert.deepEqual(told, []);

  pass(safety, 60, true);
  told.length = 0;
  assert.equal((await ask(safety, a, "POST", "/v1/safety", { practice: false })).item.id, item.id);
  assert.deepEqual(told, ["sos.started", "bell"]);
  // Until they look, as with the first one.
  assert.ok(pass(safety, 2).includes("bell"));
  await ask(safety, b, "GET", `/v1/safety/${item.id}`);
  assert.deepEqual(pass(safety, 3), []);
});

test("who has looked or hung up is not rung again after a restart of the server", async () => {
  const { a, b, make, ask, pass } = await alarm(), safety = make();
  const { item } = await ask(safety, a, "POST", "/v1/safety", { practice: false });
  assert.deepEqual(pass(safety, 1), ["notice", "bell"]);
  await ask(safety, b, "POST", `/v1/safety/${item.id}/declined`, {});
  const second = make(), later = pass(second, 3);
  assert.ok(later.includes("notice") && !later.includes("bell"), later.join());
  await ask(second, b, "GET", `/v1/safety/${item.id}`);
  assert.deepEqual(pass(make(), 3), []);
});

test("only a phone that records right now for its owner's safety stays silent in an alert", async () => {
  const b = await person("Ben");
  const push = createPushSender({ db, now: Date.now, appleKey: { current: () => ({ keyId: "x" }), token: () => "x" } });
  const reason = async ({ practice = 0, last = 0, loud = true } = {}) => {
    db.prepare("DELETE FROM sos WHERE user_id = ?").run(b.id);
    db.prepare("INSERT INTO sos (id, user_id, viewers, practice, started_at, last_at) VALUES (?, ?, '[]', ?, ?, ?)").run(`own-${b.id}`, b.id, practice, Date.now() - last, Date.now() - last);
    return (await push.notify(b.id, { title: "x", body: "x", loud })).reason;
  };
  assert.equal(await reason(), "quiet");
  assert.equal(await reason({ practice: 1, loud: false }), "quiet");
  // Trying the button out, or a recording that broke off long ago, must not hide that someone else needs help.
  assert.equal(await reason({ practice: 1 }), undefined);
  assert.equal(await reason({ last: 60 * MINUTE }), undefined);
  push.close();
});

test("one's own recordings can still be found after leaving the room", async () => {
  const [a, b, c] = [await person("Ann"), await person("Ben"), await person("Cleo")];
  const one = await pair(a, b), two = await pair(a, c);
  await call(a, "/v1/safety/contacts", { viewers: [b.id], roomId: one }, { method: "PUT" });
  const { item } = await call(a, "/v1/safety", {});
  await call(a, `/v1/safety/${item.id}/end`, {});
  const listed = async (who) => (await call(who, `/v1/safety?roomId=${two}`)).items.map((one) => one.id);
  assert.deepEqual([await listed(a), await listed(c)], [[], []]);
  await call(a, `/v1/rooms/${one}/leave`, {});
  assert.deepEqual([await listed(a), await listed(c)], [[item.id], []]);
});

test("news that someone may not see does not hide what comes after it, however much it is", async () => {
  const [a, b] = [await person("Ann"), await person("Ben")];
  const room = await pair(a, b);
  const add = db.prepare("INSERT INTO events (room_id, actor_id, type, payload, created_at) VALUES (?, ?, 'care.alert', ?, ?)");
  const last = () => Number(db.prepare("SELECT max(revision) AS last FROM events").get().last);
  const start = last();
  for (let time = 0; time < 450; time += 1) add.run(room, a.id, db.seal(JSON.stringify({ to: a.id })), Date.now());
  await call(a, `/v1/rooms/${room}/reactions`, { kind: "kiss" });
  for (const way of ["events", "poll"]) assert.deepEqual((await call(b, `/v1/rooms/${room}/${way}?after=${start}`)).events.map((event) => event.type), ["reaction"], way);

  // An open stream brings everything that was missed before it goes on with what is new.
  for (let time = 0; time < 250; time += 1) add.run(room, a.id, db.seal("{}"), Date.now());
  const link = new AbortController(), expected = last() - start - 450;
  const response = await fetch(`${base}/v1/rooms/${room}/stream?after=${start}`, { headers: { authorization: `Bearer ${b.token}` }, signal: link.signal });
  let text = "";
  for await (const part of response.body) { text += Buffer.from(part); if (text.split("data: ").length > 200) break; }
  link.abort();
  assert.equal(text.split("data: ").length - 1, expected);
});

test("with an open server, an account with only a name still needs the key from outside", async () => {
  const guest = { "cf-connecting-ip": "203.0.113.9" }, eve = await person("Eve");
  const visit = async (headers) => { const { status, error } = await call(eve, "/v1/rooms", undefined, { headers }); return error?.code ?? status; };
  assert.deepEqual([await visit(guest), await visit({ ...guest, "x-soulbeat-key": "k" }), await visit({})], ["server_key_required", 200, 200]);
  db.prepare("UPDATE users SET apple_sub = 'apple-eve' WHERE id = ?").run(eve.id);
  assert.equal(await visit(guest), 200);
});
