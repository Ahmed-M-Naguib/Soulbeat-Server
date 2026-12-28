import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Extra ways to be told about a safety alert, for servers without Apple push.
 *
 * `settings.json` in the data folder: { "alertUrls": ["https://ntfy.sh/a-long-secret-name"] }.
 * Each address gets a short POST that says nothing about who or where. The headers are the ones that ntfy understands.
 */
export function createAlerts({ dataDir, send = fetch }) {
  function urls() {
    try {
      const { alertUrls } = JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"));
      return (Array.isArray(alertUrls) ? alertUrls : []).filter((url) => /^https?:\/\//.test(url)).slice(0, 5);
    } catch { return []; }
  }

  return async function alert() {
    await Promise.all(urls().map(async (url) => {
      for (const wait of [0, 2_000, 10_000]) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        try {
          const answer = await send(url, {
            method: "POST", body: "Open Soulbeat now.", signal: AbortSignal.timeout(10_000),
            headers: { title: "Soulbeat safety alert", priority: "urgent", tags: "rotating_light", click: "soulbeat://open/safety" },
          });
          if (answer.ok) return;
        } catch { /* tried again */ }
      }
    }));
  };
}
