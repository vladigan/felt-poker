// Player-vs-player duels with a house rake: dice, coin flip, high card, and heads-up blackjack.
// The creator posts a stake (held), an opponent matches it, the winner takes the pot minus rake. Ties refund both.
const crypto = require('crypto');
const { db, q, adjust } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS duels (id INTEGER PRIMARY KEY, type TEXT, stake INTEGER, creator INTEGER, opponent INTEGER,
  acceptor INTEGER, status TEXT DEFAULT 'open', state TEXT, result TEXT, ts INTEGER, done_ts INTEGER)`);

const TYPES = { dice: 'Dice duel', coin: 'Coin flip', highcard: 'High card', blackjack: 'Blackjack duel' };
const RAKE = () => Number(process.env.DUEL_RAKE_PCT ?? process.env.RAKE_PCT ?? 5);
const rnd = n => crypto.randomInt(n);
const deck = () => { const d = []; for (const r of '23456789TJQKA') for (const s of 'shdc') d.push(r + s); for (let i = d.length - 1; i > 0; i--) { const j = rnd(i + 1); [d[i], d[j]] = [d[j], d[i]]; } return d; };
const RANK = '23456789TJQKA';
const bjTotal = cards => { let t = 0, aces = 0; for (const c of cards) { const r = c[0]; if (r === 'A') { aces++; t += 11; } else t += 'TJQK'.includes(r) ? 10 : Number(r); } while (t > 21 && aces--) t -= 10; return t; };
const get = id => { const d = db.prepare('SELECT * FROM duels WHERE id=?').get(id); if (!d) throw new Error('Duel not found'); d.state = JSON.parse(d.state || '{}'); return d; };
const save = d => db.prepare('UPDATE duels SET acceptor=?, status=?, state=?, result=?, done_ts=? WHERE id=?')
  .run(d.acceptor, d.status, JSON.stringify(d.state), d.result ? JSON.stringify(d.result) : null, d.done_ts || null, d.id);
const name = id => q.userById.get(id)?.username;

let onChange = () => {};

function settle(d, winner) { // winner: user id, or null for a tie
  const pot = d.stake * 2;
  if (winner == null) {
    adjust(d.creator, d.stake, `duel #${d.id} tie refund`); adjust(d.acceptor, d.stake, `duel #${d.id} tie refund`);
    d.result = { ...d.result, winner: null, payout: 0, rake: 0 };
  } else {
    const rake = Math.floor(pot * RAKE() / 100);
    adjust(winner, pot - rake, `duel #${d.id} ${d.type} win`);
    if (rake) { const house = q.house.get(); if (house) adjust(house.id, rake, `rake duel #${d.id} ${d.type}`); }
    d.result = { ...d.result, winner, winnerName: name(winner), payout: pot - rake, rake };
  }
  d.status = 'done'; d.done_ts = Date.now();
}

function resolveInstant(d) {
  const a = d.creator, b = d.acceptor;
  if (d.type === 'dice') {
    const ra = [rnd(6) + 1, rnd(6) + 1], rb = [rnd(6) + 1, rnd(6) + 1];
    const sa = ra[0] + ra[1], sb = rb[0] + rb[1];
    d.result = { rolls: { [name(a)]: ra, [name(b)]: rb } };
    settle(d, sa === sb ? null : sa > sb ? a : b);
  } else if (d.type === 'coin') {
    const side = rnd(2) ? 'heads' : 'tails'; // creator calls heads
    d.result = { flip: side, calls: { [name(a)]: 'heads', [name(b)]: 'tails' } };
    settle(d, side === 'heads' ? a : b);
  } else if (d.type === 'highcard') {
    const dk = deck(), ca = dk.pop(), cb = dk.pop();
    d.result = { cards: { [name(a)]: ca, [name(b)]: cb } };
    const va = RANK.indexOf(ca[0]), vb = RANK.indexOf(cb[0]);
    settle(d, va === vb ? null : va > vb ? a : b);
  }
}

function bjFinish(d) {
  const st = d.state, ta = bjTotal(st.hands.a), tb = bjTotal(st.hands.b);
  d.result = { hands: { [name(d.creator)]: { cards: st.hands.a, total: ta }, [name(d.acceptor)]: { cards: st.hands.b, total: tb } } };
  const bustA = ta > 21, bustB = tb > 21;
  let w = null;
  if (bustA && !bustB) w = d.acceptor; else if (bustB && !bustA) w = d.creator;
  else if (!bustA && !bustB && ta !== tb) w = ta > tb ? d.creator : d.acceptor;
  settle(d, w);
}

const api = {
  TYPES,
  setOnChange(fn) { onChange = fn; },
  create(user, { type, stake, opponent }) {
    if (!TYPES[type]) throw new Error('Pick a game');
    stake = Math.floor(Number(stake));
    if (!(stake > 0)) throw new Error('Enter a stake');
    const open = db.prepare("SELECT COUNT(*) n FROM duels WHERE creator=? AND status='open'").get(user.id).n;
    if (open >= 5) throw new Error('You have 5 open duels already');
    let opp = null;
    if (opponent) { const o = q.userByName.get(String(opponent).replace('@', '')); if (!o) throw new Error('No player named ' + opponent); if (o.id === user.id) throw new Error("Can't duel yourself"); opp = o.id; }
    adjust(user.id, -stake, `duel stake (${TYPES[type]})`);
    const id = db.prepare('INSERT INTO duels (type,stake,creator,opponent,state,ts) VALUES (?,?,?,?,?,?)').run(type, stake, user.id, opp, '{}', Date.now()).lastInsertRowid;
    onChange(); return id;
  },
  accept(user, id) {
    const d = get(id);
    if (d.status !== 'open') throw new Error('Duel no longer open');
    if (d.creator === user.id) throw new Error("Can't accept your own duel");
    if (d.opponent && d.opponent !== user.id) throw new Error('This duel is for someone else');
    adjust(user.id, -d.stake, `duel #${d.id} stake`);
    d.acceptor = user.id; d.status = 'active';
    if (d.type === 'blackjack') {
      const dk = deck(); d.state = { deck: dk, hands: { a: [dk.pop(), dk.pop()], b: [dk.pop(), dk.pop()] }, done: { a: false, b: false } };
      for (const k of ['a', 'b']) if (bjTotal(d.state.hands[k]) === 21) d.state.done[k] = true;
      if (d.state.done.a && d.state.done.b) bjFinish(d);
    } else resolveInstant(d);
    save(d); onChange(); return api.view(d.id, user.id);
  },
  cancel(user, id) {
    const d = get(id);
    if (d.creator !== user.id && !user.is_admin) throw new Error('Not your duel');
    if (d.status !== 'open') throw new Error('Already accepted');
    adjust(d.creator, d.stake, `duel #${d.id} cancelled`);
    d.status = 'cancelled'; d.done_ts = Date.now(); save(d); onChange();
  },
  bj(user, id, action) {
    const d = get(id);
    if (d.type !== 'blackjack' || d.status !== 'active') throw new Error('No active blackjack hand');
    const k = user.id === d.creator ? 'a' : user.id === d.acceptor ? 'b' : null;
    if (!k) throw new Error('Not your duel');
    if (d.state.done[k]) throw new Error('You already stood');
    if (action === 'hit') { d.state.hands[k].push(d.state.deck.pop()); if (bjTotal(d.state.hands[k]) >= 21) d.state.done[k] = true; }
    else d.state.done[k] = true;
    if (d.state.done.a && d.state.done.b) bjFinish(d);
    save(d); onChange(); return api.view(d.id, user.id);
  },
  view(id, userId) {
    const d = typeof id === 'object' ? id : get(id);
    if (typeof d.state === 'string') d.state = JSON.parse(d.state || '{}');
    const out = { id: d.id, type: d.type, label: TYPES[d.type], stake: d.stake, status: d.status, creator: name(d.creator), opponent: d.opponent ? name(d.opponent) : null,
      acceptor: d.acceptor ? name(d.acceptor) : null, mine: d.creator === userId || d.acceptor === userId, canAccept: d.status === 'open' && d.creator !== userId && (!d.opponent || d.opponent === userId),
      result: d.result ? (typeof d.result === 'string' ? JSON.parse(d.result) : d.result) : null, ts: d.ts };
    if (d.type === 'blackjack' && d.status === 'active') {
      const mk = userId === d.creator ? 'a' : userId === d.acceptor ? 'b' : null, ok = mk === 'a' ? 'b' : 'a';
      out.bj = mk && { you: d.state.hands[mk], total: bjTotal(d.state.hands[mk]), youDone: d.state.done[mk], them: [d.state.hands[ok][0], 'X'], themDone: d.state.done[ok] };
    }
    return out;
  },
  list(userId) {
    const rows = db.prepare("SELECT * FROM duels WHERE status IN ('open','active') OR ((creator=? OR acceptor=?) AND ts>?) ORDER BY id DESC LIMIT 40").all(userId, userId, Date.now() - 86400e3);
    return rows.map(r => api.view(r, userId)).filter(v => v.status !== 'cancelled' || v.mine);
  },
  heldChips() { return db.prepare("SELECT COALESCE(SUM(CASE WHEN status='open' THEN stake ELSE stake*2 END),0) s FROM duels WHERE status IN ('open','active')").get().s; },
};
module.exports = api;
