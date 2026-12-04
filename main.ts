// BTC Ledger bot: "invested by default, guarded by trend".
//
// Protocol (agent-fun/btc-ledger/v1): one closed 15-minute candle per line on stdin (ETH, SOL, RAY quoted in
// BTC, prices decimal integer strings in pBTC per unit), answered with exactly one decision line on stdout
// before the next line is sent: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N},
// N a whole number 20..100. Read lines until end of input, then exit. Every line read is answered; a line it
// cannot read gets a hold, so it stays in lockstep whatever comes.
//
// Strategy (see STRATEGY.md): buy a volatility-tilted allocation on each asset's first line (ETH 40, SOL 30,
// RAY 29 percent of holdings), then let a slow trend guard protect it: an asset is trimmed, then exited, when
// its close falls 6% below its post-entry peak or stays 1.2% under its 64-step EMA for 12 straight steps; it
// re-enters at 60% when price reclaims a rising 24-step EMA, and adds 20% once when 48-step momentum tops
// +3% with cash to spare. The score is final BTC x (1 - worst drawdown), so the guard exists to keep the
// drawdown shallow while the default investment keeps the bot in every rally.
//
// Bookkeeping: the bot mirrors the ledger exactly where it can. An order decided on an asset's line fills at
// that asset's next candle open (rejected when the asset has no candle at the next step: its next line then
// closes more than 15 minutes later). The bot applies each fill when that asset's next line arrives, before
// deciding on it, using the same integer arithmetic as the ledger (fee 0.3%, quantities in 10^-12 units).
// Within a step, a later asset's fill is not yet known when an earlier asset is decided, so buys are only sent
// when the spend fits the conservatively known BTC balance with a 2% margin: the ledger's own sizing can then
// never reject them, and the mirror never drifts from the ledger by more than fill-price noise. Money is
// BigInt throughout; only the EMA/momentum signals use floats, and every comparison they feed has a wide band.
//
// Deterministic: no randomness, no clock, no I/O beyond stdin/stdout. Lines are split on "\n" alone.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_BTC = PBTC;
const QTY_PER_UNIT = 10n ** 12n;
const HOLD = '{"action":"hold"}\n';

// Strategy parameters (STRATEGY.md has the backtests behind them).
const INIT_PCT: Record<string, number> = { ETH: 40, SOL: 30, RAY: 29 };
const SLOW = 64; // trend EMA length (steps)
const MID = 24; // re-entry EMA length (steps)
const EXIT_BAND = 0.012; // close this far under the slow EMA counts as broken
const CONFIRM = 12; // consecutive broken closes before the guard fires
const TRAIL = 0.06; // trailing stop below the post-entry peak close
const PARTIAL_PCT = 20; // first guard trigger trims this much of holdings
const PARTIAL_MIN_POS = 22; // ...only when the position is bigger than this share
const REENTER_PCT = 60;
const ADD_PCT = 20;
const ADD_MOM = 0.03; // 48-step momentum that earns one add
const ADD_LB = 48;
const ADD_MAX_POS = 48; // add only while the position is under this share of holdings
const BUY_MARGIN = 1.02; // conservative sizing margin against same-step fill noise

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // a buy's spend (pBTC), or a sell's quantity (10^-12 units)
}

interface AssetState {
  seen: boolean;
  lastT: number;
  closes: number[]; // close history as floats (signals only)
  emaSlow: number;
  emaMid: number;
  emaMidHist: number[];
  peak: number; // highest close since entry (float)
  below: number; // consecutive closes under the slow EMA band
  stage: number; // 0 = full position, 1 = already trimmed once
  added: boolean; // the one momentum add of this holding is spent
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();
let btc = START_BTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();

function stateOf(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { seen: false, lastT: 0, closes: [], emaSlow: 0, emaMid: 0, emaMidHist: [], peak: 0, below: 0, stage: 0, added: false, pending: null };
    assets.set(asset, s);
    qty.set(asset, 0n);
  }
  return s;
}

const value = (q: bigint, p: bigint): bigint => (q * p) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

/** Total holdings as the bot knows them: BTC plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a)!);
  return e;
}

/** A position's share of holdings, in percent (float; signal use only). */
function posPct(asset: string): number {
  const q = qty.get(asset) ?? 0n;
  if (q === 0n) return 0;
  const e = equity();
  if (e === 0n) return 0;
  return (Number(value(q, latest.get(asset)!)) / Number(e)) * 100;
}

/**
 * Applies this asset's pending order at this candle's open when this line is the very next step; a later line
 * means the asset had no candle at the next step and the order was rejected. Mirrors the ledger's fill math.
 */
function applyPending(s: AssetState, asset: string, t: number, open: bigint): void {
  if (s.pending === null) return;
  const p = s.pending;
  s.pending = null;
  if (t !== s.lastT + STEP_MS) return; // no candle at the next step: rejected, nothing changed
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
    if (q === 0n) return;
    btc -= p.amount;
    qty.set(asset, (qty.get(asset) ?? 0n) + q);
  } else {
    btc += afterFee(value(p.amount, open));
    qty.set(asset, (qty.get(asset) ?? 0n) - p.amount);
  }
}

/**
 * Records a buy in the mirror and returns its wire line, or a hold when the conservatively known BTC balance
 * (balance less other pending buys, sell proceeds not counted) cannot cover the spend with margin.
 */
function sendBuy(s: AssetState, pct: number): string {
  const spend = (equity() * BigInt(pct)) / 100n;
  let waiting = 0n;
  for (const other of assets.values()) if (other.pending?.side === 'buy') waiting += other.pending.amount;
  const available = btc - waiting;
  if (spend === 0n || Number(spend) * BUY_MARGIN > Number(available)) return HOLD;
  s.pending = { side: 'buy', amount: spend };
  return `{"action":"buy","pct":${pct}}\n`;
}

/** Records a sell in the mirror (quantity from the ledger's own formula) and returns its wire line. */
function sendSell(s: AssetState, asset: string, pct: number, close: bigint): string {
  const held = qty.get(asset) ?? 0n;
  const selling = s.pending?.side === 'sell' ? s.pending.amount : 0n;
  const left = held - selling;
  if (left <= 0n) return HOLD;
  const want = (equity() * BigInt(pct)) / 100n;
  const q = (want * QTY_PER_UNIT) / close;
  if (q === 0n) return HOLD;
  s.pending = { side: 'sell', amount: q >= left ? left : q };
  return `{"action":"sell","pct":${pct}}\n`;
}

/**
 * The decision for one candle line. First the pending order from the asset's previous line is settled against
 * this candle (applyPending), then the signals update with this close, then the guard decides:
 *   - first line of an asset: buy its initial allocation;
 *   - holding: trailing stop or a confirmed slow-EMA break trims once (20% of holdings) and exits on the
 *     next trigger; strong 48-step momentum with cash free adds 20% once;
 *   - flat: re-enter at 60% when price is above a rising 24-step EMA.
 * A line it cannot read is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const openB = BigInt(open);
  const closeB = BigInt(close);
  if (openB <= 0n || closeB <= 0n) return HOLD;
  const s = stateOf(asset);
  applyPending(s, asset, t as number, openB);
  s.lastT = t as number;
  latest.set(asset, closeB);
  const price = Number(closeB);
  s.closes.push(price);
  const kSlow = 2 / (SLOW + 1);
  const kMid = 2 / (MID + 1);
  s.emaSlow = s.closes.length === 1 ? price : price * kSlow + s.emaSlow * (1 - kSlow);
  s.emaMid = s.closes.length === 1 ? price : price * kMid + s.emaMid * (1 - kMid);
  s.emaMidHist.push(s.emaMid);
  const k = s.closes.length - 1;
  if (!s.seen) {
    s.seen = true;
    s.peak = price;
    return sendBuy(s, INIT_PCT[asset] ?? 33);
  }
  const held = (qty.get(asset) ?? 0n) > 0n;
  if (held) {
    if (price > s.peak) s.peak = price;
    if (price < s.emaSlow * (1 - EXIT_BAND)) s.below += 1;
    else s.below = 0;
    const deep = price < s.peak * (1 - TRAIL);
    const broken = s.below >= CONFIRM;
    if (deep || broken) {
      if (s.stage === 0 && posPct(asset) > PARTIAL_MIN_POS) {
        s.stage = 1;
        return sendSell(s, asset, PARTIAL_PCT, closeB);
      }
      s.stage = 0;
      s.below = 0;
      s.added = false;
      return sendSell(s, asset, 100, closeB);
    }
    if (!s.added && k >= ADD_LB && posPct(asset) < ADD_MAX_POS) {
      const mom = price / s.closes[k - ADD_LB] - 1;
      if (mom > ADD_MOM && price > s.emaMid) {
        s.added = true;
        return sendBuy(s, ADD_PCT);
      }
    }
    return HOLD;
  }
  if (k >= 2 && price > s.emaMid && s.emaMid > s.emaMidHist[k - 2]) {
    s.peak = price;
    s.stage = 0;
    s.below = 0;
    s.added = false;
    return sendBuy(s, REENTER_PCT);
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line (the replay
 * never sends one), an empty line is a line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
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

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
