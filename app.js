import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { loginUrlWithNext } from './login-next.js';
import { createAuth } from './auth.js';
import { createLimiter } from './ratelimit.js';
import { createApi } from './revisions.js';
import { createStudio } from './studio.js';
import { createOAuth } from './oauth.js';
import { createMcp } from './mcp.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/editor.js', ['editor.js', 'text/javascript; charset=utf-8']],
  ['/drawing.js', ['drawing.js', 'text/javascript; charset=utf-8']],
  ['/history.js', ['history.js', 'text/javascript; charset=utf-8']],
  ['/project.js', ['project.js', 'text/javascript; charset=utf-8']],
  ['/account.js', ['account.js', 'text/javascript; charset=utf-8']],
  ['/enviar.js', ['enviar.js', 'text/javascript; charset=utf-8']],
  ['/gc-logo.png', ['gc-logo.png', 'image/png']],
  ['/pixelmate-symbol.png', ['pixelmate-symbol.png', 'image/png']],
  ['/fonts/inter.woff2', ['fonts/inter.woff2', 'font/woff2']],
  ['/demo/cafe-da-serra.jpg', ['demo/cafe-da-serra.jpg', 'image/jpeg']],
  ['/demo/marcacoes.json', ['demo/marcacoes.json', 'application/json; charset=utf-8']],
]);

function clientIp(request, config) {
  if (config.trustProxy) {
    // O Traefik acrescenta o IP real ao final de X-Forwarded-For; o que vem antes pode ser forjado pelo cliente.
    const forwarded = String(request.headers['x-forwarded-for'] || '').split(',').map((part) => part.trim()).filter(Boolean);
    if (forwarded.length) return forwarded.at(-1);
  }
  return request.socket.remoteAddress || 'desconhecido';
}

function page(response, status, title, body) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>${title}</title><link rel="stylesheet" href="/style.css"></head><body><main><h1>${title}</h1>${body}</main></body></html>`);
}

/** Monta o servidor HTTP (sem escutar). `storage` e `config` vêm de fora para permitir testes. */
export function createApp({ config, storage, authOptions, studioOptions = {} }) {
  const auth = createAuth(config, authOptions);
  const limiter = createLimiter({
    failures: config.rateFailures, windowMs: config.rateWindowMinutes * 60_000, perMinute: config.rateRequestsPerMinute,
  });
  const api = createApi({ storage, auth, config, limiter });
  // IA como diretor (motor de camadas + MCP com OAuth): só com armazenamento Supabase.
  let oauth = null;
  let mcp = null;
  let studio = null;
  if (storage.supportsAi) {
    studio = createStudio({ storage, config, ...studioOptions });
    oauth = createOAuth({ storage, auth, config, limiter });
    mcp = createMcp({ storage, studio, config, oauth, limiter, fetchImage: studioOptions.fetchImage });
  }

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    // As imagens vêm do Storage por link assinado: libera só essa origem para baixar/visualizar.
    const storageOrigin = config.storageOrigin ? ' ' + config.storageOrigin : '';
    response.setHeader('Content-Security-Policy', `default-src 'self'; img-src 'self' blob:${storageOrigin}; connect-src 'self'${storageOrigin}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`);
    if (config.production) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const path = request.url.split('?')[0];
    if (path === '/healthz') {
      response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return response.end('ok');
    }
    if (oauth && (path === '/mcp' || path.startsWith('/oauth/') || path.startsWith('/.well-known/'))) {
      try {
        const ip = clientIp(request, config);
        if (path === '/mcp' && request.method !== 'OPTIONS') return await mcp.handle(request, response, ip);
        if (await oauth.handle(request, response, path, ip)) return;
      } catch (error) {
        console.error('Erro em OAuth/MCP:', error.code || error.name, error.message);
        if (!response.headersSent) {
          response.writeHead(500, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: 'Erro interno.' }));
        }
        return;
      }
      response.writeHead(404, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ error: 'Rota não encontrada.' }));
    }
    if (request.url.startsWith('/api/')) return api(request, response, { ip: clientIp(request, config) });

    // Páginas e arquivos do editor: só a equipe logada na Central.
    const upload = request.method === 'GET' && storage.supportsAi && /^\/enviar\/[a-z0-9-]+$/.test(path) ? ['enviar.html', 'text/html; charset=utf-8'] : null;
    const asset = request.method === 'GET' && (upload || assets.get(path));
    try {
      const { user, failed } = await auth.session(request, response);
      if (!user) {
        if (failed) return page(response, 503, 'Login indisponível', '<p>Não foi possível validar o login da GC agora. Tente de novo em instantes.</p>');
        if (path === '/' && request.method === 'GET') {
          response.writeHead(302, { Location: loginUrlWithNext(config, request), 'Cache-Control': 'no-store' });
          return response.end();
        }
        response.writeHead(401, { 'Cache-Control': 'no-store' });
        return response.end('Entre com o login da GC.');
      }
      if (!user.staff) {
        const login = config.loginUrl.replace(/'/g, '');
        return page(response, 403, 'Sem acesso', `<p>${user.email ? 'O login <strong>' + user.email.replace(/[<>&"]/g, '') + '</strong> n&atilde;o' : 'Este login n&atilde;o'} tem acesso ao IA Pixelmate. `
          + `Ele &eacute; uma ferramenta interna da equipe GC.</p><p><a href="${login}">Entrar com outra conta</a></p>`);
      }
      if (!asset) {
        response.writeHead(404);
        return response.end('Página não encontrada.');
      }
      const [name, type] = asset;
      const body = await readFile(new URL('./public/' + name, import.meta.url));
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      response.end(body);
    } catch (error) {
      console.error(error.message);
      if (!response.headersSent) {
        response.writeHead(500);
        response.end('Não foi possível abrir o editor.');
      }
    }
  });
  return { server, auth, limiter, studio, oauth, mcp };
}
