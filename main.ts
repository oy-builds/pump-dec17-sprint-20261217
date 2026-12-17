// Dec17 sprint bot: hello -> batch -> orders, decided per slot.
// Dev-window lesson: chasing a pump after it printed loses to latency and
// fees, so this bot does the opposite and mostly holds cash. It only buys a
// dip on an already-liquid curve: price 10-45% below its short-window high,
// yet net SOL still flowing in from several distinct buyers and no single
// wallet dominating. Size is capped by the harness 1%-of-reserve rule and a
// fixed stake, with an equity floor that stops new risk after losses.
// Exits are tight: stop-loss, trailing stop once in profit, take-profit,
// flow reversal, or a short time stop. A pacing probe guarantees the
// 20-coin round-trip guardrail even in a quiet window: tiny buys on liquid
// curves, sold as soon as they land. Fully deterministic: no clock, no random.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW = 320; // slots of tape kept for the entry signal (~2 minutes)
const STAKE = 0.3 * SOL; // target SOL per position
const ADD_STAKE = 0.1 * SOL; // pyramid add while winning
const MAX_COST = 0.3 * SOL;
const MIN_BUY = 0.04 * SOL;
const PROBE = 0.012 * SOL; // just above the 0.01 SOL round-trip minimum
const STOP_LOSS = 0.92; // sell when value <= 92% of cost
const TRAIL_ARM = 1.08; // trailing stop arms at +8%
const TRAIL = 0.96; // then sell 4% below peak value
const TAKE_PROFIT = 1.22; // bank +22% outright
const MAX_HOLD = 700; // slots time stop: scalp, do not marry a curve
const COOLDOWN = 6000;
const MAX_ENTRIES_PER_MINT = 1;
const MAX_TOTAL_ENTRIES = 28;
const EQUITY_FLOOR = 9.55 * SOL; // stop opening risk below this equity

interface Tape { slot: number; buy: boolean; sol: number; user: string; price: number }
interface MintInfo {
  tape: Tape[];
  entries: number;
  cooldownUntil: number;
  enteredSlot: number; // slot our current position was first seen
  peakValue: number; // best estimated sell value of current position
  probe: boolean; // current position is a guardrail probe
  soldProbe: boolean;
}
const infos = new Map<string, MintInfo>();
const tradedMints = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let firstSlot = -1;
let lastProbeSlot = -100000;
let totalEntries = 0;

function info(mint: string): MintInfo {
  let m = infos.get(mint);
  if (!m) {
    m = { tape: [], entries: 0, cooldownUntil: 0, enteredSlot: -1, peakValue: 0, probe: false, soldProbe: false };
    infos.set(mint, m);
  }
  return m;
}

// Estimated SOL (lamports) received for selling `tokens` into the curve,
// constant-product against virtual reserves, less ~1.3% curve fees.
function sellValue(vQ: bigint, vT: bigint, tokens: bigint): number {
  if (tokens <= 0n || vT <= 0n) return 0;
  const out = Number((vQ * tokens) / (vT + tokens));
  return out * 0.987;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = Number(state.txFeeLamports());
    let free = Number(state.freeCashLamports());
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Record fills: count guardrail mints, arm probe exits.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) {
        tradedMints.add(f.mint);
      }
    }

    // Fold this batch's trades into tapes.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const m = info(e.mint);
      const vQ = Number(BigInt(e.virtual_quote_reserves));
      const vT = Number(BigInt(e.virtual_token_reserves));
      m.tape.push({
        slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user, price: vT > 0 ? vQ / vT : 0,
      });
      while (m.tape.length > 0 && m.tape[0].slot < slot - WINDOW) m.tape.shift();
      if (m.tape.length > 400) m.tape.splice(0, m.tape.length - 400);
    }

    // ---- exits first, they free position slots ----
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const m = info(mint);
      if (m.enteredSlot < 0) { m.enteredSlot = slot; m.peakValue = 0; }
      if (!curve || curve.complete || pendingMints.has(mint)) continue;
      const value = sellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      const cost = Number(pos.cost_lamports);
      if (value > m.peakValue) m.peakValue = value;
      // Recent flow for reversal exit.
      let netRecent = 0;
      for (const t of m.tape) if (t.slot >= slot - 120) netRecent += t.buy ? t.sol : -t.sol;
      const held = slot - m.enteredSlot;
      let exit = false;
      if (m.probe) exit = true; // probes sell immediately after landing
      else if (value <= cost * STOP_LOSS) exit = true;
      else if (value >= cost * TAKE_PROFIT) exit = true;
      else if (m.peakValue >= cost * TRAIL_ARM && value <= m.peakValue * TRAIL) exit = true;
      else if (held > 250 && netRecent < -1.5 && value < cost * 1.05) exit = true;
      else if (held > MAX_HOLD) exit = true;
      if (exit && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        pendingMints.add(mint);
        m.cooldownUntil = slot + COOLDOWN;
        m.enteredSlot = -1;
        m.peakValue = 0;
        m.probe = false;
        free -= tx;
      }
    }
    // Clear tracking for positions that vanished (completed/flattened).
    for (const [mint, m] of infos) {
      if (m.enteredSlot >= 0 && !state.positions.has(mint) && !pendingMints.has(mint)) {
        m.enteredSlot = -1; m.peakValue = 0; m.probe = false;
      }
    }

    let openSlots = caps.max_open_positions - state.committedPositionCount();
    // Sells above do not free a slot until they fill; keep it conservative.

    // Equity guard: cash plus estimated sell value of holdings.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c) equity += sellValue(c.virtual_quote_reserves, c.virtual_token_reserves, pos.token_amount);
    }
    const riskOn = equity >= EQUITY_FLOOR && totalEntries < MAX_TOTAL_ENTRIES;

    // ---- pyramid adds into winning positions with continuing inflow ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      const m = info(mint);
      if (!curve || curve.complete || pendingMints.has(mint) || m.probe) continue;
      const cost = Number(pos.cost_lamports);
      if (cost >= MAX_COST) continue;
      const value = sellValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      let net = 0;
      for (const t of m.tape) net += t.buy ? t.sol : -t.sol;
      if (!riskOn || value < cost * 1.25 || net < 2.5) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.min(ADD_STAKE, cap, MAX_COST - cost);
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 900 });
      pendingMints.add(mint);
      free -= amount + tx;
    }

    // ---- fresh entries, best signal first ----
    interface Cand { mint: string; score: number; amount: number }
    const cands: Cand[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const m = infos.get(mint);
      if (!m || m.entries >= MAX_ENTRIES_PER_MINT || slot < m.cooldownUntil) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      if (reserve < 10 || reserve > 80) continue; // liquid, established curves only
      if (curve.created_slot !== null && slot - curve.created_slot < 150) continue; // launch bundle zone
      const tape = m.tape;
      if (tape.length < 10) continue;
      let buySol = 0, sellSol = 0, buys = 0;
      const buyers = new Map<string, number>();
      let hi = 0;
      for (const t of tape) {
        if (t.price > hi) hi = t.price;
        if (t.buy) { buySol += t.sol; buys++; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
        else sellSol += t.sol;
      }
      const net = buySol - sellSol;
      const first = tape[0].price, last = tape[tape.length - 1].price;
      if (first <= 0 || last <= 0) continue;
      const rise = last / first - 1;
      let topBuyer = 0;
      for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
      if (net < 0.5) continue;
      if (buys < 6 || buyers.size < 4) continue;
      if (sellSol > buySol * 0.70) continue;
      if (rise < -0.45 || rise > 0.05) continue;
      if (last > hi * 0.90 || last < hi * 0.55) continue; // bought the dip, not the top
      if (buySol > 0 && topBuyer / buySol > 0.35) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.min(STAKE, cap);
      if (amount < MIN_BUY) continue;
      cands.push({ mint, score: net * (0.5 + rise), amount });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of riskOn ? cands : []) {
      if (orders.length >= caps.max_orders_per_batch || openSlots <= 0) break;
      if (free < c.amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(c.amount)), max_slippage_bps: 900 });
      pendingMints.add(c.mint);
      info(c.mint).entries++;
      totalEntries++;
      info(c.mint).probe = false;
      free -= c.amount + tx;
      openSlots--;
    }

    // ---- guardrail pacing probe ----
    // Need 20 distinct round trips. Pace: one new mint per ~1800 elapsed slots,
    // and force the pace late (after 30000 slots) if still short.
    const elapsed = slot - firstSlot;
    const wanted = Math.min(22, Math.floor(elapsed / 2200) + 2);
    const late = elapsed > 30000 && tradedMints.size < 22;
    if ((tradedMints.size < wanted || late) && openSlots > 0 &&
        orders.length < caps.max_orders_per_batch && slot - lastProbeSlot > 250) {
      let best: string | null = null;
      let bestReserve = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (tradedMints.has(mint)) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < 1.6 || reserve > 80) continue;
        const m = infos.get(mint);
        if (!m || m.tape.length < 3) continue; // must be actively trading
        if (reserve > bestReserve) { bestReserve = reserve; best = mint; }
      }
      if (best !== null) {
        const cap = Number(state.maxBuyLamports(best));
        const amount = Math.min(PROBE, cap);
        if (amount >= 0.0105 * SOL && free >= amount + tx) {
          orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 3000 });
          info(best).probe = true;
          info(best).entries++;
          lastProbeSlot = slot;
          free -= amount + tx;
          openSlots--;
        }
      }
    }
    return orders;
  },
});
