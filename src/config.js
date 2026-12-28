import { fileURLToPath } from "node:url";

export const config = {
  port: Number(process.env.PORT || 8787),
  host: process.env.HOST || "0.0.0.0",
  dataDir: process.env.DATA_DIR || fileURLToPath(new URL("../data", import.meta.url)),
  /** A fixed address, such as https://love.example.org, for servers with a domain of their own. */
  publicUrl: (process.env.PUBLIC_URL || "").replace(/\/+$/, "") || null,
  accessTtlSec: 60 * 60,
  refreshTtlSec: 60 * 60 * 24 * 30,
  inviteTtlSec: 60 * 60 * 24,
  presenceTimeoutSec: 30,
  // How long a closed connection may stay away before the person counts as gone.
  goneAfterMs: 2_500,
  repollGraceMs: 6_000,
  // Live voice and video wait longer: phones often change networks while someone speaks.
  liveGraceMs: 20_000,
  focusMaxMs: 12 * 60 * 60 * 1000,
  pollTimeoutMs: 25_000,
  reactionRateLimit: { windowMs: 10_000, max: 8 },
  attentionRateLimit: { windowMs: 60_000, max: 3 },
  hapticRateLimit: { windowMs: 10_000, max: 6 },
  tapRateLimit: { windowMs: 10_000, max: 24 },
  touchRateLimit: { windowMs: 1_000, max: 24 },
  allowedReactions: [
    "heart", "kiss", "smile", "laugh", "surprise", "hug", "wave", "yes", "no",
    "fire", "sad", "thinking", "sleepy", "thanks", "attention",
    "love", "wink", "blush", "cool", "cry", "angry", "clap", "party",
    "sparkle", "eyes", "pleading", "star", "moon", "sun", "coffee", "ok",
    "melting", "heartHands", "relieved", "smirk",
  ],
  allowedHaptics: ["here", "thinking", "love", "attention", "knock", "hug", "tickle", "breathe"],
  pages: ["us", "feelings", "draw", "media", "talk", "notes", "today", "care", "reminders", "touches", "settings", "mirror", "safety"],
  /** How many people a room can ever have. What they share stays theirs, so a new person needs a new room. */
  roomCap: 2,
  joinRateLimit: { windowMs: 60_000, max: 10 },
  // A recorded conversation can be long.
  voiceMaxBytes: 40_000_000,
  stickerMaxBytes: 4_000_000,
  stickersPerRoom: 200,
  audioChunkMaxBytes: 64_000,
  mediaMaxBytes: 12_000_000,
  mediaRateLimit: { windowMs: 10_000, max: 20 },
  videoChunkMaxBytes: 2_000_000,
  // Free tunnels pass at most 100 MB at once, so films arrive in parts.
  videoPartMaxBytes: 12_000_000,
  videoMaxBytes: 1_500_000_000,
  soundMaxMs: 15_500,
  // Sounds for notifications: 1.5 seconds, and a little room for rounding.
  tuneMaxMs: 1_550,
  tuneMaxBytes: 400_000,
  tunesPerRoom: 20,
  sosSegmentMaxBytes: 12_000_000,
  termsVersion: "2026-12-28.5",
  /** Accounts that need only a name. "0" is for a server that everyone may use: then people sign in with Apple, and no server key is needed. */
  testAccounts: process.env.TEST_ACCOUNTS !== "0",
  signInRateLimit: { windowMs: 60_000, max: 20 },
  appleAudiences: ["app.soulbeat.phone", "app.soulbeat.phone.watchapp"],
};
