import sharp from 'sharp';
import { canvasSize, imageSources, limits, sourceKey, validateDocument } from './schema.js';
import { escape, hex, textBlock } from './text.js';

// Memória sob controle: sem cache do libvips, uma tarefa por vez, decodificação sequencial.
sharp.cache(false);
sharp.concurrency(1);

export class RenderError extends Error {
  constructor(message, code = 'RENDER') {
    super(message);
    this.code = code;
  }
}

const rgba = (value) => {
  const { rgb, alpha } = hex(value);
  return { r: parseInt(rgb.slice(1, 3), 16), g: parseInt(rgb.slice(3, 5), 16), b: parseInt(rgb.slice(5, 7), 16), alpha };
};

function shapeSvg(layer, canvas) {
  const sw = ((layer.strokeWidth ?? 0) / 100) * canvas.height;
  const stroke = layer.stroke ? hex(layer.stroke) : null;
  const fill = layer.fill ? hex(layer.fill) : null;
  const paint = `fill="${fill ? fill.rgb : 'none'}" fill-opacity="${fill ? fill.alpha : 0}" stroke="${stroke && sw ? stroke.rgb : 'none'}" `
    + `stroke-opacity="${stroke ? stroke.alpha : 0}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"`;
  if (layer.shape === 'line' || layer.shape === 'arrow') {
    const pts = [layer.x1, layer.y1, layer.x2, layer.y2].map((v, i) => (v / 100) * (i % 2 ? canvas.height : canvas.width));
    const [x1, y1, x2, y2] = pts;
    const head = Math.max(sw * 3.5, canvas.height * 0.02);
    const margin = Math.ceil(head + sw + 2);
    const left = Math.floor(Math.min(x1, x2)) - margin;
    const top = Math.floor(Math.min(y1, y2)) - margin;
    const width = Math.ceil(Math.abs(x2 - x1)) + margin * 2;
    const height = Math.ceil(Math.abs(y2 - y1)) + margin * 2;
    const [ax, ay, bx, by] = [x1 - left, y1 - top, x2 - left, y2 - top];
    let extra = '';
    if (layer.shape === 'arrow') {
      const angle = Math.atan2(by - ay, bx - ax);
      const p1 = [bx - head * Math.cos(angle - Math.PI / 7), by - head * Math.sin(angle - Math.PI / 7)];
      const p2 = [bx - head * Math.cos(angle + Math.PI / 7), by - head * Math.sin(angle + Math.PI / 7)];
      extra = `<polyline points="${p1[0]},${p1[1]} ${bx},${by} ${p2[0]},${p2[1]}" fill="none" stroke="${stroke.rgb}" stroke-opacity="${stroke.alpha}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    return { left, top, width, height, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" ${paint}/>${extra}</svg>` };
  }
  const x = (layer.x / 100) * canvas.width;
  const y = (layer.y / 100) * canvas.height;
  const w = (layer.width / 100) * canvas.width;
  const h = (layer.height / 100) * canvas.height;
  const margin = Math.ceil(sw / 2) + 1;
  const width = Math.ceil(w) + margin * 2;
  const height = Math.ceil(h) + margin * 2;
  const body = layer.shape === 'circle'
    ? `<ellipse cx="${margin + w / 2}" cy="${margin + h / 2}" rx="${w / 2}" ry="${h / 2}" ${paint}/>`
    : `<rect x="${margin}" y="${margin}" width="${w}" height="${h}" rx="${(layer.radius / 100) * Math.min(w, h)}" ${paint}/>`;
  return { left: Math.round(x) - margin, top: Math.round(y) - margin, width, height, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>` };
}

/** Recorta o overlay ao canvas (posições negativas/fora) e devolve o item pronto para o composite. */
async function placed(input, info, left, top, canvas, opacity) {
  const x0 = Math.max(0, left);
  const y0 = Math.max(0, top);
  const x1 = Math.min(canvas.width, left + info.width);
  const y1 = Math.min(canvas.height, top + info.height);
  if (x1 <= x0 || y1 <= y0) return null;
  let data = input;
  let width = info.width;
  let height = info.height;
  if (x0 !== left || y0 !== top || x1 !== left + info.width || y1 !== top + info.height) {
    const out = await sharp(input, { raw: { width: info.width, height: info.height, channels: 4 } })
      .extract({ left: x0 - left, top: y0 - top, width: x1 - x0, height: y1 - y0 }).raw().toBuffer({ resolveWithObject: true });
    data = out.data;
    width = out.info.width;
    height = out.info.height;
  }
  if (opacity < 1) {
    data = Buffer.from(data);
    for (let i = 3; i < data.length; i += 4) data[i] = Math.round(data[i] * opacity);
  }
  return { input: data, raw: { width, height, channels: 4 }, left: x0, top: y0 };
}

async function svgOverlay(svg, left, top, canvas, opacity) {
  const out = await sharp(Buffer.from(svg), { density: 72 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return placed(out.data, out.info, left, top, canvas, opacity);
}

const inputPixelLimit = 50_000_000;

async function loadSized(bytes, args) {
  try {
    return await loadSizedUnsafe(bytes, args);
  } catch (error) {
    if (/pixel limit/i.test(error.message)) throw new RenderError('Uma das imagens passa de ' + inputPixelLimit / 1e6 + ' megapixels; reduza antes de usar.', 'TOOBIG');
    if (/unsupported image format|corrupt|Input buffer/i.test(error.message)) throw new RenderError('Uma das imagens não pôde ser lida (arquivo inválido ou formato não suportado).', 'RENDER');
    throw error;
  }
}

async function loadSizedUnsafe(bytes, { crop, fit, width, height, background }) {
  let image = sharp(bytes, { limitInputPixels: inputPixelLimit, sequentialRead: true, failOn: 'error' }).rotate();
  if (crop) {
    const meta = await sharp(bytes, { limitInputPixels: inputPixelLimit }).metadata();
    const swap = meta.orientation >= 5;
    const w = swap ? meta.height : meta.width;
    const h = swap ? meta.width : meta.height;
    const left = Math.min(w - 1, Math.round((crop.x / 100) * w));
    const top = Math.min(h - 1, Math.round((crop.y / 100) * h));
    image = image.extract({
      left, top, width: Math.max(1, Math.min(w - left, Math.round((crop.width / 100) * w))), height: Math.max(1, Math.min(h - top, Math.round((crop.height / 100) * h))),
    });
  }
  return image.resize(width, height, { fit, position: 'centre', background, withoutEnlargement: false })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

const thumbBudget = 150 * 1024;

async function thumbnail(raw, width, height) {
  const source = () => sharp(raw, { raw: { width, height, channels: 4 } }).resize(512, 512, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' });
  let quality = 78;
  let out = await source().webp({ quality }).toBuffer();
  while (out.length > thumbBudget && quality > 20) {
    quality -= 12;
    out = await source().webp({ quality }).toBuffer();
  }
  return out;
}

/**
 * Renderiza o documento. `loadImage(source)` devolve os bytes (Buffer) da imagem referenciada.
 * Resultado: { buffer, format, width, height, thumb, ms }.
 */
// Os buffers de imagem são memória "externa" que o coletor só devolve quando quer; com `node --expose-gc` (como no container)
// devolvemos já, entre as etapas, para o pico ficar perto de 2 imagens inteiras em vez de 3 ou 4.
const collect = () => { if (typeof global.gc === 'function') global.gc(); };

export async function renderComposition(documentInput, { loadImage, format = 'png', timeoutMs = 30_000, onStage } = {}) {
  const started = Date.now();
  const doc = validateDocument(documentInput);
  const canvas = canvasSize(doc.canvas);
  const deadline = () => {
    if (Date.now() - started > timeoutMs) throw new RenderError('A renderização passou do tempo máximo (' + timeoutMs / 1000 + ' s).', 'TIMEOUT');
  };
  const background = rgba(doc.canvas.background);
  const images = new Map();
  const fetchImage = async (source) => {
    const key = sourceKey(source);
    if (!images.has(key)) images.set(key, await loadImage(source));
    return images.get(key);
  };

  // 1) base já no tamanho do canvas
  let raw;
  if (doc.base.type === 'solid') {
    const color = rgba(doc.base.color);
    raw = await sharp({ create: { width: canvas.width, height: canvas.height, channels: 4, background: color } }).raw().toBuffer();
  } else {
    const bytes = await fetchImage(doc.base.source);
    const out = await loadSized(bytes, { crop: doc.base.crop, fit: doc.base.fit, width: canvas.width, height: canvas.height, background });
    raw = out.data;
  }
  images.clear();
  collect();
  deadline();
  onStage?.('base');

  // 2) camadas: junta os overlays em lotes (limita a memória); o último lote segue direto para a saída quando não há ajustes
  const rawOptions = { raw: { width: canvas.width, height: canvas.height, channels: 4 } };
  let batch = [];
  let batchBytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const next = await sharp(raw, rawOptions).composite(batch).raw().toBuffer();
    raw = next;
    collect();
    batch = [];
    batchBytes = 0;
    deadline();
  };
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    let item = null;
    if (layer.type === 'text') {
      const block = textBlock(layer, canvas);
      item = await svgOverlay(block.svg, block.left, block.top, canvas, layer.opacity);
    } else if (layer.type === 'shape') {
      const shape = shapeSvg(layer, canvas);
      item = await svgOverlay(shape.svg, shape.left, shape.top, canvas, layer.opacity);
    } else {
      const bytes = await fetchImage(layer.source);
      const w = Math.max(1, Math.round((layer.width / 100) * canvas.width));
      const h = Math.max(1, Math.round((layer.height / 100) * canvas.height));
      const out = await loadSized(bytes, { crop: layer.crop, fit: layer.fit, width: w, height: h, background: { r: 0, g: 0, b: 0, alpha: 0 } });
      item = await placed(out.data, out.info, Math.round((layer.x / 100) * canvas.width), Math.round((layer.y / 100) * canvas.height), canvas, layer.opacity);
      images.clear();
    }
    if (!item) continue;
    batch.push(item);
    batchBytes += item.input.length;
    if (batchBytes > 32 * 1024 * 1024 || batch.length >= 8) await flush();
  }
  onStage?.('camadas');

  // 3) ajustes globais (sobre a imagem já composta)
  const { brightness, contrast, saturation } = doc.adjust;
  if (brightness !== 1 || contrast !== 1 || saturation !== 1) {
    await flush();
    let adjusted = sharp(raw, rawOptions);
    if (brightness !== 1 || saturation !== 1) adjusted = adjusted.modulate({ brightness, saturation });
    if (contrast !== 1) adjusted = adjusted.linear(contrast, 128 * (1 - contrast));
    raw = await adjusted.raw().toBuffer();
    collect();
    deadline();
  }

  // 4) saída (com o último lote de camadas, se houver) + miniatura feita a partir do arquivo final, lido em fluxo
  let pipeline = sharp(raw, rawOptions);
  if (batch.length) pipeline = pipeline.composite(batch);
  let mime;
  if (format === 'jpeg') { pipeline = pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: 92, mozjpeg: false }); mime = 'image/jpeg'; }
  else if (format === 'webp') { pipeline = pipeline.webp({ quality: 92 }); mime = 'image/webp'; }
  else { pipeline = pipeline.png({ compressionLevel: 6 }); mime = 'image/png'; }
  const buffer = await pipeline.timeout({ seconds: Math.max(1, Math.ceil((timeoutMs - (Date.now() - started)) / 1000)) }).toBuffer();
  raw = null;
  batch = [];
  collect();
  const thumb = await makeThumbnail(buffer);
  return { buffer, mime, width: canvas.width, height: canvas.height, thumb, ms: Date.now() - started, document: doc };
}

/** Miniatura WebP leve (≤512 px, ~150 KB) de bytes de imagem; usa decodificação com encolhimento. */
export async function makeThumbnail(bytesOrStream) {
  const pipe = bytesOrStream.pipe ? bytesOrStream.pipe(sharp({ limitInputPixels: 400_000_000, sequentialRead: true })) : sharp(bytesOrStream, { limitInputPixels: 400_000_000, sequentialRead: true });
  const { data, info } = await pipe.rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return thumbnail(data, info.width, info.height);
}

/** Dimensões e tipo reais da imagem (lê só o cabeçalho). */
export async function imageInfo(bytes) {
  const meta = await sharp(bytes, { limitInputPixels: 400_000_000 }).metadata();
  const swap = meta.orientation >= 5;
  return { width: swap ? meta.height : meta.width, height: swap ? meta.width : meta.height, format: meta.format };
}

/** Cria um renderizador com fila: no máximo `concurrency` renderizações ao mesmo tempo e `maxQueue` esperando. */
export function createRenderer({ concurrency = 1, maxQueue = 3 } = {}) {
  let running = 0;
  const waiting = [];
  const release = () => {
    running--;
    waiting.shift()?.();
  };
  return async function run(task) {
    if (running >= concurrency) {
      if (waiting.length >= maxQueue) throw new RenderError('O servidor está ocupado renderizando. Tente de novo em instantes.', 'BUSY');
      await new Promise((resolve) => waiting.push(resolve));
    }
    running++;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

export { imageSources, limits };
