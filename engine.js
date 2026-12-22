// No-limit Texas Hold'em table. Runs on its own: hands deal whenever 2+ players are seated.
const { Hand } = require('pokersolver');
const { q, adjust } = require('./db');

const RANKS = '23456789TJQKA', SUITS = 'shdc';
const ACT_MS = Number(process.env.ACTION_SECONDS || 25) * 1000;
const NEXT_HAND_MS = 4000;
const LEVEL_MS = Number(process.env.SNG_LEVEL_MINUTES || 5) * 60e3;
const combos = (arr, k) => k === 0 ? [[]] : arr.flatMap((x, i) => combos(arr.slice(i + 1), k - 1).map(c => [x, ...c]));
// Omaha: best hand using exactly 2 hole cards + 3 board cards
function solveHand(game, hole, board) {
  if (game !== 'omaha') return Hand.solve([...hole, ...board]);
  const hands = [];
  for (const h2 of combos(hole, 2)) for (const b3 of combos(board, 3)) hands.push(Hand.solve([...h2, ...b3]));
  return Hand.winners(hands)[0];
}
const payoutSplit = n => n <= 3 ? [1] : n <= 6 ? [0.65, 0.35] : [0.5, 0.3, 0.2];

function newDeck() {
  const d = [];
  for (const r of RANKS) for (const s of SUITS) d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) {
    const j = require('crypto').randomInt(i + 1);
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

class Table {
  constructor(room, onUpdate) {
    Object.assign(this, { id: room.id, code: room.code, name: room.name, sb: room.sb, bb: room.bb,
      minBuy: room.min_buy, maxBuy: room.max_buy, maxSeats: room.max_seats, isPrivate: !!room.is_private,
      rakePct: room.rake_pct ?? Number(process.env.RAKE_PCT ?? 5), rakeCap: room.rake_cap ?? room.bb * Number(process.env.RAKE_CAP_BB ?? 3),
      game: room.game || 'holdem', kind: room.kind || 'cash' });
    // sit-and-go: min_buy = buy-in (real chips), max_buy = starting tournament stack
    this.sng = this.kind === 'sng' ? { started: false, level: 0, levelAt: 0, out: [] } : null;
    this.baseSb = this.sb; this.baseBb = this.bb;
    this.seats = Array(this.maxSeats).fill(null);
    this.onUpdate = onUpdate;
    this.dealer = -1;
    this.hand = null;
    this.handNo = 0;
    this.log = [];
    this.chat = [];
    this.timer = null;
    this.nextTimer = null;
  }

  note(msg) { this.log.push(msg); if (this.log.length > 30) this.log.shift(); }
  persist(i) {
    const s = this.seats[i];
    // for tournaments store the buy-in, so a restart refunds it instead of crediting tournament chips
    if (s) q.setSeat.run(this.id, i, s.userId, this.sng ? (this.sng.started ? 0 : this.minBuy) : s.stack); else q.clearSeat.run(this.id, i);
  }
  seatOf(userId) { return this.seats.findIndex(s => s && s.userId === userId); }
  inHand(i) { return this.hand && this.hand.p[i] && !this.hand.p[i].folded; }

  // ---------- seating ----------
  sit(user, seat, amount) {
    if (this.seatOf(user.id) >= 0) throw new Error('Already seated');
    if (seat < 0 || seat >= this.maxSeats || this.seats[seat]) throw new Error('Seat taken');
    if (this.sng) {
      if (this.sng.started) throw new Error('Tournament already running — wait for the next one');
      adjust(user.id, -this.minBuy, `sng buy-in ${this.name}`);
      this.seats[seat] = { avatar: user.avatar, userId: user.id, name: user.username, stack: this.maxBuy, sittingOut: false, timeouts: 0, leaving: false };
      this.persist(seat);
      this.note(`${user.username} registers (${this.seats.filter(Boolean).length}/${this.maxSeats})`);
      if (this.seats.every(Boolean)) this.startTournament();
      this.onUpdate(this); return;
    }
    amount = Math.floor(amount);
    if (!(amount >= this.minBuy && amount <= this.maxBuy)) throw new Error(`Buy-in must be ${this.minBuy}-${this.maxBuy}`);
    adjust(user.id, -amount, `buy-in ${this.name}`);
    this.seats[seat] = { avatar: user.avatar, userId: user.id, name: user.username, stack: amount, sittingOut: false, timeouts: 0, leaving: false };
    this.persist(seat);
    this.note(`${user.username} sits down with ${amount}`);
    this.maybeStart();
    this.onUpdate(this);
  }

  topUp(userId, amount) {
    const i = this.seatOf(userId); const s = this.seats[i];
    if (!s) throw new Error('Not seated');
    if (this.sng) throw new Error('No top-ups in tournaments');
    if (this.hand && this.hand.p[i]) throw new Error('Wait until the hand ends');
    amount = Math.floor(Math.min(amount, this.maxBuy - s.stack));
    if (!(amount > 0)) throw new Error(`Max stack is ${this.maxBuy}`);
    adjust(userId, -amount, `top-up ${this.name}`);
    s.stack += amount; s.sittingOut = false; s.timeouts = 0;
    this.persist(i); this.note(`${s.name} adds ${amount}`);
    this.maybeStart(); this.onUpdate(this);
  }

  leave(userId) {
    const i = this.seatOf(userId); if (i < 0) return;
    const s = this.seats[i];
    if (this.sng) {
      if (!this.sng.started) { adjust(userId, this.minBuy, `sng unregister ${this.name}`); this.seats[i] = null; this.persist(i); this.note(`${s.name} unregisters`); }
      else { s.sittingOut = true; if (this.inHand(i) && this.hand.toAct === i) this.act(userId, 'fold', 0, true); } // blinded out
      this.onUpdate(this); return;
    }
    if (this.hand && this.hand.p[i] && !this.hand.done) {
      s.leaving = true;
      if (!this.hand.p[i].folded) this.act(userId, 'fold', 0, true);
    } else this.cashOut(i);
    this.onUpdate(this);
  }

  cashOut(i) {
    const s = this.seats[i]; if (!s) return;
    if (s.stack > 0) adjust(s.userId, s.stack, `cash out ${this.name}`);
    this.note(`${s.name} leaves with ${s.stack}`);
    this.seats[i] = null; this.persist(i);
  }

  setBack(userId) {
    const s = this.seats[this.seatOf(userId)];
    if (s) { s.sittingOut = false; s.timeouts = 0; this.maybeStart(); this.onUpdate(this); }
  }

  sitOut(userId) {
    const s = this.seats[this.seatOf(userId)];
    if (s) { s.sittingOut = true; s.awaySince = Date.now(); this.onUpdate(this); }
  }
  // cash games: someone away for 10+ minutes is stood up and their chips go back to their bank
  sweepAway() {
    if (this.sng) return;
    let changed = false;
    this.seats.forEach((s, i) => {
      if (!s) return;
      if (!s.sittingOut) { s.awaySince = null; return; }
      s.awaySince ||= Date.now();
      if (Date.now() - s.awaySince > 10 * 60e3 && !(this.hand && this.hand.p[i] && !this.hand.done)) { this.note(`${s.name} stood up (away)`); this.cashOut(i); changed = true; }
    });
    if (changed) this.onUpdate(this);
  }

  // ---------- sit-and-go ----------
  startTournament() {
    Object.assign(this.sng, { started: true, level: 0, levelAt: Date.now(), out: [], entrants: this.seats.filter(Boolean).length });
    this.sb = this.baseSb; this.bb = this.baseBb;
    for (let i = 0; i < this.maxSeats; i++) this.persist(i);
    this.note(`🏆 Tournament starts! Blinds ${this.sb}/${this.bb}, up every ${LEVEL_MS / 60e3} min`);
    this.maybeStart();
  }
  levelUp() {
    if (!this.sng?.started) return;
    const lvl = Math.floor((Date.now() - this.sng.levelAt) / LEVEL_MS);
    if (lvl > this.sng.level) { this.sng.level = lvl; this.sb = this.baseSb * 2 ** lvl; this.bb = this.baseBb * 2 ** lvl; this.note(`⬆ Blinds now ${this.sb}/${this.bb}`); }
  }
  checkTournament() {
    if (!this.sng?.started) return;
    for (let i = 0; i < this.maxSeats; i++) {
      const s = this.seats[i];
      if (s && s.stack === 0) { this.sng.out.unshift({ userId: s.userId, name: s.name }); this.note(`💀 ${s.name} is out`); this.seats[i] = null; q.clearSeat.run(this.id, i); }
    }
    const left = this.seats.filter(Boolean);
    if (left.length > 1) return;
    if (left[0]) this.sng.out.unshift({ userId: left[0].userId, name: left[0].name });
    const n = this.sng.entrants, gross = this.minBuy * n;
    const fee = Math.floor(gross * this.rakePct / 100), pool = gross - fee;
    if (fee) { const house = q.house.get(); if (house) adjust(house.id, fee, `rake ${this.name} sng fee`); }
    const split = payoutSplit(n), results = [];
    split.forEach((pct, place) => {
      const w = this.sng.out[place]; if (!w) return;
      const amt = place === split.length - 1 ? pool - results.reduce((t, r) => t + r.amount, 0) : Math.floor(pool * pct);
      adjust(w.userId, amt, `sng prize ${this.name} #${place + 1}`); results.push({ place: place + 1, name: w.name, amount: amt });
    });
    this.note(`🏆 ${results.map(r => `#${r.place} ${r.name} +${r.amount}`).join(' · ')}`);
    this.sng.lastResults = results;
    for (let i = 0; i < this.maxSeats; i++) { this.seats[i] = null; q.clearSeat.run(this.id, i); }
    Object.assign(this.sng, { started: false, level: 0, out: [] });
    this.sb = this.baseSb; this.bb = this.baseBb;
  }

  // ---------- hand flow ----------
  eligible() { return this.seats.map((s, i) => (s && s.stack > 0 && (this.sng?.started || !s.sittingOut) && !s.leaving ? i : -1)).filter(i => i >= 0); }
  nextFrom(from, list) { for (let k = 1; k <= this.maxSeats; k++) { const i = (from + k) % this.maxSeats; if (list.includes(i)) return i; } return -1; }

  maybeStart() {
    if (this.hand || this.nextTimer) return;
    if (this.sng && !this.sng.started) return;
    if (this.eligible().length >= 2) this.nextTimer = setTimeout(() => { this.nextTimer = null; this.startHand(); }, 1500);
  }

  startHand() {
    const el = this.eligible();
    if (el.length < 2 || this.hand) return;
    this.handNo++;
    this.levelUp();
    this.dealer = this.nextFrom(this.dealer, el);
    const deck = newDeck();
    const p = {};
    const nHole = this.game === 'omaha' ? 4 : 2;
    for (const i of el) p[i] = { hole: Array.from({ length: nHole }, () => deck.pop()), bet: 0, total: 0, folded: false, allIn: false, acted: false };
    const h = this.hand = { p, deck, board: [], street: 'preflop', currentBet: 0, minRaise: this.bb, toAct: -1, done: false, shown: {}, winners: [] };
    const headsUp = el.length === 2;
    const sbSeat = headsUp ? this.dealer : this.nextFrom(this.dealer, el);
    const bbSeat = this.nextFrom(sbSeat, el);
    this.post(sbSeat, this.sb); this.post(bbSeat, this.bb);
    h.currentBet = this.bb;
    this.note(`Hand #${this.handNo} — dealer ${this.seats[this.dealer].name}`);
    this.setTurn(this.nextActor(bbSeat));
    this.onUpdate(this);
  }

  post(i, amt) {
    const s = this.seats[i], pl = this.hand.p[i];
    const a = Math.min(amt, s.stack);
    s.stack -= a; pl.bet += a; pl.total += a;
    if (s.stack === 0) pl.allIn = true;
  }

  needsToAct(i) { const pl = this.hand.p[i]; return pl && !pl.folded && !pl.allIn && (!pl.acted || pl.bet < this.hand.currentBet); }
  live() { return Object.keys(this.hand.p).map(Number).filter(i => !this.hand.p[i].folded); }

  nextActor(from) {
    const ids = Object.keys(this.hand.p).map(Number);
    for (let k = 1; k <= this.maxSeats; k++) { const i = (from + k) % this.maxSeats; if (ids.includes(i) && this.needsToAct(i)) return i; }
    return -1;
  }

  setTurn(i) {
    clearTimeout(this.timer);
    const h = this.hand;
    if (i < 0) return this.endStreet();
    const away = this.sng?.started && this.seats[i]?.sittingOut; // absent tournament players get folded fast
    h.toAct = i; h.deadline = Date.now() + (away ? 1500 : ACT_MS);
    this.timer = setTimeout(() => this.timeout(i), away ? 1500 : ACT_MS);
  }

  timeout(i) {
    const h = this.hand; if (!h || h.toAct !== i) return;
    const s = this.seats[i]; s.timeouts++;
    if (s.timeouts >= 2) { s.sittingOut = true; this.note(`${s.name} is sitting out`); }
    const canCheck = h.p[i].bet >= h.currentBet;
    try { this.act(s.userId, canCheck ? 'check' : 'fold', 0, true); } catch (e) { console.error('timeout', e); }
  }

  act(userId, type, amount = 0, auto = false) {
    const h = this.hand; if (!h || h.done) throw new Error('No hand running');
    const i = this.seatOf(userId);
    const pl = h.p[i], s = this.seats[i];
    if (!pl || pl.folded) throw new Error('Not in this hand');
    if (type === 'fold' && h.toAct !== i) { // folding out of turn (leaving)
      pl.folded = true; this.note(`${s.name} folds`);
      if (this.live().length === 1) return this.finish();
      return;
    }
    if (h.toAct !== i) throw new Error('Not your turn');
    if (type === 'raise' && !Number.isFinite(Number(amount))) throw new Error('Enter a raise amount');
    if (!auto) s.timeouts = 0;
    const toCall = h.currentBet - pl.bet;

    if (type === 'fold') { pl.folded = true; this.note(`${s.name} folds`); }
    else if (type === 'check') {
      if (toCall > 0) throw new Error('You must call or fold');
      this.note(`${s.name} checks`);
    } else if (type === 'call') {
      const a = Math.min(toCall, s.stack);
      if (a <= 0) throw new Error('Nothing to call');
      s.stack -= a; pl.bet += a; pl.total += a; if (!s.stack) pl.allIn = true;
      this.note(`${s.name} calls ${a}${pl.allIn ? ' (all-in)' : ''}`);
    } else if (type === 'raise') { // amount = total bet for this street
      const max = pl.bet + s.stack;
      let to = Math.min(Math.floor(amount), max);
      const minTo = h.currentBet + h.minRaise;
      if (to <= h.currentBet) throw new Error('Raise must be more than the current bet');
      if (to < minTo && to < max) throw new Error(`Minimum raise is to ${minTo}`);
      const a = to - pl.bet;
      s.stack -= a; pl.bet = to; pl.total += a; if (!s.stack) pl.allIn = true;
      if (to - h.currentBet >= h.minRaise) h.minRaise = to - h.currentBet;
      const verb = h.currentBet === 0 ? 'bets' : 'raises to';
      h.currentBet = to;
      this.note(`${s.name} ${verb} ${to}${pl.allIn ? ' (all-in)' : ''}`);
    } else throw new Error('Unknown action');

    pl.acted = true;
    if (this.live().length === 1) return this.finish();
    this.setTurn(this.nextActor(i));
    this.onUpdate(this);
  }

  endStreet() {
    const h = this.hand;
    for (const pl of Object.values(h.p)) { pl.bet = 0; pl.acted = false; }
    h.currentBet = 0; h.minRaise = this.bb;
    const canAct = this.live().filter(i => !h.p[i].allIn);
    const deal = n => { h.deck.pop(); for (let k = 0; k < n; k++) h.board.push(h.deck.pop()); };
    const order = ['preflop', 'flop', 'turn', 'river'];
    const next = order[order.indexOf(h.street) + 1];
    if (!next) return this.finish();
    deal(next === 'flop' ? 3 : 1); h.street = next;
    if (canAct.length < 2) { // everyone all-in: reveal and run it out
      if (!h.allInShow) { h.allInShow = true; for (const i of this.live()) h.shown[i] = h.p[i].hole; this.note('🔥 ALL IN — running it out'); }
      this.onUpdate(this);
      this.timer = setTimeout(() => this.endStreet(), 1200);
      return;
    }
    this.setTurn(this.nextActor(this.dealer));
    this.onUpdate(this);
  }

  finish() {
    clearTimeout(this.timer);
    const h = this.hand; h.done = true; h.toAct = -1;
    const ids = Object.keys(h.p).map(Number);
    let live = this.live();
    const net = Object.fromEntries(ids.map(i => [i, -h.p[i].total]));
    if (live.length > 1) while (h.board.length < 5) { h.deck.pop(); h.board.push(h.deck.pop()); }
    else { const d = [...h.deck], rb = [...h.board]; while (rb.length < 5) { d.pop(); rb.push(d.pop()); } h.rabbit = rb.slice(h.board.length); }

    // build pots (main + side pots) from what each player put in
    const pots = [];
    if (live.length === 1) pots.push({ amount: ids.reduce((t, i) => t + h.p[i].total, 0), elig: live });
    else {
      const levels = [...new Set(live.map(i => h.p[i].total))].sort((a, b) => a - b);
      let prev = 0;
      for (const L of levels) {
        const amount = ids.reduce((t, i) => t + Math.max(0, Math.min(h.p[i].total, L) - prev), 0);
        pots.push({ amount, elig: live.filter(i => h.p[i].total >= L) }); prev = L;
      }
    }
    const totalPot = pots.reduce((t, p) => t + p.amount, 0);

    // rake: no flop, no drop. Uncalled single-player pots are returned, never raked.
    let rake = 0;
    const contested = pots.filter(p => p.elig.length > 1 || live.length === 1).reduce((t, p) => t + p.amount, 0);
    if (!this.sng && h.board.length >= 3 && this.rakePct > 0) rake = Math.min(Math.floor(contested * this.rakePct / 100), this.rakeCap);
    if (live.length === 1) { const contrib = ids.filter(i => h.p[i].total > 0).length; if (contrib < 2) rake = 0; }
    let left = rake;
    for (const p of pots) { if (p.elig.length < 2 && live.length > 1) continue; const take = Math.min(left, p.amount); p.amount -= take; left -= take; }
    if (rake) { const house = q.house.get(); if (house) adjust(house.id, rake, `rake ${this.name} #${this.handNo}`); }
    h.rake = rake;

    const solved = {};
    if (live.length > 1) for (const i of live) { solved[i] = solveHand(this.game, h.p[i].hole, h.board); h.shown[i] = h.p[i].hole; }
    for (const pot of pots) {
      if (!pot.amount) continue;
      let winSeats = pot.elig;
      if (pot.elig.length > 1) { const best = Hand.winners(pot.elig.map(i => solved[i])); winSeats = pot.elig.filter(i => best.includes(solved[i])); }
      const share = Math.floor(pot.amount / winSeats.length);
      let rem = pot.amount - share * winSeats.length;
      winSeats.sort((a, b) => ((a - this.dealer + this.maxSeats) % this.maxSeats) - ((b - this.dealer + this.maxSeats) % this.maxSeats));
      for (const w of winSeats) {
        const amt = share + (rem-- > 0 ? 1 : 0);
        this.seats[w].stack += amt; net[w] += amt;
        const descr = solved[w] && pot.elig.length > 1 ? solved[w].descr : null;
        h.winners.push({ seat: w, amount: amt, hand: descr });
        this.note(`${this.seats[w].name} ${pot.elig.length > 1 || live.length === 1 ? 'wins' : 'gets back'} ${amt}${descr ? ' with ' + descr : ''}`);
      }
    }
    if (rake) this.note(`House rake ${rake}`);
    q.insertHand.run(this.id, this.handNo, this.sng ? 0 : totalPot, rake, JSON.stringify(ids.map(i => ({
      user: this.seats[i].userId, name: this.seats[i].name, net: this.sng ? 0 : net[i], folded: h.p[i].folded, invested: h.p[i].total,
      hole: h.shown[i] || null, won: net[i] + h.p[i].total, hand: solved[i]?.descr || null }))), Date.now(), JSON.stringify(h.board), this.game, this.sng ? totalPot : null);

    for (const i of ids) {
      const s = this.seats[i];
      if (s.leaving) this.cashOut(i);
      else { if (s.stack === 0 && !this.sng) s.sittingOut = true; this.persist(i); }
    }
    this.checkTournament();
    this.onUpdate(this);
    this.nextTimer = setTimeout(() => { this.nextTimer = null; this.hand = null; this.onUpdate(this); this.maybeStart(); }, NEXT_HAND_MS);
  }

  // ---------- what one viewer is allowed to see ----------
  view(userId) {
    const h = this.hand;
    const me = this.seatOf(userId);
    return {
      code: this.code, name: this.name, sb: this.sb, bb: this.bb, rakePct: this.rakePct, rakeCap: this.rakeCap, minBuy: this.minBuy, maxBuy: this.maxBuy,
      game: this.game, kind: this.kind, sng: this.sng && { started: this.sng.started, buyIn: this.minBuy, stack: this.maxBuy, level: this.sng.level,
        nextLevelAt: this.sng.started ? this.sng.levelAt + (this.sng.level + 1) * LEVEL_MS : null, registered: this.seats.filter(Boolean).length, lastResults: this.sng.lastResults || null },
      dealer: this.dealer, mySeat: me, handNo: this.handNo, log: this.log.slice(-12), chat: this.chat.slice(-30),
      seats: this.seats.map((s, i) => s && {
        name: s.name, stack: s.stack, sittingOut: s.sittingOut, avatar: s.avatar || null,
        bet: h?.p[i]?.bet || 0, folded: h?.p[i]?.folded ?? null, allIn: h?.p[i]?.allIn || false,
        cards: h?.p[i] ? (i === me ? h.p[i].hole : h.shown[i] || 'hidden') : null,
      }),
      hand: h && {
        board: h.board, street: h.street, rake: h.rake || 0, rabbit: h.done ? h.rabbit || null : null, allIn: !!h.allInShow, toAct: h.toAct, deadline: h.deadline, done: h.done, winners: h.winners,
        pot: Object.values(h.p).reduce((t, p) => t + p.total, 0),
        currentBet: h.currentBet, minRaiseTo: h.currentBet + h.minRaise,
        toCall: me >= 0 && h.p[me] ? Math.max(0, h.currentBet - h.p[me].bet) : 0,
      },
    };
  }
}

module.exports = { Table };
