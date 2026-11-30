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

module.exports = db;
