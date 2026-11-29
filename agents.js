// Internal house agents. They run on the server on a schedule; no one needs to be online.
//   integrity   — hourly: chip-count reconciliation + chip-dumping / collusion flags
//   daily       — once a day: house report (hands, rake, players, winners/losers, flags)
// Reports are stored and shown in the House panel; set WEBHOOK_URL (Discord/Slack-style) to also get them pushed.
const { db, q } = require('./db');

const H = 3600e3, DAY = 24 * H;
let tables = new Map(), duelsMod = null;
const store = (kind, body) => db.prepare('INSERT INTO reports (kind,body,ts) VALUES (?,?,?)').run(kind, JSON.stringify(body), Date.now());
const last = kind => { const r = db.prepare('SELECT * FROM reports WHERE kind=? ORDER BY id DESC LIMIT 1').get(kind); return r && { ...r, body: JSON.parse(r.body) }; };
const handsSince = ts => db.prepare('SELECT * FROM hands WHERE ts>=?').all(ts).map(h => ({ ...h, players: JSON.parse(h.players) }));

async function push(text) {
  const url = process.env.WEBHOOK_URL; if (!url) return;
  try { await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text, text }) }); }
  catch (e) { console.error('webhook', e.message); }
}

function integrity() {
  const flags = [];
  // 1) every balance must equal the sum of its ledger entries
  const sums = Object.fromEntries(db.prepare('SELECT user_id, SUM(delta) s FROM ledger GROUP BY user_id').all().map(r => [r.user_id, r.s]));
  for (const u of q.users.all()) if ((sums[u.id] || 0) !== u.balance)
    flags.push({ type: 'ledger_mismatch', severity: 'high', msg: `${u.username}: balance ${u.balance} but ledger says ${sums[u.id] || 0}` });

  // 2) total chips: everything the house issued = balances + chips on tables + chips in live pots
  const issued = db.prepare("SELECT COALESCE(SUM(delta),0) s FROM ledger WHERE reason LIKE 'house %'").get().s;
  const balances = db.prepare('SELECT COALESCE(SUM(balance),0) s FROM users').get().s;
  let onTables = 0, liveHands = 0;
  for (const t of tables.values()) {
    if (t.sng) { onTables += t.minBuy * (t.sng.started ? t.sng.entrants : t.seats.filter(Boolean).length); continue; } // held buy-ins
    for (const s of t.seats) if (s) onTables += s.stack;
    if (t.hand && !t.hand.done) { liveHands++; for (const p of Object.values(t.hand.p)) onTables += p.total; }
  }
  if (duelsMod) onTables += duelsMod.heldChips();
  const rake = db.prepare("SELECT COALESCE(SUM(delta),0) s FROM ledger WHERE reason LIKE 'rake %'").get().s;
  if (issued !== balances + onTables)
    flags.push({ type: 'chip_count', severity: 'high', msg: `Chip count off by ${balances + onTables - issued} (issued ${issued}, rake ${rake}, banks ${balances}, tables ${onTables})` });

  // 3) chip dumping: one player's losses flowing mostly to one other player (last 7 days)
  const flow = {}, losses = {}, together = {}, names = {};
  for (const hand of handsSince(Date.now() - 7 * DAY)) {
    const winners = hand.players.filter(p => p.net > 0), won = winners.reduce((t, p) => t + p.net, 0);
    for (const p of hand.players) names[p.user] = p.name;
    for (const L of hand.players.filter(p => p.net < 0)) {
      losses[L.user] = (losses[L.user] || 0) - L.net;
      for (const W of winners) {
        const k = L.user + '>' + W.user;
        flow[k] = (flow[k] || 0) + (-L.net * W.net) / (won || 1);
        together[k] = (together[k] || 0) + 1;
      }
    }
  }
  for (const [k, amt] of Object.entries(flow)) {
    const [a, b] = k.split('>'); const back = flow[b + '>' + a] || 0, netAmt = Math.round(amt - back);
    if (netAmt >= 500 && together[k] >= 5 && netAmt >= 0.6 * losses[a])
      flags.push({ type: 'chip_dumping', severity: 'medium', msg: `${names[a]} → ${names[b]}: ${netAmt} chips net over ${together[k]} hands (${Math.round(100 * netAmt / losses[a])}% of ${names[a]}'s losses)` });
  }

  const result = { flags, issued, rake, balances, onTables, liveHands, checkedAt: Date.now() };
  store('integrity', result);
  const prev = last('integrity_alerted');
  const high = flags.filter(f => f.severity === 'high');
  if (flags.length && (!prev || Date.now() - prev.ts > 6 * H)) {
    push(`⚠️ Felt integrity: ${flags.length} flag(s)\n` + flags.map(f => '• ' + f.msg).join('\n'));
    store('integrity_alerted', { n: flags.length, high: high.length });
  }
  return result;
}

function daily() {
  const since = Date.now() - DAY;
  const hands = handsSince(since);
  const net = {}, names = {}; const players = new Set();
  for (const h of hands) for (const p of h.players) { players.add(p.user); names[p.user] = p.name; net[p.user] = (net[p.user] || 0) + p.net; }
  const ranked = Object.entries(net).sort((a, b) => b[1] - a[1]).map(([u, n]) => ({ name: names[u], net: n }));
  const grants = db.prepare("SELECT COALESCE(SUM(delta),0) s FROM ledger WHERE reason LIKE 'house %' AND ts>=?").get(since).s;
  const signups = db.prepare('SELECT COUNT(*) n FROM users WHERE created_at>=?').get(since).n;
  const integ = integrity();
  const body = {
    hands: hands.length, rake: hands.reduce((t, h) => t + h.rake, 0), activePlayers: players.size, signups, grants,
    topWinners: ranked.filter(r => r.net > 0).slice(0, 3), topLosers: ranked.slice(-3).reverse().filter(r => r.net < 0), flags: integ.flags.length,
  };
  store('daily', body);
  push(`🃏 Felt daily: ${body.hands} hands · rake ${body.rake} · ${body.activePlayers} players · ${signups} new · ${grants} chips issued · ${body.flags} flags` +
    (body.topWinners[0] ? `\nTop: ${body.topWinners.map(w => `${w.name} ${w.net > 0 ? '+' : ''}${w.net}`).join(', ')}` : ''));
  return body;
}

// weekly recap: posted to everyone who linked Telegram
function weekly() {
  const since = Date.now() - 7 * DAY, hands = handsSince(since), net = {}; let big = { pot: 0 };
  for (const h of hands) { if (h.pot > big.pot) big = { pot: h.pot, winner: h.players.filter(p => p.won > 0).map(p => p.name).join(' & ') };
    for (const p of h.players) net[p.name] = (net[p.name] || 0) + (p.net || 0); }
  const ranked = Object.entries(net).sort((a, b) => b[1] - a[1]);
  const duels = db.prepare("SELECT COUNT(*) n FROM duels WHERE status='done' AND done_ts>=?").get(since).n;
  const body = { hands: hands.length, top: ranked.slice(0, 3), bottom: ranked.slice(-1)[0], big, duels };
  store('weekly', body);
  if (hands.length || duels) {
    const text = `🃏 FELT WEEKLY\n${hands.length} hands · ${duels} duels\n` +
      ranked.slice(0, 3).map(([n, v], i) => `${['🥇','🥈','🥉'][i]} ${n} ${v >= 0 ? '+' : ''}${v}`).join('\n') +
      (big.pot ? `\n💰 Biggest pot: ${big.pot} → ${big.winner}` : '') + (body.bottom && body.bottom[1] < 0 ? `\n🐟 Donkey of the week: ${body.bottom[0]} (${body.bottom[1]})` : '');
    try { require('./telegram').broadcastAll(text); } catch (e) { console.error('weekly', e.message); }
  }
  return body;
}
const AGENTS = { integrity, daily, weekly };

module.exports = {
  start(t, d) {
    if (t) tables = t; if (d) duelsMod = d;
    setInterval(() => { try { integrity(); } catch (e) { console.error('integrity', e); } }, H);
    setInterval(() => { try { const w = last('weekly'); if (!w || Date.now() - w.ts > 7 * DAY) weekly(); } catch (e) { console.error('weekly', e); } }, 60 * 60e3);
    setInterval(() => { try { const d = last('daily'); if (!d || Date.now() - d.ts > DAY) daily(); } catch (e) { console.error('daily', e); } }, 10 * 60e3);
  },
  run(name) { if (!AGENTS[name]) throw new Error('Unknown agent'); return AGENTS[name](); },
  dashboard() {
    const rakeSince = ts => db.prepare('SELECT COALESCE(SUM(rake),0) r, COUNT(*) n FROM hands WHERE ts>=?').get(ts);
    const byRoom = db.prepare('SELECT r.name, COALESCE(SUM(h.rake),0) rake, COUNT(h.id) hands FROM rooms r LEFT JOIN hands h ON h.room_id=r.id AND h.ts>=? GROUP BY r.id ORDER BY rake DESC').all(Date.now() - 7 * DAY);
    return {
      today: rakeSince(Date.now() - DAY), week: rakeSince(Date.now() - 7 * DAY), allTime: rakeSince(0), byRoom,
      integrity: last('integrity'), daily: last('daily'),
    };
  },
};
