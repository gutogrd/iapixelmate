import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { esc, page } from './pages.js';
import { loginUrlWithNext } from './login-next.js';

// OAuth 2.1 mínimo para conectores de IA (claude.ai, ChatGPT): registro dinâmico de cliente público,
// código com PKCE S256 (uso único) e refresh com rotação — mesmo desenho do MCP do GC Hub.
export const ACCESS_TTL_S = 60 * 60;
export const REFRESH_TTL_S = 60 * 24 * 60 * 60;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const SCOPE = 'pixelmate';

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const secret = (prefix) => `${prefix}_${randomBytes(32).toString('base64url')}`;
const pkceMatches = (verifier, challenge) => createHash('sha256').update(verifier).digest('base64url') === challenge;

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'WWW-Authenticate',
};

/** Só https (ou http em localhost, para clientes de teste); sem fragmento. */
export function validRedirectUri(uri) {
  try {
    const url = new URL(uri);
    if (url.hash) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function send(response, status, data, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS, ...headers });
  response.end(JSON.stringify(data));
}
const oauthError = (response, code, description, status = 400) => send(response, status, { error: code, error_description: description });

async function readBody(request, limit = 16 * 1024) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length).toString('utf8');
}

async function readForm(request) {
  const text = await readBody(request);
  if (text === null) return {};
  if ((request.headers['content-type'] || '').includes('application/json')) {
    try {
      return Object.fromEntries(Object.entries(JSON.parse(text || '{}')).map(([k, v]) => [k, String(v ?? '')]));
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

export function createOAuth({ storage, auth, config, limiter }) {
  const baseUrl = (request) => config.publicUrl || (config.production ? 'https://pixelmate.estrategiagc.com.br' : `http://${request.headers.host}`);

  function authServerMetadata(request) {
    const base = baseUrl(request);
    return {
      issuer: base, authorization_endpoint: `${base}/oauth/autorizar`, token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`, response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], scopes_supported: [SCOPE],
    };
  }

  function resourceMetadata(request) {
    const base = baseUrl(request);
    return { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: [SCOPE], resource_name: 'IA Pixelmate' };
  }

  async function issueTokens({ client, user, grantId }) {
    const grant = grantId ?? randomUUID();
    const access = secret('pmx_at');
    const refresh = secret('pmx_rt');
    const now = Date.now();
    await storage.insertMcpTokens([
      { hash: sha256(access), kind: 'access', name: client.name, clientId: client.clientId, user, grantId: grant, expiresAt: new Date(now + ACCESS_TTL_S * 1000).toISOString() },
      { hash: sha256(refresh), kind: 'refresh', name: client.name, clientId: client.clientId, user, grantId: grant, expiresAt: new Date(now + REFRESH_TTL_S * 1000).toISOString() },
    ]);
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPE };
  }

  async function register(request, response, ip) {
    const wait = limiter.check(ip);
    if (wait) return send(response, 429, { error: 'too_many_requests' }, { 'Retry-After': String(wait) });
    let body = null;
    try { body = JSON.parse((await readBody(request)) || 'null'); } catch { /* inválido */ }
    const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.filter((uri) => typeof uri === 'string') : [];
    if (!uris.length || uris.length > 10 || !uris.every(validRedirectUri)) {
      return oauthError(response, 'invalid_redirect_uri', 'Informe de 1 a 10 redirect_uris https.');
    }
    const name = (typeof body?.client_name === 'string' ? body.client_name.trim() : '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 120) || 'IA sem nome';
    const clientId = `pixelmate-${randomUUID()}`;
    await storage.createOAuthClient({ clientId, name, redirectUris: uris });
    return send(response, 201, {
      client_id: clientId, client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], client_id_issued_at: Math.floor(Date.now() / 1000),
    });
  }

  /** Valida o pedido de autorização (página e decisão). */
  async function readAuthorizeRequest(params) {
    const clientId = String(params.client_id ?? '');
    const redirectUri = String(params.redirect_uri ?? '');
    const client = clientId ? await storage.getOAuthClient(clientId) : null;
    if (!client) return { ok: false, error: 'Aplicativo não registrado. Tente conectar de novo pela IA.' };
    if (!client.redirectUris.includes(redirectUri)) return { ok: false, error: 'Endereço de retorno não confere com o registrado.' };
    const state = String(params.state ?? '');
    const back = (code) => {
      const url = new URL(redirectUri);
      url.searchParams.set('error', code);
      if (state) url.searchParams.set('state', state);
      return url.toString();
    };
    if (params.response_type !== 'code') return { ok: false, error: 'Tipo de resposta não suportado.', redirect: back('unsupported_response_type') };
    const codeChallenge = String(params.code_challenge ?? '');
    if (!codeChallenge || params.code_challenge_method !== 'S256') return { ok: false, error: 'PKCE (S256) é obrigatório.', redirect: back('invalid_request') };
    return { ok: true, value: { client, redirectUri, state, codeChallenge, clientId } };
  }

  async function authorizePage(request, response) {
    const url = new URL(request.url, 'http://x');
    const params = Object.fromEntries(url.searchParams);
    const parsed = await readAuthorizeRequest(params);
    if (!parsed.ok) return page(response, 400, 'Não foi possível conectar', `<p>${esc(parsed.error)}</p>`);
    const { user } = await auth.session(request, response);
    if (!user) {
      return page(response, 200, 'Entre com o login da GC',
        `<p>Para conectar <strong>${esc(parsed.value.client.name)}</strong> ao IA Pixelmate, entre primeiro com o login da GC.</p>`
        + `<p><a class="button primary" href="${esc(loginUrlWithNext(config, request))}">Entrar na Central</a></p>`
        + `<p>Depois de entrar você volta para esta página; se não voltar, <a href="${esc(request.url)}">continuar a conexão</a>.</p>`);
    }
    if (!user.staff) return page(response, 403, 'Acesso só para a equipe GC', '<p>Esta conta não pode conectar IAs ao IA Pixelmate.</p>');
    const hidden = Object.entries(params).map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join('');
    return page(response, 200, `Conectar ${parsed.value.client.name}`,
      `<p>Você está entrando como <strong>${esc(user.name || user.email)}</strong> (${esc(user.email)}).</p>`
      + `<form method="post" action="/oauth/autorizar" class="consent">${hidden}`
      + `<div class="consent-box"><p><strong>Esta IA vai poder:</strong></p><ul>`
      + `<li>listar e abrir os projetos de imagem da equipe, ver versões e miniaturas;</li>`
      + `<li>enviar imagens (por link) e aplicar edições por camadas: texto, formas, logo, recorte, formato e cor;</li>`
      + `<li>ler as revisões marcadas no editor e devolver imagens revisadas.</li></ul>`
      + `<p>Tudo fica registrado com o seu nome. Dá para desconectar a qualquer momento em <em>Conexões de IA</em> no app.</p></div>`
      + `<div class="review-actions"><button class="button primary" type="submit" name="decision" value="allow">Permitir</button>`
      + `<button class="button secondary" type="submit" name="decision" value="deny">Cancelar</button></div></form>`);
  }

  async function authorizeDecision(request, response) {
    if (request.headers['sec-fetch-site'] === 'cross-site') return page(response, 403, 'Pedido recusado', '<p>Abra o link de conexão pelo aplicativo de IA.</p>');
    const form = await readForm(request);
    const parsed = await readAuthorizeRequest(form);
    if (!parsed.ok) {
      if (parsed.redirect) { response.writeHead(302, { Location: parsed.redirect }); return response.end(); }
      return page(response, 400, 'Não foi possível conectar', `<p>${esc(parsed.error)}</p>`);
    }
    const { client, redirectUri, state, codeChallenge } = parsed.value;
    const back = new URL(redirectUri);
    if (state) back.searchParams.set('state', state);
    const go = () => { response.writeHead(302, { Location: back.toString(), 'Cache-Control': 'no-store' }); response.end(); };
    if (form.decision !== 'allow') { back.searchParams.set('error', 'access_denied'); return go(); }
    const { user } = await auth.session(request, response);
    if (!user?.staff) { back.searchParams.set('error', 'access_denied'); return go(); }
    const code = secret('pmx_code');
    await storage.insertOAuthCode({
      codeHash: sha256(code), clientId: client.clientId, user: { id: user.id, email: user.email, name: user.name },
      redirectUri, codeChallenge, expiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString(),
    });
    console.log(JSON.stringify({ t: new Date().toISOString(), event: 'mcp_autorizado', user: user.email, client: client.name }));
    back.searchParams.set('code', code);
    return go();
  }

  async function token(request, response, ip) {
    const wait = limiter.check(ip);
    if (wait) return send(response, 429, { error: 'too_many_requests' }, { 'Retry-After': String(wait) });
    const form = await readForm(request);
    const fail = (description) => { limiter.fail(ip); return oauthError(response, 'invalid_grant', description); };
    if (form.grant_type === 'authorization_code') {
      const code = await storage.claimOAuthCode(sha256(form.code ?? ''));
      if (!code) return fail('Código inválido, expirado ou já usado.');
      if (code.clientId !== form.client_id || code.redirectUri !== form.redirect_uri) return fail('Código não pertence a este cliente.');
      if (!form.code_verifier || !pkceMatches(form.code_verifier, code.codeChallenge)) return fail('PKCE inválido.');
      const client = await storage.getOAuthClient(code.clientId);
      return send(response, 200, await issueTokens({ client, user: code.user }));
    }
    if (form.grant_type === 'refresh_token') {
      const old = await storage.findMcpToken(sha256(form.refresh_token ?? ''), 'refresh');
      if (!old || (form.client_id && old.clientId !== form.client_id)) return fail('Refresh token inválido.');
      if (old.revokedAt) {
        // Refresh já trocado sendo reusado: sinal de vazamento — derruba a autorização inteira.
        await storage.revokeMcpGrant(old.grantId);
        return fail('Refresh token já usado; conecte de novo.');
      }
      if (old.expiresAt && new Date(old.expiresAt) <= new Date()) return fail('Refresh token expirado.');
      const who = await auth.staffLookup(old.user.id);
      if (!who?.staff) return fail('Esta conta não está mais na equipe.');
      if (!(await storage.rotateMcpToken(old.id))) return fail('Refresh token já usado.');
      const client = await storage.getOAuthClient(old.clientId);
      return send(response, 200, await issueTokens({ client: client ?? { clientId: old.clientId, name: old.name }, user: old.user, grantId: old.grantId }));
    }
    return oauthError(response, 'unsupported_grant_type', 'Use authorization_code ou refresh_token.');
  }

  /** Valida o Bearer do MCP. Devolve { user, client, tokenId } ou null. */
  async function authenticate(request) {
    const match = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i);
    if (!match) return null;
    const row = await storage.findMcpToken(sha256(match[1]), 'access');
    if (!row || row.revokedAt || (row.expiresAt && new Date(row.expiresAt) <= new Date())) return null;
    // Quem autorizou precisa continuar na equipe (consulta ao Core com cache curto).
    const who = await auth.staffLookup(row.user.id);
    if (!who?.staff) return null;
    if (!row.lastUsedAt || Date.now() - new Date(row.lastUsedAt).getTime() > 5 * 60_000) void storage.touchMcpToken(row.id).catch(() => {});
    return { user: { id: row.user.id, email: row.user.email || who.email, name: who.name || row.user.email, staff: true, role: who.role }, client: row.name, tokenId: row.id, grantId: row.grantId };
  }

  /** Roteia /oauth/* e /.well-known/*. Devolve true se tratou. */
  async function handle(request, response, path, ip) {
    if (request.method === 'OPTIONS' && (path.startsWith('/oauth/') || path.startsWith('/.well-known/') || path === '/mcp')) {
      response.writeHead(204, CORS);
      response.end();
      return true;
    }
    if (path.startsWith('/.well-known/oauth-protected-resource')) { send(response, 200, resourceMetadata(request)); return true; }
    if (path.startsWith('/.well-known/oauth-authorization-server') || path === '/.well-known/openid-configuration') { send(response, 200, authServerMetadata(request)); return true; }
    if (path === '/oauth/register' && request.method === 'POST') { await register(request, response, ip); return true; }
    if (path === '/oauth/token' && request.method === 'POST') { await token(request, response, ip); return true; }
    if (path === '/oauth/autorizar') {
      if (request.method === 'GET') { await authorizePage(request, response); return true; }
      if (request.method === 'POST') { await authorizeDecision(request, response); return true; }
    }
    return false;
  }

  return { handle, authenticate, baseUrl };
}
