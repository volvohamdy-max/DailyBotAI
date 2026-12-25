const https = require('https');

const OZ_GRAMS = 31.1035;
const CACHE_MS = 10 * 60 * 1000;
const LOCAL_URL = 'https://egy.gold';

let cache = { at: 0, data: null };

function getText(url, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
        'Accept-Language': 'ar,en'
      }
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
  });
}

async function getJson(url, timeout = 10000) {
  return JSON.parse(await getText(url, timeout));
}

function thousands(value) {
  const rounded = Math.round(Number(value) || 0);
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function two(value) {
  return (Number(value) || 0).toFixed(2);
}

function cairoTime(date) {
  try {
    return new Intl.DateTimeFormat('ar-EG', {
      timeZone: 'Africa/Cairo',
      day: 'numeric',
      month: 'long',
      hour: 'numeric',
      minute: '2-digit'
    }).format(date);
  } catch (error) {
    return date.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function readLocal(html) {
  const pick = (key) => {
    const match = html.match(new RegExp('"gold\\.' + key + '\\.sell":([0-9.]+)'));
    const value = match ? Number(match[1]) : NaN;
    return Number.isFinite(value) && value > 0 ? value : null;
  };

  const local = {
    k24: pick('24'),
    k21: pick('21'),
    k18: pick('18'),
    pound: pick('pound')
  };

  if (!local.k24 && !local.k21) return null;
  return local;
}

async function loadRates() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;

  const [localResult, spotResult, fxResult] = await Promise.allSettled([
    getText(LOCAL_URL),
    getJson('https://api.gold-api.com/price/XAU'),
    getJson('https://open.er-api.com/v6/latest/USD')
  ]);

  const local = localResult.status === 'fulfilled' ? readLocal(localResult.value) : null;
  const spot = spotResult.status === 'fulfilled' ? Number(spotResult.value && spotResult.value.price) : NaN;
  const rate = fxResult.status === 'fulfilled' ? Number(fxResult.value && fxResult.value.rates && fxResult.value.rates.EGP) : NaN;

  const data = {
    local,
    spot: Number.isFinite(spot) && spot > 0 ? spot : null,
    rate: Number.isFinite(rate) && rate > 0 ? rate : null,
    fetchedAt: new Date()
  };

  if (!data.local && !(data.spot && data.rate)) return data;

  cache = { at: Date.now(), data };
  return data;
}

function worldBasis(data) {
  if (!data.spot || !data.rate) return null;
  const gram21 = (data.spot / OZ_GRAMS) * 0.875 * data.rate;
  return { gram21, text: `الأونصة ${two(data.spot)} دولار × الدولار ${two(data.rate)} = عيار 21 نحو ${thousands(gram21)} ج` };
}

function buildText(data, en) {
  const when = cairoTime(data.fetchedAt);
  const basis = worldBasis(data);
  const local = data.local;

  if (en) {
    const lines = ['🇪🇬 Gold price in Egypt', ''];
    if (local) {
      if (local.k24) lines.push(`24K: ${thousands(local.k24)} EGP`);
      if (local.k21) lines.push(`21K: ${thousands(local.k21)} EGP`);
      if (local.k18) lines.push(`18K: ${thousands(local.k18)} EGP`);
      if (local.pound) lines.push(`Gold pound: ${thousands(local.pound)} EGP`);
      lines.push('', `Source: egy.gold, read at ${when} Cairo time.`);
      if (basis) lines.push(`World basis: ${two(data.spot)} USD per ounce x ${two(data.rate)} EGP = about ${thousands(basis.gram21)} EGP for 21K.`);
    } else {
      lines.push('The local price is unavailable right now.');
      if (basis) lines.push('', `World basis: ${two(data.spot)} USD per ounce x ${two(data.rate)} EGP = about ${thousands(basis.gram21)} EGP for 21K. This is a global basis, not a shop price.`);
    }
    lines.push('Local prices differ between shops by about 1 to 3%.');
    lines.push('This is information, not investment advice and not a binding purchase price.');
    return lines.join('\n');
  }

  const lines = ['🇪🇬 سعر الدهب في مصر', ''];
  if (local) {
    if (local.k24) lines.push(`عيار 24: ${thousands(local.k24)} ج`);
    if (local.k21) lines.push(`عيار 21: ${thousands(local.k21)} ج`);
    if (local.k18) lines.push(`عيار 18: ${thousands(local.k18)} ج`);
    if (local.pound) lines.push(`جنيه الذهب: ${thousands(local.pound)} ج`);
    lines.push('', `المصدر: egy.gold — آخر قراءة ${when} بتوقيت القاهرة.`);
    if (basis) lines.push(`أساس السوق العالمي: ${basis.text}`);
  } else {
    lines.push('السعر المحلي مش متاح دلوقتي.');
    if (basis) {
      lines.push('', `أساس السوق العالمي: ${basis.text}`);
      lines.push('ده أساس عالمي محسوب، مش سعر محل.');
    }
  }
  lines.push('الأسعار المحلية بتختلف من محل لمحل بحوالي ١–٣٪.');
  lines.push('ده مش توصية ولا سعر شراء ملزم.');
  return lines.join('\n');
}

async function buildEgyptGold(en = false) {
  const data = await loadRates();
  if (!data.local && !(data.spot && data.rate)) throw new Error('all_sources_unavailable');
  return { text: buildText(data, en), data };
}

function registerEgyptGold(bot) {
  const labels = ['🇪🇬 سعر الدهب في مصر', '🇪🇬 Gold price in Egypt'];

  const handler = async (ctx) => {
    const en = ctx.state && ctx.state.language === 'en';
    try {
      const result = await buildEgyptGold(en);
      return ctx.reply(result.text);
    } catch (error) {
      console.log('❌ EGYPT GOLD PRICE:', error.message);
      return ctx.reply(en
        ? '❌ The gold price is unavailable right now, no source answered. Try again shortly.'
        : '❌ سعر الدهب مش متاح دلوقتي، مفيش مصدر راد. جرّب بعد شوية.');
    }
  };

  bot.command('egp', handler);
  bot.hears(labels, handler);
}

module.exports = registerEgyptGold;
module.exports.buildEgyptGold = buildEgyptGold;
module.exports.registerEgyptGold = registerEgyptGold;
