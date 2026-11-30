const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dir, { recursive: true });

const db = new Database(path.join(dir, 'rmcloud.db'));
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS shops (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_seen TEXT
  );
  CREATE TABLE IF NOT EXISTS records (
    shop_id INTEGER NOT NULL,
    tbl TEXT NOT NULL,
    key TEXT NOT NULL,
    data TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, tbl, key)
  ) WITHOUT ROWID;
`);

// Added later: archived rows (from Archive.mdb) and the time the first full upload finished.
const has = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c);
if (!has('records', 'archived')) db.exec('ALTER TABLE records ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
if (!has('shops', 'ready_at')) db.exec('ALTER TABLE shops ADD COLUMN ready_at TEXT');

// Two-way sync: who created and last changed each record, a change counter per shop for the download feed,
// the devices (installs) of each shop, and ids handed out when two devices created the same id.
if (!has('shops', 'seq')) db.exec('ALTER TABLE shops ADD COLUMN seq INTEGER NOT NULL DEFAULT 0');
if (!has('records', 'origin')) db.exec('ALTER TABLE records ADD COLUMN origin TEXT');
if (!has('records', 'changed_by')) db.exec('ALTER TABLE records ADD COLUMN changed_by TEXT');
if (!has('records', 'seq')) db.exec('ALTER TABLE records ADD COLUMN seq INTEGER NOT NULL DEFAULT 0');
db.exec(`
  CREATE INDEX IF NOT EXISTS records_seq ON records (shop_id, seq);
  CREATE TABLE IF NOT EXISTS devices (
    shop_id INTEGER NOT NULL,
    id TEXT NOT NULL,
    name TEXT,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (shop_id, id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS id_map (
    shop_id INTEGER NOT NULL,
    device_id TEXT NOT NULL,
    tbl TEXT NOT NULL,
    old_key TEXT NOT NULL,
    new_key TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, device_id, tbl, old_key)
  ) WITHOUT ROWID;
`);

module.exports = db;
