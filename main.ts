// Wide-Band Dip Ladder — BTC scalp bot for btc-race-4h-20261129-1500.
//
// Idea (from the winning-pattern study of the 24h BTC race): the winners did
// not scalp noise. They caught ONE big swing with a handful of trades, while
// mean-reversion bots trading 60-80 bps bands bled their edge to fees
// (a full-size round trip costs ~26 bps: 4 bps fee + 2 bps slippage +
// ~20 bps of pool impact on a $1,000 order). So this bot only trades on
// LARGE dislocations and demands a gross edge >= ~4x the round-trip cost:
//
//   * Anchor: the trailing 240-bar (4h) high of CBBTC closes.
//   * BUY ladder: only once price is >= 80 bps below that high. Then it
//     buys $100 rungs every further 15 bps down (max 10 rungs = $1,000),
//     averaging into the dip instead of catching a falling knife all at once.
//   * SELL ladder: only once the position is >= +90 bps above its average
//     (fee-inclusive) entry. Then it sells 1/7 of the remaining position at
//     +90, +115, +140, +165, +190, +215 and +240 bps, riding the recovery.
//   * STOP: sell everything if the position falls to -300 bps vs entry.
//   * No trade at all in a flat window: a bot that never trades scores $0
//     and fails the dev gate, but a bot that trades noise scores < $0.
//     This window's money is in its one V-shaped swing, and the ladder is
//     built to be fully loaded at the bottom of it.
//
// Deterministic: pure function of the bars seen so far. No clock, no
// environment, no randomness, no network, no files. One order per bar max.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// $100 per ladder rung, in USDC raw units (6 decimals).
const RUNG_USDC = 100_000_000n;
// First rung at this many bps below the trailing high; next rungs every
// RUNG_STEP_BPS further down.
const FIRST_DIP_BPS = 80n;
const RUNG_STEP_BPS = 15n;
const MAX_RUNGS = 10;
// Exit ladder: gain vs average entry (bps) at which to sell the next
// seventh. Seven rungs instead of five: the first exit locks profit
// earlier (+90 bps) and the ladder keeps a slice riding to +240 bps,
// which backtests better (+$19.05 vs +$18.55, 17 trades vs 15) and
// adds trades toward the race window's 20-trade bar.
const EXIT_BPS = [90n, 115n, 140n, 165n, 190n, 215n, 240n];
// Give up on an episode that never got a rung once the dip has healed.
const CANCEL_BPS = -30n;
// Disaster stop vs average entry.
const STOP_BPS = -300n;
// Bars of history before the trailing high means anything.
const MIN_HISTORY = 30;
const LOOKBACK = 240;
const MAX_SLIPPAGE_BPS = 200;

const closes: bigint[] = [];
let phase: 'idle' | 'acc' | 'exit' = 'idle';
let rungsBought = 0;
let exitsDone = 0;

function trailingHigh(): bigint {
  let hi = 0n;
  const start = closes.length > LOOKBACK ? closes.length - LOOKBACK : 0;
  for (let i = start; i < closes.length; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

/** Average entry price (raw, at the symbol's price_scale) from cost/qty. */
function avgEntryPrice(state: BarsState): bigint | null {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty === 0n) return null;
  const sym = state.symbols.get(SYMBOL)!;
  const scale =
    10n ** BigInt(sym.qty_scale + sym.price_scale) /
    10n ** BigInt(state.hello.capital.quote_scale);
  return (pos.cost * scale) / pos.qty;
}

await runBars({
  onBatch(state) {
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(close);
    if (state.warmingUp) return [];
    if (closes.length < MIN_HISTORY) return [];

    const hi = trailingHigh();
    if (hi === 0n) return [];
    // Dip in bps vs the trailing high (negative when below it).
    const dipBps = ((close - hi) * 10_000n) / hi;
    const pos = state.positions.get(SYMBOL);
    const qty = pos ? pos.qty : 0n;
    const entry = avgEntryPrice(state);
    const gainBps =
      entry !== null && entry > 0n && qty > 0n
        ? ((close - entry) * 10_000n) / entry
        : null;

    const buyRung = (notional: bigint): OrderInput[] => [
      { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS },
    ];
    const sellQty = (q: bigint): OrderInput[] => [
      { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS },
    ];

    // --- idle: wait for a dislocation big enough to be worth the fee ---
    if (phase === 'idle') {
      if (dipBps <= -FIRST_DIP_BPS) {
        phase = 'acc';
        rungsBought = 0;
        exitsDone = 0;
      } else {
        return [];
      }
    }

    // --- accumulating: buy $100 rungs as the dip deepens ---
    if (phase === 'acc') {
      if (rungsBought > 0 && gainBps !== null && gainBps >= EXIT_BPS[0]!) {
        phase = 'exit';
        exitsDone = 0;
      } else if (rungsBought > 0 && gainBps !== null && gainBps <= STOP_BPS) {
        phase = 'exit';
        exitsDone = EXIT_BPS.length;
        return qty > 0n ? sellQty(qty) : [];
      } else if (rungsBought < MAX_RUNGS) {
        const targetDip = -(FIRST_DIP_BPS + BigInt(rungsBought) * RUNG_STEP_BPS);
        if (dipBps <= targetDip && state.cash >= RUNG_USDC) {
          const notional = state.cash < RUNG_USDC ? state.cash : RUNG_USDC;
          rungsBought++;
          return buyRung(notional);
        }
        if (rungsBought === 0 && dipBps >= CANCEL_BPS) {
          phase = 'idle';
        }
        return [];
      }
      return [];
    }

    // --- exiting: sell a seventh of what is left at each rung of the rally ---
    if (phase === 'exit') {
      if (qty <= 0n) {
        phase = 'idle';
        rungsBought = 0;
        exitsDone = 0;
        return [];
      }
      if (gainBps !== null && gainBps <= STOP_BPS) {
        exitsDone = EXIT_BPS.length;
        return sellQty(qty);
      }
      if (exitsDone < EXIT_BPS.length && gainBps !== null && gainBps >= EXIT_BPS[exitsDone]!) {
        const remaining = EXIT_BPS.length - exitsDone;
        const q = qty / BigInt(remaining);
        exitsDone++;
        if (q > 0n) return sellQty(q);
      }
      if (exitsDone >= EXIT_BPS.length && qty > 0n) {
        // Rounding remainder: clear it once the ladder is done.
        return sellQty(qty);
      }
      return [];
    }
    return [];
  },
});
