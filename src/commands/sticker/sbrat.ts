import sharp from 'sharp';
import { Command, CommandCategory } from '../../types';

const CANVAS_SIZE = 512;
const PADDING = 44;
const MAX_CONTENT_WIDTH = CANVAS_SIZE - PADDING * 2;
const MAX_CONTENT_HEIGHT = CANVAS_SIZE - PADDING * 2;

const THEMES = {
  green: { bg: '#8ACF00', text: '#000000', blur: 1.6 },
  white: { bg: '#FFFFFF', text: '#000000', blur: 1.6 },
  black: { bg: '#000000', text: '#FFFFFF', blur: 1.6 },
  blue: { bg: '#0000FF', text: '#DE0100', blur: 0 },
} as const;

type BratTheme = keyof typeof THEMES;

type Token =
  | { type: 'text'; value: string; width?: number }
  | { type: 'space'; value: string; width?: number }
  | { type: 'emoji'; value: string; width?: number };

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const emojiBase64Cache = new Map<string, string>();
const textMeasureCache = new Map<string, number>();

const FONT_FAMILY = "Arial, 'Helvetica Neue', Helvetica, sans-serif";

function isEmojiChar(char: string): boolean {
  return /\p{Extended_Pictographic}/u.test(char);
}

function emojiToCodePoints(emoji: string): string {
  return [...emoji].map((c) => c.codePointAt(0)!.toString(16).toLowerCase()).join('-');
}

async function getEmojiBase64(emoji: string): Promise<string | null> {
  const codePoints = emojiToCodePoints(emoji);
  if (emojiBase64Cache.has(codePoints)) {
    return emojiBase64Cache.get(codePoints) || null;
  }

  const url = `https://cdn.jsdelivr.net/gh/jdecked/twemoji@main/assets/72x72/${codePoints}.png`;
  try {
    let res = await fetch(url);
    if (!res.ok) {
      // Retry without 0xfe0f variation selector if needed
      const simplified = [...emoji]
        .map((c) => c.codePointAt(0)!.toString(16).toLowerCase())
        .filter((c) => c !== 'fe0f')
        .join('-');
      if (simplified !== codePoints) {
        res = await fetch(`https://cdn.jsdelivr.net/gh/jdecked/twemoji@main/assets/72x72/${simplified}.png`);
      }
    }
    if (res && res.ok) {
      const arrayBuffer = await res.arrayBuffer();
      const b64 = `data:image/png;base64,${Buffer.from(arrayBuffer).toString('base64')}`;
      emojiBase64Cache.set(codePoints, b64);
      return b64;
    }
    return null;
  } catch {
    return null;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function measureText(text: string, fontSize: number): Promise<number> {
  if (!text) return 0;
  const key = `${fontSize}:${text}`;
  if (textMeasureCache.has(key)) return textMeasureCache.get(key)!;

  const svg = `<svg width="2000" height="400" xmlns="http://www.w3.org/2000/svg"><text x="0" y="${fontSize}" font-family="${FONT_FAMILY}" font-size="${fontSize}" font-weight="500">${escapeXml(text)}</text></svg>`;
  try {
    const res = await sharp(Buffer.from(svg)).trim().toBuffer({ resolveWithObject: true });
    const w = (res.info.width || 0) + (res.info.trimOffsetLeft ? Math.abs(res.info.trimOffsetLeft) : 0);
    textMeasureCache.set(key, w);
    return w;
  } catch {
    const fallback = text.length * fontSize * 0.55;
    textMeasureCache.set(key, fallback);
    return fallback;
  }
}

function tokenizeLine(lineStr: string): Token[] {
  const graphemes = [...segmenter.segment(lineStr)].map((s) => s.segment);
  const tokens: Token[] = [];
  let currentText = '';

  for (const g of graphemes) {
    if (isEmojiChar(g)) {
      if (currentText) {
        tokens.push({ type: 'text', value: currentText });
        currentText = '';
      }
      tokens.push({ type: 'emoji', value: g });
    } else if (/\s/.test(g)) {
      if (currentText) {
        tokens.push({ type: 'text', value: currentText });
        currentText = '';
      }
      tokens.push({ type: 'space', value: ' ' });
    } else {
      currentText += g;
    }
  }

  if (currentText) {
    tokens.push({ type: 'text', value: currentText });
  }

  return tokens;
}

async function getTokenWidth(token: Token, fontSize: number): Promise<number> {
  if (token.type === 'emoji') {
    return fontSize * 1.1;
  }
  if (token.type === 'space') {
    return fontSize * 0.28;
  }
  return await measureText(token.value, fontSize);
}

async function wrapLineTokens(tokens: Token[], fontSize: number): Promise<Token[][]> {
  const lines: Token[][] = [];
  let currentLine: Token[] = [];
  let currentWidth = 0;

  for (const token of tokens) {
    const w = await getTokenWidth(token, fontSize);
    if (token.type === 'space' && currentLine.length === 0) continue;

    if (currentWidth + w <= MAX_CONTENT_WIDTH || currentLine.length === 0) {
      currentLine.push({ ...token, width: w });
      currentWidth += w;
    } else {
      while (currentLine.length && currentLine[currentLine.length - 1].type === 'space') {
        currentLine.pop();
      }
      if (currentLine.length) lines.push(currentLine);
      if (token.type === 'space') {
        currentLine = [];
        currentWidth = 0;
      } else {
        currentLine = [{ ...token, width: w }];
        currentWidth = w;
      }
    }
  }

  while (currentLine.length && currentLine[currentLine.length - 1].type === 'space') {
    currentLine.pop();
  }
  if (currentLine.length) lines.push(currentLine);

  return lines;
}

async function calculateLayout(rawText: string): Promise<{ optimalSize: number; lines: Token[][] }> {
  const paragraphs = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const paragraphTokens = paragraphs.map(tokenizeLine);

  // Pre-fetch all emojis concurrently
  const allEmojis: string[] = [];
  for (const p of paragraphTokens) {
    for (const t of p) {
      if (t.type === 'emoji') allEmojis.push(t.value);
    }
  }
  await Promise.all(allEmojis.map(getEmojiBase64));

  let low = 16;
  let high = 140;
  let optimalSize = 16;
  let optimalLines: Token[][] = [];

  while (low <= high) {
    const testSize = Math.floor((low + high) / 2);
    const allLinesForTest: Token[][] = [];

    for (const tokens of paragraphTokens) {
      const wrapped = await wrapLineTokens(tokens, testSize);
      allLinesForTest.push(...wrapped);
    }

    const lineHeight = testSize * 1.15;
    const totalHeight = allLinesForTest.length * lineHeight;
    const maxLineWidth = Math.max(
      ...allLinesForTest.map((line) => line.reduce((acc, tok) => acc + (tok.width || 0), 0)),
      0
    );

    if (totalHeight <= MAX_CONTENT_HEIGHT && maxLineWidth <= MAX_CONTENT_WIDTH && allLinesForTest.length <= 10) {
      optimalSize = testSize;
      optimalLines = allLinesForTest;
      low = testSize + 1;
    } else {
      high = testSize - 1;
    }
  }

  if (optimalLines.length === 0) {
    for (const tokens of paragraphTokens) {
      const wrapped = await wrapLineTokens(tokens, optimalSize);
      optimalLines.push(...wrapped);
    }
  }

  return { optimalSize, lines: optimalLines };
}

async function createTextSvg(text: string, themeName: BratTheme): Promise<{ svg: Buffer; blur: number }> {
  const theme = THEMES[themeName] || THEMES.green;
  const { optimalSize, lines } = await calculateLayout(text.trim());

  const lineHeight = optimalSize * 1.15;
  const totalTextHeight = lines.length * lineHeight;
  const startY = (CANVAS_SIZE - totalTextHeight) / 2;

  const svgElements: string[] = [];

  lines.forEach((line, lineIdx) => {
    // Add extra spacing between adjacent text and emoji if no space token exists
    const adjustedTokens: Token[] = [];
    for (let i = 0; i < line.length; i++) {
      const tok = line[i];
      adjustedTokens.push(tok);
      const nextTok = line[i + 1];
      if (
        (tok.type === 'text' && nextTok && nextTok.type === 'emoji') ||
        (tok.type === 'emoji' && nextTok && nextTok.type === 'text')
      ) {
        adjustedTokens.push({ type: 'space', value: ' ', width: optimalSize * 0.15 });
      }
    }

    const lineWidth = adjustedTokens.reduce((acc, tok) => acc + (tok.width || 0), 0);
    let currentX = (CANVAS_SIZE - lineWidth) / 2;
    const lineY = startY + lineIdx * lineHeight;

    for (const token of adjustedTokens) {
      const tokenW = token.width || 0;
      if (token.type === 'emoji') {
        const b64 = emojiBase64Cache.get(emojiToCodePoints(token.value));
        const emojiSize = optimalSize * 0.95;
        const emojiY = lineY + (lineHeight - emojiSize) / 2;
        if (b64) {
          svgElements.push(
            `<image href="${b64}" x="${currentX.toFixed(1)}" y="${emojiY.toFixed(1)}" width="${emojiSize.toFixed(1)}" height="${emojiSize.toFixed(1)}" />`
          );
        } else {
          svgElements.push(
            `<text x="${(currentX + tokenW / 2).toFixed(1)}" y="${(lineY + lineHeight * 0.8).toFixed(1)}" text-anchor="middle" font-family="'Segoe UI Emoji', 'Noto Color Emoji', sans-serif" font-size="${optimalSize}" fill="${theme.text}">${escapeXml(token.value)}</text>`
          );
        }
      } else if (token.type === 'text') {
        const textY = lineY + lineHeight * 0.8;
        svgElements.push(
          `<text x="${currentX.toFixed(1)}" y="${textY.toFixed(1)}" text-anchor="start" font-family="${FONT_FAMILY}" font-size="${optimalSize}" font-weight="500" fill="${theme.text}">${escapeXml(token.value)}</text>`
        );
      }
      currentX += tokenW;
    }
  });

  const svg = `
    <svg width="${CANVAS_SIZE}" height="${CANVAS_SIZE}" viewBox="0 0 ${CANVAS_SIZE} ${CANVAS_SIZE}" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="${theme.bg}"/>
      ${svgElements.join('\n')}
    </svg>
  `;

  return { svg: Buffer.from(svg), blur: theme.blur };
}

function parseArgs(raw: string): { theme: BratTheme; text: string } {
  const normalized = raw.trim();
  const match = normalized.match(/^(green|white|black|blue)\s+([\s\S]+)$/i);
  if (match) {
    const theme = match[1].toLowerCase() as BratTheme;
    return {
      theme,
      text: match[2].trim(),
    };
  }
  return {
    theme: 'green',
    text: normalized,
  };
}

async function createSbratSticker(text: string, theme: BratTheme): Promise<Buffer> {
  const { svg, blur } = await createTextSvg(text, theme);
  let sharpInstance = sharp(svg);
  if (blur > 0) {
    sharpInstance = sharpInstance.blur(blur);
  }
  return sharpInstance.webp({ quality: 92 }).toBuffer();
}

import { formatUsageError, formatFailed } from '../../core/response-formatter';
import { formatTtsErrorMessage } from '../../services/tts-service';
import { parseStickerFlags } from './options';
import { attachAudioAndSendSticker, resolveOptionalSoundSource } from './sound';

export const SbratStickerCommand: Command = {
  name: 'sbrat',
  aliases: ['brat', 'bratsticker'],
  category: CommandCategory.STICKER,
  description: 'Create an authentic brat album cover text sticker with native emojis, blur, and optional sound',
  usage: 'sbrat [green|white|black|blue] <text> [--sound] [--tts "text"] [--search "query"]',
  examples: [
    'sbrat 365 party girl 🔥 💅',
    'sbrat white deluxe version ✨',
    'sbrat black sympathy is a knife --sound',
    'sbrat blue rewind 🔁 --search "365 charli xcx"',
  ],
  inputs: 'Theme name (optional: green, white, black, blue) and sticker text/emojis',
  limits: 'Max 500 characters',
  async execute(ctx) {
    const raw = (ctx.rawArgs || ctx.args.join(' ')).trim();
    const hasFlags = /(?:^|\s)--[a-z]/i.test(raw);
    const parsed = hasFlags ? parseStickerFlags(raw) : parseStickerFlags('');
    const textInput = hasFlags ? parsed.remainingText : raw;

    const { theme, text } = parseArgs(textInput);
    if (!text) {
      await ctx.reply(
        formatUsageError({
          command: 'sbrat',
          reason: 'Text content for the brat sticker is required.',
          examples: [
            'sbrat 365 party girl 🔥 💅',
            'sbrat white deluxe edition',
            'sbrat black club classics --sound',
          ],
          hint: 'Themes supported: green (default), white, black, blue. Add --sound or --tts to attach audio.',
        })
      );
      return;
    }

    try {
      const sticker = await createSbratSticker(text, theme);
      if (parsed.withSound) {
        let sound = await resolveOptionalSoundSource(ctx, parsed);
        if (!sound) {
          sound = await resolveOptionalSoundSource(ctx, { ...parsed, ttsText: text });
        }
        if (sound) {
          await attachAudioAndSendSticker(ctx, sticker, false, sound, parsed);
          return;
        }
      }

      await ctx.socket.sendMessage(ctx.message.key.remoteJid!, {
        sticker,
        mimetype: 'image/webp',
      }, { quoted: ctx.message });
    } catch (err) {
      const ttsMsg = formatTtsErrorMessage(err);
      if (ttsMsg !== 'Failed to generate speech.') {
        await ctx.reply(ttsMsg);
        return;
      }
      await ctx.reply(
        formatFailed({
          title: 'Brat Sticker Generation',
          reason: 'Could not render brat sticker graphic.',
          tryHint: 'Try shortening the text or removing rare unsupported characters.',
        })
      );
    }
  },
};

export default SbratStickerCommand;
