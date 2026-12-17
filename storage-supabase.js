import { createAiStorage } from './storage-supabase-ai.js';
import {
  author, extensions, imageType, keyPattern, newKey, newProjectId, notFound, projectPattern,
} from './storage-common.js';

/**
 * Adaptador Supabase (VPS): tabelas pixelmate_* em `public` (RLS ligado, sem policies; so a service role acessa)
 * e bucket privado para as imagens. Mesma interface do adaptador de disco.
 * `client` pode ser injetado (testes); por padrao cria o cliente com a service role.
 */
export function createSupabaseStorage({
  url, serviceKey, bucket = 'pixelmate', publicUrl, client: injected, linkTtl = 300, uploadTtl = 7200, maxFileBytes = 5 * 1024 ** 3,
}) {
  const internalBase = url.replace(/\/+$/, '');
  const publicBase = (publicUrl || url).replace(/\/+$/, '');
  let client = injected;
  async function db() {
    if (!client) {
      const { createClient } = await import('@supabase/supabase-js');
      client = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    }
    return client;
  }

  function fail(error, what) {
    const wrapped = new Error(what + ': ' + (error?.message || 'erro desconhecido'));
    wrapped.code = 'SUPABASE';
    throw wrapped;
  }
  const check = ({ data, error }, what) => {
    if (error) fail(error, what);
    return data;
  };

  const ext = (bytes) => extensions[imageType(bytes)];
  const entrancePath = (id, bytes) => `projetos/${id}/entrada.${ext(bytes)}`;
  const originalPath = (id, key, bytes) => `projetos/${id}/versoes/${key}/original.${ext(bytes)}`;
  const resultPath = (id, key, bytes) => `projetos/${id}/versoes/${key}/resultado.${ext(bytes)}`;

  async function upload(path, bytes, upsert = false) {
    const sb = await db();
    return sb.storage.from(bucket).upload(path, bytes, { contentType: imageType(bytes), upsert });
  }

  async function download(path) {
    const sb = await db();
    const { data, error } = await sb.storage.from(bucket).download(path);
    if (error || !data) throw notFound('Arquivo não encontrado.');
    return Buffer.from(await data.arrayBuffer());
  }

  async function removeFiles(paths) {
    const list = paths.filter(Boolean);
    if (!list.length) return;
    const sb = await db();
    await sb.storage.from(bucket).remove(list);
  }

  async function projectRow(id, columns = 'id') {
    if (!projectPattern.test(id)) throw notFound('Projeto não encontrado.');
    const sb = await db();
    const row = check(await sb.from('pixelmate_projects').select(columns).eq('id', id).maybeSingle(), 'ler projeto');
    if (!row) throw notFound('Projeto não encontrado.');
    return row;
  }

  async function versionRow(id, key) {
    const sb = await db();
    const row = check(await sb.from('pixelmate_versions').select('*').eq('project_id', id).eq('key', key).maybeSingle(),
      'ler versão');
    if (!row) throw notFound('Revisão não encontrada.');
    return row;
  }

  const toVersion = (row) => ({
    id: row.project_id, key: row.key, date: row.created_at, original: row.original_path,
    resultPath: row.result_path, originalSize: row.original_size, resultSize: row.result_size, createdBy: row.created_by_email ? { id: row.created_by_id, email: row.created_by_email } : null,
  });

  async function createDraftProject(review, image, user) {
    const id = newProjectId(review.image);
    const path = entrancePath(id, image);
    const sb = await db();
    const up = await upload(path, image);
    if (up.error) fail(up.error, 'enviar imagem');
    const by = author(user);
    const { error } = await sb.from('pixelmate_projects').insert({
      id, name: review.image, entrance_path: path, entrance_size: image.length, draft: { review, source: null },
      created_by_id: by?.id ?? null, created_by_email: by?.email ?? null,
    });
    if (error) {
      await removeFiles([path]);
      fail(error, 'criar projeto');
    }
    return { projectId: id, openPath: '/?projeto=' + id };
  }

  async function readDraftEntrance(id) {
    const { entrance_path: path } = await projectRow(id, 'entrance_path');
    if (!path) throw notFound('Imagem de entrada não disponível.');
    return download(path);
  }

  async function readDraft(id) {
    const row = await projectRow(id, 'draft, active');
    if (row.draft) return row.draft;
    if (!row.active) throw notFound('Projeto sem versões.');
    const { key, source } = row.active;
    const version = await versionRow(id, key);
    const review = structuredClone(version.review);
    if (source === 'resultado') {
      if (!version.result_path) throw notFound('Resultado não encontrado.');
      review.image = review.image.replace(/\.[^.]+$/, '') + '-revisada.' + version.result_path.split('.').at(-1);
      review.elements = [];
      review.generalInstruction = '';
    }
    return { review, source: { key, kind: source } };
  }

  async function saveDraft(id, review, source) {
    const project = await projectRow(id, 'entrance_path');
    if (source) {
      const version = await versionRow(id, source.key);
      if (source.kind === 'resultado') {
        if (!version.result_path) throw notFound('Resultado não encontrado.');
      } else if (source.kind !== 'original') {
        throw new Error('Origem do rascunho inválida.');
      }
    } else if (!project.entrance_path) {
      throw notFound('Imagem de entrada não disponível.');
    }
    const sb = await db();
    check(await sb.from('pixelmate_projects').update({ draft: { review, source }, updated_at: new Date().toISOString() })
      .eq('id', id).select('id'), 'salvar rascunho');
  }

  async function activateVersion(version, source) {
    const sb = await db();
    check(await sb.from('pixelmate_projects').update({
      active: { key: version.key, source, date: new Date().toISOString() }, updated_at: new Date().toISOString(),
    }).eq('id', version.id).select('id'), 'ativar versão');
  }

  async function saveRevision(review, image, id, user) {
    const sb = await db();
    const by = author(user);
    let created = false;
    if (id) {
      await projectRow(id);
    } else {
      id = newProjectId(review.image);
      check(await sb.from('pixelmate_projects').insert({
        id, name: review.image, created_by_id: by?.id ?? null, created_by_email: by?.email ?? null,
      }).select('id'), 'criar projeto');
      created = true;
    }
    const key = newKey();
    const path = originalPath(id, key, image);
    try {
      const up = await upload(path, image);
      if (up.error) fail(up.error, 'enviar imagem original');
      check(await sb.from('pixelmate_versions').insert({
        key, project_id: id, review, original_path: path, original_size: image.length,
        created_by_id: by?.id ?? null, created_by_email: by?.email ?? null,
      }).select('key'), 'criar versão');
    } catch (error) {
      await removeFiles([path]);
      if (created) await sb.from('pixelmate_projects').delete().eq('id', id);
      throw error;
    }
    await activateVersion({ id, key }, 'original');
    return { key, projectId: id };
  }

  async function findVersion(key) {
    if (!keyPattern.test(key)) throw notFound('Revisão não encontrada.');
    const sb = await db();
    const row = check(await sb.from('pixelmate_versions').select('*').eq('key', key).maybeSingle(), 'ler versão');
    if (!row) throw notFound('Revisão não encontrada.');
    return toVersion(row);
  }

  async function readReview(version) {
    const row = await versionRow(version.id, version.key);
    return Buffer.from(JSON.stringify(row.review));
  }

  function readOriginal(version) {
    return download(version.original);
  }

  async function currentResultPath(version) {
    if (version.resultPath) return version.resultPath;
    return (await versionRow(version.id, version.key)).result_path;
  }

  async function readResult(version) {
    const path = await currentResultPath(version);
    if (!path) throw notFound('Resultado não encontrado.');
    return download(path);
  }

  async function hasResult(version) {
    return Boolean(await currentResultPath(version));
  }

  async function saveResult(version, bytes, user) {
    const existing = await currentResultPath(version);
    if (existing) return (await download(existing)).equals(bytes);
    const path = resultPath(version.id, version.key, bytes);
    const up = await upload(path, bytes);
    if (up.error && !/exist|duplicate|409/i.test(up.error.message + (up.error.statusCode ?? ''))) fail(up.error, 'enviar resultado');
    const by = author(user);
    const sb = await db();
    const claimed = check(await sb.from('pixelmate_versions').update({
      result_path: path, result_size: bytes.length, result_at: new Date().toISOString(),
      result_by_id: by?.id ?? null, result_by_email: by?.email ?? null,
    }).eq('key', version.key).is('result_path', null).select('key'), 'registrar resultado');
    if (claimed.length) return true;
    // Outra requisição registrou primeiro: compare com o vencedor.
    const winner = (await versionRow(version.id, version.key)).result_path;
    const same = winner === path ? true : (await download(winner)).equals(bytes);
    if (winner !== path) await removeFiles([path]);
    return same;
  }

  async function listProjects() {
    const sb = await db();
    const rows = check(await sb.from('pixelmate_projects')
      .select('id, name, created_at, created_by_id, created_by_email, entrance_path, entrance_size, active')
      .order('created_at', { ascending: false }).limit(500), 'listar projetos');
    if (!rows.length) return [];
    const versions = check(await sb.from('pixelmate_versions')
      .select('key, project_id, created_at, created_by_id, created_by_email, review, result_path, original_size, result_size')
      .in('project_id', rows.map((row) => row.id)).order('created_at', { ascending: true }).limit(5000), 'listar versões');
    const byProject = Map.groupBy(versions, (row) => row.project_id);
    const all = rows.map((row) => {
      const list = (byProject.get(row.id) ?? []).map((version) => ({
        key: version.key, date: version.created_at, applied: Boolean(version.result_path), review: version.review,
        originalSize: version.original_size ?? null, resultSize: version.result_size ?? null,
        createdBy: version.created_by_email ? { id: version.created_by_id, email: version.created_by_email } : null,
      }));
      if (!list.length && !row.entrance_path) return;
      list.sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
      return {
        id: row.id, name: row.name, createdAt: row.created_at,
        createdBy: row.created_by_email ? { id: row.created_by_id, email: row.created_by_email } : null,
        ...(row.entrance_path ? { entrance: row.entrance_path.split('/').at(-1) } : {}),
        active: row.active, versions: list,
      };
    }).filter(Boolean);
    return all.sort((a, b) =>
      (b.versions.at(-1)?.date || b.createdAt).localeCompare(a.versions.at(-1)?.date || a.createdAt));
  }

  async function removeProject(id) {
    if (!projectPattern.test(id)) throw new Error('Projeto inválido.');
    const sb = await db();
    const project = check(await sb.from('pixelmate_projects').select('entrance_path').eq('id', id).maybeSingle(), 'ler projeto');
    const versions = check(await sb.from('pixelmate_versions').select('original_path, result_path').eq('project_id', id), 'ler versões');
    const extra = adapter.listAll ? await adapter.listAll('projetos/' + id) : [];
    await removeFiles([project?.entrance_path, ...versions.flatMap((v) => [v.original_path, v.result_path]), ...extra]);
    check(await sb.from('pixelmate_projects').delete().eq('id', id).select('id'), 'apagar projeto');
  }

  // ---- Links assinados: os bytes vao direto ao Storage (nunca pelo container) -------------------------------------
  const toPublic = (signed) => (signed.startsWith(internalBase) ? publicBase + signed.slice(internalBase.length) : signed);
  const fileExt = (path) => path.split('.').at(-1);

  async function signDownload(path, filename) {
    const sb = await db();
    const store = sb.storage.from(bucket);
    const [inline, attachment] = await Promise.all([
      store.createSignedUrl(path, linkTtl),
      store.createSignedUrl(path, linkTtl, { download: filename }),
    ]);
    if (inline.error || attachment.error) throw notFound('Arquivo não encontrado.');
    return { url: toPublic(inline.data.signedUrl), downloadUrl: toPublic(attachment.data.signedUrl), filename, expiresIn: linkTtl };
  }

  /** Link de download de 'original' ou 'resultado' de uma versão (null se ainda não há resultado). */
  async function fileLink(version, kind, filename) {
    if (kind === 'original') return { ...(await signDownload(version.original, filename)), size: version.originalSize ?? null };
    const row = version.resultPath ? version : (await versionRow(version.id, version.key));
    const path = row.resultPath ?? row.result_path;
    if (!path) return null;
    return { ...(await signDownload(path, filename)), size: row.resultSize ?? row.result_size ?? null };
  }

  async function entranceLink(id, filename) {
    const row = await projectRow(id, 'entrance_path, entrance_size');
    if (!row.entrance_path) throw notFound('Imagem de entrada não disponível.');
    return { ...(await signDownload(row.entrance_path, filename)), size: row.entrance_size ?? null };
  }

  async function signUpload(path) {
    const sb = await db();
    const { data, error } = await sb.storage.from(bucket).createSignedUploadUrl(path);
    if (error) fail(error, 'gerar link de envio');
    return { method: 'PUT', url: toPublic(data.signedUrl), path, expiresIn: uploadTtl, maxBytes: maxFileBytes };
  }

  /** Confere que o objeto enviado existe, é imagem do tipo declarado e cabe no limite; senão apaga. */
  async function verifyObject(path, contentType) {
    const sb = await db();
    const store = sb.storage.from(bucket);
    const info = await store.info(path);
    if (info.error || !info.data) throw notFound('A imagem ainda não foi enviada ao link.');
    const size = Number(info.data.size);
    const reject = async (code, message) => {
      await store.remove([path]);
      const error = new Error(message);
      error.code = code;
      throw error;
    };
    if (size > maxFileBytes) await reject('TOOBIG', 'A imagem excede o tamanho permitido.');
    const signed = await store.createSignedUrl(path, 60);
    if (signed.error) throw notFound('Arquivo não encontrado.');
    const head = await fetch(signed.data.signedUrl, { headers: { Range: 'bytes=0-15' } });
    const bytes = Buffer.from(await head.arrayBuffer()).subarray(0, 16);
    if (imageType(bytes) !== contentType) await reject('BADIMAGE', 'O arquivo enviado não é uma imagem ' + contentType + ' válida.');
    return size;
  }

  const extensionOf = (contentType) => {
    const value = extensions[contentType];
    if (!value) {
      const error = new Error('Use PNG, JPEG ou WebP.');
      error.code = 'BADIMAGE';
      throw error;
    }
    return value;
  };

  /** Link assinado para a IA enviar a imagem revisada direto ao Storage. */
  async function prepareResultUpload(version, contentType) {
    const path = `projetos/${version.id}/versoes/${version.key}/resultado.${extensionOf(contentType)}`;
    if (await currentResultPath(version)) {
      const error = new Error('Esta revisão já tem um resultado.');
      error.code = 'EXISTS';
      throw error;
    }
    return signUpload(path);
  }

  async function confirmResultUpload(version, contentType, user) {
    const path = `projetos/${version.id}/versoes/${version.key}/resultado.${extensionOf(contentType)}`;
    const existing = await currentResultPath(version);
    if (existing) {
      if (existing === path) return true;
      const error = new Error('Esta revisão já tem um resultado.');
      error.code = 'EXISTS';
      throw error;
    }
    const size = await verifyObject(path, contentType);
    const by = author(user);
    const sb = await db();
    const claimed = check(await sb.from('pixelmate_versions').update({
      result_path: path, result_size: size, result_at: new Date().toISOString(),
      result_by_id: by?.id ?? null, result_by_email: by?.email ?? null,
    }).eq('key', version.key).is('result_path', null).select('key'), 'registrar resultado');
    if (claimed.length) return true;
    const winner = (await versionRow(version.id, version.key)).result_path;
    if (winner === path) return true;
    await removeFiles([path]);
    const error = new Error('Esta revisão já tem um resultado.');
    error.code = 'EXISTS';
    throw error;
  }

  /** Novo projeto cuja imagem de entrada sobe por link assinado (aparece no histórico após a confirmação). */
  async function prepareEntranceUpload(review, contentType, user) {
    const id = newProjectId(review.image);
    const path = `projetos/${id}/entrada.${extensionOf(contentType)}`;
    const by = author(user);
    const sb = await db();
    check(await sb.from('pixelmate_projects').insert({
      id, name: review.image, draft: { review, source: null },
      created_by_id: by?.id ?? null, created_by_email: by?.email ?? null,
    }).select('id'), 'criar projeto');
    return { projectId: id, openPath: '/?projeto=' + id, upload: await signUpload(path) };
  }

  async function confirmEntranceUpload(id, contentType) {
    const path = `projetos/${id}/entrada.${extensionOf(contentType)}`;
    const project = await projectRow(id, 'entrance_path');
    if (project.entrance_path) return { projectId: id, openPath: '/?projeto=' + id };
    const size = await verifyObject(path, contentType);
    const sb = await db();
    check(await sb.from('pixelmate_projects').update({ entrance_path: path, entrance_size: size, updated_at: new Date().toISOString() })
      .eq('id', id).is('entrance_path', null).select('id'), 'registrar imagem');
    return { projectId: id, openPath: '/?projeto=' + id };
  }

  // Documento de composição em camadas, versionado (só guarda/lê; o motor de edição virá depois).
  async function saveComposition(id, document, { baseVersionKey = null, note = null, user } = {}) {
    await projectRow(id);
    const sb = await db();
    const by = author(user);
    for (let attempt = 0; attempt < 5; attempt++) {
      const last = check(await sb.from('pixelmate_compositions').select('rev').eq('project_id', id)
        .order('rev', { ascending: false }).limit(1), 'ler composição');
      const rev = (last[0]?.rev ?? 0) + 1;
      const { error } = await sb.from('pixelmate_compositions').insert({
        project_id: id, rev, document, base_version_key: baseVersionKey, note,
        created_by_id: by?.id ?? null, created_by_email: by?.email ?? null,
      });
      if (!error) return { rev };
      if (error.code !== '23505') fail(error, 'salvar composição');
    }
    fail(null, 'salvar composição (conflito de revisão)');
  }

  async function readComposition(id, rev) {
    await projectRow(id);
    const sb = await db();
    let query = sb.from('pixelmate_compositions').select('rev, created_at, created_by_email, base_version_key, note, document').eq('project_id', id);
    query = rev ? query.eq('rev', rev) : query.order('rev', { ascending: false }).limit(1);
    const rows = check(await query, 'ler composição');
    if (!rows.length) throw notFound('Composição não encontrada.');
    const row = rows[0];
    return { rev: row.rev, createdAt: row.created_at, createdBy: row.created_by_email, baseVersionKey: row.base_version_key, note: row.note, document: row.document };
  }

  async function listCompositions(id) {
    await projectRow(id);
    const sb = await db();
    return check(await sb.from('pixelmate_compositions').select('rev, created_at, created_by_email, note')
      .eq('project_id', id).order('rev', { ascending: true }), 'listar composições')
      .map((row) => ({ rev: row.rev, createdAt: row.created_at, createdBy: row.created_by_email, note: row.note }));
  }

  // Tokens pessoais do plugin (so o hash e guardado).
  const tokenColumns = 'id, name, user_id, user_email, created_at, expires_at, last_used_at, revoked_at';
  const toToken = (row) => row && ({
    id: row.id, name: row.name, userId: row.user_id, email: row.user_email, createdAt: row.created_at,
    expiresAt: row.expires_at, lastUsedAt: row.last_used_at, revokedAt: row.revoked_at,
  });

  async function createToken({ hash, name, user, expiresAt }) {
    const sb = await db();
    const rows = check(await sb.from('pixelmate_tokens').insert({
      token_hash: hash, name, user_id: user.id, user_email: user.email, expires_at: expiresAt,
    }).select(tokenColumns), 'criar token');
    return toToken(rows[0]);
  }

  async function findToken(hash) {
    const sb = await db();
    return toToken(check(await sb.from('pixelmate_tokens').select(tokenColumns).eq('token_hash', hash).maybeSingle(), 'ler token'));
  }

  async function listTokens(userId) {
    const sb = await db();
    return check(await sb.from('pixelmate_tokens').select(tokenColumns).eq('user_id', userId).is('revoked_at', null)
      .order('created_at', { ascending: false }), 'listar tokens').map(toToken);
  }

  async function revokeToken(id, userId) {
    const sb = await db();
    const rows = check(await sb.from('pixelmate_tokens').update({ revoked_at: new Date().toISOString() })
      .eq('id', id).eq('user_id', userId).is('revoked_at', null).select('id'), 'revogar token');
    return rows.length > 0;
  }

  async function touchToken(id) {
    const sb = await db();
    await sb.from('pixelmate_tokens').update({ last_used_at: new Date().toISOString() }).eq('id', id);
  }

  async function removeTokensOf(userId) {
    const sb = await db();
    check(await sb.from('pixelmate_tokens').delete().eq('user_id', userId).select('id'), 'apagar tokens');
  }

  const adapter = {
    kind: 'supabase',
    createDraftProject, readDraftEntrance, readDraft, saveDraft, saveRevision, findVersion, readReview, readOriginal,
    readResult, hasResult, saveResult, activateVersion, listProjects, removeProject, migrateLegacy: async () => {},
    createToken, findToken, listTokens, revokeToken, touchToken, removeTokensOf,
    saveComposition, readComposition, listCompositions,
    fileLink, entranceLink, prepareResultUpload, confirmResultUpload, prepareEntranceUpload, confirmEntranceUpload, fileExt,
  };
  adapter.supportsAi = true;
  Object.assign(adapter, createAiStorage({
    db, check, fail, projectRow, versionRow, removeFiles, bucket, internalBase, signUpload, verifyObject,
  }, adapter));
  return adapter;
}
