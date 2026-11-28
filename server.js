const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { db, q, code, createUser, adjust, login, refundAllSeats, getSetting, setSetting, useToken, sessionFor } = require('./db');
const tg = require('./telegram');
const { Table } = require('./engine');
const agents = require('./agents');

const PORT = process.env.PORT || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });
app.use(express.json());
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
  const info = q.insertRoom.run(code(5), 'Main Table', 5, 10, 200, 2000, 9, 0, 1, Date.now(), RAKE_PCT, RAKE_CAP_BB * 10);
  addTable(q.rooms.all().find(r => r.id === info.lastInsertRowid));
}

// ---------- REST ----------
const auth = (req, res, next) => {
  const u = q.session.get((req.headers.authorization || '').replace('Bearer ', ''));
  if (!u) return res.status(401).json({ error: 'Log in again' });
  req.user = u; next();
};
const admin = (req, res, next) => req.user.is_admin ? next() : res.status(403).json({ error: 'House only' });
const fail = (res, e) => res.status(400).json({ error: e.message || String(e) });
const pub = u => ({ id: u.id, username: u.username, balance: u.balance, inviteCode: u.invite_code, isAdmin: !!u.is_admin, telegram: u.tg_username ? '@' + u.tg_username : (u.tg_chat_id ? 'linked' : null), telegramReady: tg.status().connected });

app.post('/api/signup', (req, res) => {
  try {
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
  const s = login(req.body.username || '', req.body.password || '');
  s ? res.json({ token: s.token, user: pub(s.user) }) : res.status(401).json({ error: 'Wrong username or password' });
});
app.get('/api/me', auth, (req, res) => res.json(pub(req.user)));
app.post('/api/magic', (req, res) => {
  const t = useToken(String(req.body.token || ''), 'login');
  if (!t) return res.status(400).json({ error: 'Login link expired. Send /login to the bot again.' });
  res.json({ token: sessionFor(t.user_id), user: pub(q.userById.get(t.user_id)) });
});
app.post('/api/telegram/link', auth, (req, res) => { try { res.json({ url: tg.linkUrl(req.user.id) }); } catch (e) { fail(res, e); } });
app.post('/api/chips/request', auth, (req, res) => { try { tg.createRequest(req.user.id, req.body.amount, req.body.note); res.json({ ok: true }); } catch (e) { fail(res, e); } });
app.get('/api/chips/requests', auth, (req, res) => res.json(db.prepare('SELECT * FROM chip_requests WHERE user_id=? ORDER BY id DESC LIMIT 10').all(req.user.id)));
app.get('/api/rooms', auth, (req, res) => {
  res.json([...tables.values()].filter(t => !t.isPrivate || req.user.is_admin).map(t => ({
    code: t.code, name: t.name, sb: t.sb, bb: t.bb, private: t.isPrivate,
    players: t.seats.filter(Boolean).length, maxSeats: t.maxSeats,
  })));
});
app.post('/api/rooms', auth, (req, res) => {
  try {
    const { name, sb, bb, minBuy, maxBuy, maxSeats, isPrivate, rakePct, rakeCap } = req.body;
    const n = v => Math.floor(Number(v));
    if (!(n(sb) > 0 && n(bb) >= n(sb) && n(minBuy) >= n(bb) && n(maxBuy) >= n(minBuy))) throw new Error('Check blinds and buy-ins');
    const seats = Math.min(9, Math.max(2, n(maxSeats) || 9));
    const c = code(5);
    // only the house can change rake; everyone else gets the house default
    const pct = req.user.is_admin && rakePct !== undefined && rakePct !== '' ? Math.min(20, Math.max(0, Number(rakePct))) : RAKE_PCT;
    const cap = req.user.is_admin && rakeCap ? n(rakeCap) : RAKE_CAP_BB * n(bb);
    q.insertRoom.run(c, String(name || 'Table').slice(0, 30), n(sb), n(bb), n(minBuy), n(maxBuy), seats, isPrivate === false ? 0 : 1, req.user.id, Date.now(), pct, cap);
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
  const u = q.session.get(sock.handshake.auth?.token || '');
  if (!u) return next(new Error('auth'));
  sock.data.user = u; next();
});
io.on('connection', sock => {
  const uid = sock.data.user.id;
  const fresh = () => q.userById.get(uid);
  const reply = (cb, fn) => { try { fn(); cb?.({ ok: true, balance: fresh().balance }); } catch (e) { cb?.({ error: e.message }); } };
  const table = () => tables.get(sock.data.room);

  sock.on('join', (c, cb) => {
    const t = tables.get(String(c || '').toUpperCase());
    if (!t) return cb?.({ error: 'Room not found' });
    sock.data.room = t.code;
    sock.emit('table', t.view(uid));
    cb?.({ ok: true, balance: fresh().balance });
  });
  sock.on('sit', ({ seat, amount }, cb) => reply(cb, () => table().sit(fresh(), seat, amount)));
  sock.on('topup', ({ amount }, cb) => reply(cb, () => table().topUp(uid, amount)));
  sock.on('leave', (_, cb) => reply(cb, () => table().leave(uid)));
  sock.on('back', (_, cb) => reply(cb, () => table().setBack(uid)));
  sock.on('sitout', (_, cb) => reply(cb, () => table().sitOut(uid)));
  sock.on('action', ({ type, amount }, cb) => reply(cb, () => table().act(uid, type, amount)));
  // push-to-talk: short voice clips relayed to everyone else in the room
  sock.on('voice', ({ data, mime }) => {
    const t = table(); if (!t || !data || sock.data.user.muted) return;
    if (data.byteLength > 600000) return;
    for (const [, other] of io.of('/').sockets)
      if (other !== sock && other.data.room === t.code) other.emit('voice', { from: sock.data.user.username, data, mime: String(mime).slice(0, 60) });
  });
  sock.on('chat', text => {
    const t = table(); if (!t || !text || sock.data.user.muted) return;
    t.chat.push({ name: sock.data.user.username, text: String(text).slice(0, 200) });
    if (t.chat.length > 50) t.chat.shift();
    broadcast(t);
  });
});

agents.start(tables);
tg.start().then(n => n && console.log('Telegram bot @' + n)).catch(e => console.error(e.message));
server.listen(PORT, () => console.log(`Felt running on :${PORT}`));
