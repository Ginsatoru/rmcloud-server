const express = require('express');
const crypto = require('crypto');
const db = require('./db');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const findShop = db.prepare('SELECT id, name FROM shops WHERE key_hash = ?');
const touch = db.prepare('UPDATE shops SET last_seen = ? WHERE id = ?');

// Each shopfront has its own API key (only the hash is stored).
function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  const shop = m && findShop.get(sha(m[1]));
  if (!shop) return res.status(401).json({ error: 'Invalid API key' });
  touch.run(new Date().toISOString(), shop.id);
  req.shop = shop;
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
  INSERT INTO records (shop_id, tbl, key, data, deleted, updated_at, archived) VALUES (?, ?, ?, ?, 0, ?, ?)
  ON CONFLICT (shop_id, tbl, key) DO UPDATE SET data = excluded.data, deleted = 0, updated_at = excluded.updated_at,
    archived = MAX(archived, excluded.archived)`);
const remove = db.prepare(`
  INSERT INTO records (shop_id, tbl, key, data, deleted, updated_at) VALUES (?, ?, ?, '{}', 1, ?)
  ON CONFLICT (shop_id, tbl, key) DO UPDATE SET deleted = 1, updated_at = excluded.updated_at`);

const applyBatch = db.transaction((shopId, changes) => {
  const now = new Date().toISOString();
  for (const c of changes) {
    if (c.kind === 'Deleted') remove.run(shopId, c.table, c.key, now);
    else upsert.run(shopId, c.table, c.key, JSON.stringify(c.data), now, c.archived ? 1 : 0);
  }
});

function valid(c) {
  return c && /^[A-Za-z0-9_]{1,64}$/.test(c.table) && typeof c.key === 'string' && c.key.length > 0 && c.key.length <= 100
    && ['Added', 'Changed', 'Deleted'].includes(c.kind) && (c.kind === 'Deleted' || (c.data && typeof c.data === 'object'));
}

// Agent upload: { changes: [{ table, key, kind, data }] } up to 500 per call. All or nothing.
app.post('/api/sync/batch', auth, (req, res) => {
  const changes = req.body && req.body.changes;
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > 500 || !changes.every(valid))
    return res.status(400).json({ error: 'Invalid batch' });
  applyBatch(req.shop.id, changes);
  res.json({ accepted: changes.length });
});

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
  res.json({ shop: req.shop.name, ready, tables });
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
