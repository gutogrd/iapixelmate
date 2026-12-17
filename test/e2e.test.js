import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createStorage } from '../storage.js';
import { png, png2, review } from './helpers.js';

const supaUrl = process.env.PIXELMATE_TEST_SUPABASE_URL;
const supaKey = process.env.PIXELMATE_TEST_SUPABASE_KEY;
const staff = { 'X-Test-User': 'staff', 'X-Pixelmate': '1' };
const staff2 = { 'X-Test-User': 'staff2', 'X-Pixelmate': '1' };
const cliente = { 'X-Test-User': 'cliente', 'X-Pixelmate': '1' };

async function start(extraEnv = {}, mode = 'disk', authOptions) {
  const dir = await mkdtemp(join(tmpdir(), 'pixelmate-e2e-'));
  const env = {
    HOST: '127.0.0.1', PIXELMATE_AUTH: 'test', PIXELMATE_TEST_AUTH: '1', PIXELMATE_STORAGE: mode,
    PIXELMATE_DATA_DIR: join(dir, 'dados'), REVIEW_DIR: undefined,
    ...(mode === 'supabase' ? { PIXELMATE_SUPABASE_URL: supaUrl, PIXELMATE_SUPABASE_SERVICE_KEY: supaKey, PIXELMATE_SUPABASE_PUBLIC_URL: supaUrl } : {}),
    ...extraEnv,
  };
  if (env.REVIEW_DIR === undefined) delete env.REVIEW_DIR;
  const config = loadConfig(env);
  const storage = createStorage(env);
  const app = createApp({ config, storage, authOptions });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const close = async () => {
    await new Promise((resolve) => app.server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  };
  return { base, storage, config, close, dir };
}

function multipart(reviewData, bytes, name = '[TESTE] arte.png', extra = {}) {
  const form = new FormData();
  form.set('review', JSON.stringify(reviewData));
  form.set('image', new Blob([bytes], { type: 'image/png' }), name);
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  return form;
}

const json = async (response) => response.json();

async function fullFlow(t, mode) {
  const app = await start({ PIXELMATE_KEY_TTL_DAYS: '1' }, mode);
  const created = [];
  try {
    await t.test('sem login: raiz redireciona para a Central e nada do editor abre', async () => {
      const root = await fetch(app.base + '/', { redirect: 'manual' });
      assert.equal(root.status, 302);
      const where = new URL(root.headers.get('location'));
      assert.equal(where.origin + where.pathname, 'https://app.estrategiagc.com.br/login');
      assert.equal(where.searchParams.get('next'), app.base + '/');
      assert.equal((await fetch(app.base + '/editor.js')).status, 401);
      assert.equal((await fetch(app.base + '/editor.js')).status, 401);
      for (const gone of ['/demo/cafe-da-serra.jpg', '/demo/marcacoes.json']) assert.equal((await fetch(app.base + gone, { headers: staff })).status, 404, gone + ' foi removido');
      const api = await fetch(app.base + '/api/projetos', { headers: { 'X-Pixelmate': '1' } });
      assert.equal(api.status, 401);
      assert.equal((await json(api)).login, 'https://app.estrategiagc.com.br/login');
      assert.equal((await fetch(app.base + '/api/me')).status, 401);
      assert.equal((await fetch(app.base + '/healthz')).status, 200);
    });

    await t.test('login sem ser da equipe: bloqueado em tudo', async () => {
      const root = await fetch(app.base + '/', { headers: cliente });
      assert.equal(root.status, 403);
      assert.match(await root.text(), /Sem acesso/);
      assert.equal((await fetch(app.base + '/api/projetos', { headers: cliente })).status, 403);
      assert.equal((await fetch(app.base + '/api/me', { headers: cliente })).status, 403);
      assert.equal((await fetch(app.base + '/api/tokens', { headers: cliente })).status, 403);
    });

    await t.test('equipe entra: editor abre e mostra quem é', async () => {
      const root = await fetch(app.base + '/', { headers: staff });
      assert.equal(root.status, 200);
      const html = await root.text();
      assert.match(html, /IA Pixelmate/);
      assert.match(html, /account\.js/);
      assert.equal((await fetch(app.base + '/account.js', { headers: staff })).status, 200);
      const me = await json(await fetch(app.base + '/api/me', { headers: staff }));
      assert.equal(me.email, 'staff@gc.test');
    });

    let key;
    let projectId;
    await t.test('projeto [TESTE]: criar, rascunho, gerar chave, ler pela chave, devolver, histórico, restaurar', async () => {
      const data = review();
      const made = await fetch(app.base + '/api/projetos', { method: 'POST', headers: staff, body: multipart(data, png) });
      assert.equal(made.status, 201);
      projectId = (await json(made)).projectId;
      created.push(projectId);
      const draft = await fetch(app.base + '/api/projetos/' + projectId, {
        method: 'PUT', headers: { ...staff, 'Content-Type': 'application/json' },
        body: JSON.stringify({ review: { ...data, generalInstruction: 'rascunho novo' }, source: null }),
      });
      assert.equal(draft.status, 200);
      assert.equal((await json(await fetch(app.base + '/api/projetos/' + projectId, { headers: staff }))).review.generalInstruction, 'rascunho novo');
      // a rota de PUT sem cabeçalho de navegador é recusada (proteção CSRF)
      assert.equal((await fetch(app.base + '/api/projetos/' + projectId, { headers: { 'X-Test-User': 'staff' } })).status, 403);

      const locked = await fetch(app.base + '/api/revisoes', {
        method: 'POST', headers: staff2, body: multipart({ ...data, generalInstruction: 'trocar o fundo' }, png, '[TESTE] arte.png', { projectId }),
      });
      assert.equal(locked.status, 201);
      key = (await json(locked)).key;
      assert.match(key, /^PM-/);

      // a partir daqui só com a chave (como o plugin/ChatGPT), sem login
      const bearer = { Authorization: 'Bearer ' + key };
      const reviewRes = await fetch(app.base + '/api/revisoes', { headers: bearer });
      assert.equal(reviewRes.status, 200);
      assert.equal((await json(reviewRes)).generalInstruction, 'trocar o fundo');
      const original = await fetch(app.base + '/api/revisoes/imagem', { headers: bearer, redirect: 'manual' });
      if (mode === 'supabase') {
        assert.equal(original.status, 302, 'download vai por link assinado, não pelo container');
        const location = original.headers.get('location');
        assert.ok(location.startsWith(supaUrl + '/storage/v1/object/sign/'));
        assert.ok(!location.includes('kong'));
        assert.ok(Buffer.from(await (await fetch(location)).arrayBuffer()).equals(png));
      } else {
        assert.ok(Buffer.from(await original.arrayBuffer()).equals(png));
      }
      assert.equal((await fetch(app.base + '/api/revisoes/resultado', { headers: bearer })).status, 404);
      const sent = await fetch(app.base + '/api/revisoes/resultado', { method: 'POST', headers: { ...bearer, 'Content-Type': 'image/png' }, body: png2 });
      assert.equal(sent.status, 200);
      assert.equal((await fetch(app.base + '/api/revisoes/resultado', { method: 'POST', headers: { ...bearer, 'Content-Type': 'image/png' }, body: png2 })).status, 200);
      assert.equal((await fetch(app.base + '/api/revisoes/resultado', { method: 'POST', headers: { ...bearer, 'Content-Type': 'image/png' }, body: Buffer.concat([png2, Buffer.from('x')]) })).status, 409);
      assert.equal((await fetch(app.base + '/api/revisoes/resultado', { method: 'POST', headers: { ...bearer, 'Content-Type': 'image/jpeg' }, body: png2 })).status, 415);
      assert.equal((await fetch(app.base + '/api/revisoes/resultado', { method: 'HEAD', headers: bearer })).status, 200);
      const result = await fetch(app.base + '/api/revisoes/resultado', { headers: bearer, redirect: mode === 'supabase' ? 'follow' : 'manual' });
      assert.ok(Buffer.from(await result.arrayBuffer()).equals(png2));

      const history = await json(await fetch(app.base + '/api/projetos', { headers: staff }));
      const project = history.projects.find((item) => item.id === projectId);
      assert.equal(project.versions.length, 1);
      assert.equal(project.versions[0].applied, true);
      assert.equal(project.versions[0].createdBy.email, 'staff2@gc.test', 'grava quem gerou a chave');
      assert.equal(project.createdBy.email, 'staff@gc.test', 'grava quem criou o projeto');

      const restore = await fetch(app.base + '/api/revisoes/ativa', { method: 'POST', headers: { ...bearer, 'X-Pixelmate-Version': 'resultado' } });
      assert.equal(restore.status, 200);
      const reopened = await json(await fetch(app.base + '/api/projetos/' + projectId, { headers: staff }));
      assert.ok(reopened.review);
    });

    await t.test('chave expira em 1 dia: só a chave é recusada, equipe logada ainda abre o histórico', async () => {
      const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
      if (mode === 'disk') {
        const path = join(app.dir, 'dados', 'projetos', projectId, 'versoes', key, 'versao.json');
        const version = JSON.parse(await readFile(path, 'utf8'));
        await writeFile(path, JSON.stringify({ ...version, date: old }));
      } else {
        const { createClient } = await import('@supabase/supabase-js');
        const sb = createClient(supaUrl, supaKey, { auth: { persistSession: false } });
        await sb.from('pixelmate_versions').update({ created_at: old }).eq('key', key);
      }
      const bearer = { Authorization: 'Bearer ' + key };
      const expired = await fetch(app.base + '/api/revisoes', { headers: bearer });
      assert.equal(expired.status, 401);
      assert.match((await json(expired)).error, /expirou/);
      assert.equal((await fetch(app.base + '/api/revisoes/imagem', { headers: bearer })).status, 401);
      assert.equal((await fetch(app.base + '/api/revisoes', { headers: { ...bearer, ...staff } })).status, 200);
      assert.equal((await fetch(app.base + '/api/revisoes', { headers: { ...bearer, ...cliente } })).status, 401);
    });

    await t.test('token pessoal do plugin: cria projeto sem sessão, expira/revoga, só o dono gerencia', async () => {
      const made = await fetch(app.base + '/api/tokens', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '[TESTE] meu plugin' }) });
      assert.equal(made.status, 201);
      const { token, id } = await json(made);
      assert.match(token, /^PMT-[A-Za-z0-9_-]{32}$/);
      const bearer = { Authorization: 'Bearer ' + token, 'X-Pixelmate': '1' };
      const list = await json(await fetch(app.base + '/api/tokens', { headers: staff }));
      assert.equal(list.tokens.length, 1);
      assert.ok(!JSON.stringify(list).includes(token), 'o valor do token não é listado de novo');
      assert.equal((await json(await fetch(app.base + '/api/tokens', { headers: staff2 }))).tokens.length, 0);

      const viaToken = await fetch(app.base + '/api/projetos', { method: 'POST', headers: bearer, body: multipart(review('[TESTE] token.png'), png, '[TESTE] token.png') });
      assert.equal(viaToken.status, 201);
      created.push((await json(viaToken)).projectId);
      assert.equal((await fetch(app.base + '/api/projetos', { headers: bearer })).status, 200);
      assert.equal((await fetch(app.base + '/api/tokens', { headers: bearer })).status, 403, 'token não gerencia tokens');
      assert.equal((await fetch(app.base + '/api/tokens/' + id, { method: 'DELETE', headers: staff2 })).status, 404);
      assert.equal((await fetch(app.base + '/api/tokens/' + id, { method: 'DELETE', headers: staff })).status, 200);
      assert.equal((await fetch(app.base + '/api/projetos', { headers: bearer })).status, 401, 'revogado');
      const fake = await fetch(app.base + '/api/projetos', { headers: { Authorization: 'Bearer PMT-' + 'a'.repeat(32), 'X-Pixelmate': '1' } });
      assert.equal(fake.status, 401);
      await app.storage.removeTokensOf('teste-staff-1');
    });

    if (mode === 'supabase') {
      await t.test('links assinados pela API: baixar e devolver resultado sem bytes pelo container', async () => {
        const first = await fetch(app.base + '/api/projetos', { method: 'POST', headers: staff, body: multipart(review('[TESTE] link-api.png'), png, '[TESTE] link-api.png') });
        const pid = (await json(first)).projectId;
        created.push(pid);
        const locked = await json(await fetch(app.base + '/api/revisoes', { method: 'POST', headers: staff, body: multipart(review('[TESTE] link-api.png'), png, '[TESTE] link-api.png', { projectId: pid }) }));
        const bearer = { Authorization: 'Bearer ' + locked.key };
        const links = await json(await fetch(app.base + '/api/revisoes/links', { headers: bearer }));
        assert.equal(links.resultado, null);
        assert.ok(links.original.downloadUrl.startsWith(supaUrl + '/storage/v1/'));
        assert.ok(!JSON.stringify(links).includes('kong'));
        const dl = await fetch(links.original.downloadUrl);
        assert.match(dl.headers.get('content-disposition'), /attachment/);
        assert.ok(Buffer.from(await dl.arrayBuffer()).equals(png));

        const up = await json(await fetch(app.base + '/api/revisoes/resultado/link', { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: 'image/png' }) }));
        assert.equal(up.method, 'PUT');
        assert.ok(up.url.startsWith(supaUrl) && !up.url.includes('kong'));
        assert.equal((await fetch(up.url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: png2 })).status, 200);
        const done = await fetch(app.base + '/api/revisoes/resultado/confirmar', { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: 'image/png' }) });
        assert.equal(done.status, 200);
        const again = await fetch(app.base + '/api/revisoes/resultado/link', { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: 'image/png' }) });
        assert.equal(again.status, 409);
        const after = await json(await fetch(app.base + '/api/revisoes/links', { headers: bearer }));
        assert.ok(Buffer.from(await (await fetch(after.resultado.downloadUrl)).arrayBuffer()).equals(png2), 'resultado disponível em qualquer dispositivo logado/por link');
        assert.equal((await fetch(app.base + '/api/revisoes/resultado/link', { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: 'image/gif' }) })).status, 400);

        // novo projeto com a imagem subindo por link
        const proj = await fetch(app.base + '/api/projetos/upload-link', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ review: review('[TESTE] por-link.png'), contentType: 'image/png' }) });
        assert.equal(proj.status, 201);
        const { projectId: np, upload } = await json(proj);
        created.push(np);
        assert.equal((await fetch(upload.url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: png })).status, 200);
        const conf = await fetch(app.base + '/api/projetos/' + np + '/imagem/confirmar', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: 'image/png' }) });
        assert.equal(conf.status, 200);
        const pl = await json(await fetch(app.base + '/api/projetos/' + np + '/links', { headers: staff }));
        assert.ok(Buffer.from(await (await fetch(pl.entrance.url)).arrayBuffer()).equals(png));
        assert.equal((await fetch(app.base + '/api/projetos/' + np + '/imagem', { headers: staff, redirect: 'manual' })).status, 302);
      });
    } else {
      await t.test('links assinados no modo disco: 501 e o editor cai nas rotas do app', async () => {
        const bearer = { Authorization: 'Bearer ' + key };
        // chave vencida: usa a sessão da equipe
        assert.equal((await fetch(app.base + '/api/revisoes/links', { headers: { ...bearer, ...staff } })).status, 501);
      });
    }
  } finally {
    for (const id of created) await app.storage.removeProject(id).catch(() => {});
    await app.close();
  }
}

test('ponta a ponta (disco)', async (t) => { await fullFlow(t, 'disk'); });
test('ponta a ponta (Supabase da VPS)', { skip: !(supaUrl && supaKey) }, async (t) => { await fullFlow(t, 'supabase'); });

test('limite por IP: chaves inválidas bloqueiam depois de algumas tentativas', async () => {
  const app = await start({ PIXELMATE_RATE_FAILURES: '5' });
  try {
    for (let i = 0; i < 5; i++) {
      assert.equal((await fetch(app.base + '/api/revisoes', { headers: { Authorization: 'Bearer PM-' + String(i).repeat(22) } })).status, 404);
    }
    const blocked = await fetch(app.base + '/api/revisoes', { headers: { Authorization: 'Bearer PM-' + 'z'.repeat(22) } });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    // o bloqueio vale para o IP, inclusive para a equipe logada nas rotas de chave/token
    assert.equal((await fetch(app.base + '/api/projetos', { headers: staff })).status, 429);
    assert.equal((await fetch(app.base + '/', { redirect: 'manual' })).status, 302, 'páginas não são afetadas');
  } finally {
    await app.close();
  }
});

test('IP vem do último X-Forwarded-For só com TRUST_PROXY (não dá para forjar para escapar do limite)', async () => {
  const app = await start({ PIXELMATE_RATE_FAILURES: '2', TRUST_PROXY: '1' });
  try {
    const bad = (forwarded) => fetch(app.base + '/api/revisoes', { headers: { Authorization: 'Bearer PM-' + 'q'.repeat(22), 'X-Forwarded-For': forwarded } });
    assert.equal((await bad('1.1.1.1, 9.9.9.9')).status, 404);
    assert.equal((await bad('2.2.2.2, 9.9.9.9')).status, 404);
    assert.equal((await bad('3.3.3.3, 9.9.9.9')).status, 429);
    assert.equal((await bad('3.3.3.3, 8.8.8.8')).status, 404, 'outro IP real, outra conta');
  } finally {
    await app.close();
  }
});

test('modo de teste do login nunca existe em produção', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', PIXELMATE_AUTH: 'test', PIXELMATE_TEST_AUTH: '1' }), /só existe fora de produção/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', PIXELMATE_TEST_AUTH: '1', CORE_SUPABASE_URL: 'x', CORE_SUPABASE_ANON_KEY: 'y' }), /não pode existir em produção/);
  assert.throws(() => loadConfig({ PIXELMATE_AUTH: 'test' }), /só existe fora de produção/);
  assert.throws(() => loadConfig({ HOST: '0.0.0.0' }), /só pode escutar em 127\.0\.0\.1/);
  assert.throws(() => loadConfig({ PIXELMATE_AUTH: 'core' }), /CORE_SUPABASE_URL/);
  assert.equal(loadConfig({}).authMode, 'none');
  assert.equal(loadConfig({}).storageMode, 'disk');
  assert.equal(loadConfig({}).keyTtlDays, 0, 'modo local em disco não expira chaves');
  assert.equal(loadConfig({ PIXELMATE_SUPABASE_URL: 'http://kong:8000', CORE_SUPABASE_URL: 'a', CORE_SUPABASE_ANON_KEY: 'b', CORE_SUPABASE_SERVICE_KEY: 'c' }).keyTtlDays, 7);
  assert.throws(() => loadConfig({ CORE_SUPABASE_URL: 'a', CORE_SUPABASE_ANON_KEY: 'b' }), /CORE_SUPABASE_SERVICE_KEY/);
});

test('login da GC (cookie gc-auth): regras de acesso com o Supabase do Core simulado', async () => {
  const calls = [];
  const clientFactory = async (options) => {
    const cookies = options.cookies.getAll();
    const value = cookies.find((cookie) => cookie.name === 'gc-auth')?.value;
    assert.equal(options.cookieOptions.name, 'gc-auth');
    assert.equal(options.cookieOptions.domain, '.estrategiagc.com.br');
    if (value === 'lixo') return { auth: { getUser: async () => { throw new Error('Invalid UTF-8 sequence'); } } };
    if (value === 'rede') return { auth: { getUser: async () => ({ data: { user: null }, error: Object.assign(new Error('fetch failed'), { name: 'AuthRetryableFetchError', status: 0 }) }) } };
    const users = { staff: ['u1', 'admin'], colab: ['u3', 'colaborador'], cliente: ['u2', 'client'], expirada: ['u4', 'admin'] };
    return {
      auth: {
        getUser: async () => {
          calls.push(value);
          if (value === 'expirada') options.cookies.setAll([{ name: 'gc-auth', value: 'renovada', options: { path: '/', domain: '.estrategiagc.com.br', maxAge: 3600, sameSite: 'lax' } }]);
          return { data: { user: users[value] ? { id: users[value][0], email: value + '@gc.test', user_metadata: {} } : null } };
        },
      },
      from: () => ({ select: () => ({ eq: (_c, id) => ({ maybeSingle: async () => ({ data: Object.values(users).find((u) => u[0] === id) ? { role: Object.values(users).find((u) => u[0] === id)[1], full_name: 'Fulano' } : null }) }) }) }),
    };
  };
  const app = await start({
    PIXELMATE_AUTH: 'core', PIXELMATE_TEST_AUTH: undefined, CORE_SUPABASE_URL: 'https://core.test', CORE_SUPABASE_ANON_KEY: 'anon', CORE_SUPABASE_SERVICE_KEY: 'svc',
  }, 'disk', { clientFactory });
  try {
    const get = (path, cookie, headers = {}) => fetch(app.base + path, { redirect: 'manual', headers: { ...(cookie ? { Cookie: 'gc-auth=' + cookie } : {}), ...headers } });
    assert.equal((await get('/')).status, 302, 'sem cookie → Central');
    assert.equal((await get('/', 'invalido')).status, 302, 'cookie sem usuário → Central');
    assert.equal((await get('/', 'lixo')).status, 302, 'cookie ilegível → Central, não erro');
    assert.equal((await get('/', 'rede')).status, 503, 'Core fora do ar → indisponível');
    assert.equal((await get('/', 'cliente')).status, 403, 'não é equipe → sem acesso');
    assert.equal((await get('/api/projetos', 'cliente', { 'X-Pixelmate': '1' })).status, 403);
    assert.equal((await get('/', 'staff')).status, 200);
    assert.equal((await get('/', 'colab')).status, 200, 'colaborador também é equipe');
    assert.equal((await get('/api/projetos', 'staff', { 'X-Pixelmate': '1' })).status, 200);
    const renewed = await get('/', 'expirada');
    assert.equal(renewed.status, 200);
    assert.match(renewed.headers.get('set-cookie'), /gc-auth=renovada; Path=\/; Domain=\.estrategiagc\.com\.br; Max-Age=3600; Secure; SameSite=Lax/);
    // o cabeçalho de teste é ignorado fora do modo de teste
    assert.equal((await get('/', undefined, { 'X-Test-User': 'staff' })).status, 302);
    // cache curto: várias requisições seguidas validam o login uma vez
    const before = calls.filter((value) => value === 'staff').length;
    await get('/style.css', 'staff');
    await get('/style.css', 'staff');
    assert.equal(calls.filter((value) => value === 'staff').length, before);
  } finally {
    await app.close();
  }
});

async function pluginFlow(t, mode) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const script = new URL('../plugins/ia-pixelmate/skills/ia-pixelmate/scripts/pixelmate.mjs', import.meta.url).pathname;
  const app = await start({}, mode);
  const dir = await mkdtemp(join(tmpdir(), 'pixelmate-plugin-'));
  const created = [];
  try {
    const { token } = await json(await fetch(app.base + '/api/tokens', { method: 'POST', headers: { ...staff, 'Content-Type': 'application/json' }, body: '{"name":"[TESTE] plugin"}' }));
    const env = { ...process.env, PIXELMATE_URL: app.base, PIXELMATE_TOKEN: token };
    const call = async (...args) => JSON.parse((await run('node', [script, ...args], { env })).stdout);
    const image = join(dir, '[TESTE] plugin.png');
    await writeFile(image, png);
    const mapping = join(dir, 'm.json');
    await writeFile(mapping, JSON.stringify({ version: 1, elements: [{ id: 'a', label: 'A', x: 1, y: 1, width: 10, height: 10 }] }));

    const sent = await call('enviar', image, mapping);
    created.push(sent.projectId);
    assert.ok(sent.url.startsWith(app.base + '/?projeto='));
    const draft = await json(await fetch(app.base + '/api/projetos/' + sent.projectId, { headers: staff }));
    assert.equal(draft.review.elements.length, 1);
    // sem token, criar projeto é recusado
    await assert.rejects(run('node', [script, 'enviar', image], { env: { ...process.env, PIXELMATE_URL: app.base, PIXELMATE_TOKEN: '' } }), /Entre com o login|HTTP 401|Token/);

    const lock = await json(await fetch(app.base + '/api/revisoes', { method: 'POST', headers: staff, body: multipart({ version: 1, image: '[TESTE] plugin.png', elements: [], generalInstruction: 'mais brilho' }, png, '[TESTE] plugin.png', { projectId: sent.projectId }) }));
    const pending = await call('pendencias', sent.projectId);
    assert.equal(pending.pending[0].key, lock.key);
    const read = await call('ler', lock.key);
    assert.equal(read.review.generalInstruction, 'mais brilho');
    assert.ok((await readFile(read.original)).equals(png));
    const edited = join(dir, 'revisada.png');
    await writeFile(edited, png2);
    const back = await call('devolver', lock.key, edited);
    assert.equal(back.ready, true);
    assert.ok(back.url.includes(sent.projectId));
    const after = await call('pendencias', sent.projectId);
    assert.equal(after.pending.length, 0);
    const other = join(dir, 'outra.png');
    await writeFile(other, Buffer.concat([png2, Buffer.from('x')]));
    await assert.rejects(run('node', [script, 'devolver', lock.key, other], { env }), /já tem um resultado|HTTP 409/);
    // PIXELMATE_URL remoto precisa ser https
    await assert.rejects(run('node', [script, 'abrir'], { env: { ...process.env, PIXELMATE_URL: 'http://pixelmate.estrategiagc.com.br' } }), /https/);
  } finally {
    for (const id of created) await app.storage.removeProject(id).catch(() => {});
    await app.storage.removeTokensOf('teste-staff-1');
    await rm(dir, { recursive: true, force: true });
    await app.close();
  }
}

test('plugin (pixelmate.mjs) com token: enviar, pendências, ler, devolver (disco)', async (t) => { await pluginFlow(t, 'disk'); });
test('plugin (pixelmate.mjs) com token pelo Supabase: tudo por link assinado', { skip: !(supaUrl && supaKey) }, async (t) => { await pluginFlow(t, 'supabase'); });
