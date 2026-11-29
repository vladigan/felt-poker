// Telegram bot: account linking, one-tap login links, chip requests with Approve/Deny for the house.
// Uses long polling, so no webhook or open port is needed. Token is set from the House panel.
const { db, q, adjust, getSetting, newToken, useToken } = require('./db');

let token = null, botName = null, offset = 0, running = false;
const api = async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json(); if (!j.ok) throw new Error(j.description || 'Telegram error'); return j.result;
};
const baseUrl = () => getSetting('public_url') || '';
const userByChat = id => db.prepare('SELECT * FROM users WHERE tg_chat_id=?').get(String(id));
const admins = () => db.prepare('SELECT * FROM users WHERE is_admin=1 AND tg_chat_id IS NOT NULL').all();

async function send(chatId, text, buttons) {
  if (!token || !chatId) return;
  try { await api('sendMessage', { chat_id: chatId, text, reply_markup: buttons ? { inline_keyboard: buttons } : undefined }); }
  catch (e) { console.error('tg send', e.message); }
}
const notifyUser = (userId, text) => send(q.userById.get(userId)?.tg_chat_id, text);
const notifyAdmins = (text, buttons) => Promise.all(admins().map(a => send(a.tg_chat_id, text, buttons)));

function createRequest(userId, amount, note) {
  amount = Math.floor(Number(amount));
  if (!(amount > 0 && amount <= 1e7)) throw new Error('Enter a chip amount');
  const open = db.prepare("SELECT COUNT(*) n FROM chip_requests WHERE user_id=? AND status='pending'").get(userId).n;
  if (open >= 3) throw new Error('You already have pending requests');
  const id = db.prepare('INSERT INTO chip_requests (user_id,amount,note,ts) VALUES (?,?,?,?)').run(userId, amount, String(note || '').slice(0, 140), Date.now()).lastInsertRowid;
  const u = q.userById.get(userId);
  notifyAdmins(`🪙 ${u.username} requests ${amount.toLocaleString()} chips${note ? `\n"${note}"` : ''}\nBank now: ${u.balance.toLocaleString()}`,
    [[{ text: `✅ Approve ${amount}`, callback_data: `ap:${id}` }, { text: '❌ Deny', callback_data: `dn:${id}` }]]);
  return id;
}

function decide(id, approve, byAdminId) {
  const r = db.prepare('SELECT * FROM chip_requests WHERE id=?').get(id);
  if (!r) throw new Error('Request not found');
  if (r.status !== 'pending') return r;
  const admin = q.userById.get(byAdminId);
  if (approve) adjust(r.user_id, r.amount, `house grant: request #${id} approved by ${admin?.username || 'house'}`);
  db.prepare('UPDATE chip_requests SET status=?, decided_ts=? WHERE id=?').run(approve ? 'approved' : 'denied', Date.now(), id);
  notifyUser(r.user_id, approve ? `✅ Your request for ${r.amount.toLocaleString()} chips was approved. Good luck!` : `❌ Your request for ${r.amount.toLocaleString()} chips was denied.`);
  return { ...r, status: approve ? 'approved' : 'denied' };
}

async function handle(u) {
  if (u.callback_query) {
    const cb = u.callback_query, admin = userByChat(cb.message.chat.id);
    const [act, id] = String(cb.data).split(':');
    if (!admin?.is_admin) return api('answerCallbackQuery', { callback_query_id: cb.id, text: 'House only' });
    try {
      const r = decide(Number(id), act === 'ap', admin.id);
      await api('answerCallbackQuery', { callback_query_id: cb.id, text: r.status });
      await api('editMessageText', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: `${cb.message.text}\n\n→ ${r.status.toUpperCase()}` });
    } catch (e) { api('answerCallbackQuery', { callback_query_id: cb.id, text: e.message }); }
    return;
  }
  const m = u.message; if (!m?.text) return;
  const chat = m.chat.id, text = m.text.trim(), me = userByChat(chat);
  const [cmd, ...args] = text.split(/\s+/);

  if (cmd === '/start' && args[0]?.startsWith('link_')) {
    const t = useToken(args[0].slice(5), 'tglink');
    if (!t) return send(chat, 'That link expired. In Felt, tap "Connect Telegram" again.');
    db.prepare('UPDATE users SET tg_chat_id=NULL WHERE tg_chat_id=?').run(String(chat));
    db.prepare('UPDATE users SET tg_chat_id=?, tg_username=? WHERE id=?').run(String(chat), m.from.username || null, t.user_id);
    const usr = q.userById.get(t.user_id);
    return send(chat, `✅ Linked to Felt account "${usr.username}".${usr.is_admin ? '\nYou\'ll get chip requests here with Approve/Deny buttons.' : ''}\n\nCommands:\n/login – one-tap login link\n/chips 500 – request chips\n/balance – your chips`);
  }
  if (!me) return send(chat, `This bot works with Felt. Open Felt, log in, and tap "Connect Telegram".${baseUrl() ? '\n' + baseUrl() : ''}`);
  if (cmd === '/login') {
    const t = newToken(me.id, 'login', 10 * 60e3);
    return send(chat, `Tap to log in (works once, 10 min):\n${baseUrl()}/?login=${t}`);
  }
  if (cmd === '/balance') return send(chat, `${me.username}: ${q.userById.get(me.id).balance.toLocaleString()} chips in the bank`);
  if (cmd === '/chips') {
    try { createRequest(me.id, args[0], args.slice(1).join(' ')); return send(chat, `Request sent to the house for ${Number(args[0]).toLocaleString()} chips.`); }
    catch (e) { return send(chat, e.message + '\nUsage: /chips 500 optional note'); }
  }
  if (me.is_admin && cmd === '/pending') {
    const rows = db.prepare("SELECT r.*, u.username FROM chip_requests r JOIN users u ON u.id=r.user_id WHERE status='pending' ORDER BY r.id").all();
    if (!rows.length) return send(chat, 'No pending requests.');
    for (const r of rows) await send(chat, `🪙 ${r.username} requests ${r.amount.toLocaleString()}${r.note ? ` — "${r.note}"` : ''}`,
      [[{ text: '✅ Approve', callback_data: `ap:${r.id}` }, { text: '❌ Deny', callback_data: `dn:${r.id}` }]]);
    return;
  }
  return send(chat, 'Commands:\n/login – one-tap login link\n/chips 500 – request chips\n/balance – your chips' + (me.is_admin ? '\n/pending – open chip requests' : ''));
}

async function loop() {
  running = true;
  while (token) {
    try {
      const ups = await api('getUpdates', { offset, timeout: 25 });
      for (const u of ups) { offset = u.update_id + 1; try { await handle(u); } catch (e) { console.error('tg handle', e); } }
    } catch (e) { console.error('tg poll', e.message); await new Promise(r => setTimeout(r, 5000)); }
  }
  running = false;
}

async function start(newTokenValue) {
  token = newTokenValue || getSetting('telegram_token') || null;
  if (!token) return null;
  try { botName = (await api('getMe')).username; } catch (e) { console.error('tg getMe', e.message); token = null; throw new Error('Invalid bot token'); }
  if (!running) loop();
  return botName;
}

module.exports = {
  broadcastAll: text => Promise.all(db.prepare('SELECT tg_chat_id FROM users WHERE tg_chat_id IS NOT NULL').all().map(u => send(u.tg_chat_id, text))),
  start, notifyUser, notifyAdmins, createRequest, decide,
  status: () => ({ connected: !!token, botName }),
  linkUrl(userId) { if (!botName) throw new Error('Telegram is not set up yet'); return `https://t.me/${botName}?start=link_${newToken(userId, 'tglink', 30 * 60e3)}`; },
};
