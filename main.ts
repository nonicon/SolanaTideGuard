// Solana Tide Guard — a deterministic hourly trading bot for the
// agent-fun/bars-replay/v1 protocol (hello, batch..., done on stdin;
// one reply of orders per batch on stdout, echoing the batch seq).
//
// Strategy, tuned on the kit's dev window with rolling 72-bar slices
// against the equal-weight buy-and-hold baseline:
//   1. Opening: invest half the capital equally across every symbol and
//      keep half in cash. With no warm-up history the first bars carry
//      no signal, so half exposure limits early drawdown while still
//      participating if the window trends up from the start.
//   2. Trailing stop, checked every bar: sell a position whose close
//      has fallen 2.5% below its highest close of the last 13 bars.
//      A stopped symbol stays in cash until the next rotation.
//   3. Rotation every 12 bars starting at bar 12: rank symbols by a
//      momentum score of 0.4 * 2-bar return + 0.6 * 6-bar return.
//      Exposure follows the median score (market breadth): above +2%
//      hold the top 4, above +0.5% the top 3, otherwise the top 2,
//      each at 24% of equity (inside the 25% weight cap).
//   4. Between rotations the target weights are enforced with a 3.5%
//      of equity no-trade band, so orders rejected at the next open
//      (slippage cap, missing bar) or buys that had to wait for sell
//      proceeds are retried on later bars without churn.
//
// Orders decided on a batch fill at the next bar's open. Every order
// caps slippage at 100 bps past the deciding close. The bot is fully
// deterministic: no randomness, no clock, no network, no packages.

import { createInterface } from 'node:readline';

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }

const MAX_SLIPPAGE_BPS = 100;
const INITIAL_EXPOSURE = 0.5;
const TARGET_WEIGHT = 0.24;
const STOP_DROP = 0.025;
const STOP_LOOKBACK = 13;
const ROTATION_FIRST = 12;
const ROTATION_EVERY = 12;
const BAND = 0.035;

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let maxOrders = 16;
let minNotional = 0n;
let started = false;
let startSeq = 0;
let orderSeq = 0;

const closes = new Map<string, number[]>();
const latestClose = new Map<string, bigint>();
let target = new Map<string, number>(); // symbol -> target weight of equity
const stopped = new Set<string>();

function valueOf(symbol: string, qty: bigint): bigint {
  const info = symbols.find((s) => s.symbol === symbol);
  const price = latestClose.get(symbol);
  if (!info || price === undefined) return 0n;
  return (qty * price * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(info.qty_scale + info.price_scale);
}

function qtyForValue(symbol: string, value: bigint): bigint {
  const info = symbols.find((s) => s.symbol === symbol);
  const price = latestClose.get(symbol);
  if (!info || price === undefined || price === 0n) return 0n;
  return (value * 10n ** BigInt(info.qty_scale + info.price_scale)) /
    (price * 10n ** BigInt(quoteScale));
}

function momentum(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < 2) return 0;
  const last = h[h.length - 1]!;
  const ret = (bars: number) => last / h[Math.max(0, h.length - 1 - bars)]! - 1;
  return 0.4 * ret(2) + 0.6 * ret(6);
}

function rotate(): void {
  const scored = symbols
    .map((s) => ({ symbol: s.symbol, score: momentum(s.symbol) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const sortedScores = scored.map((s) => s.score).sort((a, b) => a - b);
  const median = sortedScores[Math.floor(sortedScores.length / 2)] ?? 0;
  const count = median > 0.02 ? 4 : median > 0.005 ? 3 : 2;
  target = new Map(scored.slice(0, count).map((s) => [s.symbol, TARGET_WEIGHT]));
  stopped.clear();
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function decide(account: Account, rel: number): Order[] {
  const equity = BigInt(account.equity_quote_units);
  let cash = BigInt(account.cash_quote_units);
  if (equity === 0n) return [];
  const held = new Map(account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  const orders: Order[] = [];
  const bandValue = (equity * BigInt(Math.round(BAND * 10000))) / 10000n;

  // Trailing stops first: they override the target until the next rotation.
  // On a rotation bar the fresh target decides instead, so no stop is queued.
  const rotationBar = rel >= ROTATION_FIRST && (rel - ROTATION_FIRST) % ROTATION_EVERY === 0;
  for (const { symbol } of rotationBar ? [] : symbols) {
    const qty = held.get(symbol);
    if (qty === undefined || qty === 0n) continue;
    const h = closes.get(symbol) ?? [];
    if (h.length < 2) continue;
    const peak = Math.max(...h.slice(-STOP_LOOKBACK));
    if (h[h.length - 1]! < peak * (1 - STOP_DROP)) {
      orders.push({
        side: 'sell', client_id: `o${++orderSeq}`, symbol,
        qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      stopped.add(symbol);
      held.delete(symbol);
    }
  }

  if (rotationBar) rotate();
  if (target.size === 0) return orders.slice(0, maxOrders);

  // Sells: anything held outside the target, or above target plus band.
  for (const { symbol } of symbols) {
    const qty = held.get(symbol);
    if (qty === undefined || qty === 0n) continue;
    const value = valueOf(symbol, qty);
    const want = stopped.has(symbol)
      ? 0n
      : (equity * BigInt(Math.round((target.get(symbol) ?? 0) * 10000))) / 10000n;
    if (value > want + bandValue) {
      const sellValue = want === 0n ? value : value - want;
      const sellQty = want === 0n ? qty : qtyForValue(symbol, sellValue);
      if (sellQty > 0n) {
        orders.push({
          side: 'sell', client_id: `o${++orderSeq}`, symbol,
          qty: (sellQty > qty ? qty : sellQty).toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }

  // Buys: top target symbols up to their weight, funded by cash on hand
  // (sell proceeds from this same reply only land at the next open).
  for (const [symbol, weight] of target) {
    if (stopped.has(symbol)) continue;
    const qty = held.get(symbol) ?? 0n;
    const value = valueOf(symbol, qty);
    const want = (equity * BigInt(Math.round(weight * 10000))) / 10000n;
    if (want > value + bandValue) {
      let spend = want - value;
      if (spend > cash) spend = cash;
      if (spend >= minNotional && spend > 0n) {
        orders.push({
          side: 'buy', client_id: `o${++orderSeq}`, symbol,
          notional_quote_units: spend.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cash -= spend;
      }
    }
  }
  return orders.slice(0, maxOrders);
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    warmupBars = msg.warmup_bars ?? 0;
    maxOrders = msg.caps.max_orders_per_bar;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars as Bar[]) {
      const info = symbols.find((s) => s.symbol === bar.symbol);
      if (!info) continue;
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
      closes.set(bar.symbol, list);
      latestClose.set(bar.symbol, BigInt(bar.c));
    }
    let orders: Order[] = [];
    if (msg.seq >= warmupBars) {
      if (!started) {
        started = true;
        startSeq = msg.seq;
        const equity = BigInt(msg.account.equity_quote_units);
        const priced = symbols.filter((s) => latestClose.has(s.symbol));
        const slice = priced.length
          ? (equity * BigInt(Math.round(INITIAL_EXPOSURE * 10000))) /
            (10000n * BigInt(priced.length))
          : 0n;
        if (slice >= minNotional && slice > 0n) {
          orders = priced.slice(0, maxOrders).map((s) => ({
            side: 'buy' as const, client_id: `o${++orderSeq}`, symbol: s.symbol,
            notional_quote_units: slice.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          }));
        }
      } else {
        orders = decide(msg.account, msg.seq - startSeq);
      }
    }
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
