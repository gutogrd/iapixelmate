import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import sharp from 'sharp';
import { createApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createStorage } from '../storage.js';
import { png, review } from './helpers.js';

const supaUrl = process.env.PIXELMATE_TEST_SUPABASE_URL;
const supaKey = process.env.PIXELMATE_TEST_SUPABASE_KEY;
const staff = { 'X-Test-User': 'staff', 'X-Pixelmate': '1' };
const cliente = { 'X-Test-User': 'cliente', 'X-Pixelmate': '1' };
const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
const b64url = (buffer) => buffer.toString('base64url');

async function photo(width = 1200, height = 900, color = '#3366aa') {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg({ quality: 85 }).toBuffer();
}

async function start() {
  const dir = await mkdtemp(join(tmpdir(), 'pixelmate-mcp-'));
  const env = {
    HOST: '127.0.0.1', PIXELMATE_AUTH: 'test', PIXELMATE_TEST_AUTH: '1', PIXELMATE_STORAGE: 'supabase',
    PIXELMATE_SUPABASE_URL: supaUrl, PIXELMATE_SUPABASE_SERVICE_KEY: supaKey, PIXELMATE_SUPABASE_PUBLIC_URL: supaUrl,
  };
  const config = loadConfig(env);
  const storage = createStorage(env);
  const imported = await photo(1600, 1200, '#aa5533');
  const fetchImage = async (url) => {
    if (url.includes('interno')) throw Object.assign(new Error('Endereço IP não permitido.'), { code: 'BLOCKED' });
    return { bytes: url.includes('png') ? png : imported, contentType: url.includes('png') ? 'image/png' : 'image/jpeg', finalUrl: url };
  };
  const app = createApp({ config, storage, studioOptions: { fetchImage } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  return { ...app, base, storage, config, close: async () => { await new Promise((resolve) => app.server.close(resolve)); await rm(dir, { recursive: true, force: true }); } };
}

async function oauthTokens(app, { name = '[TESTE] Claude', user = staff } = {}) {
  const registered = await (await fetch(app.base + '/oauth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
  })).json();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const form = new URLSearchParams({ client_id: registered.client_id, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', decision: 'allow' });
  const decision = await fetch(app.base + '/oauth/autorizar', { method: 'POST', redirect: 'manual', headers: { ...user, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
  const code = new URL(decision.headers.get('location')).searchParams.get('code');
  const tokens = await (await fetch(app.base + '/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: registered.client_id, redirect_uri: redirectUri, code_verifier: verifier }),
  })).json();
  return { ...tokens, clientId: registered.client_id };
}

let rpcId = 0;
const rpc = async (app, token, method, params) => {
  const response = await fetch(app.base + '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return { status: response.status, headers: response.headers, body: response.status === 202 ? null : await response.json() };
};
async function tool(app, token, name, args = {}) {
  const { body } = await rpc(app, token, 'tools/call', { name, arguments: args });
  assert.ok(body.result, JSON.stringify(body));
  const text = body.result.content.find((item) => item.type === 'text')?.text ?? '';
  let data = null;
  try { data = JSON.parse(text); } catch { /* texto simples */ }
  return { data, text, isError: Boolean(body.result.isError), images: body.result.content.filter((item) => item.type === 'image'), content: body.result.content };
}

async function put(upload, bytes, type) {
  const response = await fetch(upload.url, { method: 'PUT', headers: { 'Content-Type': type }, body: bytes });
  assert.ok(response.ok, 'PUT no link assinado: ' + response.status);
}

test('OAuth + MCP + motor com o Supabase da VPS (dados [TESTE] apagados no fim)', { skip: !(supaUrl && supaKey) }, async (t) => {
  const app = await start();
  const sb = createClient(supaUrl, supaKey, { auth: { persistSession: false } });
  const projects = new Set();
  const clients = new Set();
  const userIds = ['teste-staff-1', 'teste-staff-2', 'teste-cliente-1'];
  try {
    await t.test('metadados OAuth e 401 sem token (com WWW-Authenticate)', async () => {
      const resource = await (await fetch(app.base + '/.well-known/oauth-protected-resource')).json();
      assert.equal(resource.resource, app.base + '/mcp');
      assert.deepEqual(resource.authorization_servers, [app.base]);
      const meta = await (await fetch(app.base + '/.well-known/oauth-authorization-server')).json();
      assert.equal(meta.token_endpoint, app.base + '/oauth/token');
      assert.equal(meta.registration_endpoint, app.base + '/oauth/register');
      assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
      assert.equal((await fetch(app.base + '/.well-known/openid-configuration')).status, 200);
      const noToken = await rpc(app, null, 'tools/list');
      assert.equal(noToken.status, 401);
      assert.match(noToken.headers.get('www-authenticate'), /^Bearer resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource"$/);
      assert.equal((await rpc(app, 'pmx_at_inventado', 'tools/list')).status, 401);
      assert.equal((await rpc(app, 'PMT-qualquercoisa', 'tools/list')).status, 401);
      const options = await fetch(app.base + '/mcp', { method: 'OPTIONS' });
      assert.equal(options.status, 204);
      assert.equal(options.headers.get('access-control-allow-origin'), '*');
      assert.equal((await fetch(app.base + '/mcp')).status, 405);
    });

    await t.test('registro dinâmico: só redirect_uris https (ou localhost)', async () => {
      const post = (body) => fetch(app.base + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      for (const uris of [['http://evil.example/cb'], ['javascript:alert(1)'], ['https://ok.example/cb#frag'], [], 'texto', ['https://a.example/cb', 'ftp://b.example/cb']]) {
        const response = await post({ client_name: '[TESTE] ruim', redirect_uris: uris });
        assert.equal(response.status, 400, JSON.stringify(uris));
        assert.equal((await response.json()).error, 'invalid_redirect_uri');
      }
      const ok = await post({ client_name: '[TESTE] bom', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect', 'http://localhost:6274/oauth/callback'] });
      assert.equal(ok.status, 201);
      const data = await ok.json();
      clients.add(data.client_id);
      assert.equal(data.token_endpoint_auth_method, 'none');
    });

    let tokens;
    await t.test('autorização: exige login da equipe, mostra consentimento, PKCE obrigatório, cancelar devolve access_denied', async () => {
      const registered = await (await fetch(app.base + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: '[TESTE] Claude', redirect_uris: [redirectUri] }) })).json();
      clients.add(registered.client_id);
      const verifier = b64url(randomBytes(32));
      const challenge = b64url(createHash('sha256').update(verifier).digest());
      const query = new URLSearchParams({ client_id: registered.client_id, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's1' });
      const anonymous = await fetch(app.base + '/oauth/autorizar?' + query);
      assert.equal(anonymous.status, 200);
      const anonymousHtml = await anonymous.text();
      assert.match(anonymousHtml, /Entrar na Central/);
      assert.match(anonymousHtml, /login?next=[^"]*oauth%2Fautorizar%3F/, 'o login volta para a tela de consentimento');
      assert.doesNotMatch(anonymousHtml, /name="decision"/, 'sem login não há botão de permitir');
      assert.equal((await fetch(app.base + '/oauth/autorizar?' + query, { headers: cliente })).status, 403);
      const consent = await fetch(app.base + '/oauth/autorizar?' + query, { headers: staff });
      assert.equal(consent.status, 200);
      const html = await consent.text();
      assert.match(html, /\[TESTE\] Claude/);
      assert.match(html, /name="decision" value="allow"/);
      // redirect_uri que não foi registrado: nunca redireciona
      const wrongUri = await fetch(app.base + '/oauth/autorizar?' + new URLSearchParams({ client_id: registered.client_id, redirect_uri: 'https://evil.example/cb', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' }), { headers: staff, redirect: 'manual' });
      assert.equal(wrongUri.status, 400);
      // cliente desconhecido
      assert.equal((await fetch(app.base + '/oauth/autorizar?client_id=nao-existe&redirect_uri=' + encodeURIComponent(redirectUri), { headers: staff })).status, 400);
      // sem PKCE: volta com erro para o app
      const noPkce = await fetch(app.base + '/oauth/autorizar?' + new URLSearchParams({ client_id: registered.client_id, redirect_uri: redirectUri, response_type: 'code', state: 's1' }), { headers: staff });
      assert.equal(noPkce.status, 400);
      // cancelar
      const deny = await fetch(app.base + '/oauth/autorizar', { method: 'POST', redirect: 'manual', headers: { ...staff, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(query), decision: 'deny' }) });
      assert.equal(deny.status, 302);
      const denied = new URL(deny.headers.get('location'));
      assert.equal(denied.searchParams.get('error'), 'access_denied');
      assert.equal(denied.searchParams.get('state'), 's1');
      assert.equal(denied.searchParams.get('code'), null);
      // POST de outro site é recusado e quem não é da equipe não ganha código
      const cross = await fetch(app.base + '/oauth/autorizar', { method: 'POST', redirect: 'manual', headers: { ...staff, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(query), decision: 'allow' }) });
      assert.equal(cross.status, 403);
      const asClient = await fetch(app.base + '/oauth/autorizar', { method: 'POST', redirect: 'manual', headers: { ...cliente, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(query), decision: 'allow' }) });
      assert.equal(new URL(asClient.headers.get('location')).searchParams.get('error'), 'access_denied');
      // permitir
      const allow = await fetch(app.base + '/oauth/autorizar', { method: 'POST', redirect: 'manual', headers: { ...staff, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(query), decision: 'allow' }) });
      const location = new URL(allow.headers.get('location'));
      assert.equal(location.origin + location.pathname, redirectUri);
      assert.equal(location.searchParams.get('state'), 's1');
      const code = location.searchParams.get('code');
      assert.ok(code.startsWith('pmx_code_'));
      const exchange = (extra) => fetch(app.base + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: registered.client_id, redirect_uri: redirectUri, ...extra }) });
      const bad = await exchange({ code_verifier: b64url(randomBytes(32)) });
      assert.equal(bad.status, 400, 'PKCE errado');
      assert.equal((await exchange({ code_verifier: verifier })).status, 400, 'o código é de uso único: a tentativa com PKCE errado já o consumiu');
      // novo código, agora o fluxo certo
      tokens = await oauthTokens(app);
      clients.add(tokens.clientId);
      assert.ok(tokens.access_token.startsWith('pmx_at_'));
      assert.ok(tokens.refresh_token.startsWith('pmx_rt_'));
      assert.equal(tokens.token_type, 'Bearer');
      assert.equal(tokens.expires_in, 3600);
      // tokens ficam só como hash no banco
      const stored = await sb.from('pixelmate_mcp_tokens').select('token_hash, kind').eq('user_id', 'teste-staff-1');
      assert.ok(stored.data.length >= 2);
      assert.ok(stored.data.every((row) => /^[0-9a-f]{64}$/.test(row.token_hash)));
      assert.ok(!stored.data.some((row) => JSON.stringify(row).includes(tokens.access_token)));
      // código reaproveitado em outra conta/cliente não vale
      const other = await exchange({ code_verifier: verifier });
      assert.equal(other.status, 400);
    });

    await t.test('refresh com rotação; reaproveitar um refresh antigo derruba a autorização inteira', async () => {
      const fresh = await oauthTokens(app, { name: '[TESTE] ChatGPT' });
      clients.add(fresh.clientId);
      const refresh = (token) => fetch(app.base + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: fresh.clientId }) });
      const next = await (await refresh(fresh.refresh_token)).json();
      assert.ok(next.access_token && next.refresh_token && next.refresh_token !== fresh.refresh_token);
      assert.equal((await rpc(app, next.access_token, 'tools/list')).status, 200);
      assert.equal((await rpc(app, fresh.access_token, 'tools/list')).status, 200, 'o access anterior continua valendo até vencer');
      const reuse = await refresh(fresh.refresh_token);
      assert.equal(reuse.status, 400);
      assert.equal((await rpc(app, next.refresh_token, 'tools/list')).status, 401, 'refresh não serve como access');
      const afterReuse = await refresh(next.refresh_token);
      assert.equal(afterReuse.status, 400, 'a autorização inteira foi revogada');
      assert.equal((await fetch(app.base + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'password' }) })).status, 400);
    });

    const token = () => tokens.access_token;

    await t.test('initialize, tools/list e instruções do servidor', async () => {
      const init = await rpc(app, token(), 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } });
      assert.equal(init.body.result.protocolVersion, '2025-06-18');
      assert.equal(init.body.result.serverInfo.name, 'ia-pixelmate');
      assert.match(init.body.result.instructions, /diretor/);
      assert.equal((await rpc(app, token(), 'initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-11-25');
      const notification = await fetch(app.base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      assert.equal(notification.status, 202);
      const list = await rpc(app, token(), 'tools/list');
      const names = list.body.result.tools.map((item) => item.name);
      for (const name of ['listar_projetos', 'ver_projeto', 'criar_projeto', 'importar_imagem_url', 'aplicar_edicao', 'desfazer', 'restaurar_versao', 'pendencias', 'ler_revisao', 'devolver_resultado', 'obter_links', 'formato_composicao', 'anexar_imagem']) {
        assert.ok(names.includes(name), 'falta ' + name);
      }
      assert.ok(list.body.result.tools.every((item) => item.inputSchema?.type === 'object' && item.description));
      assert.equal((await rpc(app, token(), 'ping')).body.result && true, true);
      assert.equal((await rpc(app, token(), 'metodo/inexistente')).body.error.code, -32601);
      const garbage = await fetch(app.base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() }, body: '{nao json' });
      assert.equal(garbage.status, 400);
      const unknownTool = await tool(app, token(), 'ferramenta_que_nao_existe');
      assert.equal(unknownTool.isError, true);
      assert.equal((await tool(app, token(), 'formato_composicao')).text.includes('Documento de composição'), true);
    });

    let projectId;
    let firstKey;
    await t.test('importar_imagem_url cria o projeto e ver_projeto devolve miniatura leve + links', async () => {
      const blocked = await tool(app, token(), 'importar_imagem_url', { url: 'https://interno.exemplo.com/a.jpg' });
      assert.equal(blocked.isError, true);
      assert.match(blocked.text, /não permitido/);
      assert.equal((await tool(app, token(), 'importar_imagem_url', {})).isError, true);
      const imported = await tool(app, token(), 'importar_imagem_url', { url: 'https://cdn.exemplo.com/foto.jpg', nome: '[TESTE] foto original' });
      assert.equal(imported.isError, false, imported.text);
      projectId = imported.data.projeto_id;
      projects.add(projectId);
      assert.equal(imported.data.papel, 'entrada');
      assert.equal(imported.images.length, 1);
      assert.equal(imported.images[0].mimeType, 'image/webp');
      const seen = await tool(app, token(), 'ver_projeto', { projeto_id: projectId });
      assert.equal(seen.isError, false, seen.text);
      assert.equal(seen.data.projeto.tem_entrada, true);
      assert.equal(seen.data.composicao_atual.documento.base.type, 'image');
      assert.ok(seen.data.links.entrada.url.startsWith(supaUrl), 'link público, nunca o endereço interno');
      assert.ok(!JSON.stringify(seen.content).includes('kong:8000'));
      const thumb = Buffer.from(seen.images[0].data, 'base64');
      assert.ok(thumb.length <= 150 * 1024, 'miniatura ' + thumb.length);
      const meta = await sharp(thumb).metadata();
      assert.equal(meta.format, 'webp');
      assert.ok(Math.max(meta.width, meta.height) <= 512);
      const original = await fetch(seen.data.links.entrada.url);
      assert.equal(original.status, 200);
      assert.equal((await sharp(Buffer.from(await original.arrayBuffer())).metadata()).width, 1600, 'download em tamanho real pelo link assinado');
      const listed = await tool(app, token(), 'listar_projetos', { busca: 'foto original' });
      assert.ok(listed.data.projetos.some((item) => item.id === projectId));
    });

    let version1;
    await t.test('aplicar_edicao: camadas viram versão nova com miniatura e links; erros dizem o que corrigir', async () => {
      const edited = await tool(app, token(), 'aplicar_edicao', {
        projeto_id: projectId, nota: '[TESTE] faixa e título',
        comandos: [
          { op: 'canvas', format: '4:5', width: 1080 },
          { op: 'shape', shape: 'rect', x: 0, y: 70, width: 100, height: 30, fill: '#000000b3' },
          { op: 'text', text: 'Sorria com confiança', x: 6, y: 74, width: 88, fontSize: 5.5, weight: 700, color: '#ffffff' },
          { op: 'adjust', saturation: 1.1 },
        ],
      });
      assert.equal(edited.isError, false, edited.text);
      version1 = edited.data.versao;
      firstKey = version1.chave;
      assert.match(firstKey, /^PM-/);
      assert.equal(version1.largura, 1080);
      assert.equal(version1.altura, 1350);
      assert.deepEqual(edited.data.camadas.map((layer) => layer.tipo), ['shape', 'text']);
      assert.equal(edited.images.length, 1);
      assert.ok(Buffer.from(edited.images[0].data, 'base64').length <= 150 * 1024);
      const download = await fetch(edited.data.links.resultado.url);
      const result = Buffer.from(await download.arrayBuffer());
      const meta = await sharp(result).metadata();
      assert.deepEqual([meta.format, meta.width, meta.height], ['png', 1080, 1350]);
      const bad = await tool(app, token(), 'aplicar_edicao', { projeto_id: projectId, comandos: [{ op: 'text', text: '', x: 5 }] });
      assert.equal(bad.isError, true);
      assert.match(bad.text, /texto de 1 a 2000/);
      assert.equal((await tool(app, token(), 'aplicar_edicao', { projeto_id: projectId, comandos: [{ op: 'remove', id: 'nao-existe' }] })).isError, true);
      assert.equal((await tool(app, token(), 'aplicar_edicao', { projeto_id: projectId })).isError, true);
      assert.equal((await tool(app, token(), 'aplicar_edicao', { projeto_id: 'nao-e-projeto', comandos: [{ op: 'clear_layers' }] })).isError, true);
      assert.equal((await tool(app, token(), 'aplicar_edicao', { projeto_id: projectId, documento: { schema: 1, canvas: { format: 'free', width: 9999, height: 100 } } })).isError, true);
      const tooMany = await tool(app, token(), 'aplicar_edicao', { projeto_id: projectId, documento: { schema: 1, layers: Array.from({ length: 51 }, (_, i) => ({ id: 'c' + i, type: 'shape', shape: 'rect', x: 0, y: 0, width: 1, height: 1, fill: '#000000' })) } });
      assert.equal(tooMany.isError, true);
      assert.match(tooMany.text, /50 camadas/);
      const seen = await tool(app, token(), 'ver_projeto', { projeto_id: projectId });
      assert.equal(seen.data.versoes.filter((item) => item.tipo === 'camadas').length, 1, 'edições inválidas não criam versão');
      assert.equal(seen.data.composicao_atual.documento.layers.length, 2);
      assert.equal(seen.data.versoes[0].por, 'staff@gc.test');
    });

    await t.test('anexar_imagem (logo por link) e criar_projeto (envio por link) usados como camada', async () => {
      const prepared = await tool(app, token(), 'anexar_imagem', { projeto_id: projectId, nome: '[TESTE] logo', tipo_imagem: 'png' });
      assert.equal(prepared.isError, false, prepared.text);
      assert.ok(prepared.data.enviar_imagem_por_link.url.startsWith(supaUrl));
      const logo = await sharp({ create: { width: 300, height: 300, channels: 4, background: '#ff00ff' } }).png().toBuffer();
      await put(prepared.data.enviar_imagem_por_link, logo, 'image/png');
      const assetId = prepared.data.anexo_id;
      const seen = await tool(app, token(), 'ver_projeto', { projeto_id: projectId });
      assert.equal(seen.data.anexos.find((item) => item.id === assetId).estado, 'ready', 'ver_projeto confirma o envio sozinho');
      const edited = await tool(app, token(), 'aplicar_edicao', { projeto_id: projectId, nota: '[TESTE] logo', comandos: [{ op: 'image', id: 'logo', source: { kind: 'asset', id: assetId }, x: 80, y: 3, width: 15, height: 12, fit: 'contain' }] });
      assert.equal(edited.isError, false, edited.text);
      const missing = await tool(app, token(), 'aplicar_edicao', { projeto_id: projectId, comandos: [{ op: 'image', source: { kind: 'asset', id: '00000000-0000-4000-8000-000000000000' }, x: 1, y: 1, width: 10, height: 10 }] });
      assert.equal(missing.isError, true);
      const fresh = await tool(app, token(), 'criar_projeto', { nome: '[TESTE] projeto vazio', tipo_imagem: 'jpeg' });
      assert.equal(fresh.isError, false, fresh.text);
      projects.add(fresh.data.projeto_id);
      assert.match(fresh.data.pagina_para_a_pessoa_enviar, /\/enviar\/[a-z0-9-]+$/);
      await put(fresh.data.enviar_imagem_por_link, await photo(800, 600), 'image/jpeg');
      const viewed = await tool(app, token(), 'ver_projeto', { projeto_id: fresh.data.projeto_id });
      assert.equal(viewed.data.projeto.tem_entrada, true);
      assert.equal(viewed.images.length, 1);
      // página de envio do celular e rotas de apoio
      assert.equal((await fetch(app.base + '/enviar/' + fresh.data.projeto_id)).status, 401);
      const uploadPage = await fetch(app.base + '/enviar/' + fresh.data.projeto_id, { headers: staff });
      assert.equal(uploadPage.status, 200);
      assert.match(await uploadPage.text(), /Enviar imagem para o projeto/);
      const summary = await (await fetch(app.base + '/api/projetos/' + fresh.data.projeto_id + '/resumo', { headers: staff })).json();
      assert.equal(summary.hasEntrance, true);
    });

    await t.test('desfazer e restaurar_versao criam versões novas sem perder o histórico', async () => {
      const before = await tool(app, token(), 'ver_projeto', { projeto_id: projectId });
      const renders = before.data.versoes.filter((item) => item.tipo === 'camadas');
      assert.equal(renders.length, 2);
      const undone = await tool(app, token(), 'desfazer', { projeto_id: projectId });
      assert.equal(undone.isError, false, undone.text);
      assert.ok(undone.data.nova_versao.chave);
      assert.equal(undone.images.length, 1);
      const afterUndo = await tool(app, token(), 'ver_projeto', { projeto_id: projectId });
      assert.equal(afterUndo.data.composicao_atual.documento.layers.length, 2, 'volta para a composição anterior (sem o logo)');
      assert.equal(afterUndo.data.versoes.length, before.data.versoes.length + 1);
      const restored = await tool(app, token(), 'restaurar_versao', { projeto_id: projectId, chave: firstKey });
      assert.equal(restored.isError, false, restored.text);
      assert.ok(restored.data.links.resultado.url);
      assert.equal((await tool(app, token(), 'restaurar_versao', { projeto_id: projectId, chave: 'PM-inexistente-inexistent' })).isError, true);
      assert.equal((await tool(app, token(), 'restaurar_versao', { projeto_id: projectId })).isError, true);
      const fresh = await tool(app, token(), 'importar_imagem_url', { url: 'https://cdn.exemplo.com/outra.png', nome: '[TESTE] só uma' });
      projects.add(fresh.data.projeto_id);
      assert.equal((await tool(app, token(), 'desfazer', { projeto_id: fresh.data.projeto_id })).isError, true, 'sem edição anterior');
    });

    await t.test('fluxo de revisão marcada: pendencias, ler_revisao e devolver_resultado (link de envio e url)', async () => {
      // O editor gera a chave sem reenviar a imagem (o servidor copia dentro do armazenamento).
      const prepared = await (await fetch(app.base + '/api/projetos/upload-link', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ review: review('[TESTE] arte.png', { elements: [] }), contentType: 'image/png' }) })).json();
      projects.add(prepared.projectId);
      await put(prepared.upload, png, 'image/png');
      assert.equal((await fetch(app.base + `/api/projetos/${prepared.projectId}/imagem/confirmar`, { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: 'image/png' }) })).status, 200);
      const made = await fetch(app.base + '/api/revisoes', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ review: review('[TESTE] arte.png'), projectId: prepared.projectId }) });
      assert.equal(made.status, 201, await made.clone().text());
      const key = (await made.json()).key;
      const pending = await tool(app, token(), 'pendencias');
      const mine = pending.data.pendencias.find((item) => item.chave === key);
      assert.ok(mine, 'a revisão aparece nas pendências');
      assert.equal(mine.instrucao_geral, 'trocar o fundo');
      const read = await tool(app, token(), 'ler_revisao', { chave: key });
      assert.equal(read.isError, false, read.text);
      assert.equal(read.data.revisao.generalInstruction, 'trocar o fundo');
      assert.equal(read.data.ja_tem_resultado, false);
      assert.ok(read.data.links.original.url.startsWith(supaUrl));
      assert.equal((await tool(app, token(), 'ler_revisao', { chave: 'PM-curta' })).isError, true);
      const linkStep = await tool(app, token(), 'devolver_resultado', { chave: key, tipo_imagem: 'png' });
      assert.equal(linkStep.isError, false, linkStep.text);
      const revised = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#00aa00' } }).png().toBuffer();
      await put(linkStep.data.enviar_imagem_por_link, revised, 'image/png');
      const confirmed = await tool(app, token(), 'devolver_resultado', { chave: key, tipo_imagem: 'png', confirmar: true });
      assert.equal(confirmed.isError, false, confirmed.text);
      assert.equal(confirmed.data.devolvido, true);
      const result = await fetch(confirmed.data.links.resultado.url);
      assert.equal((await sharp(Buffer.from(await result.arrayBuffer())).metadata()).width, 64);
      assert.equal((await tool(app, token(), 'pendencias')).data.pendencias.some((item) => item.chave === key), false);
      // por URL
      const second = await (await fetch(app.base + '/api/revisoes', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ review: review('[TESTE] arte.png', { generalInstruction: 'segunda' }), projectId: prepared.projectId }) })).json();
      const byUrl = await tool(app, token(), 'devolver_resultado', { chave: second.key, url: 'https://cdn.exemplo.com/revisada.jpg' });
      assert.equal(byUrl.isError, false, byUrl.text);
      assert.equal((await tool(app, token(), 'devolver_resultado', { chave: second.key, url: 'https://cdn.exemplo.com/outra-revisada.png' })).isError, true, 'só um resultado por chave (bytes diferentes)');
      const links = await tool(app, token(), 'obter_links', { projeto_id: prepared.projectId, chave: second.key, qual: 'ambos' });
      assert.equal(links.isError, false, links.text);
      assert.ok(links.data.links.original && links.data.links.resultado);
      const entranceLink = await tool(app, token(), 'obter_links', { projeto_id: prepared.projectId });
      assert.ok(entranceLink.data.links.entrada.url);
    });

    await t.test('Conexões de IA: lista, uso registrado, revogação derruba o token; tokens PMT não gerenciam conexões', async () => {
      const list = await (await fetch(app.base + '/api/conexoes', { headers: staff })).json();
      assert.ok(list.connections.length >= 1);
      assert.ok(list.log.length >= 1 && list.log.every((entry) => entry.at && entry.client && entry.tool));
      const fullLog = await app.storage.listMcpLog({ userId: 'teste-staff-1', limit: 500 });
      assert.ok(fullLog.some((entry) => entry.tool === 'aplicar_edicao' && entry.ok === true));
      assert.ok(fullLog.some((entry) => entry.tool === 'aplicar_edicao' && entry.ok === false), 'erros também ficam no registro');
      assert.ok(fullLog.every((entry) => entry.user_email === 'staff@gc.test' && entry.client));
      assert.equal((await fetch(app.base + '/api/conexoes', { headers: { 'X-Pixelmate': '1' } })).status, 401);
      assert.equal((await fetch(app.base + '/api/conexoes', { headers: cliente })).status, 403);
      const pmt = await (await fetch(app.base + '/api/tokens', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '[TESTE] pmt' }) })).json();
      assert.equal((await fetch(app.base + '/api/conexoes', { headers: { Authorization: 'Bearer ' + pmt.token } })).status, 403);
      const extra = await oauthTokens(app, { name: '[TESTE] Outra IA' });
      clients.add(extra.clientId);
      const grants = (await (await fetch(app.base + '/api/conexoes', { headers: staff })).json()).connections;
      const target = grants.find((item) => item.name === '[TESTE] Outra IA');
      assert.ok(target);
      assert.equal((await rpc(app, extra.access_token, 'tools/list')).status, 200);
      assert.equal((await fetch(app.base + '/api/conexoes/' + target.grantId, { method: 'DELETE', headers: staff })).status, 200);
      assert.equal((await rpc(app, extra.access_token, 'tools/list')).status, 401, 'conexão revogada');
      assert.equal((await fetch(app.base + '/api/conexoes/' + target.grantId, { method: 'DELETE', headers: staff })).status, 404);
      assert.equal((await rpc(app, token(), 'tools/list')).status, 200, 'as outras conexões continuam');
    });

    await t.test('saiu da equipe: o token da IA, o refresh e o token PMT deixam de valer na hora', async () => {
      const pmt = await (await fetch(app.base + '/api/tokens', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '[TESTE] pmt2' }) })).json();
      const bearer = { Authorization: 'Bearer ' + pmt.token };
      assert.equal((await fetch(app.base + '/api/projetos', { headers: bearer })).status, 200);
      const victim = await oauthTokens(app, { name: '[TESTE] Saiu' });
      clients.add(victim.clientId);
      assert.equal((await rpc(app, victim.access_token, 'tools/list')).status, 200);
      app.auth.demoted.add('teste-staff-1');
      try {
        assert.equal((await rpc(app, victim.access_token, 'tools/list')).status, 401);
        assert.equal((await fetch(app.base + '/api/projetos', { headers: bearer })).status, 401);
        const refreshed = await fetch(app.base + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: victim.refresh_token, client_id: victim.clientId }) });
        assert.equal(refreshed.status, 400);
      } finally {
        app.auth.demoted.delete('teste-staff-1');
      }
      assert.equal((await fetch(app.base + '/api/projetos', { headers: bearer })).status, 200, 'voltou à equipe: o token volta a valer');
    });

    await t.test('limpeza periódica: projeto e anexo criados por link e nunca confirmados somem (com os arquivos)', async () => {
      const orphan = await (await fetch(app.base + '/api/projetos/upload-link', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ review: review('[TESTE] orfao.png'), contentType: 'image/png' }) })).json();
      projects.add(orphan.projectId);
      await put(orphan.upload, png, 'image/png'); // enviou, mas ninguém confirmou
      const keeper = await tool(app, token(), 'criar_projeto', { nome: '[TESTE] recente sem envio', tipo_imagem: 'png' });
      projects.add(keeper.data.projeto_id);
      const pendingAsset = await tool(app, token(), 'anexar_imagem', { projeto_id: projectId, nome: '[TESTE] anexo orfao', tipo_imagem: 'png' });
      await put(pendingAsset.data.enviar_imagem_por_link, png, 'image/png');
      const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
      await sb.from('pixelmate_projects').update({ created_at: old }).eq('id', orphan.projectId);
      await sb.from('pixelmate_assets').update({ created_at: old }).eq('id', pendingAsset.data.anexo_id);
      const before = await sb.storage.from('pixelmate').list('projetos/' + orphan.projectId);
      assert.ok(before.data.length >= 1, 'o arquivo solto existe antes da limpeza');
      const done = await app.storage.cleanupOrphans({ olderThanMs: 24 * 3600_000 });
      assert.ok(done.projects >= 1);
      assert.ok(done.assets >= 1);
      assert.equal((await sb.from('pixelmate_projects').select('id').eq('id', orphan.projectId)).data.length, 0);
      assert.equal((await sb.from('pixelmate_assets').select('id').eq('id', pendingAsset.data.anexo_id)).data.length, 0);
      assert.equal((await sb.storage.from('pixelmate').list('projetos/' + orphan.projectId)).data.length, 0, 'o arquivo do bucket também foi removido');
      assert.equal((await sb.from('pixelmate_projects').select('id').eq('id', keeper.data.projeto_id)).data.length, 1, 'projeto recente fica');
      assert.equal((await sb.from('pixelmate_projects').select('id').eq('id', projectId)).data.length, 1, 'projeto com imagem fica');
    });

    await t.test('o endereço interno do Supabase nunca aparece nas respostas do MCP', async () => {
      const seen = await rpc(app, token(), 'tools/call', { name: 'ver_projeto', arguments: { projeto_id: projectId } });
      assert.ok(!JSON.stringify(seen.body).includes('kong'));
      assert.ok(!JSON.stringify(seen.body).includes('http://kong:8000'));
    });
  } finally {
    // Apaga tudo que o teste criou (projetos, arquivos, anexos, OAuth, tokens, registro de uso).
    for (const id of projects) await app.storage.removeProject(id).catch(() => {});
    await sb.from('pixelmate_tokens').delete().in('user_id', userIds).then(() => {}, () => {});
    for (const id of userIds) await app.storage.purgeUserData({ userId: id, clientIds: [...clients] }).catch(() => {});
    const leftovers = await sb.from('pixelmate_oauth_clients').select('client_id').like('name', '[TESTE]%');
    for (const row of leftovers.data ?? []) await sb.from('pixelmate_oauth_clients').delete().eq('client_id', row.client_id);
    await app.close();
  }
});

test('após os testes não sobra nenhum dado [TESTE] no Supabase', { skip: !(supaUrl && supaKey) }, async () => {
  const sb = createClient(supaUrl, supaKey, { auth: { persistSession: false } });
  for (const table of ['pixelmate_projects', 'pixelmate_versions', 'pixelmate_assets', 'pixelmate_compositions', 'pixelmate_oauth_clients', 'pixelmate_oauth_codes', 'pixelmate_mcp_tokens', 'pixelmate_mcp_log', 'pixelmate_tokens']) {
    const { count, error } = await sb.from(table).select('*', { count: 'exact', head: true });
    assert.equal(error, null, table);
    assert.equal(count, 0, table + ' deveria estar vazia');
  }
  const objects = await sb.storage.from('pixelmate').list('projetos', { limit: 100 });
  assert.equal(objects.data.length, 0, 'bucket sem arquivos de teste');
});
