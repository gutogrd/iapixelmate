import { Readable } from 'node:stream';
import { author, extensions, newKey, notFound } from './storage-common.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Parte do adaptador Supabase usada pelo motor de camadas, anexos, OAuth/MCP e limpeza.
 * `i` traz os utilitários internos do adaptador base; `base` é o adaptador base (para reaproveitar funções).
 */
export function createAiStorage(i, base) {
  const { db, check, fail, projectRow, versionRow, removeFiles, bucket, internalBase } = i;
  const iso = () => new Date().toISOString();

  async function getProject(id) {
    const row = await projectRow(id, '*');
    return {
      id: row.id, name: row.name, createdAt: row.created_at,
      createdBy: row.created_by_email ? { id: row.created_by_id, email: row.created_by_email } : null,
      entrancePath: row.entrance_path, entranceSize: row.entrance_size, entranceThumbPath: row.entrance_thumb_path,
      active: row.active, draft: row.draft,
    };
  }

  const toVersionInfo = (row) => ({
    key: row.key, date: row.created_at, kind: row.kind, compositionRev: row.composition_rev, note: row.note,
    applied: Boolean(row.result_path), thumbPath: row.thumb_path, width: row.result_width, height: row.result_height,
    originalPath: row.original_path, resultPath: row.result_path, originalSize: row.original_size, resultSize: row.result_size,
    createdBy: row.created_by_email ? { id: row.created_by_id, email: row.created_by_email } : null, review: row.review,
  });

  async function listVersions(projectId) {
    await projectRow(projectId);
    const sb = await db();
    return check(await sb.from('pixelmate_versions').select('*').eq('project_id', projectId).order('created_at', { ascending: true }), 'listar versões')
      .map(toVersionInfo);
  }

  async function readObject(path) {
    const sb = await db();
    const { data, error } = await sb.storage.from(bucket).download(path);
    if (error || !data) throw notFound('Arquivo não encontrado.');
    return Buffer.from(await data.arrayBuffer());
  }

  async function putObject(path, bytes, contentType, upsert = true) {
    const sb = await db();
    const { error } = await sb.storage.from(bucket).upload(path, bytes, { contentType, upsert });
    if (error) fail(error, 'gravar arquivo');
  }

  /** Abre o arquivo como stream (para decodificar com baixo uso de memória), lendo pela URL interna assinada. */
  async function openObject(path) {
    const sb = await db();
    const signed = await sb.storage.from(bucket).createSignedUrl(path, 120);
    if (signed.error) throw notFound('Arquivo não encontrado.');
    const response = await fetch(signed.data.signedUrl);
    if (!response.ok) throw notFound('Arquivo não encontrado.');
    return { stream: Readable.fromWeb(response.body), size: Number(response.headers.get('content-length')) || null };
  }

  async function copyObject(from, to) {
    const sb = await db();
    const { error } = await sb.storage.from(bucket).copy(from, to);
    if (error) fail(error, 'copiar arquivo');
  }

  /** Resolve uma referência de imagem do documento para o caminho no bucket. */
  async function resolveSource(projectId, source) {
    if (source.kind === 'entrance') {
      const project = await projectRow(projectId, 'entrance_path, entrance_size');
      if (!project.entrance_path) throw notFound('O projeto ainda não tem imagem de entrada.');
      return { path: project.entrance_path, size: project.entrance_size };
    }
    if (source.kind === 'version') {
      const row = await versionRow(projectId, source.key);
      const path = source.which === 'original' ? row.original_path : row.result_path;
      if (!path) throw notFound(`A versão ${source.key} não tem ${source.which}.`);
      return { path, size: source.which === 'original' ? row.original_size : row.result_size };
    }
    const sb = await db();
    const asset = check(await sb.from('pixelmate_assets').select('*').eq('id', source.id).eq('project_id', projectId).eq('status', 'ready').maybeSingle(), 'ler anexo');
    if (!asset) throw notFound('Anexo não encontrado neste projeto.');
    return { path: asset.path, size: asset.size };
  }

  async function setThumb(kind, id, path) {
    const sb = await db();
    const table = kind === 'entrance' ? 'pixelmate_projects' : kind === 'version' ? 'pixelmate_versions' : 'pixelmate_assets';
    const column = kind === 'entrance' ? 'entrance_thumb_path' : 'thumb_path';
    const idColumn = kind === 'version' ? 'key' : 'id';
    check(await sb.from(table).update({ [column]: path }).eq(idColumn, id).select(idColumn), 'gravar miniatura');
  }

  /** Nova versão gerada pelo motor de camadas: composição, resultado e miniatura no storage, autor gravado. */
  async function createRenderVersion({ projectId, document, name, result, thumb, baseSourcePath, user, note }) {
    await projectRow(projectId);
    const sb = await db();
    const by = author(user);
    const { rev } = await base.saveComposition(projectId, document, { note, user });
    const key = newKey();
    const dir = `projetos/${projectId}/versoes/${key}`;
    const resultPath = `${dir}/resultado.${extensions[result.mime]}`;
    const thumbPath = `${dir}/miniatura.webp`;
    const written = [];
    try {
      let originalPath = null;
      if (baseSourcePath) {
        originalPath = `${dir}/original.${baseSourcePath.split('.').at(-1)}`;
        await copyObject(baseSourcePath, originalPath);
        written.push(originalPath);
      }
      await putObject(resultPath, result.bytes, result.mime, false);
      written.push(resultPath);
      await putObject(thumbPath, thumb, 'image/webp', false);
      written.push(thumbPath);
      check(await sb.from('pixelmate_versions').insert({
        key, project_id: projectId, kind: 'render', composition_rev: rev, note: note ?? null,
        review: { version: 1, image: name, elements: [], generalInstruction: `Edição por camadas (composição r${rev})${note ? ': ' + note : ''}` },
        original_path: originalPath, original_size: null, result_path: resultPath, result_size: result.bytes.length,
        result_width: result.width, result_height: result.height, thumb_path: thumbPath, result_at: iso(),
        created_by_id: by?.id ?? null, created_by_email: by?.email ?? null, result_by_id: by?.id ?? null, result_by_email: by?.email ?? null,
      }).select('key'), 'criar versão');
    } catch (error) {
      await removeFiles(written);
      throw error;
    }
    await base.activateVersion({ id: projectId, key }, 'resultado');
    return { key, rev };
  }

  /**
   * Nova chave de revisão SEM reenviar a imagem: copia, dentro do storage, a imagem que o rascunho do projeto está usando
   * (entrada, ou original/resultado de uma versão). O editor usa isto para não passar bytes pelo servidor.
   */
  async function saveRevisionFromProject(review, projectId, user) {
    const project = await projectRow(projectId, 'entrance_path, entrance_size, draft');
    const source = project.draft?.source ?? null;
    let from;
    let size;
    if (!source) {
      from = project.entrance_path;
      size = project.entrance_size;
    } else {
      const row = await versionRow(projectId, source.key);
      from = source.kind === 'resultado' ? row.result_path : row.original_path;
      size = source.kind === 'resultado' ? row.result_size : row.original_size;
    }
    if (!from) throw notFound('A imagem do projeto ainda não foi enviada.');
    const sb = await db();
    const by = author(user);
    const key = newKey();
    const to = `projetos/${projectId}/versoes/${key}/original.${from.split('.').at(-1)}`;
    await copyObject(from, to);
    try {
      check(await sb.from('pixelmate_versions').insert({
        key, project_id: projectId, review, original_path: to, original_size: size ?? null,
        created_by_id: by?.id ?? null, created_by_email: by?.email ?? null,
      }).select('key'), 'criar versão');
    } catch (error) {
      await removeFiles([to]);
      throw error;
    }
    await base.activateVersion({ id: projectId, key }, 'original');
    return { key, projectId };
  }

  /** Define a imagem de entrada de um projeto que ainda não tem (bytes já baixados pelo servidor, ex.: importação por URL). */
  async function setEntranceBytes(projectId, bytes, contentType) {
    const project = await projectRow(projectId, 'entrance_path');
    if (project.entrance_path) throw Object.assign(new Error('O projeto já tem imagem de entrada. Use como: "anexo" para adicionar outra imagem.'), { code: 'EXISTS' });
    const path = `projetos/${projectId}/entrada.${extensions[contentType]}`;
    await putObject(path, bytes, contentType, true);
    const sb = await db();
    check(await sb.from('pixelmate_projects').update({ entrance_path: path, entrance_size: bytes.length, updated_at: iso() }).eq('id', projectId).is('entrance_path', null).select('id'), 'registrar imagem');
    return { path };
  }

  /** Novo link de envio da imagem de entrada de um projeto que ainda não a tem (link anterior vencido, ou envio pela página do celular). */
  async function renewEntranceUpload(projectId, contentType) {
    const project = await projectRow(projectId, 'entrance_path');
    if (project.entrance_path) throw Object.assign(new Error('O projeto já tem imagem de entrada. Envie como anexo.'), { code: 'EXISTS' });
    const ext = extensions[contentType];
    if (!ext) throw Object.assign(new Error('Use PNG, JPEG ou WebP.'), { code: 'BADIMAGE' });
    return i.signUpload(`projetos/${projectId}/entrada.${ext}`);
  }

  // ---- Anexos (logo, fotos) ---------------------------------------------------------------------------------------
  async function prepareAssetUpload(projectId, name, contentType, user) {
    await projectRow(projectId);
    const ext = extensions[contentType];
    if (!ext) throw Object.assign(new Error('Use PNG, JPEG ou WebP.'), { code: 'BADIMAGE' });
    const sb = await db();
    const by = author(user);
    const rows = check(await sb.from('pixelmate_assets').insert({
      project_id: projectId, name: String(name || 'anexo').slice(0, 120), path: 'pendente',
      created_by_id: by?.id ?? null, created_by_email: by?.email ?? null,
    }).select('id'), 'criar anexo');
    const id = rows[0].id;
    const path = `projetos/${projectId}/assets/${id}.${ext}`;
    check(await sb.from('pixelmate_assets').update({ path }).eq('id', id).select('id'), 'criar anexo');
    return { assetId: id, upload: await i.signUpload(path) };
  }

  async function findAsset(projectId, assetId) {
    if (!uuidPattern.test(assetId)) throw notFound('Anexo não encontrado.');
    const sb = await db();
    const row = check(await sb.from('pixelmate_assets').select('*').eq('id', assetId).eq('project_id', projectId).maybeSingle(), 'ler anexo');
    if (!row) throw notFound('Anexo não encontrado.');
    return row;
  }

  async function confirmAssetUpload(projectId, assetId, contentType) {
    const row = await findAsset(projectId, assetId);
    if (row.status === 'ready') return { assetId, path: row.path, size: row.size };
    const size = await i.verifyObject(row.path, contentType);
    const sb = await db();
    check(await sb.from('pixelmate_assets').update({ status: 'ready', size }).eq('id', assetId).select('id'), 'confirmar anexo');
    return { assetId, path: row.path, size };
  }

  /** Para uploads feitos pelo link e ainda não confirmados: tenta confirmar sozinho (a IA/pessoa pode esquecer o passo). */
  async function autoConfirm(projectId) {
    const sb = await db();
    const project = await projectRow(projectId, 'entrance_path');
    const done = { entrance: false, assets: [] };
    if (!project.entrance_path) {
      for (const contentType of Object.keys(extensions)) {
        try {
          await base.confirmEntranceUpload(projectId, contentType);
          done.entrance = contentType;
          break;
        } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'BADIMAGE') throw error;
        }
      }
    }
    const pending = check(await sb.from('pixelmate_assets').select('id, path').eq('project_id', projectId).eq('status', 'pending'), 'listar anexos');
    for (const row of pending) {
      const contentType = Object.keys(extensions).find((type) => row.path.endsWith('.' + extensions[type]));
      try {
        await confirmAssetUpload(projectId, row.id, contentType);
        done.assets.push(row.id);
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'BADIMAGE') throw error;
      }
    }
    return done;
  }

  async function listAssets(projectId) {
    await projectRow(projectId);
    const sb = await db();
    return check(await sb.from('pixelmate_assets').select('id, name, size, status, created_at, created_by_email, thumb_path, path')
      .eq('project_id', projectId).order('created_at', { ascending: true }), 'listar anexos');
  }

  // ---- Limpeza ------------------------------------------------------------------------------------------------------
  async function listAll(prefix) {
    const sb = await db();
    const store = sb.storage.from(bucket);
    const out = [];
    const walk = async (dir) => {
      const { data, error } = await store.list(dir, { limit: 1000 });
      if (error) return;
      for (const entry of data ?? []) {
        const full = dir + '/' + entry.name;
        if (entry.id) out.push(full); else await walk(full);
      }
    };
    await walk(prefix);
    return out;
  }

  /** Remove projetos/anexos criados por link e nunca confirmados (e objetos soltos), e credenciais vencidas. */
  async function cleanupOrphans({ olderThanMs = 24 * 3600_000 } = {}) {
    const sb = await db();
    const cutoff = new Date(Date.now() - olderThanMs).toISOString();
    const result = { projects: 0, assets: 0, objects: 0, resultUploads: 0, codes: 0, tokens: 0 };

    const stale = check(await sb.from('pixelmate_projects').select('id').is('entrance_path', null).lt('created_at', cutoff).limit(200), 'limpeza');
    for (const { id } of stale) {
      const versions = check(await sb.from('pixelmate_versions').select('key').eq('project_id', id).limit(1), 'limpeza');
      if (versions.length) continue;
      const files = await listAll(`projetos/${id}`);
      await removeFiles(files);
      check(await sb.from('pixelmate_projects').delete().eq('id', id).select('id'), 'limpeza');
      result.projects++;
      result.objects += files.length;
    }

    const pendingAssets = check(await sb.from('pixelmate_assets').select('id, path').eq('status', 'pending').lt('created_at', cutoff).limit(200), 'limpeza');
    for (const row of pendingAssets) {
      await removeFiles([row.path]);
      check(await sb.from('pixelmate_assets').delete().eq('id', row.id).select('id'), 'limpeza');
      result.assets++;
    }

    // Resultado enviado por link e nunca confirmado: o objeto existe, mas a versão não aponta para ele.
    const open = check(await sb.from('pixelmate_versions').select('key, project_id').is('result_path', null).lt('created_at', cutoff).limit(200), 'limpeza');
    for (const row of open) {
      const files = (await listAll(`projetos/${row.project_id}/versoes/${row.key}`)).filter((file) => /\/resultado\.(png|jpg|webp)$/.test(file));
      if (files.length) {
        await removeFiles(files);
        result.resultUploads += files.length;
      }
    }

    const codes = check(await sb.from('pixelmate_oauth_codes').delete().lt('expires_at', new Date(Date.now() - 86400_000).toISOString()).select('code_hash'), 'limpeza');
    result.codes = codes.length;
    const tokens = check(await sb.from('pixelmate_mcp_tokens').delete().lt('expires_at', new Date(Date.now() - 7 * 86400_000).toISOString()).select('id'), 'limpeza');
    result.tokens = tokens.length;
    return result;
  }

  // ---- OAuth / MCP ----------------------------------------------------------------------------------------------------
  async function createOAuthClient({ clientId, name, redirectUris }) {
    const sb = await db();
    check(await sb.from('pixelmate_oauth_clients').insert({ client_id: clientId, name, redirect_uris: redirectUris }).select('client_id'), 'registrar cliente');
  }

  async function getOAuthClient(clientId) {
    const sb = await db();
    const row = check(await sb.from('pixelmate_oauth_clients').select('client_id, name, redirect_uris').eq('client_id', String(clientId).slice(0, 200)).maybeSingle(), 'ler cliente');
    return row ? { clientId: row.client_id, name: row.name, redirectUris: row.redirect_uris } : null;
  }

  async function insertOAuthCode(row) {
    const sb = await db();
    check(await sb.from('pixelmate_oauth_codes').insert({
      code_hash: row.codeHash, client_id: row.clientId, user_id: row.user.id, user_email: row.user.email, user_name: row.user.name,
      redirect_uri: row.redirectUri, code_challenge: row.codeChallenge, expires_at: row.expiresAt,
    }).select('code_hash'), 'gravar código');
  }

  /** Marca o código como usado e o devolve; null se não existe, já foi usado ou venceu (uso único, atômico). */
  async function claimOAuthCode(codeHash) {
    const sb = await db();
    const rows = check(await sb.from('pixelmate_oauth_codes').update({ used_at: iso() }).eq('code_hash', codeHash).is('used_at', null)
      .gt('expires_at', iso()).select('*'), 'usar código');
    const row = rows[0];
    return row ? {
      clientId: row.client_id, user: { id: row.user_id, email: row.user_email, name: row.user_name },
      redirectUri: row.redirect_uri, codeChallenge: row.code_challenge,
    } : null;
  }

  async function insertMcpTokens(rows) {
    const sb = await db();
    check(await sb.from('pixelmate_mcp_tokens').insert(rows.map((row) => ({
      token_hash: row.hash, kind: row.kind, name: row.name, client_id: row.clientId, user_id: row.user.id, user_email: row.user.email,
      grant_id: row.grantId, expires_at: row.expiresAt,
    }))).select('id'), 'gravar tokens');
  }

  const toMcpToken = (row) => row && ({
    id: row.id, kind: row.kind, name: row.name, clientId: row.client_id, grantId: row.grant_id, expiresAt: row.expires_at,
    revokedAt: row.revoked_at, lastUsedAt: row.last_used_at, user: { id: row.user_id, email: row.user_email },
  });

  async function findMcpToken(hash, kind) {
    const sb = await db();
    return toMcpToken(check(await sb.from('pixelmate_mcp_tokens').select('*').eq('token_hash', hash).eq('kind', kind).maybeSingle(), 'ler token'));
  }

  async function touchMcpToken(id) {
    const sb = await db();
    await sb.from('pixelmate_mcp_tokens').update({ last_used_at: iso() }).eq('id', id);
  }

  /** Revoga o refresh antigo (rotação); false se outra chamada já o revogou. */
  async function rotateMcpToken(id) {
    const sb = await db();
    return check(await sb.from('pixelmate_mcp_tokens').update({ revoked_at: iso() }).eq('id', id).is('revoked_at', null).select('id'), 'rotacionar token').length > 0;
  }

  async function revokeMcpGrant(grantId, userId) {
    const sb = await db();
    let query = sb.from('pixelmate_mcp_tokens').update({ revoked_at: iso() }).eq('grant_id', grantId).is('revoked_at', null);
    if (userId) query = query.eq('user_id', userId);
    return check(await query.select('id'), 'revogar conexão').length;
  }

  async function listMcpGrants(userId) {
    const sb = await db();
    const rows = check(await sb.from('pixelmate_mcp_tokens').select('*').eq('user_id', userId).eq('kind', 'refresh').is('revoked_at', null)
      .order('created_at', { ascending: false }), 'listar conexões');
    // Cada rotação cria um refresh novo na mesma autorização: mostra uma linha por autorização.
    const grants = new Map();
    for (const row of rows) if (!grants.has(row.grant_id)) grants.set(row.grant_id, row);
    return [...grants.values()].map((row) => ({ grantId: row.grant_id, name: row.name, createdAt: row.created_at, expiresAt: row.expires_at }));
  }

  async function logMcp(entry) {
    const sb = await db();
    const { error } = await sb.from('pixelmate_mcp_log').insert({
      user_id: entry.user?.id ?? null, user_email: entry.user?.email ?? null, client: entry.client ?? null, tool: entry.tool,
      project_id: entry.projectId ?? null, ok: entry.ok !== false, ms: entry.ms ?? null, detail: entry.detail ? String(entry.detail).slice(0, 300) : null,
    });
    if (error) console.error('Pixelmate: não foi possível registrar o uso do MCP:', error.message);
  }

  async function listMcpLog({ userId, limit = 30 } = {}) {
    const sb = await db();
    let query = sb.from('pixelmate_mcp_log').select('at, user_email, client, tool, project_id, ok, ms, detail').order('at', { ascending: false }).limit(limit);
    if (userId) query = query.eq('user_id', userId);
    return check(await query, 'listar uso');
  }

  /** Só para os testes. */
  async function purgeUserData({ userId, clientIds = [] }) {
    const sb = await db();
    await sb.from('pixelmate_mcp_tokens').delete().eq('user_id', userId);
    await sb.from('pixelmate_oauth_codes').delete().eq('user_id', userId);
    await sb.from('pixelmate_mcp_log').delete().eq('user_id', userId);
    for (const id of clientIds) await sb.from('pixelmate_oauth_clients').delete().eq('client_id', id);
  }

  return {
    saveRevisionFromProject, setEntranceBytes, renewEntranceUpload, listAll, getProject, listVersions, readObject, putObject, openObject, copyObject, resolveSource, setThumb, createRenderVersion,
    prepareAssetUpload, confirmAssetUpload, autoConfirm, listAssets, cleanupOrphans,
    createOAuthClient, getOAuthClient, insertOAuthCode, claimOAuthCode, insertMcpTokens, findMcpToken, touchMcpToken, rotateMcpToken,
    revokeMcpGrant, listMcpGrants, logMcp, listMcpLog, purgeUserData,
  };
}
