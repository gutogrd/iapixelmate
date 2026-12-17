import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { applyCommands, canvasSize, DocumentError, emptyDocument, limits, validateDocument } from '../engine/schema.js';
import { createRenderer, makeThumbnail, renderComposition, RenderError } from '../engine/render.js';

const run = promisify(execFile);
const solid = (w, h, color) => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();
const pixel = async (buffer, x, y) => {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * 4;
  return [...data.subarray(i, i + 4)];
};
const near = (actual, expected, tolerance = 6) => actual.every((value, index) => Math.abs(value - expected[index]) <= tolerance);

test('motor: formatos fixos e tamanho livre', () => {
  assert.deepEqual(canvasSize({ format: '1:1', width: 1000 }), { width: 1000, height: 1000 });
  assert.deepEqual(canvasSize({ format: '4:5', width: 1080 }), { width: 1080, height: 1350 });
  assert.deepEqual(canvasSize({ format: '9:16', width: 1080 }), { width: 1080, height: 1920 });
  assert.deepEqual(canvasSize({ format: '16:9', width: 1920 }), { width: 1920, height: 1080 });
  assert.deepEqual(canvasSize({ format: '4:5', height: 1000 }), { width: 800, height: 1000 });
  const doc = validateDocument({ schema: 1, canvas: { format: 'free', width: 640, height: 300 } });
  assert.equal(doc.canvas.width, 640);
  assert.equal(doc.canvas.height, 300);
});

test('motor: fundo sólido, formato e redimensionamento', async () => {
  const out = await renderComposition({ schema: 1, canvas: { format: '4:5', width: 400 }, base: { type: 'solid', color: '#ff0000' } });
  assert.equal(out.width, 400);
  assert.equal(out.height, 500);
  const meta = await sharp(out.buffer).metadata();
  assert.equal(meta.format, 'png');
  assert.ok(near(await pixel(out.buffer, 10, 10), [255, 0, 0, 255]));
  const jpeg = await renderComposition({ schema: 1, canvas: { format: '1:1', width: 200 } }, { format: 'jpeg' });
  assert.equal(jpeg.mime, 'image/jpeg');
  assert.equal((await sharp(jpeg.buffer).metadata()).format, 'jpeg');
  assert.equal((await sharp((await renderComposition({ schema: 1 }, { format: 'webp' })).buffer).metadata()).format, 'webp');
});

test('motor: imagem base com recorte e cobertura do canvas', async () => {
  // metade esquerda azul, metade direita verde
  const left = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#0000ff' } }).png().toBuffer();
  const right = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#00ff00' } }).png().toBuffer();
  const source = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#000000' } })
    .composite([{ input: left, left: 0, top: 0 }, { input: right, left: 100, top: 0 }]).png().toBuffer();
  const loadImage = async () => source;
  const full = await renderComposition({ schema: 1, canvas: { format: 'free', width: 200, height: 100 }, base: { type: 'image', source: { kind: 'entrance' }, fit: 'fill' } }, { loadImage });
  assert.ok(near(await pixel(full.buffer, 20, 50), [0, 0, 255, 255]));
  assert.ok(near(await pixel(full.buffer, 180, 50), [0, 255, 0, 255]));
  const cropped = await renderComposition({
    schema: 1, canvas: { format: 'free', width: 100, height: 100 },
    base: { type: 'image', source: { kind: 'entrance' }, fit: 'fill', crop: { x: 50, y: 0, width: 50, height: 100 } },
  }, { loadImage });
  assert.ok(near(await pixel(cropped.buffer, 5, 50), [0, 255, 0, 255]));
  assert.ok(near(await pixel(cropped.buffer, 95, 50), [0, 255, 0, 255]));
});

test('motor: texto (com caixa de fundo, alinhamento e quebra de linha)', async () => {
  const base = { schema: 1, canvas: { format: 'free', width: 600, height: 300, background: '#ffffff' }, base: { type: 'solid', color: '#ffffff' } };
  const plain = await renderComposition(base);
  const withText = await renderComposition({ ...base, layers: [{ id: 't1', type: 'text', text: 'Olá, mundo! Acentuação: ção é ã', x: 5, y: 10, width: 90, fontSize: 12, color: '#000000', weight: 700 }] });
  assert.notDeepEqual(plain.buffer, withText.buffer);
  const stats = await sharp(withText.buffer).stats();
  assert.ok(stats.channels[0].min < 100, 'há pixels escuros do texto');
  const boxed = await renderComposition({ ...base, layers: [{ id: 't1', type: 'text', text: 'Caixa', x: 10, y: 10, width: 40, fontSize: 10, color: '#ffffff', background: { color: '#ff0000', padding: 20, radius: 10 } }] });
  assert.ok(near(await pixel(boxed.buffer, 290, 48), [255, 0, 0, 255], 12), 'caixa de fundo vermelha atrás do texto');
  assert.ok(near(await pixel(boxed.buffer, 400, 150), [255, 255, 255, 255]), 'fora da caixa continua branco');
  // quebra: texto longo estreito ocupa mais altura do que em uma linha
  const narrow = await renderComposition({ ...base, layers: [{ id: 't1', type: 'text', text: 'palavra '.repeat(20), x: 0, y: 0, width: 30, fontSize: 8, color: '#000000' }] });
  const rows = await sharp(narrow.buffer).greyscale().raw().toBuffer({ resolveWithObject: true });
  let lastDark = 0;
  for (let y = 0; y < rows.info.height; y++) for (let x = 0; x < rows.info.width; x++) if (rows.data[y * rows.info.width + x] < 128) lastDark = y;
  assert.ok(lastDark > 60, 'o texto quebrou em várias linhas');
  const wide = await renderComposition({ ...base, layers: [{ id: 'a', type: 'text', text: 'Direita', x: 0, y: 40, width: 100, fontSize: 10, color: '#000000', align: 'right' }] });
  const cols = await sharp(wide.buffer).greyscale().raw().toBuffer({ resolveWithObject: true });
  let firstDark = cols.info.width;
  for (let y = 0; y < cols.info.height; y++) for (let x = 0; x < cols.info.width; x++) if (cols.data[y * cols.info.width + x] < 128) firstDark = Math.min(firstDark, x);
  assert.ok(firstDark > 300, 'alinhado à direita');
});

test('motor: formas (retângulo, círculo, linha e seta) e opacidade', async () => {
  const doc = {
    schema: 1, canvas: { format: 'free', width: 400, height: 400, background: '#ffffff' },
    layers: [
      { id: 'r', type: 'shape', shape: 'rect', x: 0, y: 0, width: 25, height: 25, fill: '#ff0000' },
      { id: 'c', type: 'shape', shape: 'circle', x: 50, y: 0, width: 25, height: 25, fill: '#0000ff' },
      { id: 'l', type: 'shape', shape: 'line', x1: 0, y1: 50, x2: 100, y2: 50, stroke: '#00aa00', strokeWidth: 2 },
      { id: 'a', type: 'shape', shape: 'arrow', x1: 10, y1: 90, x2: 90, y2: 90, stroke: '#000000', strokeWidth: 1.5 },
      { id: 'o', type: 'shape', shape: 'rect', x: 0, y: 60, width: 25, height: 20, fill: '#000000', opacity: 0.5 },
    ],
  };
  const out = await renderComposition(doc);
  assert.ok(near(await pixel(out.buffer, 40, 40), [255, 0, 0, 255]));
  assert.ok(near(await pixel(out.buffer, 250, 50), [0, 0, 255, 255]));
  assert.ok(near(await pixel(out.buffer, 200, 200), [0, 170, 0, 255], 20));
  assert.ok(near(await pixel(out.buffer, 40, 280), [128, 128, 128, 255], 12), 'opacidade 50%');
  assert.ok((await pixel(out.buffer, 200, 360))[0] < 80, 'seta desenhada');
});

test('motor: imagem sobreposta (logo) com posição, escala e opacidade; anexos e versões como origem', async () => {
  const logo = await solid(50, 50, '#ff00ff');
  const loaded = [];
  const out = await renderComposition({
    schema: 1, canvas: { format: 'free', width: 200, height: 200, background: '#ffffff' },
    layers: [{ id: 'logo', type: 'image', source: { kind: 'asset', id: '11111111-1111-4111-8111-111111111111' }, x: 50, y: 50, width: 25, height: 25, fit: 'fill', opacity: 0.5 }],
  }, { loadImage: async (source) => { loaded.push(source); return logo; } });
  assert.equal(loaded.length, 1);
  assert.ok(near(await pixel(out.buffer, 110, 110), [255, 128, 255, 255], 12));
  assert.ok(near(await pixel(out.buffer, 20, 20), [255, 255, 255, 255]));
});

test('motor: ajustes globais de brilho, contraste e saturação', async () => {
  const gray = { schema: 1, canvas: { format: 'free', width: 50, height: 50 }, base: { type: 'solid', color: '#808080' } };
  const bright = await renderComposition({ ...gray, adjust: { brightness: 1.5 } });
  assert.ok((await pixel(bright.buffer, 5, 5))[0] > 150);
  const desat = await renderComposition({ schema: 1, canvas: { format: 'free', width: 50, height: 50 }, base: { type: 'solid', color: '#ff0000' }, adjust: { saturation: 0 } });
  const [r, g, b] = await pixel(desat.buffer, 5, 5);
  assert.ok(Math.abs(r - g) < 10 && Math.abs(g - b) < 10);
  const contrast = await renderComposition({ ...gray, base: { type: 'solid', color: '#c0c0c0' }, adjust: { contrast: 2 } });
  assert.ok((await pixel(contrast.buffer, 5, 5))[0] > 220);
});

test('motor: miniatura WebP leve (até 512 px e 150 KB), também de imagem grande e ruidosa', async () => {
  const noise = Buffer.alloc(3000 * 2000 * 3);
  for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
  const big = await sharp(noise, { raw: { width: 3000, height: 2000, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
  const thumb = await makeThumbnail(big);
  const meta = await sharp(thumb).metadata();
  assert.equal(meta.format, 'webp');
  assert.ok(Math.max(meta.width, meta.height) <= 512);
  assert.ok(thumb.length <= 150 * 1024, 'miniatura ' + thumb.length);
  const rendered = await renderComposition({ schema: 1, canvas: { format: '16:9', width: 1920 } });
  assert.ok(rendered.thumb.length <= 150 * 1024);
});

test('motor: documentos inválidos são recusados com mensagens úteis', () => {
  const bad = (doc, pattern) => assert.throws(() => validateDocument(doc), (error) => error instanceof DocumentError && pattern.test(error.message), JSON.stringify(doc).slice(0, 80));
  bad('texto', /objeto/);
  bad({ schema: 2 }, /schema/);
  bad({ schema: 1, extra: 1 }, /extra.*desconhecido/);
  bad({ schema: 1, canvas: { format: '2:3' } }, /canvas\.format/);
  bad({ schema: 1, canvas: { format: 'free', width: 10, height: 100 } }, /canvas\.width/);
  bad({ schema: 1, canvas: { format: 'free', width: 9000, height: 100 } }, /canvas\.width/);
  bad({ schema: 1, canvas: { format: 'free', width: 5000, height: 4000 } }, /megapixels/);
  bad({ schema: 1, canvas: { background: 'vermelho' } }, /cor no formato/);
  bad({ schema: 1, layers: [{ id: 'a', type: 'text', text: '' }] }, /texto de 1 a/);
  bad({ schema: 1, layers: [{ id: 'a', type: 'text', text: 'x', negrito: true }] }, /negrito.*desconhecido/);
  bad({ schema: 1, layers: [{ id: 'A b', type: 'text', text: 'x' }] }, /id de 1 a 32/);
  bad({ schema: 1, layers: [{ id: 'a', type: 'text', text: 'x' }, { id: 'a', type: 'text', text: 'y' }] }, /id repetido/);
  bad({ schema: 1, layers: [{ id: 'a', type: 'video' }] }, /type/);
  bad({ schema: 1, layers: [{ id: 'a', type: 'shape', shape: 'star', x: 0, y: 0, width: 1, height: 1 }] }, /shape/);
  bad({ schema: 1, layers: [{ id: 'a', type: 'image', source: { kind: 'version', key: 'PM-curta' } }] }, /chave PM/);
  bad({ schema: 1, layers: [{ id: 'a', type: 'image', source: { kind: 'asset', id: 'nao-uuid' } }] }, /anexado/);
  bad({ schema: 1, base: { type: 'image', source: { kind: 'entrance' }, crop: { x: 60, y: 0, width: 60, height: 50 } } }, /recorte/);
  bad({ schema: 1, adjust: { brightness: 9 } }, /brightness/);
  bad({ schema: 1, layers: [{ id: 'a', type: 'text', text: 'x', fontSize: Number.NaN }] }, /fontSize/);
});

test('motor: limites de camadas, tamanho do documento e de comandos', () => {
  const many = Array.from({ length: limits.maxLayers + 1 }, (_, i) => ({ id: 'c' + i, type: 'shape', shape: 'rect', x: 0, y: 0, width: 1, height: 1, fill: '#000000' }));
  assert.throws(() => validateDocument({ schema: 1, layers: many }), /no máximo 50 camadas/);
  assert.equal(validateDocument({ schema: 1, layers: many.slice(0, limits.maxLayers) }).layers.length, 50);
  const huge = { schema: 1, layers: [{ id: 'a', type: 'text', text: 'x'.repeat(limits.maxText + 1) }] };
  assert.throws(() => validateDocument(huge), /texto de 1 a 2000/);
  assert.throws(() => validateDocument({ schema: 1, junk: 'x'.repeat(limits.maxDocBytes) }), /maior que/);
  assert.throws(() => applyCommands(emptyDocument(), Array.from({ length: limits.maxCommands + 1 }, () => ({ op: 'clear_layers' }))), /no máximo 100 comandos/);
  assert.throws(() => applyCommands(emptyDocument(), []), /lista de comandos/);
});

test('motor: comandos (adicionar, atualizar, mover, remover, ajustar, recortar)', () => {
  let doc = emptyDocument();
  doc = applyCommands(doc, [
    { op: 'canvas', format: '9:16', width: 540, background: '#101010' },
    { op: 'text', id: 'titulo', text: 'Oi', x: 10, y: 10 },
    { op: 'shape', shape: 'rect', x: 0, y: 0, width: 10, height: 10, fill: '#ff0000' },
    { op: 'shape', shape: 'circle', x: 0, y: 0, width: 10, height: 10, fill: '#ff0000' },
    { op: 'adjust', saturation: 0.5 },
  ]);
  assert.equal(doc.canvas.height, 960);
  assert.deepEqual(doc.layers.map((layer) => layer.id), ['titulo', 's1', 's2']);
  doc = applyCommands(doc, [{ op: 'update', id: 'titulo', set: { text: 'Tchau', color: '#00ff00' } }, { op: 'move', id: 'titulo', to: 'top' }, { op: 'remove', id: 's1' }]);
  assert.deepEqual(doc.layers.map((layer) => layer.id), ['s2', 'titulo']);
  assert.equal(doc.layers[1].text, 'Tchau');
  assert.equal(doc.adjust.saturation, 0.5);
  assert.throws(() => applyCommands(doc, [{ op: 'remove', id: 'nao-existe' }]), /não existe/);
  assert.throws(() => applyCommands(doc, [{ op: 'explodir' }]), /desconhecida/);
  assert.throws(() => applyCommands(doc, [{ op: 'text', id: 'titulo', text: 'duplicado' }]), /já existe/);
  assert.throws(() => applyCommands(doc, [{ op: 'crop', x: 0, y: 0, width: 50, height: 50 }]), /recorte só vale/);
  doc = applyCommands(doc, [{ op: 'base', type: 'image', source: { kind: 'entrance' } }, { op: 'crop', x: 10, y: 10, width: 50, height: 50 }]);
  assert.deepEqual(doc.base.crop, { x: 10, y: 10, width: 50, height: 50 });
  assert.equal(applyCommands(doc, [{ op: 'clear_layers' }]).layers.length, 0);
});

test('motor: tempo máximo e fila do renderizador', async () => {
  await assert.rejects(renderComposition({ schema: 1, canvas: { format: 'free', width: 3000, height: 3000 } }, { timeoutMs: 1 }), (error) => error instanceof RenderError && error.code === 'TIMEOUT');
  const run = createRenderer({ concurrency: 1, maxQueue: 1 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = run(() => gate);
  const second = run(async () => 'segunda');
  await assert.rejects(run(async () => 'terceira'), (error) => error.code === 'BUSY');
  release('primeira');
  assert.equal(await first, 'primeira');
  assert.equal(await second, 'segunda');
});

test('motor: memória ao renderizar imagem grande (16 MP com origem de 16 MP) fica sob controle, em processo isolado', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pixelmate-mem-'));
  try {
    const side = 4000;
    const noise = Buffer.alloc(side * side * 3);
    for (let i = 0; i < noise.length; i += 97) noise[i] = (i >>> 3) & 255;
    await writeFile(join(dir, 'grande.jpg'), await sharp(noise, { raw: { width: side, height: side, channels: 3 } }).jpeg({ quality: 80 }).toBuffer());
    const { stdout } = await run(process.execPath, ['--expose-gc', 'scripts/medir-memoria.mjs', join(dir, 'grande.jpg'), '4000x4000'], { timeout: 120_000 });
    const mb = Number(stdout.match(/pico de RSS (\d+) MiB/)[1]);
    console.log('# ' + stdout.trim());
    assert.ok(mb < 450, 'pico de ' + mb + ' MiB (o container tem 512 MiB)');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
