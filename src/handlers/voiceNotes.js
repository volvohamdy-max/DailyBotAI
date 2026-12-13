// Voice / audio / video-note support:
//   1. download the media through the Telegram file link
//   2. for video notes and video documents, pull the audio track with ffmpeg;
//      when that fails the handler says so plainly instead of sending the
//      whole video to the transcriber
//   3. transcribe (Groq first, OpenAI as fallback)
//   4. interpret the transcript against the commands this bot already has
//   5. run it through the same update path a typed message takes
// Anything that changes state asks for confirmation first and only runs after a
// clear yes. Speech that matches nothing gets one short question instead of
// silence, unless it looks like a command the bot already knows.
const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { transcribeAudio, providerSummary } = require('../services/transcription');
const { matchIntent, isAffirmative, isNegative, looksLikeKnownCommand, listIntents } = require('../services/intentRouter');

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
  'audio/flac': 'flac',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm'
};

const pendingConfirm = new Map();

// Nothing the user actually said is written to the logs: only its length, the
// detected intent and the routing outcome, which is what tuning needs.
function isEnglish(ctx) {
  return !!(ctx && ctx.state && ctx.state.language === 'en');
}

function extensionFor(media, fallback) {
  const mime = String((media && media.mime_type) || '').toLowerCase();
  if (EXT_BY_MIME[mime]) return EXT_BY_MIME[mime];
  const name = String((media && (media.file_name || media.file_path)) || '');
  const ext = name.split('.').pop();
  return ext && ext.length <= 5 ? ext : fallback;
}

// Which field of the message carries media, and how to treat it.
function pickMedia(message) {
  if (message.voice) return { media: message.voice, kind: 'voice', ext: extensionFor(message.voice, 'ogg'), isVideo: false };
  if (message.audio) return { media: message.audio, kind: 'audio', ext: extensionFor(message.audio, 'mp3'), isVideo: false };
  if (message.video_note) return { media: message.video_note, kind: 'video_note', ext: 'mp4', isVideo: true };
  const doc = message.document;
  if (doc) {
    const mime = String(doc.mime_type || '').toLowerCase();
    if (mime.startsWith('audio/')) return { media: doc, kind: 'document_audio', ext: extensionFor(doc, 'mp3'), isVideo: false };
    if (mime.startsWith('video/')) return { media: doc, kind: 'document_video', ext: extensionFor(doc, 'mp4'), isVideo: true };
  }
  return null;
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
  if (!buffer.length) throw new Error('Downloaded media is empty');
  return buffer;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      return reject(error);
    }
    let stderr = '';
    child.stderr.on('data', chunk => { if (stderr.length < 4000) stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stderr }));
  });
}

// Video notes carry their audio in an mp4 track. We send a small mono ogg; if
// ffmpeg is missing or the track cannot be pulled out, the handler fails with a
// clear message rather than shipping the video to the transcriber.
function audioExtractError(reason) {
  const error = new Error(`audio extraction failed: ${reason}`);
  error.code = 'AUDIO_EXTRACT_FAILED';
  return error;
}

async function audioForTranscription(buffer, ext, isVideo) {
  if (!isVideo) return { buffer, filename: `media.${ext}`, mime: ext === 'ogg' ? 'audio/ogg' : undefined, route: 'direct' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-'));
  const input = path.join(dir, `in.${ext}`);
  const output = path.join(dir, 'out.ogg');
  try {
    fs.writeFileSync(input, buffer);
    const result = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', output]);
    if (result.code === 0 && fs.existsSync(output)) {
      const audio = fs.readFileSync(output);
      if (audio.length) return { buffer: audio, filename: 'video-note.ogg', mime: 'audio/ogg', route: 'ffmpeg' };
    }
    const missing = /ENOENT|not found/i.test(result.stderr || '');
    const lastLine = String(result.stderr || '').trim().split('\n').pop().slice(0, 160);
    const reason = missing ? 'ffmpeg missing' : (lastLine || `ffmpeg exit ${result.code}`);
    console.log(`⚠️ VIDEO AUDIO EXTRACT FAILED | code=${result.code}${missing ? ' | ffmpeg missing' : ''} | ${reason}`);
    throw audioExtractError(`code=${result.code} | ${reason}`);
  } catch (error) {
    if (error && error.code === 'AUDIO_EXTRACT_FAILED') throw error;
    console.log(`⚠️ VIDEO AUDIO EXTRACT ERROR | ${error && error.message}`);
    throw audioExtractError((error && error.message) || 'ffmpeg could not run');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

// Re-inject the text as if it had been typed. The media fields are removed so
// this handler cannot match its own synthetic update.
function buildTextUpdate(ctx, text) {
  const message = { ...ctx.message, text };
  delete message.voice;
  delete message.audio;
  delete message.video_note;
  delete message.document;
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
    pendingConfirm.delete(chatId);
    return next();
  });

  bot.on(['voice', 'audio', 'video_note', 'document'], async (ctx) => {
    const en = isEnglish(ctx);
    const message = ctx.message || {};
    const chatId = ctx.chat && ctx.chat.id;
    const picked = pickMedia(message);
    if (!picked) return;

    const { media, kind, ext, isVideo } = picked;
    if (!media || !media.file_id) return;

    console.log(`🎙️ MEDIA RECEIVED | chat=${chatId} | kind=${kind} | bytes=${media.file_size || '?'} | seconds=${media.duration || '?'}`);

    if (Number(media.file_size || 0) > MAX_FILE_BYTES) {
      return ctx.reply(en
        ? '🎙️ That file is too big for me to download (over 20 MB). Send a shorter one.'
        : '🎙️ الملف أكبر من الحد المسموح للتحميل (20 ميجا). ابعت واحد أقصر.');
    }

    let result;
    try {
      const buffer = await downloadTelegramFile(ctx, media.file_id);
      const prepared = await audioForTranscription(buffer, ext, isVideo);
      if (prepared.route !== 'direct') console.log(`🎬 MEDIA AUDIO ROUTE | kind=${kind} | route=${prepared.route}`);
      result = await transcribeAudio(prepared.buffer, prepared.filename, prepared.mime);
    } catch (error) {
      if (error && error.code === 'AUDIO_EXTRACT_FAILED') {
        console.log(`❌ MEDIA AUDIO EXTRACT FAILED | chat=${chatId} | kind=${kind} | ${error.message}`);
        return ctx.reply(en
          ? '🎙️ I could not pull the sound out of that video. Send it as a voice note, or type what you want.'
          : '🎙️ معرفتش أستخرج الصوت من الفيديو ده. ابعته فويس عادي، أو اكتب اللي عايزه.');
      }
      console.log(`❌ MEDIA TRANSCRIBE FAILED | chat=${chatId} | kind=${kind} | ${error && error.message}`);
      return ctx.reply(en
        ? '🎙️ I could not hear that message. Send it again, or type it.'
        : '🎙️ معرفتش أسمع الرسالة دي. ابعتها تاني أو اكتبها.');
    }

    const transcript = result.text;
    console.log(`✅ MEDIA TRANSCRIBED | chat=${chatId} | kind=${kind} | provider=${result.provider} | model=${result.model} | chars=${transcript.length}`);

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
        console.log(`❌ MEDIA ROUTING FAILED | chat=${chatId} | ${error && error.message}`);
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
        console.log(`❌ MEDIA ROUTING FAILED | chat=${chatId} | intent=${intent.id} | ${error && error.message}`);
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

  console.log(`🎙️ VOICE NOTES READY | voice + audio + video_note + document handler registered | transcription=${providerSummary()}`);
  console.log(`🧭 INTENT LAYER READY | ${intents.length} intents | state-changing intents ask for confirmation first`);
};
