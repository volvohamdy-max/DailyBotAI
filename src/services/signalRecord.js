const { insertSignal, getOpenSignals, closeSignal, touchSignal, hasOpenSignal } = require('../database/signalLog');
const goldAvailableTrades = require('./goldAvailableTrades');
const { getGoldCandlesResilient } = require('./goldCandleRecovery');
const { isPairMarketOpen } = require('../utils/marketHours');

// How long a signal stays open before it is closed as expired.
// One horizon per strategy type; daily_plan is a one-day directional call.
const HORIZON_MS = {
  scalp: 4 * 60 * 60 * 1000,
  intraday: 24 * 60 * 60 * 1000,
  swing: 72 * 60 * 60 * 1000,
  trend: 48 * 60 * 60 * 1000,
  reversal: 12 * 60 * 60 * 1000,
  daily_plan: 24 * 60 * 60 * 1000
};
const DEFAULT_HORIZON_MS = 24 * 60 * 60 * 1000;

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round3(value) {
  return Number.isFinite(value) ? Number(value.toFixed(3)) : null;
}

// Write one signal down at the moment it is generated, before anyone sees it.
// Never throws: a recording failure must not break the button the user tapped.
function recordSignal(input = {}) {
  try {
    const created = input.createdAt ? new Date(input.createdAt) : new Date();
    const strategy = input.strategy || input.source || null;
    const horizon = HORIZON_MS[strategy] || HORIZON_MS[input.source] || DEFAULT_HORIZON_MS;
    const id = insertSignal({
      created_at: created.toISOString(),
      pass_id: input.passId || created.toISOString(),
      expires_at: new Date(created.getTime() + horizon).toISOString(),
      source: input.source || null,
      strategy,
      timeframe: input.timeframe || null,
      direction: input.direction || null,
      decision: input.decision || null,
      entry: num(input.entry),
      stop_loss: num(input.stop),
      tp1: num(input.tp1),
      tp2: num(input.tp2),
      confluence_score: num(input.confluenceScore),
      ai_confidence: num(input.aiConfidence)
    });
    console.log(`📒 SIGNAL RECORDED #${id} | source=${input.source} | strategy=${strategy} | ${input.direction} | entry=${num(input.entry)} | score=${num(input.confluenceScore)}`);
    return id;
  } catch (error) {
    console.log('❌ SIGNAL RECORD FAILED:', error.message);
    return null;
  }
}

// Which candle series to check a signal against, based on how old it is.
function candlesFor(signal, now = Date.now()) {
  const created = Date.parse(signal.created_at);
  const age = Number.isFinite(created) ? now - created : 0;
  if (age <= 6 * 60 * 60 * 1000) return ['5min', 200];
  if (age <= 30 * 60 * 60 * 1000) return ['15min', 200];
  return ['1h', 300];
}

// Pure: what price actually did to this signal.
// The forming bar is ignored for hits (it can still reverse); it is only used
// as the expiry price. Returns null while the signal is still open.
function evaluateSignal(signal, candles, now = Date.now()) {
  const direction = String(signal.direction || '').toUpperCase();
  const created = Date.parse(signal.created_at);
  const expires = Date.parse(signal.expires_at);
  const entry = num(signal.entry);
  const stop = num(signal.stop_loss);
  const tp1 = num(signal.tp1);
  const tp2 = num(signal.tp2);
  const risk = entry !== null && stop !== null ? Math.abs(entry - stop) : null;
  const rows = (Array.isArray(candles) ? candles : []).filter(c => Number.isFinite(Number(c.timestamp)));
  const after = Number.isFinite(created) ? rows.filter(c => Number(c.timestamp) >= created) : rows;
  const complete = after.length > 1 ? after.slice(0, -1) : [];

  for (const candle of complete) {
    const high = num(candle.high);
    const low = num(candle.low);
    const at = new Date(Number(candle.timestamp)).toISOString();
    if (direction === 'BUY') {
      if (stop !== null && low !== null && low <= stop) {
        return { outcome: 'SL', close_price: stop, closed_at: at, realized_r: -1, result: 'loss' };
      }
      if (tp2 !== null && high !== null && high >= tp2) {
        return { outcome: 'TP2', close_price: tp2, closed_at: at, realized_r: risk ? round3((tp2 - entry) / risk) : null, result: 'win' };
      }
      if (tp1 !== null && high !== null && high >= tp1) {
        return { outcome: 'TP1', close_price: tp1, closed_at: at, realized_r: risk ? round3((tp1 - entry) / risk) : null, result: 'win' };
      }
    } else if (direction === 'SELL') {
      if (stop !== null && high !== null && high >= stop) {
        return { outcome: 'SL', close_price: stop, closed_at: at, realized_r: -1, result: 'loss' };
      }
      if (tp2 !== null && low !== null && low <= tp2) {
        return { outcome: 'TP2', close_price: tp2, closed_at: at, realized_r: risk ? round3((entry - tp2) / risk) : null, result: 'win' };
      }
      if (tp1 !== null && low !== null && low <= tp1) {
        return { outcome: 'TP1', close_price: tp1, closed_at: at, realized_r: risk ? round3((entry - tp1) / risk) : null, result: 'win' };
      }
    }
  }

  if (!Number.isFinite(expires) || now < expires) return null;

  const last = after.length ? after[after.length - 1] : null;
  const exit = last ? num(last.close) : null;
  if (exit === null) return null;

  let result = null;
  let realized = null;
  if (entry !== null && direction === 'BUY') {
    const move = exit - entry;
    result = move > 0 ? 'win' : move < 0 ? 'loss' : 'flat';
    realized = risk ? move / risk : null;
  } else if (entry !== null && direction === 'SELL') {
    const move = entry - exit;
    result = move > 0 ? 'win' : move < 0 ? 'loss' : 'flat';
    realized = risk ? move / risk : null;
  }
  return {
    outcome: 'EXPIRED',
    close_price: exit,
    closed_at: new Date(now).toISOString(),
    realized_r: round3(realized),
    result
  };
}

// Follow every open signal against live price and close the ones price settled.
async function scoreOpenSignals(now = Date.now()) {
  const open = getOpenSignals();
  if (!open.length) return { open: 0, closed: 0 };
  if (!isPairMarketOpen('XAUUSD')) {
    console.log(`📒 SIGNAL LOG: ${open.length} open | gold market closed - scoring paused`);
    return { open: open.length, closed: 0, skipped: 'MARKET_CLOSED' };
  }
  const cache = new Map();
  let closed = 0;
  for (const signal of open) {
    try {
      const [interval, bars] = candlesFor(signal, now);
      if (!cache.has(interval)) cache.set(interval, await getGoldCandlesResilient(interval, bars));
      const outcome = evaluateSignal(signal, cache.get(interval), now);
      if (!outcome) { touchSignal(signal.id); continue; }
      closeSignal(signal.id, outcome);
      closed += 1;
      console.log(`📒 SIGNAL CLOSED #${signal.id} | ${signal.strategy} | ${outcome.outcome} | close=${outcome.close_price} | R=${outcome.realized_r}`);
    } catch (error) {
      console.log(`❌ SIGNAL SCORE #${signal.id}:`, error.message);
    }
  }
  if (closed) console.log(`📒 SIGNAL LOG: ${closed} closed | ${open.length - closed} still open`);
  return { open: open.length - closed, closed };
}


// Silent evaluation pass: runs the same candidate logic the two trade buttons use,
// on a timer, and writes what it would have produced. It has no bot instance and
// no way to send anything - its only output is a row in signal_log.
// One signal per strategy at a time: a strategy with an open row is skipped.
async function runSilentEvaluation(options = {}) {
  const now = options.now || Date.now();
  if (!options.ignoreMarketHours && !isPairMarketOpen('XAUUSD')) {
    return { skipped: 'MARKET_CLOSED', recorded: 0 };
  }
  const { results } = await goldAvailableTrades.getBestGoldTrade();
  // Every row this cycle writes belongs to the same pass: one decision, several
  // strategies, the same live entry price.
  const passId = new Date(now).toISOString();
  let recorded = 0;
  let skipped = 0;
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || !result.available) continue;
    if (hasOpenSignal(result.type)) { skipped += 1; continue; }
    const levels = result.levels || {};
    recordSignal({
      createdAt: now,
      passId,
      source: 'auto_eval',
      strategy: result.type,
      timeframe: result.cfg ? result.cfg.timeframe : null,
      direction: result.direction,
      entry: levels.entry,
      stop: levels.sl ?? levels.stopLoss,
      tp1: levels.tp1 ?? levels.target1,
      tp2: levels.tp2 ?? levels.target2,
      confluenceScore: result.score,
      aiConfidence: result.confidence
    });
    recorded += 1;
  }
  console.log(`📒 SILENT EVAL | recorded=${recorded} skipped_open=${skipped}`);
  return { recorded, skipped };
}

module.exports = { recordSignal, evaluateSignal, scoreOpenSignals, runSilentEvaluation, candlesFor, HORIZON_MS };

