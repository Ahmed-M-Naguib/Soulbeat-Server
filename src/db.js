import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { prepareRooms, rememberSounds } from "./apart.js";
import { config } from "./config.js";
import { openVault, readThrough, sealDatabase } from "./vault.js";

export function openDatabase(dataDir = config.dataDir) {
  const vault = openVault(dataDir);
  const db = new DatabaseSync(join(dataDir, "soulbeat.sqlite"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      apple_sub TEXT UNIQUE,
      display_name TEXT NOT NULL,
      availability TEXT NOT NULL DEFAULT 'available',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      access_token TEXT PRIMARY KEY,
      refresh_token TEXT UNIQUE NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      access_expires_at INTEGER NOT NULL,
      refresh_expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS memberships (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      accepted_by TEXT,
      revoked INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS presence (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      room_id TEXT,
      availability TEXT NOT NULL,
      last_seen_at INTEGER NOT NULL,
      app_state TEXT NOT NULL DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS events (
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      actor_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS blocks (
      blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (blocker_id, blocked_id)
    );

    CREATE TABLE IF NOT EXISTS voice_mutes (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      muted_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, muted_id)
    );

    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stickers (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS circles (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      places TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS receipts (
      revision INTEGER NOT NULL REFERENCES events(revision) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      arrived_at INTEGER NOT NULL,
      seen_at INTEGER,
      PRIMARY KEY (revision, user_id)
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS note_items (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      done_at INTEGER,
      done_by TEXT REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS drawings (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '',
      kept_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      canvas TEXT NOT NULL,
      kept_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS canvas_bases (
      room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      canvas TEXT NOT NULL,
      drawing_id TEXT REFERENCES drawings(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      snooze_until INTEGER,
      updated_at INTEGER NOT NULL,
      assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS voice_clips (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      duration_ms INTEGER NOT NULL,
      path TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS health_consents (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      partner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      metric TEXT NOT NULL,
      granted INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, partner_id, metric)
    );

    CREATE TABLE IF NOT EXISTS health_summaries (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      partner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, partner_id, day)
    );

    CREATE TABLE IF NOT EXISTS devices (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT,
      text TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS palettes (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      palette TEXT,
      offer TEXT,
      offer_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      offer_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS body_log (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      day TEXT NOT NULL,
      value REAL NOT NULL,
      added_by TEXT NOT NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, kind, day)
    );

    CREATE TABLE IF NOT EXISTS live_heart (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      partner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bpm REAL NOT NULL,
      sampled_at INTEGER NOT NULL,
      PRIMARY KEY (owner_id, partner_id)
    );

    CREATE TABLE IF NOT EXISTS care_rules (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subject_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      value REAL NOT NULL,
      enabled INTEGER NOT NULL,
      PRIMARY KEY (user_id, subject_id, kind)
    );

    CREATE TABLE IF NOT EXISTS care_alerts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subject_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      reading REAL NOT NULL,
      day TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS places (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      accuracy REAL NOT NULL,
      at INTEGER NOT NULL,
      moved_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS place_shares (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      partner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_id, partner_id)
    );

    CREATE TABLE IF NOT EXISTS nearness (
      a_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      b_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      together INTEGER NOT NULL,
      apart_since INTEGER,
      PRIMARY KEY (a_id, b_id)
    );

    CREATE TABLE IF NOT EXISTS tunes (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sounds (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sos (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      viewers TEXT NOT NULL,
      practice INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      ended_at INTEGER,
      battery REAL
    );

    CREATE TABLE IF NOT EXISTS sos_segments (
      sos_id TEXT NOT NULL REFERENCES sos(id) ON DELETE CASCADE,
      track TEXT NOT NULL,
      seq INTEGER NOT NULL,
      head INTEGER NOT NULL,
      ms INTEGER NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (sos_id, track, seq)
    );

    CREATE TABLE IF NOT EXISTS sos_places (
      sos_id TEXT NOT NULL REFERENCES sos(id) ON DELETE CASCADE,
      place TEXT NOT NULL,
      at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sos_felt (
      sos_id TEXT NOT NULL REFERENCES sos(id) ON DELETE CASCADE,
      phrase TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      taken_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sos_contacts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      viewers TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sos_outside (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      topic TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS watch_handoffs (
      code TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_events_room_revision ON events(room_id, revision);
    CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id);
    CREATE INDEX IF NOT EXISTS idx_care_alerts_user ON care_alerts(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_media_room ON media(room_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_reminders_room ON reminders(room_id);
  `);
  const reminderColumns = db.prepare("PRAGMA table_info(reminders)").all();
  if (!reminderColumns.some((column) => column.name === "assignee_id")) {
    db.exec("ALTER TABLE reminders ADD COLUMN assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL");
  }
  for (const [name, definition] of [["repeat", "TEXT"], ["anchor_at", "INTEGER"], ["time_zone", "TEXT"]]) {
    if (!reminderColumns.some((column) => column.name === name)) db.exec(`ALTER TABLE reminders ADD COLUMN ${name} ${definition}`);
  }
  if (!db.prepare("PRAGMA table_info(devices)").all().some((column) => column.name === "time_sensitive")) {
    db.exec("ALTER TABLE devices ADD COLUMN time_sensitive INTEGER NOT NULL DEFAULT 0");
  }
  if (!db.prepare("PRAGMA table_info(presence)").all().some((column) => column.name === "focused_at")) {
    db.exec("ALTER TABLE presence ADD COLUMN focused_at INTEGER");
  }
  // Care rules replaced the single heart alert.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'heart_alerts'").get()) {
    db.exec(`
      BEGIN;
      INSERT OR IGNORE INTO care_rules (user_id, subject_id, kind, value, enabled)
        SELECT user_id, partner_id, 'heartHigh', threshold, 1 FROM heart_alerts;
      DROP TABLE heart_alerts;
      COMMIT;
    `);
  }
  // Added later, one table at a time.
  for (const [table, name, definition] of [
    ["media", "marks", "TEXT"], ["media", "voice_ms", "INTEGER"], ["media", "duration_ms", "INTEGER"],
    ["voice_clips", "kind", "TEXT"], ["sos", "end_reason", "TEXT"], ["sos_segments", "began", "INTEGER"],
    ["sos_outside", "everything", "INTEGER NOT NULL DEFAULT 1"], ["sos_outside", "heard", "INTEGER NOT NULL DEFAULT 0"], ["sos_outside", "quiet", "TEXT"],
    ["users", "terms_version", "TEXT"], ["users", "terms_at", "INTEGER"], ["users", "apple_grant", "TEXT"],
    ["devices", "kind", "TEXT NOT NULL DEFAULT 'app'"], ["devices", "device", "TEXT"], ["devices", "quiet", "TEXT"], ["devices", "sound", "TEXT"], ["devices", "rings", "TEXT"],
    ["devices", "sandbox", "INTEGER"], ["devices", "reached_at", "INTEGER"],
    ["memberships", "seen_at", "INTEGER"], ["sos", "room_id", "TEXT"], ["sos", "answers", "TEXT"], ["sos_contacts", "room_id", "TEXT"],
  ]) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id); CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);");
  const isFirst = prepareRooms(db);
  sealDatabase(db, vault);
  // Voice messages know their whole path. After the folder moved to another place or computer, it is a different one.
  const voices = join(dataDir, "voice");
  const place = db.prepare("UPDATE voice_clips SET path = ? WHERE id = ?");
  for (const { id, path } of db.prepare("SELECT id, path FROM voice_clips").all()) {
    const here = path && join(voices, path.split(/[\\/]/).at(-1));
    if (here && here !== path) place.run(here, id);
  }
  for (const folder of ["voice", "media", "stickers"]) vault.sealFiles(join(dataDir, folder));
  readThrough(db, vault);
  db.vault = vault;
  if (isFirst) rememberSounds(db);
  return db;
}
