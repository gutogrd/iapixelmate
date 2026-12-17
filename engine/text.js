import { readFileSync } from 'node:fs';
import * as fontkit from 'fontkit';

// Texto vira caminhos SVG a partir da Inter (variável, já no projeto): mede, quebra linhas e desenha
// sem depender de fontes do sistema nem de fontconfig. Sem emoji (a Inter não tem esses glifos).
let base;
const variations = new Map();

function font(weight) {
  base ??= fontkit.create(readFileSync(new URL('../public/fonts/inter.woff2', import.meta.url)));
  const key = Math.min(900, Math.max(100, Math.round(weight)));
  if (!variations.has(key)) variations.set(key, base.getVariation({ wght: key, opsz: 14 }));
  return variations.get(key);
}

function measure(f, text, size) {
  if (!text) return 0;
  return (f.layout(text).advanceWidth * size) / f.unitsPerEm;
}

/** Quebra o texto em linhas que cabem em maxWidth (px). Palavras maiores que a caixa são partidas. */
export function wrap(f, text, size, maxWidth) {
  const lines = [];
  for (const paragraph of text.split(/\r?\n/)) {
    if (!paragraph.trim()) { lines.push(''); continue; }
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? line + ' ' + word : word;
      if (measure(f, candidate, size) <= maxWidth) { line = candidate; continue; }
      if (line) { lines.push(line); line = ''; }
      if (measure(f, word, size) <= maxWidth) { line = word; continue; }
      let piece = '';
      for (const char of word) {
        if (piece && measure(f, piece + char, size) > maxWidth) { lines.push(piece); piece = ''; }
        piece += char;
      }
      line = piece;
    }
    lines.push(line);
  }
  return lines;
}

const escape = (value) => String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const hex = (value) => {
  const rgb = value.slice(0, 7);
  const alpha = value.length === 9 ? parseInt(value.slice(7, 9), 16) / 255 : 1;
  return { rgb, alpha };
};
export { escape, hex };

/**
 * Desenha o bloco de texto de uma camada. Devolve { svg, width, height, left, top } em px do canvas
 * (left/top podem ser negativos: o renderizador recorta ao canvas).
 */
export function textBlock(layer, canvas) {
  const size = (layer.fontSize / 100) * canvas.height;
  const f = font(layer.weight);
  const boxWidth = (layer.width / 100) * canvas.width;
  const lines = wrap(f, layer.text, size, boxWidth);
  const lineAdvance = size * layer.lineHeight;
  const scale = size / f.unitsPerEm;
  const ascent = f.ascent * scale;
  const descent = -f.descent * scale;
  const textHeight = lines.length * lineAdvance;
  const pad = layer.background ? (layer.background.padding / 100) * size : 0;
  const width = Math.ceil(boxWidth + pad * 2);
  const height = Math.ceil(textHeight + pad * 2);
  const { rgb, alpha } = hex(layer.color);
  const paths = [];
  lines.forEach((line, index) => {
    if (!line) return;
    const run = f.layout(line);
    const lineWidth = (run.advanceWidth * size) / f.unitsPerEm;
    const startX = pad + (layer.align === 'center' ? (boxWidth - lineWidth) / 2 : layer.align === 'right' ? boxWidth - lineWidth : 0);
    const baseline = pad + index * lineAdvance + (lineAdvance - (ascent + descent)) / 2 + ascent;
    let x = startX;
    run.glyphs.forEach((glyph, i) => {
      const position = run.positions[i];
      const d = glyph.path.toSVG();
      if (d) {
        const gx = x + (position.xOffset * scale);
        const gy = baseline - position.yOffset * scale;
        paths.push(`<path transform="translate(${gx.toFixed(2)} ${gy.toFixed(2)}) scale(${scale.toFixed(5)} ${(-scale).toFixed(5)})" d="${d}"/>`);
      }
      x += position.xAdvance * scale;
    });
  });
  let background = '';
  if (layer.background) {
    const bg = hex(layer.background.color);
    const radius = (layer.background.radius / 100) * size;
    background = `<rect x="0" y="0" width="${width}" height="${height}" rx="${radius.toFixed(2)}" fill="${bg.rgb}" fill-opacity="${bg.alpha}"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${background}`
    + `<g fill="${rgb}" fill-opacity="${alpha}">${paths.join('')}</g></svg>`;
  return {
    svg, width, height, lines: lines.length,
    left: Math.round((layer.x / 100) * canvas.width - pad), top: Math.round((layer.y / 100) * canvas.height - pad),
  };
}
