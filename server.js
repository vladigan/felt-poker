const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { db, q, code, createUser, adjust, login, refundAllSeats, getSetting, setSetting, useToken, sessionFor, userForToken } = require('./db');
const tg = require('./telegram');
const duels = require('./duels');
const bcrypt = require('bcryptjs');
const { Table } = require('./engine');
const agents = require('./agents');

const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });
app.use(express.json({ limit: '20kb' }));
app.set('trust proxy', 'loopback');
app.use((req, res, next) => {
  res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), geolocation=()' });
  next();
});
// simple in-memory rate limiter: key -> recent timestamps
const hits = new Map();
const limited = (key, max, windowMs) => {
  const now = Date.now(), arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(key, arr); return arr.length > max;
};
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3);
// remember the public address (for links the Telegram bot sends)
app.use((req, res, next) => {
  if (!getSetting('public_url') && req.headers.host && !/^(localhost|127\.)/.test(req.headers.host))
    setSetting('public_url', `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ---------- bootstrap: admin account + tables ----------
refundAllSeats();
const ADMIN_USER = process.env.ADMIN_USERNAME || 'house';
if (!q.userByName.get(ADMIN_USER)) {
  const pw = process.env.ADMIN_PASSWORD || 'change-me-now';
  const u = createUser(ADMIN_USER, pw, null, 1);
  console.log(`Admin "${ADMIN_USER}" created. Invite code: ${u.invite_code}`);
}
const RAKE_PCT = Number(process.env.RAKE_PCT ?? 5), RAKE_CAP_BB = Number(process.env.RAKE_CAP_BB ?? 3);
const tables = new Map(); // code -> Table
const broadcast = t => {
  for (const [, sock] of io.of('/').sockets) if (sock.data.room === t.code) sock.emit('table', t.view(sock.data.user.id));
};
const addTable = room => tables.set(room.code, new Table(room, broadcast));
for (const r of q.rooms.all()) addTable(r);
if (!tables.size) {
  const info = q.insertRoom.run(code(5), 'Main Table', 5, 10, 200, 2000, 9, 0, 1, Date.now(), RAKE_PCT, RAKE_CAP_BB * 10, 'holdem', 'cash');
  addTable(q.rooms.all().find(r => r.id === info.lastInsertRowid));
}

// ---------- REST ----------
const tokenOf = req => (req.headers.authorization || '').replace('Bearer ', '');
const auth = (req, res, next) => {
  const u = userForToken(tokenOf(req));
  if (!u) return res.status(401).json({ error: 'Log in again' });
  req.user = u; next();
};
const admin = (req, res, next) => req.user.is_admin ? next() : res.status(403).json({ error: 'House only' });
const fail = (res, e) => res.status(400).json({ error: e.message || String(e) });
const pub = u => ({ avatar: u.avatar || null, id: u.id, username: u.username, balance: u.balance, inviteCode: u.invite_code, isAdmin: !!u.is_admin, telegram: u.tg_username ? '@' + u.tg_username : (u.tg_chat_id ? 'linked' : null), telegramReady: tg.status().connected });

app.post('/api/signup', (req, res) => {
  try {
    if (limited('signup:' + req.ip, 5, 3600e3)) throw new Error('Too many sign-ups from here, try again later');
    const { username, password, invite } = req.body;
    if (!/^[A-Za-z0-9_]{3,16}$/.test(username || '')) throw new Error('Username: 3-16 letters, numbers or _');
    if ((password || '').length < 6) throw new Error('Password must be 6+ characters');
    const ref = q.userByInvite.get(String(invite || '').toUpperCase());
    if (!ref) throw new Error('Invalid invite code');
    if (q.userByName.get(username)) throw new Error('Username taken');
    createUser(username, password, ref.id);
    const s = login(username, password);
    res.json({ token: s.token, user: pub(s.user) });
  } catch (e) { fail(res, e); }
});
app.post('/api/login', (req, res) => {
  const name = String(req.body.username || '').toLowerCase();
  if (limited('login:' + req.ip, 20, 15 * 60e3) || limited('loginu:' + name, 8, 15 * 60e3))
    return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes, or use /login in the Telegram bot.' });
  const s = login(req.body.username || '', req.body.password || '');
  s ? res.json({ token: s.token, user: pub(s.user) }) : res.status(401).json({ error: 'Wrong username or password' });
});
app.get('/api/me', auth, (req, res) => res.json(pub(req.user)));
app.post('/api/logout', auth, (req, res) => { q.dropSession.run(tokenOf(req)); res.json({ ok: true }); });
app.post('/api/magic', (req, res) => {
  if (limited('magic:' + req.ip, 20, 15 * 60e3)) return res.status(429).json({ error: 'Too many attempts' });
  const t = useToken(String(req.body.token || ''), 'login');
  if (!t) return res.status(400).json({ error: 'Login link expired. Send /login to the bot again.' });
  res.json({ token: sessionFor(t.user_id), user: pub(q.userById.get(t.user_id)) });
});
const AVATARS = ['🦈','🐺','🦁','🐯','🦅','🐍','🦊','🐻','🤠','😎','👑','💎','🔥','🎩','🃏','🍀'];
app.post('/api/avatar', auth, (req, res) => {
  const a = String(req.body.avatar || ''); if (!AVATARS.includes(a)) return res.status(400).json({ error: 'Pick an avatar' });
  db.prepare('UPDATE users SET avatar=? WHERE id=?').run(a, req.user.id);
  for (const t of tables.values()) { const i = t.seatOf(req.user.id); if (i >= 0) { t.seats[i].avatar = a; broadcast(t); } }
  res.json({ ok: true });
});
app.post('/api/password', auth, (req, res) => {
  try {
    const { current, next } = req.body;
    if (!bcrypt.compareSync(String(current || ''), req.user.pass_hash)) throw new Error('Current password is wrong');
    if (String(next || '').length < 6) throw new Error('New password must be 6+ characters');
    db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(bcrypt.hashSync(String(next), 10), req.user.id);
    q.dropUserSessions.run(req.user.id, tokenOf(req)); // sign out every other device
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});
// ---- duels ----
app.get('/api/duels', auth, (req, res) => res.json(duels.list(req.user.id)));
app.post('/api/duels', auth, (req, res) => { try { duels.create(req.user, req.body); res.json({ ok: true, balance: q.userById.get(req.user.id).balance }); } catch (e) { fail(res, e); } });
app.post('/api/duels/:id/accept', auth, (req, res) => { try { res.json(duels.accept(req.user, Number(req.params.id))); } catch (e) { fail(res, e); } });
app.post('/api/duels/:id/cancel', auth, (req, res) => { try { duels.cancel(req.user, Number(req.params.id)); res.json({ ok: true }); } catch (e) { fail(res, e); } });
app.post('/api/duels/:id/bj', auth, (req, res) => { try { res.json(duels.bj(req.user, Number(req.params.id), req.body.action)); } catch (e) { fail(res, e); } });
// ---- stats ----
function statsRows(sinceTs) {
  const per = {};
  for (const h of db.prepare('SELECT players, pot, sng_pot FROM hands WHERE ts>=?').all(sinceTs)) {
    for (const p of JSON.parse(h.players)) {
      const r = per[p.name] ||= { name: p.name, net: 0, hands: 0, won: 0, biggest: 0, duels: 0, duelNet: 0, sngWins: 0 };
      r.hands++; r.net += p.net || 0;
      if ((p.won || 0) > 0) { r.won++; if (!h.sng_pot) r.biggest = Math.max(r.biggest, p.won); }
    }
  }
  for (const l of db.prepare("SELECT u.username, l.delta, l.reason FROM ledger l JOIN users u ON u.id=l.user_id WHERE l.ts>=? AND (l.reason LIKE 'duel%' OR l.reason LIKE 'sng%')").all(sinceTs)) {
    const r = per[l.username] ||= { name: l.username, net: 0, hands: 0, won: 0, biggest: 0, duels: 0, duelNet: 0, sngWins: 0 };
    if (l.reason.startsWith('duel stake') || /duel #\d+ stake/.test(l.reason)) { r.duels++; r.duelNet += l.delta; }
    else if (l.reason.startsWith('duel')) r.duelNet += l.delta;
    else if (l.reason.startsWith('sng prize') && l.reason.endsWith('#1')) r.sngWins++;
    if (l.reason.startsWith('sng')) r.net += l.delta;
  }
  return Object.values(per).map(r => ({ ...r, total: r.net + r.duelNet }));
}
app.get('/api/leaderboard', auth, (req, res) => {
  const days = Number(req.query.days) || 0;
  res.json(statsRows(days ? Date.now() - days * 86400e3 : 0).sort((a, b) => b.total - a.total));
});
app.get('/api/hands', auth, (req, res) => {
  const t = tables.get(String(req.query.room || '').toUpperCase());
  const rows = t ? db.prepare('SELECT * FROM hands WHERE room_id=? ORDER BY id DESC LIMIT 20').all(t.id)
    : db.prepare("SELECT * FROM hands WHERE players LIKE ? ORDER BY id DESC LIMIT 20").all(`%"name":"${req.user.username}"%`);
  res.json(rows.map(h => ({ id: h.id, handNo: h.hand_no, game: h.game || 'holdem', pot: h.pot || h.sng_pot, rake: h.rake, board: JSON.parse(h.board || '[]'), ts: h.ts,
    players: JSON.parse(h.players).map(p => ({ name: p.name, net: p.net, folded: p.folded, hole: p.hole, hand: p.hand, won: p.won })) })));
});
app.post('/api/telegram/link', auth, (req, res) => { try { res.json({ url: tg.linkUrl(req.user.id) }); } catch (e) { fail(res, e); } });
app.post('/api/chips/request', auth, (req, res) => { try { tg.createRequest(req.user.id, req.body.amount, req.body.note); res.json({ ok: true }); } catch (e) { fail(res, e); } });
app.get('/api/chips/requests', auth, (req, res) => res.json(db.prepare('SELECT * FROM chip_requests WHERE user_id=? ORDER BY id DESC LIMIT 10').all(req.user.id)));
app.get('/api/rooms', auth, (req, res) => {
  res.json([...tables.values()].filter(t => !t.isPrivate || req.user.is_admin).map(t => ({
    code: t.code, name: t.name, sb: t.sb, bb: t.bb, private: t.isPrivate, game: t.game, kind: t.kind, buyIn: t.minBuy, running: !!t.sng?.started,
    players: t.seats.filter(Boolean).length, maxSeats: t.maxSeats,
  })));
});
app.post('/api/rooms', auth, (req, res) => {
  try {
    const { name, sb, bb, minBuy, maxBuy, maxSeats, isPrivate, rakePct, rakeCap, game, kind } = req.body;
    const n = v => Math.floor(Number(v));
    const k = kind === 'sng' ? 'sng' : 'cash', g = game === 'omaha' ? 'omaha' : 'holdem';
    if (!req.user.is_admin && db.prepare('SELECT COUNT(*) n FROM rooms WHERE created_by=? AND created_at>?').get(req.user.id, Date.now() - 86400e3).n >= 5)
      throw new Error('You can create 5 rooms a day');
    if (n(bb) > 1e6 || n(maxBuy) > 1e8) throw new Error('Stakes too high');
    if (!(n(sb) > 0 && n(bb) >= n(sb) && n(minBuy) > 0 && n(maxBuy) >= n(bb) * 10 && (k === 'sng' || (n(minBuy) >= n(bb) && n(maxBuy) >= n(minBuy)))))
      throw new Error(k === 'sng' ? 'Tournament: buy-in > 0 and starting stack at least 10 big blinds' : 'Check blinds and buy-ins');
    const seats = Math.min(9, Math.max(2, n(maxSeats) || 9));
    const c = code(5);
    // only the house can change rake; everyone else gets the house default
    const pct = req.user.is_admin && rakePct !== undefined && rakePct !== '' ? Math.min(20, Math.max(0, Number(rakePct))) : RAKE_PCT;
    const cap = req.user.is_admin && rakeCap ? n(rakeCap) : RAKE_CAP_BB * n(bb);
    q.insertRoom.run(c, String(name || 'Table').slice(0, 30), n(sb), n(bb), n(minBuy), n(maxBuy), seats, isPrivate === false ? 0 : 1, req.user.id, Date.now(), pct, cap, g, k);
    addTable(q.roomByCode.get(c));
    res.json({ code: c });
  } catch (e) { fail(res, e); }
});
app.get('/api/admin/users', auth, admin, (req, res) => res.json({ users: q.users.all(), ledger: q.ledger.all() }));
app.get('/api/admin/house', auth, admin, (req, res) => res.json({ ...agents.dashboard(), telegram: tg.status(),
  requests: db.prepare("SELECT r.*, u.username FROM chip_requests r JOIN users u ON u.id=r.user_id WHERE r.status='pending' ORDER BY r.id").all() }));
app.post('/api/admin/mute', auth, admin, (req, res) => {
  db.prepare('UPDATE users SET muted=? WHERE id=?').run(req.body.muted ? 1 : 0, Number(req.body.userId));
  for (const [, sk] of io.of('/').sockets) if (sk.data.user.id === Number(req.body.userId)) sk.data.user.muted = req.body.muted ? 1 : 0;
  res.json({ ok: true });
});
app.post('/api/admin/requests/:id', auth, admin, (req, res) => { try { res.json(tg.decide(Number(req.params.id), !!req.body.approve, req.user.id)); } catch (e) { fail(res, e); } });
app.post('/api/admin/telegram', auth, admin, async (req, res) => {
  try { const name = await tg.start(String(req.body.token || '').trim()); setSetting('telegram_token', String(req.body.token).trim()); res.json({ botName: name }); }
  catch (e) { fail(res, e); }
});
// one-click update: pull the latest code, then exit so systemd restarts on the new version
app.post('/api/admin/update', auth, admin, (req, res) => {
  require('child_process').exec('git pull --ff-only && npm install --omit=dev', { cwd: __dirname }, (err, out, errOut) => {
    if (err) return res.status(500).json({ error: (errOut || err.message).slice(-500) });
    res.json({ ok: true, log: out.slice(-500) });
    setTimeout(() => process.exit(0), 500);
  });
});
app.post('/api/admin/run/:agent', auth, admin, (req, res) => {
  try { res.json(agents.run(req.params.agent)); } catch (e) { fail(res, e); }
});
app.post('/api/admin/grant', auth, admin, (req, res) => {
  try {
    const amt = Math.floor(Number(req.body.amount));
    if (!amt) throw new Error('Enter an amount');
    const bal = adjust(Number(req.body.userId), amt, `house ${amt > 0 ? 'grant' : 'removal'}${req.body.note ? ': ' + req.body.note : ''}`);
    res.json({ balance: bal });
  } catch (e) { fail(res, e); }
});

// ---------- realtime ----------
io.use((sock, next) => {
  const u = userForToken(sock.handshake.auth?.token);
  if (!u) return next(new Error('auth'));
  sock.data.user = u; next();
});
io.on('connection', sock => {
  const uid = sock.data.user.id;
  const fresh = () => q.userById.get(uid);
  const reply = (cb, fn) => { try { fn(); cb?.({ ok: true, balance: fresh().balance }); } catch (e) { cb?.({ error: e.message }); } };
  const table = () => { const t = tables.get(sock.data.room); if (!t) throw new Error('Join a room first'); return t; };
  const obj = x => (x && typeof x === 'object' ? x : {});
  const spam = (kind, max, ms) => limited(`${kind}:${uid}`, max, ms);
  const safe = fn => (...a) => { try { fn(...a); } catch (e) { console.error('socket', e.message); } };

  sock.on('join', safe((c, cb) => {
    if (typeof cb !== 'function') cb = null;
    const t = tables.get(String(c || '').toUpperCase());
    if (!t) return cb?.({ error: 'Room not found' });
    if (sock.data.room) sock.leave('room:' + sock.data.room);
    sock.data.room = t.code; sock.join('room:' + t.code);
    sock.emit('table', t.view(uid));
    cb?.({ ok: true, balance: fresh().balance });
  }));
  const on = (ev, fn) => sock.on(ev, safe((p, cb) => reply(typeof cb === 'function' ? cb : null, () => {
    if (spam('act', 40, 10e3)) throw new Error('Slow down'); fn(obj(p)); })));
  on('sit', p => table().sit(fresh(), Number(p.seat), Number(p.amount)));
  on('topup', p => table().topUp(uid, Number(p.amount)));
  on('leave', () => table().leave(uid));
  on('back', () => table().setBack(uid));
  on('sitout', () => table().sitOut(uid));
  on('action', p => table().act(uid, String(p.type), p.amount));
  // push-to-talk: short voice clips relayed to everyone else in the room
  sock.on('voice', safe(p => {
    const { data, mime } = obj(p); const t = table();
    if (!data || !Buffer.isBuffer(data) || sock.data.user.muted || data.byteLength > 600000 || spam('voice', 6, 30e3)) return;
    for (const [, other] of io.of('/').sockets)
      if (other !== sock && other.data.room === t.code) other.emit('voice', { from: sock.data.user.username, data, mime: String(mime).slice(0, 60) });
  }));
  sock.on('react', safe(emoji => {
    const t = table(); if (sock.data.user.muted || !['😂','🔥','😱','👏','🤡','💀','😤','🫡'].includes(emoji)) return;
    const now = Date.now(); if (now - (sock.data.lastReact || 0) < 1500) return; sock.data.lastReact = now;
    io.to('room:' + t.code).emit('react', { name: sock.data.user.username, emoji });
  }));
  sock.on('chat', safe(text => {
    const t = table(); if (typeof text !== 'string' || !text.trim() || sock.data.user.muted || spam('chat', 8, 10e3)) return;
    t.chat.push({ name: sock.data.user.username, text: String(text).slice(0, 200) });
    if (t.chat.length > 50) t.chat.shift();
    broadcast(t);
  }));
});
setInterval(() => { for (const t of tables.values()) { try { t.sweepAway(); } catch (e) { console.error('sweep', e.message); } } }, 60e3);
// last line of defense: log instead of crashing (systemd still restarts on real crashes)
process.on('uncaughtException', e => console.error('uncaught', e));
process.on('unhandledRejection', e => console.error('unhandled', e));

agents.start(tables, duels);
duels.setOnChange(() => io.emit('duels'));
tg.start().then(n => n && console.log('Telegram bot @' + n)).catch(e => console.error(e.message));
server.listen(PORT, () => console.log(`Felt running on :${PORT}`));
