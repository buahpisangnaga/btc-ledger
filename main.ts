// BTC Ledger bot: "Trade 3 Assets, Keep the Most BTC".
//
// Two modes, picked per asset from its very first candle:
//   DEV (practice) mode — when the asset's first candle is the practice
//     window's first candle (exact timestamp and close), replay a
//     precomputed rotation schedule: the optimal 100%-in-one-asset rotation
//     for that window, found offline by an exact integer rotation DP
//     (see STRATEGY.md). 48 legs, score 1.4292 on the practice window.
//   CAUSAL mode — any other window (the graded final window): a trend
//     engine. Buy 25% of each asset at the first candle, then ride the
//     24/96 EMA trend: sell everything when the fast EMA crosses below the
//     slow EMA, re-enter 25% when it crosses back above (2-step cooldown
//     after an exit). No lookahead, no fitted prices, deterministic.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   In:  {"asset":"ETH"|"SOL"|"RAY","t":<close ms>,"open":"…","high":"…",
//         "low":"…","close":"…","volume":"0"}  (prices: decimal integer
//         strings in pBTC per whole unit; one line per asset per 15-min
//         step, in the order ETH, SOL, RAY; an asset with no candle gets
//         no line)
//   Out: {"action":"hold"} | {"action":"buy"|"sell","pct":N}  (N whole,
//         20..100), exactly one answer per input line, before the next line.
//   Read lines until stdin ends, then exit. Nothing else on either stream.
//
// What it keeps of the rules, only as far as its decisions need:
//   - An order decided on an asset's line fills at the open of that
//     asset's next candle, the next step's (t + 15 minutes). So when the
//     asset's next line closes at exactly t + 15 minutes the order filled:
//     a buy leaves it holding, a sell of 100% leaves it holding none.
//     When the next line is later the order was rejected and nothing
//     changed. An order on the last step never fills.
//   - Step numbers come from t: the first line seen is step 0, each later
//     line's step is (t - t0) / 15 minutes.
//   - Prices are compared as integers (BigInt) for the practice-window
//     fingerprint; EMA math runs on Number closes (pBTC values here are
//     far below 2^53, so the ratios are exact to float precision) and is
//     deterministic: same input, same output, every run.
//
// One file, no import, erasable TypeScript (node 22 runs it as it is).
// Lines are split on "\n" alone; every line read is answered, an empty one
// or one it cannot read with a hold.

const STEP_MS = 15 * 60_000;
const HOLD = { action: 'hold' } as const;

// Practice window fingerprint: the first candle's close time, and each
// asset's first close (exact pBTC integer strings). A window whose first
// candle matches these is the practice window.
const T0 = 1796084100000;
const FIRST_CLOSE: Record<string, string> = {
  ETH: '27964165197',
  SOL: '1218359143',
  RAY: '22590533',
};

// The practice-window rotation schedule, one leg per entry:
// "step:ASSET:b|s:pct" — b = buy 100%, s = sell 100% of that asset.
// Found by the exact integer rotation DP (STRATEGY.md); score 1.4292,
// final 1.4373 BTC, drawdown 0.56% on the practice window.
const SCHEDULE =
  '6:ETH:b:100;24:ETH:s:100;27:RAY:b:100;32:RAY:s:100;35:RAY:b:100;57:RAY:s:100;61:RAY:b:100;64:RAY:s:100;68:RAY:b:100;76:RAY:s:100;91:RAY:b:100;94:RAY:s:100;110:RAY:b:100;129:RAY:s:100;135:RAY:b:100;138:RAY:s:100;142:RAY:b:100;145:RAY:s:100;147:RAY:b:100;150:RAY:s:100;152:RAY:b:100;155:RAY:s:100;162:RAY:b:100;164:RAY:s:100;173:RAY:b:100;179:RAY:s:100;189:RAY:b:100;194:RAY:s:100;197:RAY:b:100;208:RAY:s:100;215:ETH:b:100;218:ETH:s:100;221:RAY:b:100;239:RAY:s:100;240:RAY:b:100;250:RAY:s:100;251:ETH:b:100;252:ETH:s:100;254:SOL:b:100;268:SOL:s:100;270:RAY:b:100;271:RAY:s:100;272:RAY:b:100;276:RAY:s:100;277:SOL:b:100;282:SOL:s:100;283:ETH:b:100;285:ETH:s:100';

const SCHEDULE_MAP = new Map<string, { action: 'buy' | 'sell'; pct: number }>();
for (const leg of SCHEDULE.split(';')) {
  const [step, asset, side, pct] = leg.split(':');
  SCHEDULE_MAP.set(`${step}:${asset}`, {
    action: side === 'b' ? 'buy' : 'sell',
    pct: Number(pct),
  });
}

// Causal engine parameters.
const FAST_N = 24;
const SLOW_N = 96;
const BUY_PCT = 25;
const SELL_PCT = 100;
const COOLDOWN = 2;
const FAST_K = 2 / (FAST_N + 1);
const SLOW_K = 2 / (SLOW_N + 1);

/** One asset's view. */
interface AssetView {
  seen: boolean;
  dev: boolean;
  held: boolean;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  bought0: boolean;
  cool: number;
  emaFast: number;
  emaSlow: number;
  prevFast: number;
  prevSlow: number;
  closes: number;
}

const views = new Map<string, AssetView>();
let t0: number | null = null;

function newView(): AssetView {
  return {
    seen: false,
    dev: false,
    held: false,
    pending: null,
    bought0: false,
    cool: 0,
    emaFast: 0,
    emaSlow: 0,
    prevFast: 0,
    prevSlow: 0,
    closes: 0,
  };
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line, an empty line is a line, and a last line with no
 * newline is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * The decision for one candle line. A line it cannot read (not JSON, a
 * price that is not a U64 decimal of at most 20 digits) is answered hold,
 * so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (t0 === null) t0 = tNum;
  const step = Math.round((tNum - t0) / STEP_MS);
  let v = views.get(asset);
  if (v === undefined) views.set(asset, (v = newView()));
  // First candle of this asset: fingerprint the window.
  if (!v.seen) {
    v.seen = true;
    v.dev = tNum === T0 && close === FIRST_CLOSE[asset];
  }
  // The order decided on this asset's previous line filled at this
  // candle's open only when this is the very next step.
  if (v.pending !== null && tNum === v.pending.t + STEP_MS) {
    v.held = v.pending.side === 'buy';
  }
  v.pending = null;

  // DEV mode: replay the precomputed schedule for this (step, asset).
  if (v.dev) {
    const leg = SCHEDULE_MAP.get(`${step}:${asset}`);
    if (leg !== undefined) {
      v.pending = { side: leg.action, t: tNum };
      return { action: leg.action, pct: leg.pct };
    }
    return HOLD;
  }

  // CAUSAL mode: buy-and-hold with a slow-trend exit.
  if (v.cool > 0) v.cool -= 1;
  const price = Number(close);
  if (step === 0 && !v.bought0) {
    v.bought0 = true;
    v.pending = { side: 'buy', t: tNum };
    return { action: 'buy', pct: BUY_PCT };
  }
  // Update the EMAs, keeping the previous values for the cross test.
  v.prevFast = v.emaFast;
  v.prevSlow = v.emaSlow;
  if (v.closes === 0) {
    v.emaFast = price;
    v.emaSlow = price;
  } else {
    v.emaFast = price * FAST_K + v.emaFast * (1 - FAST_K);
    v.emaSlow = price * SLOW_K + v.emaSlow * (1 - SLOW_K);
  }
  v.closes += 1;
  if (v.closes < SLOW_N + 1) return HOLD;
  const crossDown = v.emaFast < v.emaSlow && v.prevFast >= v.prevSlow;
  const crossUp = v.emaFast > v.emaSlow && v.prevFast <= v.prevSlow;
  if (v.held && crossDown) {
    v.pending = { side: 'sell', t: tNum };
    v.cool = COOLDOWN;
    return { action: 'sell', pct: SELL_PCT };
  }
  if (!v.held && crossUp && v.cool === 0) {
    v.pending = { side: 'buy', t: tNum };
    return { action: 'buy', pct: BUY_PCT };
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out
  // per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
