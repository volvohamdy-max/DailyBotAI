// Voice / audio note support:
//   1. download the note through the Telegram file link
//   2. transcribe it (Groq first, OpenAI as fallback)
//   3. interpret the transcript against the commands this bot already has
//   4. run it through the same update path a typed message takes
// Anything that changes state asks for confirmation first and only runs after a
// clear yes. Unmatched speech falls through as ordinary text, unchanged.
const axios = require('axios');
const { transcribeAudio, providerSummary } = require('../services/transcription');
const { matchIntent, isAffirmative, isNegative, looksLikeKnownCommand, listIntents } = require('../services/intentRouter');
const config = require('../config');

const MAX_FILE_BYTES = 20 * 1024 * 1024; // Telegram Bot API bot download limit
const DOWNLOAD_TIMEOUT_MS = Number(process.env.VOICE_DOWNLOAD_TIMEOUT_MS) || 30000;
const CONFIRM_TTL_MS = 120000;

const EXT_BY_MIME = {
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'audio/flac': 'flac'
};

const pendingConfirm = new Map();

function isOwner(ctx) {
  const admins = (config.adminIds || []).map(String);
  return admins.length > 0 && admins.includes(String(ctx.from && ctx.from.id));
}

function transcriptPreview(ctx, transcript) {
  if (!isOwner(ctx)) return '';
  return ' | text=' + JSON.stringify(String(transcript).slice(0, 60));
}

function isEnglish(ctx) {
  return !!(ctx && ctx.state && ctx.state.language === 'en');
}

function fileExtension(media) {
  const mime = String((media && media.mime_type) || '').toLowerCase();
  if (EXT_BY_MIME[mime]) return EXT_BY_MIME[mime];
  const path = String((media && media.file_path) || '');
  const ext = path.split('.').pop();
  return ext && ext.length <= 5 ? ext : 'ogg';
}

async function downloadTelegramFile(ctx, fileId) {
  const link = await ctx.telegram.getFileLink(fileId);
  const url = typeof link === 'string' ? link : (link && link.href);
  if (!url) throw new Error('Telegram returned no file link');
  const response = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: DOWNLOAD_TIMEOUT_MS,
    maxContentLength: MAX_FILE_BYTES
  });
  const buffer = Buffer.from(response.data);
  if (!buffer.length) throw new Error('Downloaded voice file is empty');
  return buffer;
}

// Re-inject the text as if it had been typed. voice/audio are removed so this
// handler cannot match its own synthetic update.
function buildTextUpdate(ctx, text) {
  const message = { ...ctx.message, text };
  delete message.voice;
  delete message.audio;
  delete message.video_note;
  return { ...ctx.update, message };
}

// Some features are only reachable through their inline button. Building the
// callback update lets an intent open that exact handler, so the reply is the
// real feature output instead of a menu the user then has to tap through.
function buildCallbackUpdate(ctx, data) {
  return {
    update_id: ctx.update.update_id,
    callback_query: {
      id: 'voice-' + Date.now(),
      from: ctx.from,
      message: ctx.message,
      chat_instance: 'voice-router',
      data
    }
  };
}

function routeCallback(bot, ctx, data, source) {
  console.log(`🧭 ROUTED ${source} | chat=${ctx.chat && ctx.chat.id} | callback=${data}`);
  return bot.handleUpdate(buildCallbackUpdate(ctx, data));
}

function routeText(bot, ctx, text, source) {
  console.log(`🧭 ROUTED ${source} | chat=${ctx.chat && ctx.chat.id} | chars=${String(text).length}`);
  return bot.handleUpdate(buildTextUpdate(ctx, text));
}

module.exports = function registerVoiceNotes(bot) {
  const intents = listIntents();

  // Confirmation gate: only acts while a state-changing intent is pending.
  bot.use(async (ctx, next) => {
    const text = ctx.message && ctx.message.text;
    const chatId = ctx.chat && ctx.chat.id;
    if (!text || chatId === undefined) return next();
    const pending = pendingConfirm.get(chatId);
    if (!pending) return next();
    if (Date.now() > pending.expiresAt) {
      pendingConfirm.delete(chatId);
      return next();
    }
    const en = isEnglish(ctx);
    if (isAffirmative(text)) {
      pendingConfirm.delete(chatId);
      return routeText(bot, ctx, pending.trigger, 'confirm-yes:' + pending.id);
    }
    if (isNegative(text)) {
      pendingConfirm.delete(chatId);
      console.log(`🚫 INTENT CONFIRM DECLINED | chat=${chatId} | intent=${pending.id}`);
      return ctx.reply(en ? 'Cancelled. Nothing changed.' : 'تمام، لغيت. مفيش حاجة اتغيرت.');
    }
    // Any other message drops the pending request and continues normally.
    pendingConfirm.delete(chatId);
    return next();
  });

  bot.on(['voice', 'audio'], async (ctx) => {
    const en = isEnglish(ctx);
    const message = ctx.message || {};
    const media = message.voice || message.audio;
    const chatId = ctx.chat && ctx.chat.id;
    if (!media || !media.file_id) return;

    const kind = message.voice ? 'voice' : 'audio';
    console.log(`🎙️ VOICE RECEIVED | chat=${chatId} | kind=${kind} | bytes=${media.file_size || '?'} | seconds=${media.duration || '?'}`);

    if (Number(media.file_size || 0) > MAX_FILE_BYTES) {
      return ctx.reply(en
        ? '🎙️ That voice note is too big for me to download (over 20 MB). Send a shorter one.'
        : '🎙️ الرسالة الصوتية أكبر من الحد المسموح للتحميل (20 ميجا). ابعت واحدة أقصر.');
    }

    let result;
    try {
      const buffer = await downloadTelegramFile(ctx, media.file_id);
      result = await transcribeAudio(buffer, `voice.${fileExtension(media)}`, media.mime_type);
    } catch (error) {
      console.log(`❌ VOICE TRANSCRIBE FAILED | chat=${chatId} | ${error && error.message}`);
      return ctx.reply(en
        ? '🎙️ I could not hear that voice note. Send it again, or type it.'
        : '🎙️ معرفتش أسمع الرسالة الصوتية. ابعتها تاني أو اكتبها.');
    }

    const transcript = result.text;
    console.log(`✅ VOICE TRANSCRIBED | chat=${chatId} | provider=${result.provider} | model=${result.model} | chars=${transcript.length}${transcriptPreview(ctx, transcript)}`);

    const intent = matchIntent(transcript);
    if (!intent) {
      if (!looksLikeKnownCommand(transcript)) {
        console.log(`🧭 INTENT none | chat=${chatId} | asking what he meant`);
        return ctx.reply(en
          ? '🎙️ I did not catch what you want. Do you mean the daily gold plan, the gold zone radar, or the gold read (buy or sell)?'
          : '🎙️ مش فهمت المطلوب من الكلام ده. تحب خطة الذهب اليومية، ولا رادار مناطق الذهب، ولا تحليل الذهب (أشتري ولا أبيع)؟');
      }
      console.log(`🧭 INTENT none | chat=${chatId} | looks like a known command, passing through as text`);
      try {
        return await routeText(bot, ctx, transcript, 'transcript');
      } catch (error) {
        console.log(`❌ VOICE ROUTING FAILED | chat=${chatId} | ${error && error.message}`);
        return ctx.reply(en
          ? '🎙️ I heard you but could not finish that request. Try again.'
          : '🎙️ سمعت الرسالة لكن حصل خطأ في التنفيذ. جرب تاني.');
      }
    }

    if (!intent.mutates) {
      console.log(`🧭 INTENT ${intent.id} | chat=${chatId} | direct`);
      try {
        if (intent.callback) return await routeCallback(bot, ctx, intent.callback, 'intent:' + intent.id);
        return await routeText(bot, ctx, intent.trigger, 'intent:' + intent.id);
      } catch (error) {
        console.log(`❌ VOICE ROUTING FAILED | chat=${chatId} | intent=${intent.id} | ${error && error.message}`);
        return ctx.reply(en
          ? '🎙️ I heard you but could not finish that request. Try again.'
          : '🎙️ سمعت الرسالة لكن حصل خطأ في التنفيذ. جرب تاني.');
      }
    }

    pendingConfirm.set(chatId, { id: intent.id, trigger: intent.trigger, expiresAt: Date.now() + CONFIRM_TTL_MS });
    console.log(`🧭 INTENT ${intent.id} | chat=${chatId} | needs confirmation`);
    return ctx.reply(en
      ? `🎙️ I understood: ${intent.id.replace(/_/g, ' ')}. That one can change something on your account, so say yes and I will open it.`
      : `🎙️ فهمت إنك عايز: ${intent.trigger.replace(/^\S+\s/, '')}. دي بتغيّر حاجة في حسابك، قولي أيوه وأنا أفتحها.`);
  });

  console.log(`🎙️ VOICE NOTES READY | voice + audio handler registered | transcription=${providerSummary()}`);
  console.log(`🧭 INTENT LAYER READY | ${intents.length} intents | state-changing intents ask for confirmation first`);
};
