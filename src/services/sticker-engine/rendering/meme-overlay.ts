import sharp from 'sharp';

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function wrapOverlayText(value: string, maxChars: number, maxLines: number): string[] {
  const words = value.replace(/\s+/g, ' ').trim().slice(0, 180).split(' ').filter(Boolean);
  const lines: string[] = [];

  for (const word of words) {
    if (!lines.length) {
      lines.push(word);
      continue;
    }

    const current = lines[lines.length - 1] || '';
    const next = current ? `${current} ${word}` : word;

    if (next.length <= maxChars) {
      lines[lines.length - 1] = next;
    } else {
      lines.push(word);
    }
  }

  return lines.slice(0, maxLines);
}

export function buildMemeOverlaySvg(top: string, bottom: string): Buffer {
  const topLines = top.trim() ? wrapOverlayText(top, 20, 3) : [];
  const bottomLines = bottom.trim() ? wrapOverlayText(bottom, 20, 3) : [];
  const topText = topLines
    .map((line, index) => `<tspan x="256" y="${42 + index * 54}">${escapeXml(line.toUpperCase())}</tspan>`)
    .join('');
  const bottomStart = 470 - Math.max(0, bottomLines.length - 1) * 54;
  const bottomText = bottomLines
    .map((line, index) => `<tspan x="256" y="${bottomStart + index * 54}">${escapeXml(line.toUpperCase())}</tspan>`)
    .join('');

  return Buffer.from(`
    <svg width="512" height="512" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: Impact, "Arial Black", sans-serif; font-size: 48px; font-weight: 900; fill: white; stroke: black; stroke-width: 8px; paint-order: stroke; text-anchor: middle; dominant-baseline: middle; }
      </style>
      ${topLines.length ? `<text>${topText}</text>` : ''}
      ${bottomLines.length ? `<text>${bottomText}</text>` : ''}
    </svg>
  `);
}

export function buildStickerTextOverlaySvg(position: 'top' | 'bottom', value: string): Buffer {
  const lines = wrapOverlayText(value, 18, 3);
  const fontSize = lines.length > 2 ? 38 : lines.length > 1 ? 44 : 52;
  const startY = position === 'top' ? 52 : 462 - Math.max(0, lines.length - 1) * fontSize * 1.12;
  const text = lines
    .map((line, index) => `<tspan x="256" y="${startY + index * fontSize * 1.12}">${escapeXml(line.toUpperCase())}</tspan>`)
    .join('');

  return Buffer.from(`
    <svg width="512" height="512" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: Impact, "Arial Black", sans-serif; font-size: ${fontSize}px; font-weight: 900; fill: white; stroke: black; stroke-width: 7px; paint-order: stroke; text-anchor: middle; dominant-baseline: middle; }
      </style>
      <text>${text}</text>
    </svg>
  `);
}

export async function renderMemeOverlayPng(top: string, bottom: string): Promise<Buffer> {
  return sharp(buildMemeOverlaySvg(top, bottom)).png().toBuffer();
}
