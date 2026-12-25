const https = require('https');

const OZ_GRAMS = 31.1035;
const CACHE_MS = 45 * 60 * 1000;
const KARATS = [
  { purity: 1, ar: 'عيار 24', en: '24K' },
  { purity: 0.875, ar: 'عيار 21', en: '21K' },
  { purity: 0.75, ar: 'عيار 18', en: '18K' }
];

let cache = { at: 0, data: null };

function getJson(url, timeout = 9000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
  });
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

async function loadRates() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;

  const [spot, fx] = await Promise.all([
    getJson('https://api.gold-api.com/price/XAU'),
    getJson('https://open.er-api.com/v6/latest/USD')
  ]);

  const spotPrice = Number(spot && spot.price);
  const rate = Number(fx && fx.rates && fx.rates.EGP);

  if (!Number.isFinite(spotPrice) || spotPrice <= 0) throw new Error('spot_unavailable');
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('fx_unavailable');

  const data = {
    spot: spotPrice,
    rate,
    fetchedAt: new Date()
  };

  cache = { at: Date.now(), data };
  return data;
}

function buildText(data, en) {
  const gramUsd = data.spot / OZ_GRAMS;
  const rows = KARATS.map((k) => ({
    label: en ? k.en : k.ar,
    egp: gramUsd * k.purity * data.rate
  }));
  const pound = gramUsd * 0.875 * 8 * data.rate;
  const when = cairoTime(data.fetchedAt);

  if (en) {
    return `🇪🇬 Gold price in Egypt (bank rate)

24K: ${thousands(rows[0].egp)} EGP
21K: ${thousands(rows[1].egp)} EGP
18K: ${thousands(rows[2].egp)} EGP
Gold pound (8g of 21K): ${thousands(pound)} EGP

Spot gold (last available): ${two(data.spot)} USD per ounce
USD rate: ${two(data.rate)} EGP

Estimated from the world price and the bank USD rate, not a shop price.
Local shop prices run higher, roughly 2%, because of the parallel USD rate and making charges.
Last update: ${when} Cairo time.
This is information, not investment advice and not a binding purchase price.`;
  }

  return `🇪🇬 سعر الدهب في مصر (بسعر البنك)

عيار 24: ${thousands(rows[0].egp)} ج
عيار 21: ${thousands(rows[1].egp)} ج
عيار 18: ${thousands(rows[2].egp)} ج
جنيه الذهب (8 جرام عيار 21): ${thousands(pound)} ج

الأونصة (آخر سعر متاح): ${two(data.spot)} دولار
سعر الدولار: ${two(data.rate)} ج

تقديري محسوب من السعر العالمي وسعر الدولار البنكي، مش سعر صاغة.
سعر المحل عادة أعلى من كده بـ١.٥–٢٪ (مصنعية وفرق دولار الصاغة).
آخر تحديث: ${when} بتوقيت القاهرة.
ده مش توصية ولا سعر شراء ملزم.`;
}

async function buildEgyptGold(en = false) {
  const data = await loadRates();
  return { text: buildText(data, en), data };
};

function registerEgyptGold(bot) {
  const labels = ['🇪🇬 سعر الدهب في مصر', '🇪🇬 Gold price in Egypt'];

  const handler = async (ctx) => {
    const en = ctx.state && ctx.state.language === 'en';
    try {
      const result = await module.exports.buildEgyptGold(en);
      return ctx.reply(result.text);
    } catch (error) {
      console.log('❌ EGYPT GOLD PRICE:', error.message);
      return ctx.reply(en
        ? '❌ The gold price is unavailable right now, the USD rate source did not answer. Try again shortly.'
        : '❌ سعر الدهب مش متاح دلوقتي، مصدر سعر الدولار مش راد. جرّب بعد شوية.');
    }
  };

  bot.command('egp', handler);
  bot.hears(labels, handler);
};

module.exports = registerEgyptGold;
module.exports.buildEgyptGold = buildEgyptGold;
module.exports.registerEgyptGold = registerEgyptGold;
