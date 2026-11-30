const express = require('express');
const crypto = require('crypto');
const db = require('./db');
const refs = require('./refs');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const findShop = db.prepare('SELECT id, name FROM shops WHERE key_hash = ?');
const touch = db.prepare('UPDATE shops SET last_seen = ? WHERE id = ?');

const seenDevice = db.prepare(`
  INSERT INTO devices (shop_id, id, name, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (shop_id, id) DO UPDATE SET last_seen = excluded.last_seen, name = COALESCE(excluded.name, name)`);

// Each shopfront has its own API key (only the hash is stored). Each install sends its own device id (X-Device).
function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  const shop = m && findShop.get(sha(m[1]));
  if (!shop) return res.status(401).json({ error: 'Invalid API key' });
  const now = new Date().toISOString();
  touch.run(now, shop.id);
  req.shop = shop;
  req.device = String(req.get('x-device') || 'legacy').slice(0, 64);
  seenDevice.run(shop.id, req.device, req.get('x-device-name') ? String(req.get('x-device-name')).slice(0, 100) : null, now, now);
  next();
}

app.get('/api/health', (_req, res) => res.json({ ok: true }));

// Shop name and stored record counts per table.
app.get('/api/status', auth, (req, res) => {
  const tables = db.prepare(
    'SELECT tbl AS name, SUM(deleted = 0) AS records, SUM(deleted = 1) AS deleted, MAX(updated_at) AS updated FROM records WHERE shop_id = ? GROUP BY tbl ORDER BY tbl'
  ).all(req.shop.id);
  res.json({ shop: req.shop.name, tables });
});

const upsert = db.prepare(`
  INSERT INTO records (shop_id, tbl, key, data, deleted, updated_at, archived, origin, changed_by, seq) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
  ON CONFLICT (shop_id, tbl, key) DO UPDATE SET data = excluded.data, deleted = 0, updated_at = excluded.updated_at,
    archived = MAX(archived, excluded.archived), changed_by = excluded.changed_by, seq = excluded.seq`);
const remove = db.prepare(`
  INSERT INTO records (shop_id, tbl, key, data, deleted, updated_at, origin, changed_by, seq) VALUES (?, ?, ?, '{}', 1, ?, ?, ?, ?)
  ON CONFLICT (shop_id, tbl, key) DO UPDATE SET deleted = 1, updated_at = excluded.updated_at, changed_by = excluded.changed_by, seq = excluded.seq`);
const getRecord = db.prepare('SELECT data, deleted, origin FROM records WHERE shop_id = ? AND tbl = ? AND key = ?');
const nextSeq = db.prepare('UPDATE shops SET seq = seq + 1 WHERE id = ? RETURNING seq');
const maxKey = db.prepare("SELECT MAX(CAST(key AS INTEGER)) AS m FROM records WHERE shop_id = ? AND tbl = ? AND key NOT LIKE 'h%'");
const getMap = db.prepare('SELECT new_key FROM id_map WHERE shop_id = ? AND device_id = ? AND tbl = ? AND old_key = ? AND done = 0');
const addMap = db.prepare('INSERT OR REPLACE INTO id_map (shop_id, device_id, tbl, old_key, new_key, done, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)');

const refsByTable = new Map();
for (const r of refs) {
  const t = r.table.toLowerCase();
  if (!refsByTable.has(t)) refsByTable.set(t, []);
  refsByTable.get(t).push(r);
}
const field = (data, column) => Object.keys(data).find((k) => k.toLowerCase() === column.toLowerCase());
const isId = (key) => /^-?\d+$/.test(key) && Number(key) > 0; // only positive numeric ids are renumbered (0 and -1 are RM system rows)

/**
 * Applies an upload from one device.
 * 1. Links to records this device must renumber (not yet confirmed) are repointed to the new ids.
 * 2. An Added record whose id another device already used, with different data, keeps the first device's record:
 *    this device's record gets the next free id (above every id the server and the device know), and a renumber is returned.
 * 3. Data identical to what is stored is skipped, so downloaded changes are never echoed back to the other devices.
 */
const applyBatch = db.transaction((shopId, device, changes, maxIds) => {
  const now = new Date().toISOString();
  const remaps = [];
  for (const c of changes) {
    const tbl = c.table.toLowerCase();
    if (c.data) {
      for (const r of refsByTable.get(tbl) || []) {
        if (r.when && !Object.entries(r.when).every(([col, values]) => values.includes(String(c.data[field(c.data, col)] ?? '')))) continue;
        const f = field(c.data, r.column);
        if (f == null || c.data[f] == null) continue;
        const m = getMap.get(shopId, device, r.parent.toLowerCase(), String(c.data[f]));
        if (m) c.data[f] = Number(m.new_key);
      }
    }

    let key = getMap.get(shopId, device, tbl, c.key)?.new_key ?? c.key;
    const keyField = c.col && c.data ? field(c.data, c.col) : null;
    if (keyField != null && key !== c.key) c.data[keyField] = Number(key);
    const existing = getRecord.get(shopId, c.table, key);

    if (c.kind === 'Deleted') {
      if (existing && !existing.deleted) remove.run(shopId, c.table, key, now, device, device, nextSeq.get(shopId).seq);
      continue;
    }

    let json = JSON.stringify(c.data);
    if (c.kind === 'Added' && existing && !existing.deleted && existing.origin !== device && existing.data !== json && isId(key)) {
      const newKey = String(Math.max(maxKey.get(shopId, c.table).m || 0, Number(maxIds?.[c.table]) || 0) + 1);
      addMap.run(shopId, device, tbl, key, newKey, now);
      remaps.push({ table: c.table, from: key, to: newKey });
      key = newKey;
      if (keyField != null) c.data[keyField] = Number(newKey);
      json = JSON.stringify(c.data);
    } else if (existing && !existing.deleted && existing.data === json) {
      continue;
    }

    const origin = existing && !existing.deleted && key === c.key ? existing.origin : device;
    upsert.run(shopId, c.table, key, json, now, c.archived ? 1 : 0, origin || device, device, nextSeq.get(shopId).seq);
  }
  return remaps;
});

function valid(c) {
  return c && /^[A-Za-z0-9_]{1,64}$/.test(c.table) && typeof c.key === 'string' && c.key.length > 0 && c.key.length <= 100
    && ['Added', 'Changed', 'Deleted'].includes(c.kind) && (c.kind === 'Deleted' || (c.data && typeof c.data === 'object'))
    && (c.col == null || (typeof c.col === 'string' && c.col.length <= 64));
}

// Agent upload: { changes: [{ table, key, kind, col, data }], maxIds: { table: highest local id } } up to 500 per call.
// All or nothing. Returns the renumbers this device must apply locally.
app.post('/api/sync/batch', auth, (req, res) => {
  const changes = req.body && req.body.changes;
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > 500 || !changes.every(valid))
    return res.status(400).json({ error: 'Invalid batch' });
  const remaps = applyBatch(req.shop.id, req.device, changes, req.body.maxIds || {});
  notify(req.shop.id);
  res.json({ accepted: changes.length, remaps });
});

// Renumbers this device still has to apply (in case a batch response was lost), and confirming them once applied.
app.get('/api/sync/remaps', auth, (req, res) => {
  res.json({ remaps: db.prepare('SELECT tbl AS "table", old_key AS "from", new_key AS "to" FROM id_map WHERE shop_id = ? AND device_id = ? AND done = 0 ORDER BY created_at')
    .all(req.shop.id, req.device) });
});

const ackMap = db.prepare('UPDATE id_map SET done = 1 WHERE shop_id = ? AND device_id = ? AND tbl = ? AND old_key = ?');
app.post('/api/sync/remaps/ack', auth, (req, res) => {
  const items = req.body && req.body.remaps;
  if (!Array.isArray(items) || items.length > 1000) return res.status(400).json({ error: 'Invalid list' });
  db.transaction(() => { for (const i of items) ackMap.run(req.shop.id, req.device, String(i.table).toLowerCase(), String(i.from)); })();
  res.json({ ok: true });
});

// Requests waiting for a shop's next change (long polling), woken as soon as any device uploads.
const waiters = new Map();
function notify(shopId) {
  const set = waiters.get(shopId);
  if (!set) return;
  waiters.delete(shopId);
  for (const wake of set) wake();
}

// Download feed: changes made by the other devices since the given point (deletes included), oldest first.
// With wait=N (up to 25 s) and nothing new, the request is held open until another device uploads, then answered at once.
const feed = db.prepare(`SELECT tbl, key, data, deleted, seq FROM records
  WHERE shop_id = ? AND seq > ? AND seq <= ? AND (changed_by IS NULL OR changed_by <> ?) ORDER BY seq LIMIT ?`);
app.get('/api/sync/changes', auth, (req, res) => {
  const since = Math.max(parseInt(req.query.since, 10) || 0, 0);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 1000);
  const deadline = Date.now() + Math.min(Math.max(parseInt(req.query.wait, 10) || 0, 0), 25) * 1000;
  const answer = () => {
    if (res.writableEnded || res.destroyed) return;
    const latest = db.prepare('SELECT seq FROM shops WHERE id = ?').get(req.shop.id).seq;
    const rows = feed.all(req.shop.id, since, latest, req.device, limit);
    if (rows.length === 0 && Date.now() < deadline) {
      if (!waiters.has(req.shop.id)) waiters.set(req.shop.id, new Set());
      const set = waiters.get(req.shop.id);
      const timer = setTimeout(() => { set.delete(wake); answer(); }, deadline - Date.now());
      const wake = () => { clearTimeout(timer); answer(); };
      set.add(wake);
      res.on('close', () => { clearTimeout(timer); set.delete(wake); });
      return;
    }
    res.json({
      changes: rows.map((r) => ({ table: r.tbl, key: r.key, deleted: !!r.deleted, data: r.deleted ? null : JSON.parse(r.data), seq: r.seq })),
      next: rows.length === limit ? rows[rows.length - 1].seq : latest
    });
  };
  answer();
});

// Links between tables, for repointing ids on the agent side.
app.get('/api/schema/refs', auth, (_req, res) => res.json({ refs }));

// The agent says the first full upload (Recent and Archive) is complete. Restores are refused until then.
const markReady = db.prepare('UPDATE shops SET ready_at = ? WHERE id = ? AND ready_at IS NULL');
app.post('/api/sync/ready', auth, (req, res) => {
  markReady.run(new Date().toISOString(), req.shop.id);
  res.json({ ok: true });
});

// Restore (new laptop): table list with record counts, then rows page by page.
app.get('/api/pull/tables', auth, (req, res) => {
  const tables = db.prepare(
    'SELECT tbl AS name, SUM(archived = 0) AS recent, SUM(archived = 1) AS archived FROM records WHERE shop_id = ? AND deleted = 0 GROUP BY tbl ORDER BY tbl'
  ).all(req.shop.id);
  const ready = !!db.prepare('SELECT ready_at FROM shops WHERE id = ?').get(req.shop.id).ready_at;
  res.json({ shop: req.shop.name, ready, seq: db.prepare('SELECT seq FROM shops WHERE id = ?').get(req.shop.id).seq, tables });
});

const pullRows = db.prepare(
  'SELECT key, data FROM records WHERE shop_id = ? AND tbl = ? AND deleted = 0 AND archived = ? AND key > ? ORDER BY key LIMIT ?');

app.get('/api/pull/rows', auth, (req, res) => {
  const { table, after = '' } = req.query;
  if (!/^[A-Za-z0-9_]{1,64}$/.test(table || '')) return res.status(400).json({ error: 'Invalid table' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 1000);
  const rows = pullRows.all(req.shop.id, table, req.query.archived === '1' ? 1 : 0, String(after), limit)
    .map((r) => ({ key: r.key, data: JSON.parse(r.data) }));
  res.json({ rows, next: rows.length === limit ? rows[rows.length - 1].key : null });
});

app.use((err, _req, res, _next) => {
  console.error(err.message);
  res.status(err.status || 500).json({ error: err.status ? 'Bad request' : 'Server error' });
});

const port = process.env.PORT || 3100;
app.listen(port, '127.0.0.1', () => console.log(`rmcloud-server listening on 127.0.0.1:${port}`));
