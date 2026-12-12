// Speech-to-text with a provider chain.
// Groq first (free tier, whisper-large-v3-turbo), then OpenAI (whisper-1) as a
// fallback if its key ever has credit again. Both speak the same OpenAI-style
// multipart API, so one request builder serves both.
const axios = require('axios');
const config = require('../config');

const TRANSCRIBE_TIMEOUT_MS = Number(process.env.VOICE_TRANSCRIBE_TIMEOUT_MS) || 180000;

function providers() {
  const list = [];
  const groqKey = process.env.GROQ_API_KEY || '';
  if (groqKey) {
    list.push({
      provider: 'groq',
      key: groqKey,
      url: 'https://api.groq.com/openai/v1/audio/transcriptions',
      model: process.env.GROQ_TRANSCRIBE_MODEL || 'whisper-large-v3-turbo'
    });
  }
  const openaiKey = config.openaiApiKey || process.env.OPENAI_API_KEY || '';
  if (openaiKey) {
    list.push({
      provider: 'openai',
      key: openaiKey,
      url: 'https://api.openai.com/v1/audio/transcriptions',
      model: process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1'
    });
  }
  return list;
}

async function callProvider(cfg, buffer, filename, mime) {
  const form = new FormData();
  form.append('model', cfg.model);
  form.append('response_format', 'json');
  form.append('file', new Blob([buffer], { type: mime || 'audio/ogg' }), filename);
  const { data } = await axios.post(cfg.url, form, {
    headers: { Authorization: `Bearer ${cfg.key}` },
    timeout: TRANSCRIBE_TIMEOUT_MS,
    maxBodyLength: Infinity,
    maxContentLength: Infinity
  });
  const text = typeof data === 'string' ? data : (data && data.text);
  const clean = String(text || '').trim();
  if (!clean) throw new Error('Empty transcription from ' + cfg.provider);
  return clean;
}

function describe(error) {
  const status = error && error.response && error.response.status;
  const body = error && error.response && error.response.data;
  let detail = '';
  if (body) {
    if (typeof body === 'string') detail = body.slice(0, 200);
    else if (body.error && body.error.message) detail = body.error.message;
    else if (body.message) detail = body.message;
  }
  return [status ? 'HTTP ' + status : '', detail || (error && error.message) || 'unknown'].filter(Boolean).join(' | ');
}

// Returns { text, provider, model }. Throws only when every configured provider fails.
async function transcribeAudio(buffer, filename, mime) {
  const chain = providers();
  if (!chain.length) throw new Error('No transcription key configured (GROQ_API_KEY or OPENAI_API_KEY)');
  if (typeof FormData === 'undefined' || typeof Blob === 'undefined') {
    throw new Error('Runtime has no FormData/Blob (Node 18+ required)');
  }
  const failures = [];
  for (const cfg of chain) {
    try {
      const text = await callProvider(cfg, buffer, filename, mime);
      return { text, provider: cfg.provider, model: cfg.model };
    } catch (error) {
      const reason = describe(error);
      failures.push(cfg.provider + ': ' + reason);
      console.log(`⚠️ TRANSCRIBE PROVIDER FAILED | ${cfg.provider} | ${cfg.model} | ${reason}`);
    }
  }
  throw new Error(failures.join(' ; '));
}

function providerSummary() {
  const chain = providers();
  if (!chain.length) return 'none configured';
  return chain.map(p => `${p.provider}:${p.model}`).join(' -> ');
}

module.exports = { transcribeAudio, providerSummary };
