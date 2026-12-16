// Pump Sprint: momentum entries on fresh pump.fun curves with pace-aware
// thresholds, pyramiding into strength, and fast exits on flow reversal.
import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

// Six-hour sprint window; pace targets are spread evenly across it.
const WINDOW_SEC = 6 * 3600;
const MIN_BUY_LAMPORTS = 11_000_000n;
const SLIPPAGE_BPS = 5000;

interface FlowTick {
  ts: number;
  sol: number; // signed: positive for buys, negative for sells
  user: string;
  buy: boolean;
}

interface PriceTick {
  ts: number;
  px: number;
}

interface MintInfo {
  createdTs: number;
  creator: string;
  trades: number;
  buyers: Set<string>;
  flow: FlowTick[];
  peakPrice: number;
  devSold: boolean;
  lastTs: number;
  prices: PriceTick[];
}

interface Held {
  entryTs: number;
  entryPrice: number;
  peakPrice: number;
  adds: number;
  filler: boolean;
  filled: boolean;
}

const infos = new Map<string, MintInfo>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
let firstTs = 0;
let nowTs = 0;

function infoFor(mint: string): MintInfo {
  let info = infos.get(mint);
  if (!info) {
    info = {
      createdTs: 0,
      creator: '',
      trades: 0,
      buyers: new Set<string>(),
      flow: [],
      peakPrice: 0,
      devSold: false,
      lastTs: 0,
      prices: [],
    };
    infos.set(mint, info);
  }
  return info;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  const tokenReserves = Number(curve.virtual_token_reserves);
  if (tokenReserves <= 0) return 0;
  return Number(curve.virtual_quote_reserves) / tokenReserves;
}

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  return Number(curve.real_quote_reserves) / 1e9;
}

interface FlowStats {
  net: number;
  buySol: number;
  sellSol: number;
  winBuyers: number;
}

function flowStats(info: MintInfo, win: number): FlowStats {
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  const cutoff = nowTs - win;
  for (let i = info.flow.length - 1; i >= 0; i--) {
    const tick = info.flow[i];
    if (tick.ts < cutoff) break;
    net += tick.sol;
    if (tick.buy) {
      buySol += tick.sol;
      buyers.add(tick.user);
    } else {
      sellSol += -tick.sol;
    }
  }
  return { net, buySol, sellSol, winBuyers: buyers.size };
}

function ingest(batch: Batch): void {
  for (const event of batch.events) {
    const ts = Number(event.timestamp);
    if (firstTs === 0) firstTs = ts;
    if (ts > nowTs) nowTs = ts;
    const info = infoFor(event.mint);
    info.lastTs = ts;
    if (event.event === 'CreateEvent') {
      info.createdTs = ts;
      info.creator = event.creator;
    } else if (event.event === 'TradeEvent') {
      info.trades += 1;
      const sol = Number(event.quote_amount) / 1e9;
      info.flow.push({ ts, sol: event.is_buy ? sol : -sol, user: event.user, buy: event.is_buy });
      while (info.flow.length > 0 && info.flow[0].ts < ts - 900) info.flow.shift();
      if (event.is_buy) {
        info.buyers.add(event.user);
      } else if (info.creator !== '' && event.user === info.creator) {
        info.devSold = true;
      }
      const tokenReserves = Number(event.virtual_token_reserves);
      if (tokenReserves > 0) {
        const px = Number(event.virtual_quote_reserves) / tokenReserves;
        if (px > 0) {
          if (px > info.peakPrice) info.peakPrice = px;
          info.prices.push({ ts, px });
          while (info.prices.length > 0 && info.prices[0].ts < ts - 180) info.prices.shift();
        }
      }
    }
  }
}

function syncHeld(state: BotState): void {
  const pendingBuys = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingBuys.has(mint)) held.delete(mint);
  }
  for (const [mint, position] of state.positions) {
    tradedMints.add(mint);
    const costPrice =
      position.token_amount > 0n ? Number(position.cost_lamports) / Number(position.token_amount) : 0;
    const existing = held.get(mint);
    if (existing) {
      if (!existing.filled) {
        existing.entryPrice = costPrice;
        if (costPrice > existing.peakPrice) existing.peakPrice = costPrice;
        existing.entryTs = nowTs;
        existing.filled = true;
      }
    } else {
      held.set(mint, {
        entryTs: nowTs,
        entryPrice: costPrice,
        peakPrice: costPrice,
        adds: 0,
        filler: false,
        filled: true,
      });
    }
  }
}

function sizedBuy(state: BotState, mint: string): bigint {
  const free = state.freeCashLamports();
  const wantSol = Math.min(2.0, (Number(free) / 1e9) * 0.2);
  const want = BigInt(Math.floor(wantSol * 1e9));
  const cap = state.maxBuyLamports(mint);
  return cap < want ? cap : want;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    syncHeld(state);
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const elapsed = nowTs - firstTs;
    const paceNeed = Math.min(20, Math.floor((20 * elapsed) / WINDOW_SEC) + 2);
    const behindPace = tradedMints.size + held.size < paceNeed && elapsed > 900;

    // Pyramid into winners first, then exit positions whose thesis is done.
    for (const [mint, position] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const positionHeld = held.get(mint);
      if (!positionHeld || positionHeld.entryPrice <= 0) continue;
      const pr = priceOf(state, mint);
      if (pr <= 0) continue;
      if (pr > positionHeld.peakPrice) positionHeld.peakPrice = pr;
      const ret = pr / positionHeld.entryPrice - 1;
      const heldSec = nowTs - positionHeld.entryTs;
      const info = infos.get(mint);
      const flow60 = info ? flowStats(info, 60).net : 0;

      if (
        positionHeld.adds < 4 &&
        ret >= 0.04 &&
        ret < 0.14 &&
        flow60 >= 0.5 &&
        heldSec >= 10 &&
        orders.length < maxOrders
      ) {
        const free = state.freeCashLamports();
        const amt = sizedBuy(state, mint);
        if (amt >= MIN_BUY_LAMPORTS && amt + state.txFeeLamports() <= free) {
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: SLIPPAGE_BPS });
          positionHeld.adds += 1;
          pendingMints.add(mint);
          continue;
        }
      }

      const peakRet = positionHeld.peakPrice / positionHeld.entryPrice - 1;
      const offHeldPeak = positionHeld.peakPrice > 0 ? pr / positionHeld.peakPrice - 1 : 0;
      const shouldExit =
        positionHeld.filler ||
        ret >= 0.15 ||
        ret <= -0.5 ||
        (heldSec >= 30 && flow60 <= -0.5) ||
        (peakRet >= 0.5 && offHeldPeak <= -0.3) ||
        (heldSec >= 900 && Math.abs(ret) < 0.1) ||
        (heldSec >= 3600 && ret < 0.5) ||
        (behindPace && heldSec >= 1800 && ret < 0.2);
      if (shouldExit && orders.length < maxOrders) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // Fresh momentum entries, ranked by one-minute net flow.
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots > 0 && orders.length < maxOrders) {
      interface Candidate {
        mint: string;
        score: number;
        filler: boolean;
        pr: number;
      }
      const candidates: Candidate[] = [];
      for (const [mint, info] of infos) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if (tradedMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (nowTs - info.lastTs > 3) continue;
        const age = nowTs - info.createdTs;
        const real = realSol(state, mint);
        const pr = priceOf(state, mint);
        if (pr <= 0) continue;
        if (pr > info.peakPrice) info.peakPrice = pr;
        const f = flowStats(info, 60);
        let r30 = -1;
        for (let i = info.prices.length - 1; i >= 0; i--) {
          if (info.prices[i].ts <= nowTs - 30) {
            r30 = pr / info.prices[i].px - 1;
            break;
          }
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
          offPeak >= -0.3 &&
          r30 >= (behindPace ? 0.1 : 0.2);
        if (fresh) {
          candidates.push({ mint, score: f.net + f.winBuyers * 0.05, filler: false, pr });
          continue;
        }
        const lateFiller =
          elapsed > WINDOW_SEC - 3600 &&
          tradedMints.size + held.size < 20 &&
          age >= 1800 &&
          real >= 10 &&
          info.trades >= 30;
        if (lateFiller) {
          candidates.push({ mint, score: -1, filler: true, pr });
        }
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const candidate of candidates) {
        if (slots <= 0 || orders.length >= maxOrders) break;
        const free = state.freeCashLamports();
        const amt = candidate.filler ? MIN_BUY_LAMPORTS : sizedBuy(state, candidate.mint);
        if (amt < MIN_BUY_LAMPORTS) continue;
        if (amt + state.txFeeLamports() > free) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: amt,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.set(candidate.mint, {
          entryTs: nowTs,
          entryPrice: candidate.pr,
          peakPrice: candidate.pr,
          adds: 0,
          filler: candidate.filler,
          filled: false,
        });
        pendingMints.add(candidate.mint);
        slots -= 1;
      }
    }

    return orders;
  },
});
