import config from '../config';
import aiService from './ai-service';

const AI_API_BASE_URL = (config.AI_API_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
const AI_API_KEY = config.AI_API_KEY || config.OPENROUTER_API_KEY;
const AI_TTS_API_BASE_URL = (config.AI_TTS_API_BASE_URL || AI_API_BASE_URL).replace(/\/$/, '');
const AI_TTS_API_KEY = config.AI_TTS_API_KEY || AI_API_KEY;
const IS_TTS_POLLINATIONS = AI_TTS_API_BASE_URL.includes('pollinations.ai');
const IS_TTS_PUTER = AI_TTS_API_BASE_URL.toLowerCase() === 'puter';
const AI_TTS_MODEL = config.AI_TTS_MODEL || (IS_TTS_POLLINATIONS ? 'openai-audio' : config.OPENROUTER_TTS_MODEL);
const AI_TTS_VOICE = config.AI_TTS_VOICE || (IS_TTS_POLLINATIONS ? 'nova' : config.OPENROUTER_TTS_VOICE);

export const TTS_MAX_TEXT_LENGTH = IS_TTS_PUTER ? 2990 : 4000;

function headers(): Record<string, string> {
  const result: Record<string, string> = { 'Content-Type': 'application/json' };
  if (AI_TTS_API_KEY) result.Authorization = `Bearer ${AI_TTS_API_KEY}`;
  if (AI_TTS_API_BASE_URL.includes('openrouter.ai')) {
    result['HTTP-Referer'] = config.DASHBOARD_URL;
    result['X-Title'] = 'WhatsApp Hybrid Bot';
  }
  return result;
}

export function formatTtsErrorMessage(err: unknown): string {
  const code = err instanceof Error ? err.message : '';
  if (code === 'missing-puter-token') return 'Set PUTER_AUTH_TOKEN to enable TTS with Puter.';
  if (code === 'missing-key') return 'Set AI_TTS_API_KEY or AI_API_KEY first to use TTS.';
  if (code === 'missing-model') return 'Set AI_TTS_MODEL first to use TTS.';
  return 'Failed to generate speech.';
}

export async function generateSpeech(text: string): Promise<{ buffer: Buffer; mimetype: string; extension: string }> {
  const input = text.trim().slice(0, TTS_MAX_TEXT_LENGTH);
  if (!input) {
    throw new Error('empty-text');
  }

  if (IS_TTS_PUTER) {
    if (!config.PUTER_AUTH_TOKEN?.trim()) throw new Error('missing-puter-token');
    const audio = await aiService.textToSpeech(input, {
      model: config.PUTER_TTS_MODEL || config.AI_TTS_MODEL,
      voice: config.PUTER_TTS_VOICE || config.AI_TTS_VOICE,
      timeoutMs: config.PUTER_TIMEOUT_MS,
    });
    const ext = audio.mimeType.includes('ogg') ? 'ogg' : audio.mimeType.includes('wav') ? 'wav' : 'mp3';
    return { buffer: audio.buffer, mimetype: audio.mimeType, extension: ext };
  }

  if (!AI_TTS_MODEL) throw new Error('missing-model');
  if (!AI_TTS_API_KEY && !IS_TTS_POLLINATIONS) throw new Error('missing-key');

  if (IS_TTS_POLLINATIONS) {
    const params = new URLSearchParams({ model: AI_TTS_MODEL, voice: AI_TTS_VOICE });
    const response = await fetch(`https://gen.pollinations.ai/audio/${encodeURIComponent(input)}?${params}`, {
      headers: headers(),
    });
    if (!response.ok) throw new Error('provider-failed');
    const mimetype = response.headers.get('content-type')?.split(';')[0] || 'audio/mpeg';
    const ext = mimetype.includes('ogg') ? 'ogg' : mimetype.includes('wav') ? 'wav' : 'mp3';
    return { buffer: Buffer.from(await response.arrayBuffer()), mimetype, extension: ext };
  }

  const response = await fetch(`${AI_TTS_API_BASE_URL}/audio/speech`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      model: AI_TTS_MODEL,
      input,
      voice: AI_TTS_VOICE,
      response_format: 'mp3',
    }),
  });
  if (!response.ok) throw new Error('provider-failed');
  return { buffer: Buffer.from(await response.arrayBuffer()), mimetype: 'audio/mpeg', extension: 'mp3' };
}
