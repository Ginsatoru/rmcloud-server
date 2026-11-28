// Usage: node scripts/add-shop.js "Clearwater Pty Ltd"
// Prints the API key once. Only its hash is stored.
const crypto = require('crypto');
const db = require('../db');

const name = process.argv[2];
if (!name) { console.error('Usage: node scripts/add-shop.js "Shop name"'); process.exit(1); }

const key = crypto.randomBytes(32).toString('hex');
db.prepare('INSERT INTO shops (name, key_hash, created_at) VALUES (?, ?, ?)')
  .run(name, crypto.createHash('sha256').update(key).digest('hex'), new Date().toISOString());
console.log(`Shop: ${name}\nAPI key: ${key}`);
