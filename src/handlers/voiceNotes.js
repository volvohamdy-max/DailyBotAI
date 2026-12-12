// Voice / audio note support: transcribe the note, then run the transcript
// through the exact same update path a normal text message takes, so the bot
// replies the same way it would to text (same chat, language and user state).
const axios = require('axios');
const config = require('../config');

const MAX_FILE_BYTES = 20 * 1024 * 1024; // Telegram Bot API bot download limit
const DOWNLOAD_TIMEOUT_MS = Number(process.env.VOICE_DOWNLOAD_TIMEOUT_MS) || 30000;
const TRANSCRIBE_TIMEOUT_MS = Number(process.env.VOICE_TRANSCRIBE_TIMEOUT_MS) || 180000;
const TRANSCRIBE_MODEL = process.env.VOICE_TRANSCRIBE_MODEL || 'whisper-1';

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

async function transcribeBuffer(buffer, filename, mime) {
  const key = config.openaiApiKey || process.env.OPENAI_API_KEY || '';
  if (!key) throw new Error('OPENAI_API_KEY not configured');
  if (typeof FormData === 'undefined' || typeof Blob === 'undefined') {
    throw new Error('Runtime has no FormData/Blob (Node 18+ required)');
  }
  const form = new FormData();
  form.append('model', TRANSCRIBE_MODEL);
  form.append('response_format', 'json');
  form.append('file', new Blob([buffer], { type: mime || 'audio/ogg' }), filename);
  const { data } = await axios.post('https://api.openai.com/v1/audio/transcriptions', form, {
    headers: { Authorization: `Bearer ${key}` },
    timeout: TRANSCRIBE_TIMEOUT_MS,
    maxBodyLength: Infinity,
    maxContentLength: Infinity
  });
  const text = typeof data === 'string' ? data : (data && data.text);
  const clean = String(text || '').trim();
  if (!clean) throw new Error('Empty transcription');
  return clean;
}

// Build a text-shaped update so every existing handler sees the transcript as
// if the user had typed it. The voice/audio fields are removed so this handler
// cannot re-match its own synthetic update.
function buildTextUpdate(ctx, transcript) {
  const message = { ...ctx.message, text: transcript };
  delete message.voice;
  delete message.audio;
  delete message.video_note;
  return { ...ctx.update, message };
}

module.exports = function registerVoiceNotes(bot) {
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

    let transcript;
    try {
      const buffer = await downloadTelegramFile(ctx, media.file_id);
      transcript = await transcribeBuffer(buffer, `voice.${fileExtension(media)}`, media.mime_type);
    } catch (error) {
      console.log(`❌ VOICE TRANSCRIBE FAILED | chat=${chatId} | ${error && error.message}`);
      return ctx.reply(en
        ? '🎙️ I could not hear that voice note. Send it again, or type it.'
        : '🎙️ معرفتش أسمع الرسالة الصوتية. ابعتها تاني أو اكتبها.');
    }

    console.log(`✅ VOICE TRANSCRIBED | chat=${chatId} | chars=${transcript.length}`);

    try {
      await bot.handleUpdate(buildTextUpdate(ctx, transcript));
    } catch (error) {
      console.log(`❌ VOICE ROUTING FAILED | chat=${chatId} | ${error && error.message}`);
      return ctx.reply(en
        ? '🎙️ I heard you but could not finish that request. Try again.'
        : '🎙️ سمعت الرسالة لكن حصل خطأ في التنفيذ. جرب تاني.');
    }
  });
  console.log('🎙️ VOICE NOTES READY | voice + audio handler registered | transcription=' + TRANSCRIBE_MODEL);
};
