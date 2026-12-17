// Mede o pico de memória (RSS) de uma renderização grande, num processo isolado.
// Uso: node scripts/medir-memoria.mjs [imagem-base.jpg] [LARGURAxALTURA]   (sem imagem usa fundo sólido)
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { renderComposition } from '../engine/render.js';

sharp.cache(false);
sharp.concurrency(1);
const [file, size = '4000x4000'] = process.argv.slice(2);
const source = file && file !== '-' ? readFileSync(file) : null;
const [width, height] = size.split('x').map(Number);
let peak = 0;
const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
const out = await renderComposition({
  schema: 1, canvas: { format: 'free', width, height },
  base: source ? { type: 'image', source: { kind: 'entrance' }, fit: 'cover' } : { type: 'solid', color: '#224466' },
  layers: [
    { id: 't', type: 'text', text: 'Teste de memória', x: 5, y: 5, width: 90, fontSize: 8 },
    { id: 'c', type: 'shape', shape: 'circle', x: 10, y: 10, width: 30, height: 40, fill: '#ff000080' },
  ],
  adjust: { saturation: 1.2 },
}, { loadImage: async () => source, timeoutMs: 120_000 });
clearInterval(timer);
console.log(`${width}x${height}: saída ${Math.round(out.buffer.length / 1024)} KB em ${out.ms} ms; pico de RSS ${Math.round(peak / 1048576)} MiB (RSS parado ${Math.round(process.memoryUsage().rss / 1048576)} MiB)`);
