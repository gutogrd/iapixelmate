import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const legacy = resolve(process.env.REVIEW_DIR || fileURLToPath(new URL('./.revisoes', import.meta.url)));
const data = resolve(process.env.PIXELMATE_DATA_DIR || process.env.REVIEW_DIR
  || fileURLToPath(new URL('../ia-pixelmate-dados', import.meta.url)));
const projects = join(data, 'projetos');
export const keyPattern = /^PM-[A-Za-z0-9_-]{22}$/;
export const projectPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{16}$/;
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

export function imageType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

function token() {
  return randomBytes(8).toString('hex');
}

function slug(name) {
  return name.replace(/\.[^.]+$/, '').normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-+|-+$/g, '') || 'projeto';
}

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

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function writeJson(path, value) {
  const temporary = path + '.tmp-' + token();
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function projectPath(id) {
  return join(projects, id);
}

function versionPath(id, key) {
  return join(projectPath(id), 'versoes', key);
}

async function requireProject(id) {
  if (projectPattern.test(id) && await optional(() => readJson(join(projectPath(id), 'projeto.json')))) return;
  const error = new Error('Projeto não encontrado.');
  error.code = 'ENOENT';
  throw error;
}

export async function createDraftProject(review, image) {
  const id = slug(review.image) + '-' + token();
  const date = new Date().toISOString();
  await mkdir(projects, { recursive: true, mode: 0o700 });
  const draft = await mkdtemp(join(projects, '.projeto-'));
  try {
    const filename = 'entrada.' + extensions[imageType(image)];
    await writeFile(join(draft, filename), image, { mode: 0o600 });
    await writeJson(join(draft, 'projeto.json'), { id, name: review.image, createdAt: date, entrance: filename });
    await writeJson(join(draft, 'rascunho.json'), { review, source: null });
    await mkdir(join(draft, 'versoes'), { mode: 0o700 });
    await rename(draft, projectPath(id));
  } finally {
    await rm(draft, { recursive: true, force: true });
  }
  return { projectId: id, openPath: '/?projeto=' + id };
}

export async function readDraftEntrance(id) {
  await requireProject(id);
  const { entrance } = await readJson(join(projectPath(id), 'projeto.json'));
  if (!Object.values(extensions).some((extension) => entrance === 'entrada.' + extension)) {
    const error = new Error('Imagem de entrada não disponível.');
    error.code = 'ENOENT';
    throw error;
  }
  return readFile(join(projectPath(id), entrance));
}

export async function readDraft(id) {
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

export async function saveDraft(id, review, source) {
  await requireProject(id);
  if (source) {
    const path = versionPath(id, source.key);
    await readJson(join(path, 'versao.json'));
    if (source.kind === 'resultado') await resultFile({ path });
    else if (source.kind !== 'original') throw new Error('Origem do rascunho inválida.');
  } else {
    const { entrance } = await readJson(join(projectPath(id), 'projeto.json'));
    if (!entrance) {
      const error = new Error('Imagem de entrada não disponível.');
      error.code = 'ENOENT';
      throw error;
    }
  }
  return writeJson(join(projectPath(id), 'rascunho.json'), { review, source });
}

async function ensureProject(id, review, date) {
  const path = projectPath(id);
  await mkdir(join(path, 'versoes'), { recursive: true, mode: 0o700 });
  const metadata = join(path, 'projeto.json');
  if (!(await optional(() => readJson(metadata)))) {
    await writeJson(metadata, { id, name: review.image, createdAt: date });
  }
}

async function putVersion(id, key, review, image, date) {
  const original = 'original.' + extensions[imageType(image)];
  const path = versionPath(id, key);
  // Complete the revision before making its directory visible to readers.
  const draft = await mkdtemp(join(projectPath(id), 'versoes', '.tmp-'));
  try {
    await writeJson(join(draft, 'revisao.json'), review);
    await writeJson(join(draft, 'versao.json'), { date, original });
    await writeFile(join(draft, original), image, { mode: 0o600 });
    await rename(draft, path);
  } finally {
    await rm(draft, { recursive: true, force: true });
  }
  return { id, key, path, date, original };
}

export async function saveRevision(review, image, id) {
  const date = new Date().toISOString();
  if (id) {
    await requireProject(id);
  } else {
    id = slug(review.image) + '-' + token();
    await ensureProject(id, review, date);
  }
  const key = 'PM-' + randomBytes(16).toString('base64url');
  await putVersion(id, key, review, image, date);
  await activateVersion({ id, key }, 'original');
  return { key, projectId: id };
}

export async function findVersion(key) {
  for (const id of await folders(projects, projectPattern)) {
    const path = versionPath(id, key);
    const version = await optional(() => readJson(join(path, 'versao.json')));
    if (version) return { id, key, path, ...version };
  }
  const error = new Error('Revisão não encontrada.');
  error.code = 'ENOENT';
  throw error;
}

export function readReview(version) {
  return readFile(join(version.path, 'revisao.json'));
}

export function readOriginal(version) {
  if (!Object.values(extensions).some((extension) => version.original === 'original.' + extension)) {
    throw new Error('Nome de imagem original inválido.');
  }
  return readFile(join(version.path, version.original));
}

function isImage(filename) {
  return Object.values(extensions).some((extension) => filename === 'imagem.' + extension);
}

export async function resultFile(version) {
  const folder = join(version.path, 'resultado');
  const filename = (await readdir(folder)).find(isImage);
  if (filename) return join(folder, filename);
  const error = new Error('Resultado não encontrado.');
  error.code = 'ENOENT';
  throw error;
}

export async function saveResult(version, bytes) {
  const folder = join(version.path, 'resultado');
  const draft = await mkdtemp(join(version.path, '.resultado-'));
  try {
    const filename = 'imagem.' + extensions[imageType(bytes)];
    await writeFile(join(draft, filename), bytes, { mode: 0o600 });
    try {
      await rename(draft, folder);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      const existing = await readFile(await resultFile(version));
      return existing.equals(bytes);
    }
  } finally {
    await rm(draft, { recursive: true, force: true });
  }
}

export function activateVersion(version, source) {
  return writeJson(join(projectPath(version.id), 'ativa.json'), {
    key: version.key, source, date: new Date().toISOString(),
  });
}

export async function listProjects() {
  const all = await Promise.all((await folders(projects, projectPattern)).map(async (id) => {
    const path = projectPath(id);
    const metadata = await optional(() => readJson(join(path, 'projeto.json')));
    if (!metadata) return;
    const active = await optional(() => readJson(join(path, 'ativa.json')));
    const versions = await Promise.all((await folders(join(path, 'versoes'), keyPattern)).map(async (key) => {
      const version = { key, path: versionPath(id, key) };
      const { date } = await readJson(join(version.path, 'versao.json'));
      const review = JSON.parse(await readReview(version));
      const applied = Boolean(await optional(() => resultFile(version)));
      return { key, date, applied, review };
    }));
    if (!versions.length && !metadata.entrance) return;
    versions.sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
    return { ...metadata, active, versions };
  }));
  return all.filter(Boolean).sort((a, b) =>
    (b.versions.at(-1)?.date || b.createdAt).localeCompare(a.versions.at(-1)?.date || a.createdAt));
}

export async function migrateLegacy() {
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
      await ensureProject(id, review, date);
      version = await putVersion(id, key, review, image, date);
    }
    let applied = Boolean(await optional(() => resultFile(version)));
    if (!applied) {
      const result = await optional(() => readFile(join(path, 'result')));
      if (result) applied = await saveResult(version, result);
    }
    if (!(await optional(() => readJson(join(projectPath(version.id), 'ativa.json'))))) {
      await activateVersion(version, applied ? 'resultado' : 'original');
    }
  }
}
