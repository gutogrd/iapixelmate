import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  author, extensions, imageType, keyPattern, newKey, newProjectId, notFound, projectPattern, slug, token,
} from './storage-common.js';

/**
 * Adaptador de disco: o formato de pastas original do IA Pixelmate.
 * projetos/<id>/{projeto.json,rascunho.json,entrada.*,ativa.json,versoes/PM-…/{versao.json,revisao.json,original.*,resultado/imagem.*}}
 */
export function createDiskStorage({ dataDir, legacyDir }) {
  const data = resolve(dataDir);
  const legacy = resolve(legacyDir);
  const projects = join(data, 'projetos');

  async function optional(operation) {
    try {
      return await operation();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async function folders(path, pattern) {
    const entries = await optional(() => readdir(path, { withFileTypes: true })) || [];
    return entries.filter((entry) => entry.isDirectory() && pattern.test(entry.name)).map((entry) => entry.name);
  }

  const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

  async function writeJson(path, value) {
    const temporary = path + '.tmp-' + token();
    try {
      await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  const projectPath = (id) => join(projects, id);
  const versionPath = (id, key) => join(projectPath(id), 'versoes', key);
  const isImage = (filename) => Object.values(extensions).some((extension) => filename === 'imagem.' + extension);

  async function requireProject(id) {
    if (projectPattern.test(id) && await optional(() => readJson(join(projectPath(id), 'projeto.json')))) return;
    throw notFound('Projeto não encontrado.');
  }

  async function resultFile(version) {
    const folder = join(version.path, 'resultado');
    const filename = (await readdir(folder)).find(isImage);
    if (filename) return join(folder, filename);
    throw notFound('Resultado não encontrado.');
  }

  async function createDraftProject(review, image, user) {
    const id = newProjectId(review.image);
    const date = new Date().toISOString();
    await mkdir(projects, { recursive: true, mode: 0o700 });
    const draft = await mkdtemp(join(projects, '.projeto-'));
    try {
      const filename = 'entrada.' + extensions[imageType(image)];
      await writeFile(join(draft, filename), image, { mode: 0o600 });
      await writeJson(join(draft, 'projeto.json'), {
        id, name: review.image, createdAt: date, entrance: filename, createdBy: author(user),
      });
      await writeJson(join(draft, 'rascunho.json'), { review, source: null });
      await mkdir(join(draft, 'versoes'), { mode: 0o700 });
      await rename(draft, projectPath(id));
    } finally {
      await rm(draft, { recursive: true, force: true });
    }
    return { projectId: id, openPath: '/?projeto=' + id };
  }

  async function readDraftEntrance(id) {
    await requireProject(id);
    const { entrance } = await readJson(join(projectPath(id), 'projeto.json'));
    if (!Object.values(extensions).some((extension) => entrance === 'entrada.' + extension)) {
      throw notFound('Imagem de entrada não disponível.');
    }
    return readFile(join(projectPath(id), entrance));
  }

  const readReview = (version) => readFile(join(version.path, 'revisao.json'));

  async function readDraft(id) {
    await requireProject(id);
    const stored = await optional(() => readJson(join(projectPath(id), 'rascunho.json')));
    if (stored) return stored;
    const { key, source } = await readJson(join(projectPath(id), 'ativa.json'));
    const review = JSON.parse(await readReview({ path: versionPath(id, key) }));
    if (source === 'resultado') {
      const filename = await resultFile({ path: versionPath(id, key) });
      review.image = review.image.replace(/\.[^.]+$/, '') + '-revisada.' + filename.split('.').at(-1);
      review.elements = [];
      review.generalInstruction = '';
    }
    return { review, source: { key, kind: source } };
  }

  async function saveDraft(id, review, source) {
    await requireProject(id);
    if (source) {
      const path = versionPath(id, source.key);
      await readJson(join(path, 'versao.json'));
      if (source.kind === 'resultado') await resultFile({ path });
      else if (source.kind !== 'original') throw new Error('Origem do rascunho inválida.');
    } else {
      const { entrance } = await readJson(join(projectPath(id), 'projeto.json'));
      if (!entrance) throw notFound('Imagem de entrada não disponível.');
    }
    return writeJson(join(projectPath(id), 'rascunho.json'), { review, source });
  }

  async function ensureProject(id, review, date, user) {
    const path = projectPath(id);
    await mkdir(join(path, 'versoes'), { recursive: true, mode: 0o700 });
    const metadata = join(path, 'projeto.json');
    if (!(await optional(() => readJson(metadata)))) {
      await writeJson(metadata, { id, name: review.image, createdAt: date, createdBy: author(user) });
    }
  }

  async function putVersion(id, key, review, image, date, user) {
    const original = 'original.' + extensions[imageType(image)];
    const path = versionPath(id, key);
    // Complete the revision before making its directory visible to readers.
    const draft = await mkdtemp(join(projectPath(id), 'versoes', '.tmp-'));
    try {
      await writeJson(join(draft, 'revisao.json'), review);
      await writeJson(join(draft, 'versao.json'), { date, original, createdBy: author(user) });
      await writeFile(join(draft, original), image, { mode: 0o600 });
      await rename(draft, path);
    } finally {
      await rm(draft, { recursive: true, force: true });
    }
    return { id, key, path, date, original };
  }

  async function activateVersion(version, source) {
    return writeJson(join(projectPath(version.id), 'ativa.json'), {
      key: version.key, source, date: new Date().toISOString(),
    });
  }

  async function saveRevision(review, image, id, user) {
    const date = new Date().toISOString();
    if (id) {
      await requireProject(id);
    } else {
      id = newProjectId(review.image);
      await ensureProject(id, review, date, user);
    }
    const key = newKey();
    await putVersion(id, key, review, image, date, user);
    await activateVersion({ id, key }, 'original');
    return { key, projectId: id };
  }

  async function findVersion(key) {
    for (const id of await folders(projects, projectPattern)) {
      const path = versionPath(id, key);
      const version = await optional(() => readJson(join(path, 'versao.json')));
      if (version) return { id, key, path, ...version };
    }
    throw notFound('Revisão não encontrada.');
  }

  function readOriginal(version) {
    if (!Object.values(extensions).some((extension) => version.original === 'original.' + extension)) {
      throw new Error('Nome de imagem original inválido.');
    }
    return readFile(join(version.path, version.original));
  }

  async function readResult(version) {
    return readFile(await resultFile(version));
  }

  async function hasResult(version) {
    return Boolean(await optional(() => resultFile(version)));
  }

  async function saveResult(version, bytes, user) {
    const folder = join(version.path, 'resultado');
    const draft = await mkdtemp(join(version.path, '.resultado-'));
    try {
      const filename = 'imagem.' + extensions[imageType(bytes)];
      await writeFile(join(draft, filename), bytes, { mode: 0o600 });
      await writeJson(join(draft, 'autor.json'), { by: author(user), date: new Date().toISOString() });
      try {
        await rename(draft, folder);
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
        return (await readResult(version)).equals(bytes);
      }
    } finally {
      await rm(draft, { recursive: true, force: true });
    }
  }

  async function listProjects() {
    const all = await Promise.all((await folders(projects, projectPattern)).map(async (id) => {
      const path = projectPath(id);
      const metadata = await optional(() => readJson(join(path, 'projeto.json')));
      if (!metadata) return;
      const active = await optional(() => readJson(join(path, 'ativa.json')));
      const versions = await Promise.all((await folders(join(path, 'versoes'), keyPattern)).map(async (key) => {
        const version = { key, path: versionPath(id, key) };
        const { date, createdBy } = await readJson(join(version.path, 'versao.json'));
        const review = JSON.parse(await readReview(version));
        const applied = await hasResult(version);
        return { key, date, applied, review, createdBy: createdBy ?? null };
      }));
      if (!versions.length && !metadata.entrance) return;
      versions.sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
      return { ...metadata, active, versions };
    }));
    return all.filter(Boolean).sort((a, b) =>
      (b.versions.at(-1)?.date || b.createdAt).localeCompare(a.versions.at(-1)?.date || a.createdAt));
  }

  async function removeProject(id) {
    if (!projectPattern.test(id)) throw new Error('Projeto inválido.');
    await rm(projectPath(id), { recursive: true, force: true });
  }

  async function migrateLegacy() {
    const records = await Promise.all((await folders(legacy, keyPattern)).map(async (key) => {
      const path = join(legacy, key);
      const info = await optional(() => stat(join(path, 'review.json')));
      if (info) return { key, path, date: info.mtime.toISOString() };
    }));
    // A legacy project opens at its most recent saved result or original.
    for (const { key, path, date } of records.filter(Boolean).sort((a, b) => b.date.localeCompare(a.date))) {
      let version = await optional(() => findVersion(key));
      if (!version) {
        const review = await readJson(join(path, 'review.json'));
        const image = await readFile(join(path, 'image'));
        const fingerprint = createHash('sha256').update(review.image + '\0').update(image).digest('hex').slice(0, 16);
        const id = slug(review.image) + '-' + fingerprint;
        await ensureProject(id, review, date, null);
        version = await putVersion(id, key, review, image, date, null);
      }
      let applied = await hasResult(version);
      if (!applied) {
        const result = await optional(() => readFile(join(path, 'result')));
        if (result) applied = await saveResult(version, result, null);
      }
      if (!(await optional(() => readJson(join(projectPath(version.id), 'ativa.json'))))) {
        await activateVersion(version, applied ? 'resultado' : 'original');
      }
    }
  }


  // Documento de composição em camadas: projetos/<id>/composicao/rev-000001.json (imutável, versionado).
  async function saveComposition(id, document, { baseVersionKey = null, note = null, user } = {}) {
    await requireProject(id);
    const folder = join(projectPath(id), 'composicao');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 5; attempt++) {
      const names = (await readdir(folder)).filter((name) => /^rev-\d{6}\.json$/.test(name)).sort();
      const rev = names.length ? Number(names.at(-1).slice(4, 10)) + 1 : 1;
      const target = join(folder, 'rev-' + String(rev).padStart(6, '0') + '.json');
      try {
        await writeFile(target, JSON.stringify({
          rev, createdAt: new Date().toISOString(), createdBy: author(user)?.email ?? null, baseVersionKey, note, document,
        }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        return { rev };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    throw new Error('Conflito ao salvar a composição.');
  }

  async function readComposition(id, rev) {
    await requireProject(id);
    const folder = join(projectPath(id), 'composicao');
    const names = ((await optional(() => readdir(folder))) ?? []).filter((name) => /^rev-\d{6}\.json$/.test(name)).sort();
    const name = rev ? 'rev-' + String(rev).padStart(6, '0') + '.json' : names.at(-1);
    if (!name || !names.includes(name)) throw notFound('Composição não encontrada.');
    return readJson(join(folder, name));
  }

  async function listCompositions(id) {
    await requireProject(id);
    const folder = join(projectPath(id), 'composicao');
    const names = ((await optional(() => readdir(folder))) ?? []).filter((name) => /^rev-\d{6}\.json$/.test(name)).sort();
    return Promise.all(names.map(async (name) => {
      const { rev, createdAt, createdBy, note } = await readJson(join(folder, name));
      return { rev, createdAt, createdBy, note };
    }));
  }

  // Tokens pessoais do plugin (so o hash e guardado) em tokens.json.
  const tokensFile = join(data, 'tokens.json');
  const readTokens = async () => (await optional(() => readJson(tokensFile))) ?? [];
  const publicToken = (row) => row && ({
    id: row.id, name: row.name, userId: row.userId, email: row.email, createdAt: row.createdAt,
    expiresAt: row.expiresAt, lastUsedAt: row.lastUsedAt ?? null, revokedAt: row.revokedAt ?? null,
  });

  async function createToken({ hash, name, user, expiresAt }) {
    await mkdir(data, { recursive: true, mode: 0o700 });
    const row = {
      id: randomUUID(), hash, name, userId: user.id, email: user.email, createdAt: new Date().toISOString(), expiresAt,
    };
    await writeJson(tokensFile, [...await readTokens(), row]);
    return publicToken(row);
  }

  async function findToken(hash) {
    return publicToken((await readTokens()).find((row) => row.hash === hash));
  }

  async function listTokens(userId) {
    return (await readTokens()).filter((row) => row.userId === userId && !row.revokedAt).map(publicToken).reverse();
  }

  async function revokeToken(id, userId) {
    const rows = await readTokens();
    const row = rows.find((item) => item.id === id && item.userId === userId && !item.revokedAt);
    if (!row) return false;
    row.revokedAt = new Date().toISOString();
    await writeJson(tokensFile, rows);
    return true;
  }

  async function touchToken(id) {
    const rows = await readTokens();
    const row = rows.find((item) => item.id === id);
    if (!row) return;
    row.lastUsedAt = new Date().toISOString();
    await writeJson(tokensFile, rows);
  }

  async function removeTokensOf(userId) {
    await writeJson(tokensFile, (await readTokens()).filter((row) => row.userId !== userId));
  }

  return {
    kind: 'disk',
    createDraftProject, readDraftEntrance, readDraft, saveDraft, saveRevision, findVersion, readReview, readOriginal,
    readResult, hasResult, saveResult, activateVersion, listProjects, removeProject, migrateLegacy,
    saveComposition, readComposition, listCompositions,
    createToken, findToken, listTokens, revokeToken, touchToken, removeTokensOf,
  };
}
