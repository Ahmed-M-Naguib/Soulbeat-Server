import { readFileSync } from "node:fs";
import { createPrivateKey, sign } from "node:crypto";
import http2 from "node:http2";

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

export function createPushSender(db) {
  const keyId = process.env.APNS_KEY_ID;
  const teamId = process.env.APNS_TEAM_ID;
  const keyPath = process.env.APNS_KEY_PATH;
  const phoneTopic = process.env.APNS_PHONE_TOPIC || "app.soulbeat.phone";
  const watchTopic = process.env.APNS_WATCH_TOPIC || "app.soulbeat.phone.watchapp";
  const host = process.env.APNS_URL
    || (process.env.APNS_PRODUCTION === "1" ? "https://api.push.apple.com" : "https://api.development.push.apple.com");
  const enabled = Boolean(keyId && teamId && keyPath);
  let cachedToken = null;
  let cachedAt = 0;

  function providerToken() {
    const now = Math.floor(Date.now() / 1000);
    if (cachedToken && now - cachedAt < 50 * 60) return cachedToken;
    const header = base64url(JSON.stringify({ alg: "ES256", kid: keyId }));
    const claims = base64url(JSON.stringify({ iss: teamId, iat: now }));
    const unsigned = `${header}.${claims}`;
    const key = createPrivateKey(readFileSync(keyPath));
    const signature = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
    cachedToken = `${unsigned}.${signature.toString("base64url")}`;
    cachedAt = now;
    return cachedToken;
  }

  function sendOne(device, title, body, page, urgent) {
    const authorization = `bearer ${providerToken()}`;
    return new Promise((resolve) => {
      const client = http2.connect(host);
      client.on("error", () => resolve(0));
      const payload = JSON.stringify({
        aps: {
          alert: { title, body },
          sound: "default",
          // Breaks through a Focus, if this device allows it.
          ...(urgent && device.time_sensitive ? { "interruption-level": "time-sensitive" } : {}),
        },
        page,
      });
      const request = client.request({
        ":method": "POST",
        ":path": `/3/device/${device.token}`,
        authorization,
        "apns-topic": device.platform === "watch" ? watchTopic : phoneTopic,
        "apns-push-type": "alert",
        "apns-priority": "10",
      });
      let status = 0;
      request.on("response", (headers) => {
        status = Number(headers[":status"] || 0);
      });
      request.on("close", () => {
        client.close();
        if (status === 410) {
          db.prepare("DELETE FROM devices WHERE token = ?").run(device.token);
        }
        resolve(status);
      });
      request.on("error", () => {
        client.close();
        resolve(0);
      });
      request.end(payload);
    });
  }

  async function notifyUser(userId, title, body, page = "us", urgent = false) {
    if (!enabled) return { delivered: false, reason: "apns_unconfigured" };
    const user = db.prepare("SELECT availability FROM users WHERE id = ?").get(userId);
    if (!user || user.availability === "quiet" || user.availability === "hidden") {
      return { delivered: false, reason: "quiet" };
    }
    const devices = db.prepare("SELECT token, platform, time_sensitive FROM devices WHERE user_id = ?").all(userId);
    try {
      await Promise.all(devices.map((device) => sendOne(device, title, body, page, urgent)));
    } catch (error) {
      console.error("Push failed:", error.message);
      return { delivered: false, reason: "apns_error" };
    }
    return { delivered: devices.length > 0 };
  }

  return { enabled, notifyUser };
}
