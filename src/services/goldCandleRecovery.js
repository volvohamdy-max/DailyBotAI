const axios = require('axios');
const marketService = require('./marketService');

// Unified LIVE gold data policy:
// - XAUUSD live price: marketService -> GoldAPI
// - Candle SHAPE: Binance PAXGUSDT proxy
// - Every consumer receives a freshly calibrated COPY anchored to current GoldAPI.
// Raw proxy candles may stay cached for provider pressure, but their old price
// calibration is never reused by live strategy scans.
const recoveryCache = new Map();
const inFlight = new Map();

// ---------------------------------------------------------------------------
// Provider pressure control.
// The daily plan asks for 1day + 4h + 1h at the same instant, on top of the
// bot's background polling. Every outbound candle request in this module goes
// through one queue with a minimum gap so three requests never land on a free
// tier provider at the same moment.
// ---------------------------------------------------------------------------
const PROVIDER_GAP_MS = Number(process.env.GOLD_CANDLE_PROVIDER_GAP_MS) || 1200;
const TWELVE_429_COOLDOWN_MS = Number(process.env.GOLD_CANDLE_TWELVE_429_COOLDOWN_MS) || 5 * 60 * 1000;
const PROXY_HOST_BLOCK_MS = 30 * 60 * 1000;

let providerTail = Promise.resolve();
let lastProviderAt = 0;
let twelveCooldownUntil = 0;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function paced(task) {
  const run = async () => {
    const gap = PROVIDER_GAP_MS - (Date.now() - lastProviderAt);
    if (gap > 0) await sleep(gap);
    try {
      return await task();
    } finally {
      lastProviderAt = Date.now();
    }
  };
  const p = providerTail.then(run, run);
  providerTail = p.catch(() => {});
  return p;
}

function httpStatus(error) { return Number(error?.response?.status) || null; }
function is429(error) { return httpStatus(error) === 429 || /\b429\b/.test(String(error?.message || '')); }

function recoveryCacheMs(interval) {
  if (interval === '5min') return 5 * 60 * 1000;
  if (interval === '15min') return 15 * 60 * 1000;
  if (interval === '30min') return 30 * 60 * 1000;
  if (interval === '1h') return 60 * 60 * 1000;
  if (interval === '4h') return 4 * 60 * 60 * 1000;
  if (interval === '1day') return 24 * 60 * 60 * 1000;
  if (interval === '1week') return 7 * 24 * 60 * 60 * 1000;
  if (interval === '1month') return 30 * 24 * 60 * 60 * 1000;
  return Number(process.env.GOLD_CANDLE_RECOVERY_CACHE_MS) || 5 * 60 * 1000;
}
function candleBucket(timestamp, interval) { return Math.floor(Number(timestamp) / recoveryCacheMs(interval)); }
function cacheIsCurrent(cached, interval) { return !!cached && Number.isFinite(cached.time) && candleBucket(cached.time, interval) === candleBucket(Date.now(), interval); }
function minBars(interval) { if (interval === '5min') return 120; if (interval === '15min') return 100; if (interval === '1h') return 100; if (interval === '1month') return 60; return 100; }
function binanceInterval(interval) {
  return ({
    '1min':'1m',
    '5min':'5m',
    '15min':'15m',
    '30min':'30m',
    '1h':'1h',
    '4h':'4h',
    '1day':'1d',
    '1week':'1w',
    '1month':'1M'
  })[interval] || null;
}

// Binance answers 451 for api.binance.com from this host for every interval.
// data-api.binance.vision is the public market-data mirror, serves the same
// klines and is not blocked here, so it is tried first; api.binance.com stays
// as a last resort and is put on a cooldown the first time it 451s.
const PROXY_HOSTS = [
  process.env.BINANCE_MARKET_DATA_BASE,
  'https://data-api.binance.vision',
  'https://api.binance.com'
].filter(Boolean);
const proxyHostBlockedUntil = new Map();

async function getBinanceGoldProxyRaw(interval, wanted) {
  const tf = binanceInterval(interval);
  if (!tf) throw new Error(`Unsupported Binance gold proxy interval: ${interval}`);
  const limit = Math.max(150, Math.min(1000, wanted + 30));
  let lastError = null;
  for (let i = 0; i < PROXY_HOSTS.length; i++) {
    const host = PROXY_HOSTS[i];
    if ((proxyHostBlockedUntil.get(host) || 0) > Date.now()) continue;
    try {
      const { data } = await paced(() => axios.get(`${host}/api/v3/klines`, { params: { symbol: 'PAXGUSDT', interval: tf, limit }, timeout: Number(process.env.MARKET_PROVIDER_TIMEOUT_MS) || 10000 }));
      const rows = (Array.isArray(data) ? data : []).map(r => ({ timestamp:Number(r[0]), open:Number(r[1]), high:Number(r[2]), low:Number(r[3]), close:Number(r[4]), volume:Number(r[5] || 0) })).filter(r => Number.isFinite(r.timestamp) && [r.open,r.high,r.low,r.close].every(Number.isFinite));
      if (rows.length < wanted) throw new Error(`PAXGUSDT short history ${rows.length}/${wanted}`);
      if (i > 0) console.log(`✅ GOLD PROXY ${interval} via ${host} (${rows.length} bars)`);
      return rows;
    } catch (error) {
      lastError = error;
      const status = httpStatus(error);
      if (status === 451 || status === 403 || status === 418) {
        proxyHostBlockedUntil.set(host, Date.now() + PROXY_HOST_BLOCK_MS);
        console.log(`🚫 GOLD PROXY HOST BLOCKED ${host} ${interval}: ${status} | skipped for ${Math.round(PROXY_HOST_BLOCK_MS / 60000)}m`);
      } else {
        console.log(`⚠️ GOLD PROXY ${interval} ${host} failed: ${status || error.message}`);
      }
    }
  }
  throw lastError || new Error(`No gold proxy host reachable for ${interval}`);
}

async function calibrateToLiveGold(rows, interval, sourceLabel) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Empty gold proxy candles');
  const proxyLast = Number(rows.at(-1)?.close);
  const goldPrice = Number(await marketService.getPrice('XAUUSD'));
  if (!(proxyLast > 0) || !(goldPrice > 0)) throw new Error('Invalid proxy calibration price');
  const calibration = goldPrice / proxyLast;
  const calibrated = rows.map(c => ({ ...c, open:c.open*calibration, high:c.high*calibration, low:c.low*calibration, close:c.close*calibration }));
  console.log(`🪙 GOLD LIVE CALIBRATION ${sourceLabel} ${interval} | proxy=${proxyLast.toFixed(2)} | live=${goldPrice.toFixed(2)} | factor=${calibration.toFixed(6)}`);
  return calibrated;
}

const TWELVE_INTERVALS = {
  '1min': '1min',
  '5min': '5min',
  '15min': '15min',
  '30min': '30min',
  '1h': '1h',
  '4h': '4h',
  '1day': '1day',
  '1week': '1week',
  '1month': '1month'
};

function twelveStamp(raw) {
  const text = String(raw || '').trim();
  if (!text) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return Date.parse(text + 'T00:00:00Z');
  return Date.parse(text.replace(' ', 'T') + (/Z$|[+-]\d{2}:?\d{2}$/.test(text) ? '' : 'Z'));
}

function normalizeRows(list) {
  return (Array.isArray(list) ? list : []).map(c => ({
    timestamp: Number(c && c.timestamp),
    open: Number(c && c.open),
    high: Number(c && c.high),
    low: Number(c && c.low),
    close: Number(c && c.close),
    volume: Number((c && c.volume) || 0)
  })).filter(c => Number.isFinite(c.timestamp) && Number.isFinite(c.close)).sort((a, b) => a.timestamp - b.timestamp);
}

async function twelveGoldCandles(interval, wanted) {
  const map = TWELVE_INTERVALS[interval];
  if (!map) throw new Error('Unsupported TwelveData interval: ' + interval);
  if (twelveCooldownUntil > Date.now()) throw new Error('TWELVEDATA_COOLDOWN ' + Math.ceil((twelveCooldownUntil - Date.now()) / 1000) + 's');
  const key = process.env.TWELVE_DATA_KEY || process.env.TWELVEDATA_API_KEY || (require('../config').twelveDataKey || '');
  if (!key) throw new Error('TWELVE_DATA_KEY not configured');
  const outputsize = Math.min(5000, Math.max(150, Number(wanted) || 0));
  try {
    const { data } = await paced(() => axios.get('https://api.twelvedata.com/time_series', {
      params: { symbol: 'XAU/USD', interval: map, outputsize, apikey: key, timezone: 'UTC' },
      timeout: Number(process.env.MARKET_PROVIDER_TIMEOUT_MS) || 10000
    }));
    if (!data || data.status === 'error' || !Array.isArray(data.values) || !data.values.length) {
      throw new Error('TwelveData XAU ' + interval + ': ' + (data && (data.message || data.status) || 'no values'));
    }
    return data.values.map(v => ({
      timestamp: twelveStamp(v.datetime),
      open: Number(v.open),
      high: Number(v.high),
      low: Number(v.low),
      close: Number(v.close),
      volume: Number(v.volume || 0)
    })).filter(c => Number.isFinite(c.timestamp) && Number.isFinite(c.close)).sort((a, b) => a.timestamp - b.timestamp);
  } catch (error) {
    if (is429(error)) {
      twelveCooldownUntil = Date.now() + TWELVE_429_COOLDOWN_MS;
      console.log(`🧊 TWELVEDATA 429 on ${interval}: pausing gold candles for ${Math.round(TWELVE_429_COOLDOWN_MS / 60000)}m`);
    }
    throw error;
  }
}

// H4 and D1 have no working provider from this host: Sifting has no H4/D1,
// Dukascopy serves 1min-1h only, TwelveData is rate limited. Build them from
// the H1 series instead, so no extra provider request and no extra 429.
const DERIVED_FACTORS = { '4h': 4, '1day': 24 };
const HOUR_MS = 60 * 60 * 1000;
let hourlyMemo = { rows: null, time: 0 };

function aggregateCandles(rows, factor, intervalMs) {
  const groups = new Map();
  for (const c of rows) {
    const bucket = Math.floor(Number(c.timestamp) / intervalMs) * intervalMs;
    const g = groups.get(bucket);
    if (!g) {
      groups.set(bucket, { timestamp:bucket, open:c.open, high:c.high, low:c.low, close:c.close, volume:Number(c.volume || 0) });
    } else {
      if (c.high > g.high) g.high = c.high;
      if (c.low < g.low) g.low = c.low;
      g.close = c.close;
      g.volume += Number(c.volume || 0);
    }
  }
  return Array.from(groups.values()).sort((a, b) => a.timestamp - b.timestamp);
}

async function hourlyCandlesForDerivation(wanted) {
  if (hourlyMemo.rows && hourlyMemo.rows.length >= wanted && Date.now() - hourlyMemo.time < 10 * 60 * 1000) return hourlyMemo.rows;
  const cached = recoveryCache.get('XAUUSD:1h');
  if (cached && Array.isArray(cached.raw) && cached.raw.length >= wanted && Date.now() - cached.time < 30 * 60 * 1000) {
    hourlyMemo = { rows: cached.raw, time: Date.now() };
    return cached.raw;
  }
  let rows = null;
  try {
    rows = await getBinanceGoldProxyRaw('1h', wanted);
  } catch (error) {
    console.log(`⚠️ GOLD DERIVE H1 proxy: ${error.message}`);
  }
  if (!rows || !rows.length) {
    rows = normalizeRows(await marketService.getCandles('XAUUSD', '1h'));
  }
  if (!Array.isArray(rows) || !rows.length) throw new Error('no H1 series available to derive from');
  hourlyMemo = { rows, time: Date.now() };
  return rows;
}

async function derivedGoldCandles(interval, required) {
  const factor = DERIVED_FACTORS[interval];
  if (!factor) return null;
  const wanted = Math.min(1000, Math.max(240, (required + 2) * factor));
  const h1 = await hourlyCandlesForDerivation(wanted);
  const rows = aggregateCandles(h1, factor, factor * HOUR_MS);
  if (rows.length < Math.min(required, 20)) {
    throw new Error(`derived ${interval}: only ${rows.length} bars from ${h1.length} H1`);
  }
  return { rows, source: `derived-h1-x${factor}` };
}

async function fallbackGoldCandles(interval, required) {
  const need = minBars(interval);
  const failures = [];

  // 1. Higher timeframes first: built from H1, no extra provider pressure.
  if (DERIVED_FACTORS[interval]) {
    try {
      const derived = await derivedGoldCandles(interval, need);
      if (derived) return derived;
    } catch (error) {
      failures.push(`derived-h1: ${error.message}`);
    }
  }

  // 2. The market chain that 5min/15min/1h already use.
  try {
    const rows = normalizeRows(await marketService.getCandles('XAUUSD', interval));
    if (rows.length >= need) return { rows, source: 'market-chain' };
    if (rows.length >= 60) {
      console.log('GOLD CHAIN SHORT ' + interval + ': ' + rows.length + ' bars, keeping them');
      return { rows, source: 'market-chain-partial' };
    }
    failures.push(`market-chain: short ${rows.length}/${need}`);
  } catch (error) {
    failures.push(`market-chain: ${error.message}`);
  }

  // 3. TwelveData last: it is rate limited on the free tier.
  try {
    const rows = await twelveGoldCandles(interval, required);
    if (rows.length >= Math.min(need, 60)) return { rows, source: 'twelvedata' };
    failures.push(`twelvedata: short ${rows.length}/${need}`);
  } catch (error) {
    failures.push(`twelvedata: ${error.message}`);
  }

  throw new Error(`No gold candle source for ${interval} (${failures.join(' | ')})`);
}

async function getGoldCandlesResilient(interval, wantedBars = null) {
  const required = Math.max(minBars(interval), Number(wantedBars) || 0);
  // Keyed by interval only: the plan asks for 1h twice (140 bars and the 1h
  // frame), and one shared fetch serves both.
  const key = `XAUUSD:${interval}`;
  const cached = recoveryCache.get(key);
  if (cached && cached.raw?.length >= required && cacheIsCurrent(cached, interval)) {
    console.log(`GOLD CANDLE RAW CACHE: XAUUSD:${interval} | source=Binance-PAXG-Proxy | bars=${cached.raw.length}`);
    return calibrateToLiveGold(cached.raw, interval, 'CACHE');
  }
  if (inFlight.has(key)) {
    console.log(`Shared gold proxy request: XAUUSD:${interval}`);
    const raw = await inFlight.get(key);
    return calibrateToLiveGold(raw, interval, 'SHARED');
  }
  const promise = (async () => {
    try {
      const raw = await getBinanceGoldProxyRaw(interval, required);
      recoveryCache.set(key, { raw, time:Date.now(), source:'Binance-PAXG-Proxy' });
      return raw;
    } catch (proxyError) {
      const reason = proxyError?.response?.status || proxyError?.message || 'unknown';
      console.log(`⚠️ GOLD PROXY UNAVAILABLE ${interval}: ${reason} | falling back`);
      let result;
      try {
        result = await fallbackGoldCandles(interval, required);
      } catch (fallbackError) {
        console.log(`❌ GOLD CANDLES UNAVAILABLE ${interval}: ${fallbackError?.message || fallbackError} | proxy=${reason}`);
        // Report the real reason the fallback chain failed. Throwing the proxy
        // 451 here is what made the plan, the console and the user message all
        // blame Binance instead of the provider that actually broke.
        throw fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError));
      }
      recoveryCache.set(key, { raw: result.rows, time:Date.now(), source:result.source });
      console.log(`✅ GOLD CANDLES FALLBACK ${interval} | source=${result.source} | bars=${result.rows.length}`);
      return result.rows;
    }
  })();
  inFlight.set(key, promise);
  try {
    const raw = await promise;
    return await calibrateToLiveGold(raw, interval, 'FRESH');
  } finally {
    inFlight.delete(key);
  }
}
module.exports = { getGoldCandlesResilient };
