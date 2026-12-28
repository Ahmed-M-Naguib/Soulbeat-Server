import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORDS = {
  started: "Someone needs help. Open Soulbeat now.",
  silent: "Nothing more is coming in. Everything until now is saved.",
  ended: "The safety alert has ended.",
  unconfirmed: "The recording stopped by itself. Nobody confirmed that all is well.",
  practice: "Only a practice. Nothing is wrong.",
  test: "This is how an alert arrives, also while Soulbeat is closed.",
};

/**
 * Another way to be told about a safety alert, for servers without a key for Apple's push (see `apns.js`), and as a second one next to it.
 *
 * Each person can get an address of their own at a notification service that understands ntfy (https://ntfy.sh), and
 * listen to it with that app. `settings.json` in the data folder can name another service of this kind, and more
 * addresses that hear about every real alert:
 * { "alertServer": "https://ntfy.example.org", "alertUrls": ["https://ntfy.sh/a-long-secret-name"] }.
 * What is sent never says who or where.
 */
export function createAlerts({ dataDir, send = fetch, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const isAddress = (url) => /^https?:\/\//.test(url);

  function settings() {
    try {
      const { alertUrls, alertServer } = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
      return { urls: (Array.isArray(alertUrls) ? alertUrls : []).filter(isAddress).slice(0, 5), server: isAddress(alertServer) ? alertServer : null };
    } catch { return { urls: [], server: null }; }
  }

  const server = () => (settings().server || "https://ntfy.sh").replace(/\/+$/, "");

  /** True when every address took it. */
  async function alert({ kind = "started", topics = [], everyone = false } = {}) {
    const calm = kind === "practice" || kind === "ended";
    const message = { text: WORDS[kind], priority: calm ? "default" : "urgent", tags: calm ? "heart" : "rotating_light", page: "safety" };
    const urls = [...new Set([...topics.map((topic) => `${server()}/${topic}`), ...(everyone ? settings().urls : [])])];
    const answers = await Promise.all(urls.map((url) => post(url, message, [0, 1_500, 6_000])));
    return answers.every(Boolean);
  }

  async function post(url, { text, priority, tags, page }, waits) {
    for (const wait of waits) {
      await pause(wait);
      try {
        const answer = await send(url, { method: "POST", body: text, signal: AbortSignal.timeout(8_000), headers: { title: "Soulbeat", priority, tags, click: `soulbeat://open/${page}` } });
        if (answer.ok) return true;
      } catch { /* tried again */ }
    }
    return false;
  }

  /** Everyday news for one person, such as a message. */
  const tell = (topic, { text, page, urgent = false }) => post(`${server()}/${topic}`, { text, page, priority: urgent ? "high" : "default", tags: "heart" }, [0, 3_000]);

  return { alert, tell, server };
}
