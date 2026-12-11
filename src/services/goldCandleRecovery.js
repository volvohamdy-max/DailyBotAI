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
function minBars(interval) { if (interval === '5min') return 120; if (interval === '15min') return 100; if (interval === '1h') return 100; return 100; }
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

async function getBinanceGoldProxyRaw(interval, wanted) {
  const tf = binanceInterval(interval);
  if (!tf) throw new Error(`Unsupported Binance gold proxy interval: ${interval}`);
  const limit = Math.max(150, Math.min(1000, wanted + 30));
  const { data } = await axios.get('https://api.binance.com/api/v3/klines', { params: { symbol: 'PAXGUSDT', interval: tf, limit }, timeout: Number(process.env.MARKET_PROVIDER_TIMEOUT_MS) || 10000 });
  const rows = (Array.isArray(data) ? data : []).map(r => ({ timestamp:Number(r[0]), open:Number(r[1]), high:Number(r[2]), low:Number(r[3]), close:Number(r[4]), volume:Number(r[5] || 0) })).filter(r => Number.isFinite(r.timestamp) && [r.open,r.high,r.low,r.close].every(Number.isFinite));
  if (rows.length < wanted) throw new Error(`PAXGUSDT short history ${rows.length}/${wanted}`);
  return rows;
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
  const key = process.env.TWELVE_DATA_KEY || process.env.TWELVEDATA_API_KEY || (require('../config').twelveDataKey || '');
  if (!key) throw new Error('TWELVE_DATA_KEY not configured');
  const outputsize = Math.min(5000, Math.max(150, Number(wanted) || 0));
  const { data } = await axios.get('https://api.twelvedata.com/time_series', {
    params: { symbol: 'XAU/USD', interval: map, outputsize, apikey: key, timezone: 'UTC' },
    timeout: Number(process.env.MARKET_PROVIDER_TIMEOUT_MS) || 10000
  });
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
}

async function fallbackGoldCandles(interval, required) {
  const need = minBars(interval);
  let lastError = null;
  try {
    const rows = normalizeRows(await marketService.getCandles('XAUUSD', interval));
    if (rows.length >= need) return { rows, source: 'market-chain' };
    lastError = new Error('market chain short ' + rows.length + '/' + need);
    if (rows.length >= 60) {
      console.log('GOLD CHAIN SHORT ' + interval + ': ' + rows.length + ' bars, keeping them');
      return { rows, source: 'market-chain-partial' };
    }
  } catch (error) {
    lastError = error;
  }
  try {
    const rows = await twelveGoldCandles(interval, required);
    if (rows.length >= Math.min(need, 60)) return { rows, source: 'twelvedata' };
    lastError = new Error('twelvedata short ' + rows.length + '/' + need);
  } catch (error) {
    lastError = error;
  }
  throw lastError || new Error('No gold candle source available for ' + interval);
}

async function getGoldCandlesResilient(interval, wantedBars = null) {
  const required = Math.max(minBars(interval), Number(wantedBars) || 0);
  const key = `XAUUSD:${interval}:${required}`;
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
        console.log(`❌ GOLD CANDLES UNAVAILABLE ${interval}: ${fallbackError?.message || fallbackError}`);
        throw proxyError;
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
