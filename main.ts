// Dec 14 sprint bot v2: buy violent 30s momentum on liquid young coins with
// broad inflow, pyramid into winners that keep flowing, take +15% quickly,
// cut on flow reversal, and keep guardrail pace for the 20-coin bar.
import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const WINDOW_SEC = 6 * 3600;

interface MintInfo {
  createdTs: number;
  creator: string | null;
  trades: number;
  buyers: Set<string>;
  flow: { ts: number; sol: number; user: string; buy: boolean }[];
  peakPrice: number;
  devSold: boolean;
  lastTs: number;
  prices: { ts: number; px: number }[];
}

interface Held {
  entryTs: number;
  entryPrice: number;
  peakPrice: number;
  adds: number;
  filler: boolean;
  filled: boolean;
}

const mints = new Map<string, MintInfo>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
let firstTs = 0;
let nowTs = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / 1e9 : 0;
}

function flowStats(info: MintInfo, winSec: number) {
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  const winBuyers = new Set<string>();
  for (const h of info.flow) {
    if (h.ts < nowTs - winSec) continue;
    net += h.sol;
    if (h.buy) {
      buySol += h.sol;
      winBuyers.add(h.user);
    } else {
      sellSol -= h.sol;
    }
  }
  return { net, buySol, sellSol, winBuyers: winBuyers.size };
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (ts > 0) {
      if (firstTs === 0) firstTs = ts;
      nowTs = Math.max(nowTs, ts);
    }
    let info = mints.get(e.mint);
    if (!info) {
      info = {
        createdTs: ts,
        creator: null,
        trades: 0,
        buyers: new Set(),
        flow: [],
        peakPrice: 0,
        devSold: false,
        lastTs: ts,
        prices: [],
      };
      mints.set(e.mint, info);
    }
    info.lastTs = ts;
    if (e.event === 'CreateEvent') {
      info.createdTs = ts;
      info.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      info.trades += 1;
      const sol = Number(e.quote_amount) / 1e9;
      info.flow.push({ ts, sol: e.is_buy ? sol : -sol, user: e.user, buy: e.is_buy });
      while (info.flow.length > 0 && info.flow[0].ts < ts - 900) info.flow.shift();
      if (e.is_buy) info.buyers.add(e.user);
      const vx = Number(e.virtual_quote_reserves);
      const vy = Number(e.virtual_token_reserves);
      if (vy > 0) {
        info.peakPrice = Math.max(info.peakPrice, vx / vy);
        info.prices.push({ ts, px: vx / vy });
        while (info.prices.length > 0 && info.prices[0].ts < ts - 180) info.prices.shift();
      }
      if (info.creator !== null && e.user === info.creator && !e.is_buy) info.devSold = true;
    }
  }
}

function syncHeld(state: BotState): void {
  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingBuys.has(mint)) held.delete(mint);
  }
  for (const [mint, pos] of state.positions) {
    if (pos.token_amount > 0n) {
      tradedMints.add(mint);
      const existing = held.get(mint);
      if (existing && !existing.filled) {
        existing.entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
        existing.peakPrice = Math.max(existing.peakPrice, existing.entryPrice);
        existing.entryTs = nowTs;
        existing.filled = true;
      }
      if (!held.has(mint)) {
        const px = Number(pos.cost_lamports) / Number(pos.token_amount);
        held.set(mint, { entryTs: nowTs, entryPrice: px, peakPrice: px, adds: 0, filler: false, filled: true });
      }
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    syncHeld(state);
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const elapsed = firstTs > 0 ? nowTs - firstTs : 0;
    const paceNeed = Math.min(20, Math.floor((20 * elapsed) / WINDOW_SEC) + 2);
    const behindPace = tradedMints.size + held.size < paceNeed && elapsed > 900;

    // ---- exits and pyramid adds on held positions
    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const h = held.get(mint);
      const pr = priceOf(state, mint);
      if (!h || pr <= 0) continue;
      h.peakPrice = Math.max(h.peakPrice, pr);
      const ret = h.entryPrice > 0 ? pr / h.entryPrice - 1 : 0;
      const heldSec = nowTs - h.entryTs;
      const info = mints.get(mint);
      const flow60 = info ? flowStats(info, 60).net : 0;
      // Pyramid: a winner still drawing inflow gets up to four capped adds
      // before the +15% take-profit; each add is a fresh order under the
      // 1%-of-real-reserve cap, sized like a fresh entry.
      if (h.adds < 4 && ret >= 0.04 && ret < 0.14 && flow60 >= 0.5 && heldSec >= 10) {
        const capA = state.maxBuyLamports(mint);
        const freeA = state.freeCashLamports();
        const wantA = BigInt(Math.floor(Math.min(2.0, (Number(freeA) / 1e9) * 0.2) * 1e9));
        const amtA = capA < wantA ? capA : wantA;
        if (amtA >= 11_000_000n && amtA + state.txFeeLamports() <= freeA && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'buy', mint, quote_lamports: amtA, max_slippage_bps: 5000 });
          h.adds += 1;
          pendingMints.add(mint);
          continue;
        }
      }
      let exit = false;
      if (h.filler) exit = true;
      else if (ret >= 0.15) exit = true;
      else if (ret <= -0.5) exit = true;
      else if (heldSec >= 30 && flow60 <= -0.5) exit = true;
      else if (h.peakPrice / h.entryPrice - 1 >= 0.5 && pr / h.peakPrice - 1 <= -0.3) exit = true;
      else if (heldSec >= 900 && Math.abs(ret) < 0.1) exit = true;
      else if (heldSec >= 3600 && ret < 0.5) exit = true;
      else if (behindPace && heldSec >= 1800 && ret < 0.2) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 5000 });
        pendingMints.add(mint);
        continue;
      }
    }

    // ---- fresh entries, best flow first
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
      const candidates: { mint: string; score: number; filler: boolean }[] = [];
      for (const [mint, info] of mints) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if (tradedMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (nowTs - info.lastTs > 3) continue;
        const age = nowTs - info.createdTs;
        const real = realSol(state, mint);
        const pr = priceOf(state, mint);
        if (pr <= 0) continue;
        info.peakPrice = Math.max(info.peakPrice, pr);
        const f = flowStats(info, 60);
        let r30 = -1;
        for (let i = info.prices.length - 1; i >= 0; i--) {
          if (info.prices[i].ts <= nowTs - 30) { r30 = pr / info.prices[i].px - 1; break; }
        }
        const sellRatio = f.buySol > 0 ? f.sellSol / f.buySol : 9;
        const offPeak = info.peakPrice > 0 ? pr / info.peakPrice - 1 : 0;
        const fresh =
          age >= 10 &&
          age <= (behindPace ? 3600 : 900) &&
          real >= (behindPace ? 2.0 : 5.0) &&
          info.trades >= 8 &&
          info.buyers.size >= 6 &&
          f.net >= (behindPace ? 0.4 : 1.2) &&
          sellRatio <= 0.6 &&
          f.winBuyers >= 4 &&
          offPeak >= -0.3 && r30 >= (behindPace ? 0.1 : 0.2);
        if (fresh) {
          candidates.push({ mint, score: f.net + f.winBuyers * 0.05, filler: false });
          continue;
        }
        // late-window guardrail filler: tiny round trip on a liquid aged coin
        const lateFiller =
          elapsed > WINDOW_SEC - 3600 &&
          tradedMints.size + held.size < 20 &&
          !tradedMints.has(mint) &&
          age >= 1800 &&
          real >= 10 &&
          info.trades >= 30;
        if (lateFiller) candidates.push({ mint, score: -1, filler: true });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates) {
        if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(cand.mint);
        const free = state.freeCashLamports();
        let amt: bigint;
        if (cand.filler) {
          amt = 11_000_000n;
        } else {
          const want = BigInt(Math.floor(Math.min(2.0, (Number(free) / 1e9) * 0.2) * 1e9));
          amt = cap < want ? cap : want;
        }
        if (amt < 11_000_000n || amt + state.txFeeLamports() > free) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amt, max_slippage_bps: 5000 });
        held.set(cand.mint, {
          entryTs: nowTs,
          entryPrice: priceOf(state, cand.mint),
          peakPrice: priceOf(state, cand.mint),
          adds: 0,
          filler: cand.filler,
          filled: false,
        });
        slots -= 1;
      }
    }
    return orders;
  },
});
