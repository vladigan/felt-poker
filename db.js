const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'felt.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE, pass_hash TEXT,
  balance INTEGER DEFAULT 0, invite_code TEXT UNIQUE, referred_by INTEGER,
  is_admin INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER);
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE, name TEXT, sb INTEGER, bb INTEGER,
  min_buy INTEGER, max_buy INTEGER, max_seats INTEGER, is_private INTEGER DEFAULT 1,
  created_by INTEGER, created_at INTEGER);
CREATE TABLE IF NOT EXISTS seats (room_id INTEGER, seat INTEGER, user_id INTEGER, stack INTEGER,
  PRIMARY KEY (room_id, seat));
CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY, user_id INTEGER, delta INTEGER,
  reason TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS hands (id INTEGER PRIMARY KEY, room_id INTEGER, hand_no INTEGER, pot INTEGER,
  rake INTEGER, players TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY, kind TEXT, body TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS chip_requests (id INTEGER PRIMARY KEY, user_id INTEGER, amount INTEGER, note TEXT,
  status TEXT DEFAULT 'pending', ts INTEGER, decided_ts INTEGER);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS link_tokens (token TEXT PRIMARY KEY, user_id INTEGER, kind TEXT, expires INTEGER);
`);
// migrations for rooms created before rake existed
for (const col of ['rake_pct REAL', 'rake_cap INTEGER', "game TEXT DEFAULT 'holdem'", "kind TEXT DEFAULT 'cash'"]) { try { db.exec(`ALTER TABLE rooms ADD COLUMN ${col}`); } catch {} }
try { db.exec('ALTER TABLE sessions ADD COLUMN created INTEGER'); } catch {}
for (const col of ['board TEXT', 'game TEXT', 'sng_pot INTEGER']) { try { db.exec(`ALTER TABLE hands ADD COLUMN ${col}`); } catch {} }
for (const col of ['tg_chat_id TEXT', 'tg_username TEXT', 'muted INTEGER DEFAULT 0', 'avatar TEXT']) { try { db.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch {} }
const getSetting = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value;
const setSetting = (k, v) => db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run(k, v);
function newToken(userId, kind, ttlMs) {
  const t = crypto.randomBytes(12).toString('base64url');
  db.prepare('DELETE FROM link_tokens WHERE expires<?').run(Date.now());
  db.prepare('INSERT INTO link_tokens (token,user_id,kind,expires) VALUES (?,?,?,?)').run(t, userId, kind, Date.now() + ttlMs);
  return t;
}
function useToken(t, kind) {
  const r = db.prepare('SELECT * FROM link_tokens WHERE token=? AND kind=? AND expires>=?').get(t, kind, Date.now());
  if (r) db.prepare('DELETE FROM link_tokens WHERE token=?').run(t);
  return r;
}
function sessionFor(userId) { const token = crypto.randomBytes(24).toString('hex'); q.newSession.run(token, userId, Date.now()); return token; }
const SESSION_TTL = 30 * 86400e3;
const userForToken = t => t ? q.session.get(String(t), Date.now() - SESSION_TTL) : null;


const code = (n = 6) => crypto.randomBytes(8).toString('base64url').replace(/[-_]/g, '').slice(0, n).toUpperCase();
const now = () => Date.now();

const q = {
  userById: db.prepare('SELECT * FROM users WHERE id=?'),
  userByName: db.prepare('SELECT * FROM users WHERE username=?'),
  userByInvite: db.prepare('SELECT * FROM users WHERE invite_code=?'),
  insertUser: db.prepare('INSERT INTO users (username,pass_hash,balance,invite_code,referred_by,is_admin,created_at) VALUES (?,?,?,?,?,?,?)'),
  addBal: db.prepare('UPDATE users SET balance=balance+? WHERE id=?'),
  log: db.prepare('INSERT INTO ledger (user_id,delta,reason,ts) VALUES (?,?,?,?)'),
  // sessions last 30 days; older rows (and pre-expiry rows) are treated as expired
  session: db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.created>?'),
  newSession: db.prepare('INSERT INTO sessions (token,user_id,created) VALUES (?,?,?)'),
  dropSession: db.prepare('DELETE FROM sessions WHERE token=?'),
  dropUserSessions: db.prepare('DELETE FROM sessions WHERE user_id=? AND token!=?'),
  rooms: db.prepare('SELECT * FROM rooms ORDER BY id'),
  roomByCode: db.prepare('SELECT * FROM rooms WHERE code=?'),
  insertRoom: db.prepare('INSERT INTO rooms (code,name,sb,bb,min_buy,max_buy,max_seats,is_private,created_by,created_at,rake_pct,rake_cap,game,kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
  insertHand: db.prepare('INSERT INTO hands (room_id,hand_no,pot,rake,players,ts,board,game,sng_pot) VALUES (?,?,?,?,?,?,?,?,?)'),
  house: db.prepare('SELECT * FROM users WHERE is_admin=1 ORDER BY id LIMIT 1'),
  setSeat: db.prepare('INSERT OR REPLACE INTO seats (room_id,seat,user_id,stack) VALUES (?,?,?,?)'),
  clearSeat: db.prepare('DELETE FROM seats WHERE room_id=? AND seat=?'),
  allSeats: db.prepare('SELECT * FROM seats'),
  users: db.prepare('SELECT id,username,balance,invite_code,referred_by,is_admin,created_at,muted,tg_username FROM users ORDER BY id'),
  ledger: db.prepare('SELECT l.*, u.username FROM ledger l JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 200'),
};

function createUser(username, password, referredBy = null, isAdmin = 0) {
  const info = q.insertUser.run(username, bcrypt.hashSync(password, 10), 0, code(), referredBy, isAdmin, now());
  return q.userById.get(info.lastInsertRowid);
}

// Move chips between a user's balance and the table. Every change is logged.
const adjust = db.transaction((userId, delta, reason) => {
  const u = q.userById.get(userId);
  if (!u) throw new Error('No such user');
  if (u.balance + delta < 0) throw new Error('Not enough chips');
  q.addBal.run(delta, userId);
  q.log.run(userId, delta, reason, now());
  return u.balance + delta;
});

function login(username, password) {
  const u = q.userByName.get(username);
  if (!u || !bcrypt.compareSync(password, u.pass_hash)) return null;
  const token = crypto.randomBytes(24).toString('hex');
  q.newSession.run(token, u.id, Date.now());
  return { token, user: u };
}

// On boot, anything left on a table (crash/redeploy) goes back to balances.
function refundAllSeats() {
  const tx = db.transaction(() => {
    for (const s of q.allSeats.all()) {
      if (s.stack > 0) { q.addBal.run(s.stack, s.user_id); q.log.run(s.user_id, s.stack, `refund seat room ${s.room_id} (restart)`, now()); }
    }
    db.exec('DELETE FROM seats');
  });
  tx();
}

module.exports = { userForToken, db, q, code, createUser, adjust, login, refundAllSeats, getSetting, setSetting, newToken, useToken, sessionFor };
