import { parseProject, reviewSelection } from './public/project.js';
import { hashToken, newToken } from './auth.js';
import { imageType, keyPattern, projectPattern } from './storage-common.js';

const maxImage = 30 * 1024 * 1024;
const maxProject = 1024 * 1024;
const maxBody = maxImage + maxProject + 16 * 1024;
const bigBody = 4 * 1024 * 1024;
const resultPath = '/api/revisoes/resultado';
const tokenRoute = /^\/api\/tokens(?:\/([0-9a-f-]{36}))?$/;
const maxTokensPerUser = 10;

function send(response, status, data, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(data));
}

async function requestBytes(request, limit) {
  if (Number(request.headers['content-length']) > limit) return;
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function audit(event, fields) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
}

async function jsonBody(request, limit = 64 * 1024) {
  const body = await requestBytes(request, limit);
  if (!body) return;
  try {
    return JSON.parse(body.toString('utf8') || '{}');
  } catch {
    return;
  }
}

const extensionNames = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

function fileName(imageName, suffix, extension) {
  const base = String(imageName || 'imagem').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'imagem';
  return `${base}-${suffix}.${extension}`;
}

/** API do IA Pixelmate. `ip` vem do servidor (já resolvido conforme TRUST_PROXY). */
export function createApi({ storage, auth, config, limiter, maxUploads = 1 }) {
  let migration;
  let bigUploads = 0;

  // Uploads grandes são limitados para caber no limite de memória do container.
  async function guarded(request, response, run) {
    const big = !(Number(request.headers['content-length']) < bigBody);
    if (!big) return run();
    if (bigUploads >= maxUploads) {
      return send(response, 503, { error: 'Muitos envios de imagem ao mesmo tempo. Tente de novo em instantes.' }, { 'Retry-After': '5' });
    }
    bigUploads++;
    try {
      return await run();
    } finally {
      bigUploads--;
    }
  }

  const loginHint = { login: config.loginUrl };

  /**
   * Quem está chamando em rotas de equipe: token pessoal (plugin) ou sessão da GC (navegador).
   * Devolve { user, via } ou já responde com 401/403/429 e devolve undefined.
   */
  async function principal(request, response, ip) {
    const wait = limiter.check(ip);
    if (wait) return void send(response, 429, { error: 'Muitas tentativas. Aguarde e tente de novo.' }, { 'Retry-After': String(wait) });
    const token = await auth.bearerToken(request, storage);
    if (token?.invalid) {
      limiter.fail(ip);
      return void send(response, 401, { error: 'Token do plugin inválido, expirado ou revogado. Gere outro no IA Pixelmate.' });
    }
    if (token) return { user: token.user, via: 'token' };
    const { user, failed } = await auth.session(request, response);
    if (!user) {
      return void send(response, failed ? 503 : 401,
        { error: failed ? 'Não foi possível validar o login agora.' : 'Entre com o login da GC.', ...loginHint });
    }
    if (!user.staff) return void send(response, 403, { error: 'Este login não tem acesso ao IA Pixelmate.' });
    if (request.headers['x-pixelmate'] !== '1' || request.headers['sec-fetch-site'] === 'cross-site') {
      return void send(response, 403, { error: 'Abra o IA Pixelmate para usar esta rota.' });
    }
    return { user, via: 'sessao' };
  }

  async function createRevision(request, response, who, draft = false) {
    const type = request.headers['content-type'] || '';
    if (request.headers['x-pixelmate'] !== '1' || request.headers['sec-fetch-site'] === 'cross-site') {
      return send(response, 403, { error: 'Abra o IA Pixelmate para gerar uma chave de revisão.' });
    }
    if (type.toLowerCase().startsWith('application/json') && !draft && storage.saveRevisionFromProject) {
      // Sem reenviar a imagem: o servidor copia, dentro do armazenamento, a imagem que o projeto já tem.
      const body = await jsonBody(request, maxProject + 1024);
      let review;
      try {
        review = reviewSelection(parseProject(body?.review));
        if (!review.image || (!review.generalInstruction && !review.elements.length) || !projectPattern.test(body?.projectId ?? '')) throw new Error('inválido');
      } catch {
        return send(response, 400, { error: 'Envie a revisão (com pelo menos um elemento ligado ou instrução geral) e o projectId.' });
      }
      const created = await storage.saveRevisionFromProject(review, body.projectId, who.user);
      audit('chave_gerada', { user: who.user.email, via: who.via, projeto: created.projectId });
      return send(response, 201, created);
    }
    if (!type.toLowerCase().startsWith('multipart/form-data;')) {
      return send(response, 415, { error: 'Formulário de revisão inválido.' });
    }
    return guarded(request, response, async () => {
      const payload = await requestBytes(request, maxBody);
      if (!payload) {
        return send(response, 413, { error: 'A imagem deve ter até 30 MB e o JSON até 1 MB.' });
      }
      let review;
      let image;
      let projectId;
      try {
        const form = await new Response(payload, { headers: { 'Content-Type': type } }).formData();
        const data = form.get('review');
        image = form.get('image');
        projectId = form.get('projectId');
        if (projectId !== null && typeof projectId !== 'string') {
          return send(response, 400, { error: 'Projeto inválido.' });
        }
        if (typeof data !== 'string' || Buffer.byteLength(data) > maxProject || !(image instanceof File)) {
          return send(response, 400, { error: 'Inclua a revisão e a imagem original.' });
        }
        review = parseProject(JSON.parse(data));
        if (!draft) review = reviewSelection(review);
        if (!review.image || (!draft && !review.generalInstruction && !review.elements.length)) {
          return send(response, 400, { error: 'Ligue pelo menos um elemento ou escreva uma instrução geral.' });
        }
      } catch {
        return send(response, 400, { error: 'Não foi possível ler a revisão enviada.' });
      }
      if (image.size > maxImage) return send(response, 413, { error: 'A imagem deve ter até 30 MB.' });
      const bytes = Buffer.from(await image.arrayBuffer());
      const detectedType = imageType(bytes);
      if (!detectedType || detectedType !== image.type) {
        return send(response, 415, { error: 'Escolha uma imagem PNG, JPEG ou WebP válida.' });
      }
      const created = draft
        ? await storage.createDraftProject(review, bytes, who.user)
        : await storage.saveRevision(review, bytes, projectId, who.user);
      audit(draft ? 'projeto_criado' : 'chave_gerada', { user: who.user.email, via: who.via, projeto: created.projectId });
      return send(response, 201, created);
    });
  }

  const signed = typeof storage.fileLink === 'function';
  const noLinks = (response) => send(response, 501, { error: 'Links assinados só existem com o armazenamento Supabase.' });

  function redirect(response, url) {
    response.writeHead(302, { Location: url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    response.end();
  }

  async function handleExtras(request, response, who, id, rest) {
    if (!storage.supportsAi) return send(response, 501, { error: 'Este recurso exige o armazenamento Supabase.' });
    if (rest === '/resumo' && request.method === 'GET') {
      const project = await storage.getProject(id);
      return send(response, 200, { id: project.id, name: project.name, hasEntrance: Boolean(project.entrancePath) });
    }
    if (request.method !== 'POST') return send(response, 404, { error: 'Rota não encontrada.' });
    const body = await jsonBody(request);
    if (!extensionNames[body?.contentType]) return send(response, 400, { error: 'Informe contentType PNG, JPEG ou WebP.' });
    if (rest === '/imagem/link') {
      return send(response, 200, { upload: await storage.renewEntranceUpload(id, body.contentType) });
    }
    if (rest === '/anexos') {
      const prepared = await storage.prepareAssetUpload(id, String(body.name ?? 'anexo'), body.contentType, who.user);
      audit('anexo_link_envio', { user: who.user.email, via: who.via, projeto: id });
      return send(response, 201, prepared);
    }
    const confirm = rest.match(/^\/anexos\/([0-9a-f-]{36})\/confirmar$/);
    if (confirm) return send(response, 200, await storage.confirmAssetUpload(id, confirm[1], body.contentType));
    return send(response, 404, { error: 'Rota não encontrada.' });
  }

  async function handleConnections(request, response, who) {
    if (!storage.supportsAi) return send(response, 501, { error: 'Este recurso exige o armazenamento Supabase.' });
    if (who.via !== 'sessao') return send(response, 403, { error: 'As conexões de IA só podem ser gerenciadas pelo navegador, com o login da GC.' });
    const id = request.url.match(/^\/api\/conexoes\/([0-9a-f-]{36})$/)?.[1];
    if (request.method === 'GET' && request.url === '/api/conexoes') {
      const [connections, log] = await Promise.all([storage.listMcpGrants(who.user.id), storage.listMcpLog({ userId: who.user.id, limit: 20 })]);
      return send(response, 200, { connections, log });
    }
    if (request.method === 'DELETE' && id) {
      const count = await storage.revokeMcpGrant(id, who.user.id);
      if (count) audit('conexao_ia_revogada', { user: who.user.email, conexao: id });
      return send(response, count ? 200 : 404, count ? { revoked: true } : { error: 'Conexão não encontrada.' });
    }
    return send(response, 404, { error: 'Rota não encontrada.' });
  }

  async function handleProject(request, response, who) {
    if (request.url === '/api/projetos/upload-link' && request.method === 'POST') {
      if (!signed) return noLinks(response);
      // Novo projeto: a imagem sobe direto ao Storage por link assinado (não passa pelo container).
      const body = await jsonBody(request);
      let review;
      try {
        review = parseProject(body?.review);
        if (!review.image || !extensionNames[body.contentType]) throw new Error('inválido');
      } catch {
        return send(response, 400, { error: 'Envie review (JSON de marcações com o nome da imagem) e contentType PNG, JPEG ou WebP.' });
      }
      const created = await storage.prepareEntranceUpload(review, body.contentType, who.user);
      audit('projeto_link_envio', { user: who.user.email, via: who.via, projeto: created.projectId });
      return send(response, 201, created);
    }
    if (request.url === '/api/projetos') {
      if (request.method === 'GET') return send(response, 200, { projects: await storage.listProjects() });
      if (request.method === 'POST') return createRevision(request, response, who, true);
    }
    const more = request.url.match(/^\/api\/projetos\/([^/]+)(\/resumo|\/imagem\/link|\/anexos(?:\/[0-9a-f-]{36}\/confirmar)?)$/);
    if (more) {
      if (!projectPattern.test(more[1])) return send(response, 404, { error: 'Projeto não encontrado.' });
      return handleExtras(request, response, who, more[1], more[2]);
    }
    const route = request.url.match(/^\/api\/projetos\/([^/]+)(\/imagem|\/links|\/imagem\/confirmar)?$/);
    if (!route || !projectPattern.test(route[1])) return send(response, 404, { error: 'Projeto não encontrado.' });
    const [, id, extra] = route;
    const entrance = extra === '/imagem';
    if (extra === '/imagem/confirmar' && request.method === 'POST') {
      if (!signed) return noLinks(response);
      const body = await jsonBody(request);
      if (!extensionNames[body?.contentType]) return send(response, 400, { error: 'Informe contentType PNG, JPEG ou WebP.' });
      const confirmed = await storage.confirmEntranceUpload(id, body.contentType);
      audit('projeto_imagem_confirmada', { user: who.user.email, via: who.via, projeto: id });
      return send(response, 200, confirmed);
    }
    if (extra === '/links' && request.method === 'GET') {
      if (!signed) return noLinks(response);
      const draft = await storage.readDraft(id);
      const link = await storage.entranceLink(id, fileName(draft.review.image, 'entrada', storage.fileExt(draft.review.image) || 'png'));
      return send(response, 200, { entrance: link });
    }
    if (extra === '/imagem/confirmar' || (extra === '/links')) return send(response, 404, { error: 'Rota não encontrada.' });
    if (request.method === 'GET' && entrance) {
      if (signed) {
        const draft = await storage.readDraft(id);
        return redirect(response, (await storage.entranceLink(id, fileName(draft.review.image, 'entrada', 'png'))).url);
      }
      const body = await storage.readDraftEntrance(id);
      response.writeHead(200, { 'Content-Type': imageType(body) });
      return response.end(body);
    }
    if (request.method === 'GET') return send(response, 200, await storage.readDraft(id));
    if (request.method !== 'PUT' || entrance) return send(response, 404, { error: 'Rota não encontrada.' });
    const buffer = await requestBytes(request, maxProject);
    if (!buffer) return send(response, 413, { error: 'O rascunho deve ter até 1 MB.' });
    let review;
    let source;
    try {
      const data = JSON.parse(buffer.toString('utf8'));
      review = parseProject(data.review);
      source = data.source ?? null;
      if (!review.image || (source && (!keyPattern.test(source.key) || !['original', 'resultado'].includes(source.kind)))) {
        throw new Error('Rascunho inválido.');
      }
    } catch {
      return send(response, 400, { error: 'Não foi possível validar o rascunho.' });
    }
    await storage.saveDraft(id, review, source && { key: source.key, kind: source.kind });
    return send(response, 200, { saved: true });
  }

  async function handleTokens(request, response, who) {
    const [, id] = request.url.match(tokenRoute);
    if (who.via !== 'sessao') return send(response, 403, { error: 'Tokens só podem ser gerenciados pelo navegador, com o login da GC.' });
    if (request.method === 'GET' && !id) {
      const tokens = await storage.listTokens(who.user.id);
      return send(response, 200, { tokens: tokens.map(({ id: tid, name, createdAt, expiresAt, lastUsedAt }) => ({ id: tid, name, createdAt, expiresAt, lastUsedAt })) });
    }
    if (request.method === 'POST' && !id) {
      const body = await requestBytes(request, 2048);
      if (!body) return send(response, 413, { error: 'Pedido grande demais.' });
      let name = '';
      try {
        name = String(JSON.parse(body.toString('utf8') || '{}').name ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60);
      } catch {
        return send(response, 400, { error: 'Pedido inválido.' });
      }
      if ((await storage.listTokens(who.user.id)).length >= maxTokensPerUser) {
        return send(response, 409, { error: 'Você já tem ' + maxTokensPerUser + ' tokens ativos. Revogue algum antes de criar outro.' });
      }
      const value = newToken();
      const expiresAt = new Date(Date.now() + config.tokenTtlDays * 86_400_000).toISOString();
      const row = await storage.createToken({ hash: hashToken(value), name, user: who.user, expiresAt });
      audit('token_criado', { user: who.user.email, token: row.id });
      return send(response, 201, { token: value, id: row.id, name: row.name, expiresAt });
    }
    if (request.method === 'DELETE' && id) {
      const revoked = await storage.revokeToken(id, who.user.id);
      if (revoked) audit('token_revogado', { user: who.user.email, token: id });
      return send(response, revoked ? 200 : 404, revoked ? { revoked: true } : { error: 'Token não encontrado.' });
    }
    return send(response, 404, { error: 'Rota não encontrada.' });
  }

  async function uploadResult(request, response, version) {
    return guarded(request, response, async () => {
      const bytes = await requestBytes(request, maxImage);
      if (!bytes) return send(response, 413, { error: 'A imagem revisada deve ter até 30 MB.' });
      const type = imageType(bytes);
      if (!type || type !== request.headers['content-type']) {
        return send(response, 415, { error: 'Envie a imagem revisada como PNG, JPEG ou WebP.' });
      }
      const by = { id: version.createdBy?.id ?? null, email: 'chave de ' + (version.createdBy?.email ?? 'desconhecido') };
      if (!(await storage.saveResult(version, bytes, by))) {
        return send(response, 409, { error: 'Esta revisão já tem um resultado. Gere uma nova chave para outra versão.' });
      }
      audit('resultado_devolvido', { projeto: version.id, chave: version.key.slice(0, 7) + '…' });
      return send(response, 200, { ready: true });
    });
  }

  // Rotas que usam a chave PM-… como credencial da revisão (plugin/ChatGPT e histórico do navegador).
  async function handleKeyRoute(request, response, ip) {
    const result = request.url === resultPath;
    const original = request.url === '/api/revisoes/imagem';
    const review = request.url === '/api/revisoes';
    const activate = request.url === '/api/revisoes/ativa';
    const links = request.url === '/api/revisoes/links';
    const resultLink = request.url === '/api/revisoes/resultado/link';
    const resultConfirm = request.url === '/api/revisoes/resultado/confirmar';
    const valid = (request.method === 'GET' && (result || original || review || links))
      || (request.method === 'POST' && (result || activate || resultLink || resultConfirm))
      || (request.method === 'HEAD' && result);
    if (!valid) return send(response, 404, { error: 'Rota não encontrada.' });

    const wait = limiter.check(ip);
    if (wait) return send(response, 429, { error: 'Muitas tentativas. Aguarde e tente de novo.' }, { 'Retry-After': String(wait) });
    const key = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!keyPattern.test(key || '')) {
      limiter.fail(ip);
      return send(response, 401, { error: 'Informe uma chave de revisão válida.' });
    }
    let version;
    try {
      version = await storage.findVersion(key);
    } catch (error) {
      if (error.code === 'ENOENT') limiter.fail(ip);
      throw error;
    }
    const ttl = config.keyTtlDays * 86_400_000;
    if (ttl && Date.now() - new Date(version.date).getTime() > ttl) {
      // Chave vencida: só quem está logado na equipe (navegador) ainda abre o histórico.
      const { user } = await auth.session(request, response);
      const browser = user?.staff && request.headers['x-pixelmate'] === '1' && request.headers['sec-fetch-site'] !== 'cross-site';
      if (!browser) {
        limiter.fail(ip);
        return send(response, 401, { error: 'Esta chave expirou (valem ' + config.keyTtlDays + ' dias). Gere uma nova no IA Pixelmate.' });
      }
    }
    if (activate) {
      const source = request.headers['x-pixelmate-version'];
      if (source !== 'original' && source !== 'resultado') return send(response, 400, { error: 'Versão inválida.' });
      if (source === 'resultado' && !(await storage.hasResult(version))) {
        return send(response, 404, { error: 'Ainda não há uma imagem revisada para esta chave.' });
      }
      await storage.activateVersion(version, source);
      return send(response, 200, { projectId: version.id });
    }
    if (links) {
      if (!signed) return noLinks(response);
      const imageName = JSON.parse(await storage.readReview(version)).image;
      const originalName = fileName(imageName, 'original', storage.fileExt(version.original));
      const [originalLink, resultLinkValue] = await Promise.all([
        storage.fileLink(version, 'original', originalName),
        storage.fileLink(version, 'resultado', fileName(imageName, 'revisada', 'png')),
      ]);
      return send(response, 200, { projectId: version.id, original: originalLink, resultado: resultLinkValue });
    }
    if (resultLink || resultConfirm) {
      if (!signed) return noLinks(response);
      const body = await jsonBody(request);
      if (!extensionNames[body?.contentType]) return send(response, 400, { error: 'Informe contentType PNG, JPEG ou WebP.' });
      if (resultLink) return send(response, 200, await storage.prepareResultUpload(version, body.contentType));
      const by = { id: version.createdBy?.id ?? null, email: 'chave de ' + (version.createdBy?.email ?? 'desconhecido') };
      await storage.confirmResultUpload(version, body.contentType, by);
      audit('resultado_devolvido', { projeto: version.id, chave: version.key.slice(0, 7) + '…', via: 'link' });
      return send(response, 200, { ready: true });
    }
    if (request.method === 'POST') return uploadResult(request, response, version);
    if (request.method === 'HEAD') {
      if (!(await storage.hasResult(version))) {
        response.writeHead(404);
        return response.end();
      }
      response.writeHead(200);
      return response.end();
    }
    if (signed && (result || original)) {
      const imageName = JSON.parse(await storage.readReview(version)).image;
      const link = await storage.fileLink(version, result ? 'resultado' : 'original',
        fileName(imageName, result ? 'revisada' : 'original', 'png'));
      if (!link) throw Object.assign(new Error('sem resultado'), { code: 'ENOENT' });
      response.setHeader('X-Pixelmate-Project', version.id);
      return redirect(response, link.url);
    }
    const body = result ? await storage.readResult(version) : original ? await storage.readOriginal(version) : await storage.readReview(version);
    if (review) response.setHeader('Link', '<' + resultPath + '>; rel="related"; title="Imagem revisada"');
    response.setHeader('X-Pixelmate-Project', version.id);
    response.writeHead(200, { 'Content-Type': review ? 'application/json; charset=utf-8' : imageType(body) });
    return response.end(body);
  }

  return async function handleApi(request, response, { ip }) {
    response.setHeader('Cache-Control', 'no-store');
    try {
      migration ??= storage.migrateLegacy().catch((error) => {
        migration = undefined;
        throw error;
      });
      await migration;

      const path = request.url.split('?')[0];
      if (path === '/api/me') {
        const { user } = await auth.session(request, response);
        if (!user) return send(response, 401, { error: 'Entre com o login da GC.', ...loginHint });
        if (!user.staff) return send(response, 403, { error: 'Este login não tem acesso ao IA Pixelmate.' });
        return send(response, 200, {
          name: user.name, email: user.email, role: user.role, keyTtlDays: config.keyTtlDays, tokenTtlDays: config.tokenTtlDays,
          links: signed, ai: Boolean(storage.supportsAi),
        });
      }
      const projectRequest = request.url === '/api/projetos' || request.url.startsWith('/api/projetos/');
      if (path === '/api/conexoes' || path.startsWith('/api/conexoes/')) {
        const who = await principal(request, response, ip);
        if (!who) return;
        return await handleConnections(request, response, who);
      }
      if (projectRequest || tokenRoute.test(path) || (request.method === 'POST' && request.url === '/api/revisoes')) {
        const who = await principal(request, response, ip);
        if (!who) return;
        if (projectRequest) return await handleProject(request, response, who);
        if (tokenRoute.test(path)) return await handleTokens(request, response, who);
        return await createRevision(request, response, who);
      }
      if (request.url === '/api/revisoes' || request.url.startsWith('/api/revisoes/')) {
        return await handleKeyRoute(request, response, ip);
      }
      return send(response, 404, { error: 'Rota não encontrada.' });
    } catch (error) {
      if (response.destroyed || response.headersSent) return;
      if (error.code === 'ENOENT') {
        const message = request.method === 'GET' && request.url === resultPath
          ? 'Ainda não há uma imagem revisada para esta chave.'
          : 'Revisão ou projeto não encontrado.';
        return send(response, 404, { error: message });
      }
      const mapped = { EXISTS: [409, 'Esta revisão já tem um resultado. Gere uma nova chave para outra versão.'],
        BADIMAGE: [415, error.message], TOOBIG: [413, error.message] }[error.code];
      if (mapped) return send(response, mapped[0], { error: mapped[1] });
      console.error('Erro ao acessar revisão:', error.code || error.name, error.message);
      send(response, 500, { error: 'Não foi possível acessar a revisão.' });
    } finally {
      request.resume();
    }
  };
}
