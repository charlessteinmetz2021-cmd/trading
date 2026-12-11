// Assistant 24 h/24 : lancé par GitHub Actions toutes les 5 minutes.
// Analyse les marchés, demande à Claude de vérifier les annonces et le graphique,
// enregistre la proposition dans proposals.json et envoie une notification ntfy.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import Anthropic from "@anthropic-ai/sdk";
import * as I from "../indicators.js";
import { scoreMarket, adx } from "../signals.js";
import { loadAccount, saveAccount, track, manage, proposalActions, send } from "./suivi.mjs";

const cfg = JSON.parse(readFileSync("assistant-config.json", "utf8"));
const MARKETS = { BTC: { name: "Bitcoin", binance: "BTCUSDT", coinbase: "BTC-USD", dec: 2 }, XAU: { name: "Or", binance: "PAXGUSDT", coinbase: "PAXG-USD", dec: 2 }, NAS: { name: "Nasdaq", yahoo: "NQ=F", dec: 2 }, EUR: { name: "Euro / dollar", yahoo: "EURUSD=X", dec: 5 } };
const STEP = { "5m": 300, "15m": 900, "1h": 3600, "4h": 14400 };
const CB_GRAN = { "5m": 300, "15m": 900, "1h": 3600, "4h": 21600 };
const state = existsSync("assistant-state.json") ? JSON.parse(readFileSync("assistant-state.json", "utf8")) : { day: "", count: 0, lastSig: {} };
const proposals = existsSync("proposals.json") ? JSON.parse(readFileSync("proposals.json", "utf8")) : [];
const log = (...a) => console.log(new Date().toISOString(), ...a);

// Nasdaq : contrat à terme NQ (Yahoo Finance, gratuit, sans clé)
async function yahoo(sym, interval, range) {
  for (const host of ["query1", "query2"]) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=${interval}&range=${range}`, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!r.ok) { log("yahoo", host, r.status); continue; }
      const res = (await r.json()).chart.result[0], q = res.indicators.quote[0];
      return res.timestamp.map((t, i) => ({ time: t, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 })).filter(x => x.close != null && x.high != null);
    } catch (e) { log("yahoo", host, e?.message || e); }
  }
  throw new Error("Yahoo indisponible");
}
async function fetchCandles(m, tf) {
  if (m.yahoo) return yahoo(m.yahoo, tf === "4h" ? "1h" : tf, { "5m": "5d", "15m": "5d", "1h": "1mo", "4h": "3mo", "1d": "1y" }[tf]);
  for (const host of ["https://data-api.binance.vision", "https://api.binance.com"]) {
    try {
      const r = await fetch(`${host}/api/v3/klines?symbol=${m.binance}&interval=${tf}&limit=500`);
      if (!r.ok) continue;
      const rows = await r.json();
      if (rows.length) return rows.map(k => ({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
    } catch (e) {}
  }
  const r = await fetch(`https://api.exchange.coinbase.com/products/${m.coinbase}/candles?granularity=${CB_GRAN[tf]}`, { headers: { "User-Agent": "atelier-trading" } });
  const rows = await r.json();
  return rows.map(k => ({ time: k[0], low: +k[1], high: +k[2], open: +k[3], close: +k[4], volume: +k[5] })).sort((a, b) => a.time - b.time);
}

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

// Vérification « formation » (InstitutionalFx) avant toute proposition : refait les contrôles sur 15 min, 1 h, 4 h et daily.
// 1) pas de creux/sommets égaux (liquidité) entre l'entrée et un peu au-delà du stop : le prix irait les chercher et toucherait le stop ;
// 2) pas d'entrée dans une imbalance de grande UT (4 h, daily) dans le sens contraire ;
// 3) pas de zone contraire 4 h / daily entre l'entrée et l'objectif (sinon objectif ramené devant, et ratio revérifié).
const swingPts = (b, k) => { const o = []; for (let i = k; i < b.length - k; i++) { const w = b.slice(i - k, i + k + 1); if (b[i].high === Math.max(...w.map(x => x.high))) o.push({ t: "H", p: b[i].high }); if (b[i].low === Math.min(...w.map(x => x.low))) o.push({ t: "L", p: b[i].low }); } return o; };
const eqLevels = (b, k, type) => { const atr = I.atr(b).at(-1), tol = atr * 0.15, pts = swingPts(b, k).filter(x => x.t === type).slice(-12), r = []; for (let a = 0; a < pts.length; a++) for (let c = a + 1; c < pts.length; c++) if (Math.abs(pts[a].p - pts[c].p) <= tol) r.push((pts[a].p + pts[c].p) / 2); return r; };
const openFvg = (b, look = 150) => { const n = b.length - 1, r = []; for (let i = n; i > Math.max(2, n - look); i--) { if (b[i].low > b[i - 2].high) { const lo = b[i - 2].high, hi = b[i].low; if (!b.slice(i + 1).some(x => x.low <= lo)) r.push({ dir: 1, lo, hi }); } if (b[i].high < b[i - 2].low) { const lo = b[i].high, hi = b[i - 2].low; if (!b.slice(i + 1).some(x => x.high >= hi)) r.push({ dir: -1, lo, hi }); } } return r; };
const to4h = b => { const o = []; for (const x of b) { const t = x.time - (x.time % 14400), l = o[o.length - 1]; if (l && l.time === t) { l.high = Math.max(l.high, x.high); l.low = Math.min(l.low, x.low); l.close = x.close; } else o.push({ ...x, time: t }); } return o; };
async function formationCheck(m, p, b15) {
  const notes = [];
  const h1 = (await fetchCandles(m, "1h")).slice(0, -1), h4 = to4h(h1), d1 = (await fetchCandles(m, "1d")).slice(0, -1);
  const atr1h = I.atr(h1).at(-1), dir = p.dir, risk = Math.abs(p.entry - p.stop);
  // 1) liquidité derrière / sous le stop
  for (const [b, k, lab] of [[b15, 3, "15 min"], [h1, 3, "1 h"]]) {
    const lv = eqLevels(b, k, dir === 1 ? "L" : "H");
    const bad = lv.find(L => dir === 1 ? L < p.entry && L > p.stop - atr1h : L > p.entry && L < p.stop + atr1h);
    if (bad != null) return { ok: false, why: `${dir === 1 ? "creux" : "sommets"} égaux à ${bad.toFixed(m.dec ?? 2)} (${lab}) trop près du stop : le prix irait les chercher` };
  }
  notes.push("pas de liquidité égale près du stop");
  // 2) entrée dans une imbalance contraire de grande UT
  for (const [b, lab] of [[h4, "4 h"], [d1, "daily"]]) {
    const z = openFvg(b).find(f => f.dir === -dir && p.entry >= f.lo && p.entry <= f.hi);
    if (z) return { ok: false, why: `entrée dans une imbalance ${dir === 1 ? "baissière" : "haussière"} ${lab} (${z.lo.toFixed(m.dec ?? 2)}-${z.hi.toFixed(m.dec ?? 2)}) : zone de ${dir === 1 ? "vente" : "achat"} en grande UT` };
  }
  notes.push("entrée hors zone contraire 4 h / daily");
  // 3) zone contraire entre l'entrée et l'objectif
  let target = p.target;
  for (const [b, lab] of [[h4, "4 h"], [d1, "daily"]]) {
    for (const f of openFvg(b).filter(f => f.dir === -dir)) {
      const edge = dir === 1 ? f.lo : f.hi;
      if ((edge - p.entry) * dir > 0 && (target - edge) * dir > 0) { target = edge - dir * 0.1 * atr1h; notes.push(`objectif ramené devant l'imbalance ${lab} ${f.lo.toFixed(m.dec ?? 2)}-${f.hi.toFixed(m.dec ?? 2)}`); }
    }
  }
  if (Math.abs(target - p.entry) < 1.5 * risk) return { ok: false, why: `zone contraire avant l'objectif : il ne reste que ${(Math.abs(target - p.entry) / risk).toFixed(1)} R` };
  return { ok: true, target, notes };
}

// Calendrier économique gratuit (annonces à fort impact de la semaine)
async function calendar() {
  try {
    const r = await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json", { headers: { "User-Agent": "atelier-trading" } });
    const ev = await r.json();
    return ev.filter(e => e.impact === "High" && ["USD", "EUR", "ALL"].includes(e.country)).map(e => ({ title: e.title, t: Date.parse(e.date) }));
  } catch (e) { log("calendrier indisponible", e?.message || e); return null; }
}
const cal = await calendar();
const paris = t => new Date(t).toLocaleString("fr-FR", { timeZone: "Europe/Paris", weekday: "short", hour: "2-digit", minute: "2-digit" });
function calendarCheck() {
  if (!cal) return { block: false, text: "Calendrier économique indisponible." };
  const now = Date.now();
  const near = cal.filter(e => e.t > now - 30 * 60000 && e.t < now + 60 * 60000);
  const next = cal.filter(e => e.t > now && e.t < now + 24 * 3600000).slice(0, 4);
  return {
    block: near.length > 0,
    text: near.length ? `Annonce importante trop proche : ${near.map(e => `${e.title} (${paris(e.t)})`).join(", ")}.`
      : next.length ? `Prochaines annonces importantes (USD) : ${next.map(e => `${e.title} ${paris(e.t)}`).join(" ; ")}.` : "Aucune annonce importante dans les 24 h.",
  };
}

async function news(name) {
  let messages = [{ role: "user", content: `Cherche les actualités et annonces des dernières 24 heures et des prochaines 24 heures qui peuvent faire bouger ${name} : calendrier économique américain (CPI, NFP, FOMC, PIB…), discours de la Fed, actualités crypto ou géopolitiques. Réponds en 4 lignes maximum en français : les événements importants avec leur heure (heure de Paris), et le risque (faible, moyen, élevé) pour un trade intraday maintenant.` }];
  for (let i = 0; i < 3; i++) {
    const resp = await client.beta.messages.create({
      model: "claude-opus-5-5", max_tokens: 4000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      output_config: { effort: "low" }, tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 3 }], messages,
    });
    if (resp.stop_reason === "pause_turn") { messages = [...messages, { role: "assistant", content: resp.content }]; continue; }
    return resp.content.filter(x => x.type === "text").map(x => x.text).join(" ").trim();
  }
  return "Recherche d'actualités incomplète.";
}

const SCHEMA = { type: "object", additionalProperties: false, required: ["take", "direction", "entry", "stop", "target", "confidence", "reason"],
  properties: { take: { type: "boolean" }, direction: { type: "string", enum: ["achat", "vente"] }, entry: { type: "number" }, stop: { type: "number" }, target: { type: "number" },
    confidence: { type: "integer", description: "1 à 10" }, reason: { type: "string", description: "3 phrases max : pourquoi, méthodes qui confirment, risque lié aux annonces" } } };

async function notify(p) {
  const m = MARKETS[p.sym], f = v => v.toFixed(m.dec);
  await send({
    priority: 4, tags: [p.dir === 1 ? "chart_with_upwards_trend" : "chart_with_downwards_trend"],
    title: `${p.dir === 1 ? "Achat" : "Vente"} ${m.name} proposé`,
    message: `Entrée ${f(p.entry)} · SL ${f(p.stop)} · TP ${f(p.target)} (+${Math.round(Math.abs(p.target - p.entry) / ({ BTC: 1, XAU: 0.1, NAS: 1, EUR: 0.0001, ...(cfg.pip || {}) })[p.sym])} pips)${p.confidence ? ` · confiance ${p.confidence}/10` : ""}${state.pips ? `\nAujourd'hui : ${state.pips.done >= 0 ? "+" : ""}${state.pips.done} pips sur un objectif de ${(cfg.goalPips || {}).max || 150}` : ""}\n${p.reason}`,
    actions: proposalActions(p, cfg.siteUrl),
  });
}

async function getMinutes(sym) {
  const m = MARKETS[sym];
  if (m.yahoo) return yahoo(m.yahoo, "1m", "1d");
  for (const host of ["https://data-api.binance.vision", "https://api.binance.com"]) {
    try {
      const r = await fetch(`${host}/api/v3/klines?symbol=${m.binance}&interval=1m&limit=1000`);
      if (!r.ok) continue;
      const rows = await r.json();
      if (rows.length) return rows.map(k => ({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4] }));
    } catch (e) {}
  }
  const r = await fetch(`https://api.exchange.coinbase.com/products/${m.coinbase}/candles?granularity=60`, { headers: { "User-Agent": "atelier-trading" } });
  return (await r.json()).map(k => ({ time: k[0], low: +k[1], high: +k[2], open: +k[3], close: +k[4] })).sort((a, b) => a.time - b.time);
}

// 1) suivre les trades acceptés depuis le téléphone
const acc = loadAccount();
const follow = async () => { try { await track({ acc, state, proposals, markets: MARKETS, getMinutes }); } catch (e) { log("suivi : erreur", e?.stack || e); } saveAccount(acc); };
await follow();
const save = () => {
  writeFileSync("proposals.json", JSON.stringify(proposals.slice(0, 50), null, 1));
  writeFileSync("assistant-state.json", JSON.stringify(state, null, 1));
};

// 2) notification de test : un vrai prix, un vrai stop, que tu peux accepter pour essayer le suivi
if (process.env.TEST_NOTIF === "true") {
  const b = await getMinutes("BTC"), last = b[b.length - 1].close;
  const p = { id: "test-" + Date.now(), sym: "BTC", tf: "1m", dir: 1, entry: last, stop: last * 0.997, target: last * 1.006, score: 0, details: [], news: "", confidence: null, t: Date.now(), source: "github",
    reason: "Notification de test. Tu peux toucher « Accepter » pour essayer le suivi du trade (compte fictif)." };
  await notify(p);
  process.exit(0);
}
// 3) chercher de nouveaux trades
const scores = {};
// Pips : or 0,10 $, Nasdaq 1 point, Bitcoin 1 $ (réglable dans assistant-config.json)
const PIP = { BTC: 1, XAU: 0.1, NAS: 1, EUR: 0.0001, ...(cfg.pip || {}) };
const pipsOf = (p, to) => ((to - p.entry) * p.dir) / PIP[p.sym];
const parisNow = () => { const s = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Paris" }); return { day: s.slice(0, 10), hm: s.slice(11, 16), wd: new Date(s.replace(" ", "T")).getDay() }; };
const parisDay = t => new Date(t).toLocaleDateString("fr-CA", { timeZone: "Europe/Paris" });
// Séance de nuit (00 h-3 h) : ses trades ne comptent pas dans l'objectif de pips du jour
const isNight = x => /-N\d/.test(String(x.prop || x.id));
// Objectif du jour en pips (gagnés sur les trades fermés aujourd'hui) + prudence autour de l'ouverture américaine
// « connectée » = le site est ouvert et relié (il envoie un signal toutes les 2 minutes)
async function connected() {
  try {
    const r = await fetch(`https://ntfy.sh/${process.env.NTFY_TOPIC}-presence/json?poll=1&since=15m`);
    return r.ok && (await r.text()).includes('"event":"message"');
  } catch (e) { return false; }
}
async function dayGate() {
  const g = { min: 100, max: 150, stopLoss: 100, ...(cfg.goalPips || {}) }, now = parisNow();
  const done = acc.history.filter(h => parisDay(h.closedAt) === now.day && !isNight(h)).reduce((s, h) => s + pipsOf(h, h.exit), 0);
  const inPlay = acc.positions.filter(p => !isNight(p)).reduce((s, p) => s + Math.max(0, pipsOf(p, p.target)), 0);
  state.pips = { day: now.day, done: Math.round(done), inPlay: Math.round(inPlay) };
  const once = async (key, msg) => { if (state[key] === now.day) return; state[key] = now.day; await send(msg); };
  if (done >= g.min) { await once("goalSent", { title: `🎯 Objectif du jour atteint : +${Math.round(done)} pips`, message: "Je n'envoie plus de propositions aujourd'hui. Mieux vaut garder ce gain que forcer. Reprise demain.", priority: 4, tags: ["trophy"] }); return "objectif du jour atteint"; }
  const n = cfg.night; // { from: "00:00", to: "03:00", maxLossPct }
  if (n && now.hm >= n.from && now.hm < n.to) {
    // la nuit a sa propre limite de perte, séparée de celle de la journée
    const nPnl = acc.history.filter(h => isNight(h) && parisDay(h.openedAt) === now.day).reduce((s, h) => s + h.pnl, 0);
    const nRisk = acc.positions.filter(isNight).reduce((s, p) => s + Math.max(0, (p.entry - p.stop) * p.dir * p.qty), 0), nMax = (n.maxLossPct ?? 1) / 100 * (acc.balance - nPnl);
    if (nPnl <= -nMax + 0.01) { await once("nightLossSent", { title: `🌙 Nuit arrêtée : ${nPnl.toFixed(2)} $`, message: `La perte maximale de la nuit (${n.maxLossPct ?? 1} %) est atteinte. Plus de propositions avant 16 h.`, priority: 4, tags: ["octagonal_sign"] }); return "perte maximale de la nuit atteinte"; }
    if (nPnl - nRisk - 0.01 * acc.balance < -nMax - 0.01) return "nuit : un trade de plus pourrait dépasser la perte maximale de la nuit";
    const nightProps = proposals.filter(p => isNight(p) && parisDay(p.t) === now.day);
    if (!nightProps.length) return { night: true }; // première proposition de la nuit : toujours envoyée
    const accepted = [...acc.positions, ...acc.history].some(x => isNight(x) && parisDay(x.openedAt) === now.day);
    if (accepted || await connected()) return { night: true };
    return "nuit : j'attends que tu acceptes la première proposition ou que tu ouvres le site";
  }
  // perte maximale du jour : 2 % du compte (trades fermés + risque des trades encore ouverts)
  const dayPnl = acc.history.filter(h => parisDay(h.closedAt) === now.day && !isNight(h)).reduce((s, h) => s + h.pnl, 0), startBal = acc.balance - dayPnl;
  const openRisk = acc.positions.filter(p => !isNight(p)).reduce((s, p) => s + Math.max(0, (p.entry - p.stop) * p.dir * p.qty), 0), maxLoss = (cfg.maxDayLossPct ?? 2) / 100 * startBal;
  if (dayPnl <= -maxLoss) { await once("lossSent", { title: `Journée arrêtée : ${dayPnl.toFixed(2)} $ (−${cfg.maxDayLossPct ?? 2} %)`, message: "La perte maximale du jour est atteinte. Je n'envoie plus de propositions aujourd'hui pour protéger ton compte.", priority: 4, tags: ["octagonal_sign"] }); return "perte maximale du jour (2 %) atteinte"; }
  if (dayPnl - openRisk - 0.01 * acc.balance < -maxLoss - 0.01) return "un trade de plus pourrait dépasser 2 % de perte aujourd'hui";
  if (done <= -g.stopLoss) { await once("lossSent", { title: `Journée arrêtée : ${Math.round(done)} pips`, message: "La perte maximale du jour est atteinte. Je n'envoie plus de propositions aujourd'hui pour protéger ton compte.", priority: 4, tags: ["octagonal_sign"] }); return "perte maximale du jour atteinte"; }
  if (done + inPlay >= g.min) return `assez de trades en cours pour l'objectif (${Math.round(done)} gagnés + ${Math.round(inPlay)} en jeu)`;
  const w = cfg.window; // tes heures de trading (heure de Paris)
  if (w && !(now.hm >= w.from && now.hm < w.to)) return `en dehors de tes heures (${w.from}-${w.to})`;
  const us = { from: "15:00", to: "16:15", ...(cfg.usOpen || {}) };
  if (now.wd >= 1 && now.wd <= 5 && now.hm >= us.from && now.hm < us.to) return "ouverture américaine : pas de nouveau trade";
  return null;
}
// Avant l'ouverture américaine (15 h 30 Paris) : les trades en gain passent au point d'entrée, et je te préviens
async function usOpenGuard() {
  const now = parisNow(), at = cfg.usOpenGuard || "15:20";
  if (now.wd < 1 || now.wd > 5 || now.hm < at || now.hm >= "15:30" || state.usGuard === now.day) return;
  state.usGuard = now.day;
  const lines = [];
  for (const p of acc.positions) {
    const pips = p.last != null ? pipsOf(p, p.last) : 0;
    if (pips > 0 && (p.stop - p.entry) * p.dir < 0) { p.stop = p.entry + p.dir * 0.05 * p.R; p.locked = p.locked ?? 0.05; lines.push(`• ${MARKETS[p.sym].name} (+${Math.round(pips)} pips) : stop loss remonté au point d'entrée`); }
    else lines.push(`• ${MARKETS[p.sym].name} (${Math.round(pips)} pips) : à surveiller, ça peut bouger fort`);
  }
  await send({ title: "⚠️ Ouverture américaine dans 10 minutes", message: (lines.length ? lines.join("\n") + "\n" : "") + "Je ne propose aucun nouveau trade jusqu'à 16 h 15, le temps que le marché se calme.", priority: 4, tags: ["us"] });
}
// Démarrage : tes 10 premiers trades sont filtrés plus sévèrement et protégés plus tôt ;
// ensuite, si les résultats sont bons, le lot conseillé augmente (risque 1 % puis 2 % du capital).
function warmup() {
  const w = { trades: 10, since: 0, minScore: 10, breakeven: 0.7, ...(cfg.warmup || {}) };
  const mine = x => !x.isAdd && !String(x.id).startsWith("test") && (x.openedAt || 0) >= w.since;
  const closed = acc.history.filter(mine), open = acc.positions.filter(mine).length;
  const wins = closed.filter(h => h.pnl > 0).length, pnl = closed.reduce((s, h) => s + h.pnl, 0);
  const n = closed.length + open, inWarm = n < w.trades;
  const good = !inWarm && closed.length && wins / closed.length >= 0.6 && pnl > 0;
  return { ...w, n, inWarm, good, wins, closed: closed.length, pnl };
}
function lotAdvice(p, W) {
  const r = { capital: 100, cur: "€", lotUnit: 1, minLot: 0.01, riskWarm: 0.01, riskAfter: 0.02, ...(cfg.real || {}) };
  if (!state.warmBal) state.warmBal = acc.balance;
  const cap = r.capital * (acc.balance / state.warmBal); // ton capital suit les résultats du compte du serveur
  const risk = W.good ? r.riskAfter : r.riskWarm, dist = Math.abs(p.entry - p.stop) * r.lotUnit;
  const lot = Math.floor(((cap * risk) / dist) * 100) / 100;
  if (lot < r.minLot) { const rk = r.minLot * dist, pc = Math.round((rk / cap) * 100);
    return `Lot conseillé : ${r.minLot} (le minimum). Risque ≈ ${rk.toFixed(2)} ${r.cur}, soit ${pc} % de ton capital${rk > cap * risk * 1.5 ? " : c'est plus que conseillé, ne monte surtout pas au-dessus" : ""}.`; }
  return `Lot conseillé : ${lot.toFixed(2)} (risque ≈ ${(lot * dist).toFixed(2)} ${r.cur}, ${Math.round(risk * 100)} % de ton capital ≈ ${cap.toFixed(0)} ${r.cur}).`;
}
// stop au point d'entrée plus tôt pendant le démarrage
const markBe = () => { const W = warmup(); for (const p of acc.positions) if (p.beAt == null) p.beAt = W.inWarm ? W.breakeven : (cfg.manage?.breakeven ?? 1); };
// Tableau de bord lu par le site : séance, objectif de pips, perte du jour, raison d'attente
function dashboard(gate) {
  const now = parisNow(), g = { min: 150, max: 150, ...(cfg.goalPips || {}) }, w = cfg.window || {}, n = cfg.night || {}, us = cfg.usOpen || {};
  const dayH = acc.history.filter(h => parisDay(h.closedAt) === now.day && !isNight(h)), nightH = acc.history.filter(h => isNight(h) && parisDay(h.openedAt) === now.day);
  const dayPnl = dayH.reduce((s, h) => s + h.pnl, 0), nightPnl = nightH.reduce((s, h) => s + h.pnl, 0);
  const wd = now.wd >= 1 && now.wd <= 5;
  const session = n.from && now.hm >= n.from && now.hm < n.to ? "nuit" : wd && us.from && now.hm >= us.from && now.hm < us.to ? "ouverture US" : w.from && now.hm >= w.from && now.hm < w.to ? "jour" : "hors heures";
  return { t: Date.now(), day: now.day, session, window: w, night: n, usOpen: us, goal: g.max, pipsDone: state.pips?.done ?? 0, pipsInPlay: state.pips?.inPlay ?? 0,
    dayPnl, maxDayLoss: (cfg.maxDayLossPct ?? 2) / 100 * (acc.balance - dayPnl), nightPnl, maxNightLoss: (n.maxLossPct ?? 2) / 100 * (acc.balance - nightPnl),
    gate: gate && !gate.night ? String(gate) : null, proposalsToday: state.count, maxPerDay: cfg.maxPerDay, warm: warmup(), markets: cfg.markets };
}
async function scan() {
const today = new Date().toLocaleDateString("fr-CA", { timeZone: "Europe/Paris" }); // journée à l'heure de Paris
if (state.day !== today) { state.day = today; state.count = 0; state.nightCount = 0; }
try { await usOpenGuard(); } catch (e) { log("ouverture US : erreur", e?.message || e); }
let gate = await dayGate();
try { acc.dash = dashboard(gate); saveAccount(acc); } catch (e) { log("tableau de bord : erreur", e?.message || e); }
const night = gate?.night; if (night) gate = null;
if (gate) log("pas de nouvelle proposition :", gate); else if (night) log("séance de nuit");
const W = warmup(), minScore = W.inWarm || !W.good ? Math.max(cfg.minScore, W.minScore) : cfg.minScore;
log(`démarrage : ${W.n}/${W.trades} trades, ${W.wins}/${W.closed} gagnants, score exigé ${minScore}`);
for (const sym of cfg.markets) {
  const m = MARKETS[sym];
  try {
    const all = await fetchCandles(m, cfg.timeframe);
    const b = all.slice(0, -1); // bougies clôturées seulement
    if (b.length < 210) { log(sym, "pas assez de données"); continue; }
    const sc = scoreMarket(b, STEP[cfg.timeframe], 0);
    scores[sym] = sc.score;
    const sig = `${b[b.length - 1].time}:${Math.sign(sc.score)}`;
    log(sym, "score", sc.score, sc.details.map(x => `${x.name}:${x.v}`).join(" "));
    const pending = proposals.some(p => p.sym === sym && !p.id.startsWith("test") && Date.now() - p.t < (cfg.cooldownMin || 60) * 60000); // au plus une proposition par marché et par heure
    if (gate || Math.abs(sc.score) < minScore || state.lastSig[sym] === sig || pending || (!night && state.count >= cfg.maxPerDay) || (night && (state.nightCount || 0) >= (cfg.night.max || 3))) continue;
    state.lastSig[sym] = sig;
    const cc = calendarCheck();
    if (cc.block) { log(sym, "signal ignoré :", cc.text); continue; }
    const dir = sc.score > 0 ? 1 : -1;
    // filtres par marché, choisis d'après le backtest (scripts/backtest.mjs) : moins de signaux, mais de meilleurs
    const F = (cfg.filters || {})[sym] || {};
    if (F.minScore && Math.abs(sc.score) < F.minScore) { log(sym, `ignoré : score ${sc.score} sous ${F.minScore} pour ce marché`); continue; }
    if (F.adx) { const a = adx(b.slice(-300)); if (a == null || a < F.adx) { log(sym, `ignoré : marché sans tendance nette (ADX ${a?.toFixed(0)} < ${F.adx})`); continue; } }
    if (F.confirm1h && !(W.inWarm || !W.good)) {
      const h = scoreMarket((await fetchCandles(m, "1h")).slice(0, -1), 3600, 0).score;
      if (Math.sign(h) !== dir || Math.abs(h) < 4) { log(sym, `ignoré : la tendance 1 h ne confirme pas (score ${h})`); continue; }
    }
    if (W.inWarm || !W.good) { // confirmation par la tendance d'une heure
      const h = scoreMarket((await fetchCandles(m, "1h")).slice(0, -1), 3600, 0).score;
      if (Math.sign(h) !== dir || Math.abs(h) < 4) { log(sym, `ignoré : la tendance 1 h ne confirme pas (score ${h})`); continue; }
    }
    let stop = dir === 1 ? Math.min(sc.px - 1.5 * sc.atr, sc.pl ?? Infinity) : Math.max(sc.px + 1.5 * sc.atr, sc.ph ?? -Infinity);
    if (!isFinite(stop) || Math.abs(sc.px - stop) > 4 * sc.atr) stop = sc.px - dir * 1.5 * sc.atr;
    let p = { id: `${sym}-${Date.now()}`, sym, tf: cfg.timeframe, dir, entry: sc.px, stop, target: sc.px + dir * (cfg.targetR || 2) * Math.abs(sc.px - stop), score: sc.score,
      details: sc.details.map(x => ({ name: x.name, v: x.v })), news: cc.text, reason: `${sc.details.filter(x => Math.sign(x.v) === Math.sign(sc.score)).length} méthodes sur ${sc.details.length} vont dans le même sens : ${sc.details.filter(x => Math.sign(x.v) === Math.sign(sc.score)).map(x => x.name).join(", ")}.`, confidence: null, t: Date.now(), source: "github" };
    if (client) {
      const n = (cfg.checkNews ? await news(m.name) : "") + " " + cc.text;
      const bars = b.slice(-80).map(x => `${x.open},${x.high},${x.low},${x.close}`).join("\n");
      const resp = await client.beta.messages.create({
        model: "claude-opus-5-5", max_tokens: 6000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
        output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
        system: "Tu es un trader discipliné qui prépare des propositions de trade pour une personne qui s'entraîne sur un simulateur. Tu ne proposes un trade (take = true) que si plusieurs méthodes concordent, que le ratio risque/rendement est d'au moins 1,5 et qu'aucune annonce majeure n'arrive dans l'heure. Sinon take = false.",
        messages: [{ role: "user", content: `Marché ${m.name}, unité ${cfg.timeframe}, prix ${sc.px}.\nSignal : ${dir === 1 ? "achat" : "vente"}, score ${sc.score}.\nMéthodes : ${sc.details.map(x => `${x.name} ${x.v} (${x.why})`).join(" ; ")}.\nBase : entrée ${sc.px}, stop ${stop}, objectif ${p.target}, ATR ${sc.atr}.\nAnnonces : ${n || "non vérifiées"}\n80 bougies (o,h,l,c) :\n${bars}` }],
      });
      if (resp.stop_reason === "refusal") { log(sym, "refus"); continue; }
      const dec = JSON.parse(resp.content.find(x => x.type === "text").text);
      if (!dec.take) { log(sym, "écarté par Claude :", dec.reason); continue; }
      p = { ...p, dir: dec.direction === "achat" ? 1 : -1, entry: dec.entry, stop: dec.stop, target: dec.target, reason: dec.reason, confidence: dec.confidence, news: n.trim() };
    }
    if ((p.stop - p.entry) * p.dir >= 0 || (p.target - p.entry) * p.dir <= 0) { log(sym, "niveaux incohérents, ignoré"); continue; }
    // objectif précis : l'objectif du trade ne dépasse pas ce qu'il reste à faire pour atteindre le haut de l'objectif du jour
    const gp = { min: 100, max: 150, ...(cfg.goalPips || {}) }, left = gp.max - (state.pips?.done || 0) - (state.pips?.inPlay || 0);
    const tpPips = Math.abs(p.target - p.entry) / PIP[sym], slPips = Math.abs(p.stop - p.entry) / PIP[sym];
    if (tpPips > left) { p.target = p.entry + p.dir * left * PIP[sym]; log(sym, `objectif ramené à ${Math.round(left)} pips`); }
    if (Math.abs(p.target - p.entry) / PIP[sym] < 1.5 * slPips) { log(sym, `ignoré : ${Math.round(Math.min(tpPips, left))} pips à gagner pour ${Math.round(slPips)} pips de risque, pas assez`); continue; }
    // revérification complète selon la formation (structure multi-UT, liquidité, imbalances), deux fois : avec le prix du signal puis avec le prix du moment
    let fc; try { fc = await formationCheck(m, p, b); } catch (e) { log(sym, "vérification formation : erreur", e?.message || e); continue; }
    if (!fc.ok) { log(sym, "écarté par la vérification formation :", fc.why); continue; }
    p.target = fc.target;
    try { const nowPx = (await fetchCandles(m, "5m")).at(-1).close, moved = Math.abs(nowPx - p.entry) / Math.abs(p.entry - p.stop); if (moved > 0.3) { log(sym, `écarté : le prix a déjà bougé de ${moved.toFixed(1)} R depuis le signal`); continue; } const fc2 = await formationCheck(m, { ...p, entry: nowPx }, b); if (!fc2.ok) { log(sym, "écarté à la 2e vérification :", fc2.why); continue; } } catch (e) {}
    p.reason = `${p.reason}\nVérifié 2 fois selon la formation : ${fc.notes.join(", ")}.`;
    p.lot = lotAdvice(p, W);
    p.reason = `${W.inWarm ? `Trade ${W.n + 1}/${W.trades} de démarrage (sélection renforcée). ` : ""}${p.reason}\n${p.lot}`;
    if (night) { p.id = `${sym}-N${Date.now()}`; p.reason = `🌙 Séance de nuit (hors objectif de ${(cfg.goalPips || {}).max || 150} pips). ${p.reason}`; state.nightCount = (state.nightDay === state.day ? state.nightCount || 0 : 0) + 1; state.nightDay = state.day; }
    proposals.unshift(p); if (!night) state.count++;
    await notify(p);
    log(sym, "proposition envoyée", JSON.stringify(p));
  } catch (e) { log(sym, "erreur", e?.message || e); }
}
// 4) sécuriser les trades ouverts (stop au point d'entrée, stop suiveur, renfort)
markBe(); try { await manage({ acc, scores, cfg, markets: MARKETS }); } catch (e) { log("gestion : erreur", e?.stack || e); }
saveAccount(acc);
save();
}

// GitHub ne lance le cron qu'environ une fois par heure : le script reste donc allumé (LOOP_MINUTES),
// lit tes boutons toutes les 20 secondes, vérifie les prix et cherche des trades toutes les 5 minutes,
// et enregistre l'état dans le dépôt pour le site.
const LOOP = +(process.env.LOOP_MINUTES || 0), end = Date.now() + LOOP * 60000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const shape = () => JSON.stringify([acc.positions.map(p => [p.id, p.stop, p.target]), acc.history.length, proposals.slice(0, 5).map(p => [p.id, p.status]), acc.dash?.gate, acc.dash?.session]);
let lastScan = 0, lastCommit = 0, lastShape = "";
function commit(force) {
  if (!LOOP) return;
  const s = shape();
  if (!force && s === lastShape && Date.now() - lastCommit < 10 * 60000) return;
  try {
    execSync("git add proposals.json assistant-state.json server-account.json", { stdio: "ignore" });
    try { execSync("git diff --cached --quiet"); return; } catch (e) {}
    execSync('git commit -q -m "Assistant : suivi des trades" && git pull -q --rebase -X theirs origin main && git push -q origin main', { stdio: "inherit" });
    lastCommit = Date.now(); lastShape = s;
  } catch (e) { log("enregistrement impossible", e?.message || e); }
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { log("arrêt demandé, j'enregistre"); commit(true); process.exit(0); });
// Alertes de prix (alerts.json, écrit par Claude) : notification quand un marché approche ou touche sa zone, ou quand le plan est annulé
// Niveaux exprimés en prix du broker de Fany ; offset = écart broker - Yahoo.
let lastAlert = 0;
async function alerts() {
  if (Date.now() - lastAlert < 60000) return; lastAlert = Date.now();
  if (LOOP) try { execSync("git fetch -q origin main && git checkout origin/main -- alerts.json", { stdio: "ignore" }); } catch (e) {} // dernières alertes écrites par Claude
  if (!existsSync("alerts.json")) return;
  let list; try { list = JSON.parse(readFileSync("alerts.json", "utf8")); } catch (e) { return; }
  state.alerts ||= {};
  for (const a of list) {
    if (a.until && Date.now() > Date.parse(a.until)) continue;
    const st = state.alerts[a.id] ||= {}; if (st.done) continue;
    let px, lo3, hi3; try { const b = await yahoo(a.yahoo, "1m", "1d"); px = b.at(-1).close + (a.offset || 0); const r = b.slice(-3); lo3 = Math.min(...r.map(x => x.low)) + (a.offset || 0); hi3 = Math.max(...r.map(x => x.high)) + (a.offset || 0); } catch (e) { continue; }
    const d = a.lo < 10 ? 4 : 2, f = v => v.toFixed(d), sens = a.dir === 1 ? "ACHAT" : "VENTE";
    const plan = `${sens} ${a.name} zone ${f(a.lo)}-${f(a.hi)} · stop ${f(a.stop)} · objectif ${f(a.target)} · ${a.lot || "0,01"} lot · je t'envoie ✅ quand c'est confirmé`;
    if ((a.cancelAbove && px >= a.cancelAbove) || (a.cancelBelow && px <= a.cancelBelow)) {
      if (!st.confirmed) { st.done = true; await send({ title: `❌ ${a.name} : plan annulé`, message: `Prix ${f(px)} : ${px >= (a.cancelAbove ?? Infinity) ? "au-dessus du stop prévu" : "la cible a été atteinte sans entrée"}. On ne prend pas ce trade.`, priority: 3, tags: ["x"] }); }
      continue;
    }
    const touched = a.dir === 1 ? lo3 <= a.hi && px > a.stop : hi3 >= a.lo && px < a.stop; // mèche dans la zone sur les 3 dernières minutes (un passage rapide entre deux contrôles compte aussi)
    if (touched && !st.inZone) { st.inZone = true; st.zoneAt = Math.floor(Date.now() / 1000) - 60; await send({ title: `🎯 ${a.name} dans la zone (${f(px)})`, message: `Ne rentre pas encore : j'attends la confirmation. ${plan}`, priority: 3, tags: ["dart"] }); continue; }
    if (st.inZone && !st.confirmed) { // confirmation : prise de liquidité dans la zone puis cassure de structure en 1 min (BOS par une clôture)
      try {
        const m1 = (await yahoo(a.yahoo, "1m", "1d")).map(x => ({ ...x, high: x.high + (a.offset || 0), low: x.low + (a.offset || 0), close: x.close + (a.offset || 0) }));
        const since = m1.filter(x => x.time >= st.zoneAt); if (since.length < 4) continue;
        const ext = a.dir === 1 ? since.reduce((m, x) => x.low < m.low ? x : m) : since.reduce((m, x) => x.high > m.high ? x : m);
        const k = m1.indexOf(ext), before = m1.slice(Math.max(0, k - 10), k), after = m1.slice(k + 1);
        if (!before.length || !after.length) continue;
        // niveau de cassure : dernier petit creux (vente) / petit sommet (achat) avant l'extrême ; sinon l'extrême des 10 bougies
        const piv = []; for (let i = 1; i < before.length - 1; i++) { const p = before[i], q = before[i - 1], r = before[i + 1]; if (a.dir === 1 ? p.high > q.high && p.high >= r.high : p.low < q.low && p.low <= r.low) piv.push(a.dir === 1 ? p.high : p.low); }
        const lvl = piv.length ? piv.at(-1) : a.dir === 1 ? Math.max(...before.map(x => x.high)) : Math.min(...before.map(x => x.low));
        const swept = a.dir === 1 ? ext.low > a.stop : ext.high < a.stop;
        const bos = after.find(x => a.dir === 1 ? x.close > lvl : x.close < lvl);
        const now = m1.at(-1).close, rr = (a.target - now) * a.dir / ((now - a.stop) * a.dir);
        if (swept && bos && rr >= 1.5) {
          st.confirmed = true;
          await send({ title: `✅ ${a.name} CONFIRMÉ : ${a.dir === 1 ? "ACHÈTE" : "VENDS"} MAINTENANT`, message: `Prix ${f(now)} · stop ${f(a.stop)} · objectif ${f(a.target)} · ratio ${rr.toFixed(1)} R · ${a.lot || "0,01"} lot.\nLe prix a pris la liquidité à ${f(a.dir === 1 ? ext.low : ext.high)} puis a cassé ${f(lvl)} en 1 min. Stop au point d'entrée dès +1 R.`, priority: 5, tags: ["white_check_mark"] });
        } else if (bos && rr < 1.5 && !st.late) { st.late = true; await send({ title: `⌛ ${a.name} : confirmation trop tardive`, message: `Le prix est déjà à ${f(now)}, le ratio n'est plus que de ${rr.toFixed(1)} R. On ne court pas après.`, priority: 3, tags: ["hourglass"] }); }
      } catch (e) { log("confirmation", a.id, e?.message || e); }
      continue;
    }
    if (st.inZone) continue;
    const dist = px < a.lo ? a.lo - px : px - a.hi;
    if (dist <= a.near && !st.near) { st.near = true; await send({ title: `⏳ ${a.name} approche de la zone (${f(px)})`, message: `Prépare-toi : ${plan}`, priority: 4, tags: ["hourglass"] }); }
  }
}

do {
  try { await alerts(); } catch (e) { log("alertes : erreur", e?.message || e); }
  if (Date.now() - lastScan >= 5 * 60000) { lastScan = Date.now(); await scan(); }
  else { await follow(); markBe(); try { await manage({ acc, scores, cfg, markets: MARKETS }); } catch (e) {} saveAccount(acc); save(); }
  commit();
  if (LOOP) await sleep(20000);
} while (Date.now() < end);
commit(true);
