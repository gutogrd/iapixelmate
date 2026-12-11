import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { handleRevision } from './revisions.js';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/editor.js', ['editor.js', 'text/javascript; charset=utf-8']],
  ['/drawing.js', ['drawing.js', 'text/javascript; charset=utf-8']],
  ['/history.js', ['history.js', 'text/javascript; charset=utf-8']],
  ['/project.js', ['project.js', 'text/javascript; charset=utf-8']],
  ['/gc-logo.png', ['gc-logo.png', 'image/png']],
  ['/pixelmate-symbol.png', ['pixelmate-symbol.png', 'image/png']],
  ['/fonts/inter.woff2', ['fonts/inter.woff2', 'font/woff2']],
  ['/demo/cafe-da-serra.jpg', ['demo/cafe-da-serra.jpg', 'image/jpeg']],
  ['/demo/marcacoes.json', ['demo/marcacoes.json', 'application/json; charset=utf-8']],
]);

const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  if (request.url.startsWith('/api/')) return handleRevision(request, response);
  const asset = request.method === 'GET' && assets.get(request.url.split('?')[0]);
  if (!asset) {
    response.writeHead(404);
    return response.end('Página não encontrada.');
  }

  const [name, type] = asset;
  try {
    const body = await readFile(new URL('./public/' + name, import.meta.url));
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    response.end(body);
  } catch (error) {
    console.error(error.message);
    response.writeHead(500);
    response.end('Não foi possível abrir o editor.');
  }
});

server.listen(port, host, () => console.log('IA Pixelmate ouvindo em ' + host + ':' + server.address().port));
