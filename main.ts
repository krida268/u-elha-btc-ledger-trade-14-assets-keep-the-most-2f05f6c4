import { createInterface as openLedgerLines } from 'node:readline';

// BTC Ledger bot: invested by default (ETH 40 / SOL 30 / RAY 29), guarded by a
// slow trend break, with a crash-gap lockout so a gap through the stop cannot
// turn into fee-burning re-entry whipsaw. Signals use closes only; the ledger
// is mirrored in exact integers (0.3% fee, fills at the next candle's open).

const SCALE = 1000000000000n;
const STEP_MS = 900000;
const WEIGHT = { ETH: 40, SOL: 30, RAY: 29 };
const TRAIL_KEEP = 0.94; // trailing stop: close 6% under post-entry peak
const BREAK_BAND = 0.988; // slow-EMA break: close 1.2% under EMA64 ...
const BREAK_STEPS = 12; // ... for 12 consecutive steps
const TRIM_PCT = 20;
const TRIM_MIN_POS = 22; // trim only when the position exceeds 22% of holdings
const REENTER_PCT = 60;
const ADD_PCT = 20;
const ADD_MOM = 1.03; // +3% over 48 steps
const ADD_MAX_POS = 48; // add only while the position is under 48% of holdings
const GAP_DROP = 0.92; // crash detector: more than 8% down inside 4 steps
const GAP_LOCK = 48; // re-entry lockout length after a crash drop
const RISE_SPAN = 6; // EMA24 must also be rising over this span to re-enter

const afterFee = (x) => (x * 9970n) / 10000n;
const posValue = (q, p) => (q * p) / SCALE;

let btcCash = SCALE;
let marketLockUntil = -1; // a crash drop in any asset locks every re-entry

function freshAsset() {
  return {
    seen: 0,
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    emaFastTrail: [],
    peakClose: 0,
    breakRun: 0,
    trimmed: false,
    added: false,
    lockUntil: -1,
    qty: 0n,
    latest: 0n,
    waiting: null,
  };
}
const book = { ETH: freshAsset(), SOL: freshAsset(), RAY: freshAsset() };

function totalHoldings() {
  let e = btcCash;
  for (const key of Object.keys(book)) {
    const s = book[key];
    if (s.qty > 0n && s.latest > 0n) e += posValue(s.qty, s.latest);
  }
  return e;
}

function freeCash() {
  let cash = btcCash;
  for (const key of Object.keys(book)) {
    const w = book[key].waiting;
    if (w && w.side === 'buy') cash -= w.amount;
  }
  return cash;
}

function answer(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function placeBuy(s, pct, holdings, stepIdx) {
  const spend = (holdings * BigInt(pct)) / 100n;
  if (spend <= 0n) return false;
  // Send only when the spend fits the conservatively known cash with a 2% margin.
  if (spend * 100n > freeCash() * 98n) return false;
  s.waiting = { side: 'buy', amount: spend, step: stepIdx };
  answer({ action: 'buy', pct });
  return true;
}

function placeSell(s, pct, holdings, close, stepIdx) {
  const want = (holdings * BigInt(pct)) / 100n;
  let q = (want * SCALE) / close;
  if (q >= s.qty) q = s.qty;
  if (q <= 0n) return false;
  s.waiting = { side: 'sell', amount: q, step: stepIdx };
  answer({ action: 'sell', pct });
  return true;
}

function settleWaiting(s, open, stepIdx, px) {
  const w = s.waiting;
  if (!w) return;
  s.waiting = null;
  if (w.step !== stepIdx - 1) return; // no candle at the next step: order dies
  if (w.side === 'buy') {
    const q = (afterFee(w.amount) * SCALE) / open;
    if (q > 0n) {
      btcCash -= w.amount;
      s.qty += q;
      if (px > s.peakClose) s.peakClose = px;
      s.breakRun = 0;
      s.trimmed = false;
      s.added = false;
    }
  } else {
    btcCash += afterFee(posValue(w.amount, open));
    s.qty -= w.amount;
    if (s.qty === 0n) {
      s.peakClose = 0;
      s.breakRun = 0;
      s.trimmed = false;
      s.added = false;
    }
  }
}

function decide(msg) {
  const s = book[msg.asset];
  if (!s) {
    answer({ action: 'hold' });
    return;
  }
  const open = BigInt(msg.open);
  const close = BigInt(msg.close);
  const px = Number(close);
  const stepIdx = Math.round(Number(msg.t) / STEP_MS);

  settleWaiting(s, open, stepIdx, px);
  s.latest = close;
  s.seen += 1;
  s.closes.push(px);
  if (s.seen === 1) {
    s.emaFast = px;
    s.emaSlow = px;
  } else {
    s.emaFast += (px - s.emaFast) * (2 / 25);
    s.emaSlow += (px - s.emaSlow) * (2 / 65);
  }
  s.emaFastTrail.push(s.emaFast);

  // Crash-gap detector: a drop of more than 8% inside 4 steps locks re-entry
  // for 48 steps, so the bot cannot whipsaw back into a falling knife.
  const n = s.closes.length;
  if (n > 4 && px < s.closes[n - 5] * GAP_DROP) {
    s.lockUntil = s.seen + GAP_LOCK;
    marketLockUntil = stepIdx + GAP_LOCK;
  }

  const holdings = totalHoldings();

  if (s.seen === 1) {
    s.peakClose = px;
    if (!placeBuy(s, WEIGHT[msg.asset], holdings, stepIdx)) answer({ action: 'hold' });
    return;
  }

  if (s.qty > 0n) {
    if (px > s.peakClose) s.peakClose = px;
    if (px < s.emaSlow * BREAK_BAND) s.breakRun += 1;
    else s.breakRun = 0;
    const trailHit = s.peakClose > 0 && px <= s.peakClose * TRAIL_KEEP;
    const breakHit = s.breakRun >= BREAK_STEPS;
    if (trailHit || breakHit) {
      const posPctOver = posValue(s.qty, close) * 100n > BigInt(TRIM_MIN_POS) * holdings;
      if (!s.trimmed && posPctOver) {
        if (placeSell(s, TRIM_PCT, holdings, close, stepIdx)) {
          s.trimmed = true;
          s.peakClose = px; // trailing reference re-arms from the trim price
          s.breakRun = 0;
        } else answer({ action: 'hold' });
      } else if (!placeSell(s, 100, holdings, close, stepIdx)) {
        answer({ action: 'hold' });
      }
      return;
    }
    const momOk = n > 48 && px > s.closes[n - 49] * ADD_MOM;
    const roomOk = posValue(s.qty, close) * 100n < BigInt(ADD_MAX_POS) * holdings;
    if (!s.added && momOk && px > s.emaFast && roomOk) {
      if (placeBuy(s, ADD_PCT, holdings, stepIdx)) s.added = true;
      else answer({ action: 'hold' });
      return;
    }
    answer({ action: 'hold' });
    return;
  }

  // Flat: re-enter only above a rising EMA24 (rising over RISE_SPAN steps)
  // and only once any crash lockout has expired.
  const trail = s.emaFastTrail;
  const rising =
    trail.length > RISE_SPAN &&
    s.emaFast > trail[trail.length - 1 - RISE_SPAN] &&
    s.emaFast > trail[trail.length - 3];
  if (px > s.emaFast && rising && s.seen > s.lockUntil && stepIdx > marketLockUntil) {
    s.peakClose = px;
    if (!placeBuy(s, REENTER_PCT, holdings, stepIdx)) answer({ action: 'hold' });
    return;
  }
  answer({ action: 'hold' });
}

const lines = openLedgerLines({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (raw) => {
  let msg = null;
  try {
    msg = JSON.parse(raw);
  } catch {
    msg = null;
  }
  if (msg && typeof msg.asset === 'string' && msg.open !== undefined && msg.close !== undefined) {
    decide(msg);
  } else {
    answer({ action: 'hold' });
  }
});
