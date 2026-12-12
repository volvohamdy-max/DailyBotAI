// Bilingual intent matching over the commands this bot already registers.
// Every intent maps to an existing hears() trigger, so nothing here can reach an
// action the bot does not already have. Intents that lead to a state change are
// flagged `mutates`, and the caller must ask for confirmation before running them.

const INTENTS = [
  {
    id: 'gold_plan',
    trigger: '🎯 خطة الذهب اليومية',
    mutates: false,
    keywords: ['خطة الذهب', 'خطه الذهب', 'خطة اليوم للذهب', 'بلان الذهب', 'gold plan', 'daily gold plan', 'gold plan today', 'خطة الذهب اليومية']
  },
  {
    id: 'gold_radar',
    trigger: '🚨 رادار مناطق الذهب',
    mutates: false,
    keywords: ['رادار الذهب', 'رادار مناطق الذهب', 'الرادار', 'gold radar', 'gold zone radar', 'zones radar', 'radar']
  },
  {
    id: 'gold_analysis',
    trigger: '🥇 تحليل الذهب',
    callback: 'gold_tf_ALL',
    mutates: false,
    keywords: ['اشتري ولا ابيع', 'أشتري ولا أبيع', 'اشتري ولا ابيع', 'شراء ولا بيع', 'رايك في الذهب', 'رأيك في الذهب', 'تحليل الذهب', 'حلل الذهب', 'الذهب رايح فين', 'gold analysis', 'analyze gold', 'buy or sell', 'gold view']
  },
  {
    id: 'gold_levels',
    trigger: '🧱 دعم ومقاومة الذهب',
    mutates: false,
    keywords: ['دعم ومقاومة', 'دعم و مقاومة', 'مقاومة الذهب', 'support and resistance', 'gold levels', 'levels of gold']
  },
  {
    id: 'gold_available',
    trigger: '💰 صفقات الذهب المتاحة',
    mutates: false,
    keywords: ['صفقات الذهب', 'الصفقات المتاحة', 'gold trades', 'available gold trades', 'available trades']
  },
  {
    id: 'best_gold_trade',
    trigger: '⭐ أفضل صفقة ذهب الآن',
    mutates: false,
    keywords: ['افضل صفقة ذهب', 'أفضل صفقة ذهب', 'افضل صفقه', 'best gold trade', 'best trade now', 'افضل صفقة']
  },
  {
    id: 'market_map',
    trigger: '🧭 خريطة السوق',
    mutates: false,
    keywords: ['خريطة السوق', 'خريطه السوق', 'market map', 'map of the market']
  },
  {
    id: 'trend_hunter',
    trigger: '📡 صياد الترند',
    mutates: false,
    keywords: ['صياد الترند', 'الترند', 'trend hunter', 'trend']
  },
  {
    id: 'market_intelligence',
    trigger: '🧠 مركز ذكاء السوق',
    mutates: false,
    keywords: ['ذكاء السوق', 'مركز ذكاء السوق', 'market intelligence', 'market intel']
  },
  {
    id: 'bot_results',
    trigger: '📊 نتائج البوت',
    mutates: false,
    keywords: ['نتائج البوت', 'النتائج', 'نتايج البوت', 'bot results', 'results', 'performance']
  },
  {
    id: 'my_account',
    trigger: '👤 حسابي',
    mutates: false,
    keywords: ['حسابي', 'حسابى', 'حالة الحساب', 'my account', 'account status', 'balance']
  },
  {
    id: 'alerts',
    trigger: '🔔 التنبيهات',
    mutates: true,
    keywords: ['التنبيهات', 'تنبيهات', 'الاشعارات', 'الإشعارات', 'alerts', 'notifications']
  },
  {
    id: 'settings',
    trigger: '⚙️ الإعدادات',
    mutates: true,
    keywords: ['الاعدادات', 'الإعدادات', 'settings', 'setting']
  },
  {
    id: 'strategy_lab',
    trigger: '🧪 استراتيجيتي',
    mutates: true,
    keywords: ['استراتيجيتي', 'استراتيجيتى', 'الاستراتيجية', 'my strategy', 'strategy lab']
  },
  {
    id: 'trading_center',
    trigger: '⚡ مركز التداول',
    mutates: true,
    keywords: ['مركز التداول', 'تداول', 'trading center', 'trading centre']
  },
  {
    id: 'language',
    trigger: '🌐 اللغة',
    mutates: true,
    keywords: ['اللغة', 'language', 'change language', 'عربي ولا انجليزي']
  }
];

const YES = ['ايوه', 'ايوة', 'ايوا', 'نعم', 'تمام', 'اكد', 'أكد', 'اكيد', 'موافق', 'يلا', 'بعت', 'نفذ', 'شغل', 'افتح', 'ماشي', 'yes', 'yeah', 'yep', 'ok', 'okay', 'confirm', 'sure', 'go ahead', 'do it', 'open it'];
const NO = ['لا', 'لأ', 'لاء', 'الغاء', 'إلغاء', 'بلاش', 'مش دلوقتي', 'مش عايز', 'خلاص', 'no', 'nope', 'cancel', 'stop', 'not now'];

function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const PREPARED = INTENTS.map(intent => ({
  ...intent,
  normalizedKeywords: intent.keywords.map(normalize).filter(Boolean)
}));

const YES_SET = new Set(YES.map(normalize));
const NO_SET = new Set(NO.map(normalize));

// Highest total matched-keyword length wins; a single weak match is not enough
// unless the keyword is reasonably specific.
function matchIntent(text) {
  const normalized = normalize(text);
  if (!normalized) return null;
  let best = null;
  for (const intent of PREPARED) {
    let score = 0;
    let hits = 0;
    for (const keyword of intent.normalizedKeywords) {
      if (!keyword) continue;
      if (normalized === keyword) { score += keyword.length * 3; hits += 1; continue; }
      if (normalized.includes(keyword)) { score += keyword.length; hits += 1; }
    }
    if (!hits) continue;
    if (score < 5) continue;
    if (!best || score > best.score) best = { intent, score };
  }
  return best ? best.intent : null;
}

function isAffirmative(text) {
  const normalized = normalize(text);
  if (!normalized) return false;
  if (YES_SET.has(normalized)) return true;
  return normalized.split(' ').some(word => YES_SET.has(word));
}

function isNegative(text) {
  const normalized = normalize(text);
  if (!normalized) return false;
  if (NO_SET.has(normalized)) return true;
  return normalized.split(' ').some(word => NO_SET.has(word));
}

// True when the words look like something the bot already knows how to answer,
// so the caller should hand them to the normal text path instead of asking a
// clarifying question.
function looksLikeKnownCommand(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (raw.startsWith('/')) return true;
  const normalized = normalize(raw);
  if (!normalized) return false;
  return PREPARED.some(intent => intent.normalizedKeywords.some(keyword => keyword && normalized.includes(keyword)));
}

function listIntents() {
  return INTENTS.map(intent => ({ id: intent.id, trigger: intent.trigger, mutates: intent.mutates }));
}

module.exports = { matchIntent, isAffirmative, isNegative, looksLikeKnownCommand, listIntents };
