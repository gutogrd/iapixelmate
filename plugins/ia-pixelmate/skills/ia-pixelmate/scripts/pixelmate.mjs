import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const keyPattern = /^PM-[A-Za-z0-9_-]{22}$/;
const projectPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{16}$/;
const maxImageBytes = 30 * 1024 * 1024;
const maxJsonBytes = 1024 * 1024;
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const [command, ...args] = process.argv.slice(2);

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

async function readLimited(path, limit) {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new Error('O arquivo excede o tamanho permitido ou não é um arquivo regular.');
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new Error('O arquivo excede o tamanho permitido.');
  return bytes;
}

const loopback = ['127.0.0.1', 'localhost', '[::1]'];

// Local (http://127.0.0.1:3000) ou o servidor da equipe (https://pixelmate.estrategiagc.com.br). Remoto exige https.
function localOrigin() {
  const url = new URL(process.env.PIXELMATE_URL || 'http://127.0.0.1:3000');
  const local = loopback.includes(url.hostname);
  if (!['http:', 'https:'].includes(url.protocol) || (!local && url.protocol !== 'https:')
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use http://127.0.0.1:PORTA (local) ou um endereço https do IA Pixelmate em PIXELMATE_URL.');
  }
  return url.origin;
}

// Token pessoal (gerado em "Token do plugin" no app). Necessário no servidor da equipe para criar projetos e listar pendências.
function personalToken() {
  const token = process.env.PIXELMATE_TOKEN;
  if (token && !/^PMT-[A-Za-z0-9_-]{32}$/.test(token)) throw new Error('PIXELMATE_TOKEN inválido. Gere outro na tela do app.');
  return token;
}

async function api(path, { key, headers, ...options } = {}) {
  const response = await fetch(localOrigin() + path, {
    ...options,
    // Downloads de imagem redirecionam para um link assinado do Storage (a credencial não segue para outro host).
    redirect: options.method && options.method !== 'GET' && options.method !== 'HEAD' ? 'error' : 'follow',
    signal: AbortSignal.timeout(options.timeout ?? 60_000),
    headers: {
      'X-Pixelmate': '1',
      ...(key ? { Authorization: 'Bearer ' + key } : personalToken() ? { Authorization: 'Bearer ' + personalToken() } : {}),
      ...headers,
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'O editor retornou HTTP ' + response.status + '.');
  }
  return response;
}

function projectLink(projectId) {
  if (projectId && !projectPattern.test(projectId)) throw new Error('ID de projeto inválido.');
  const openPath = projectId ? '/?projeto=' + projectId : '/';
  return { openPath, url: localOrigin() + openPath };
}

async function openEditor([projectId]) {
  const link = projectLink(projectId);
  await api(projectId ? '/api/projetos/' + projectId : '/api/projetos');
  return link;
}

async function sendImage([path, mappingPath]) {
  const bytes = await readLimited(path, maxImageBytes);
  const type = imageType(bytes);
  if (!type) throw new Error('Escolha uma imagem PNG, JPEG ou WebP.');
  const mapping = mappingPath
    ? JSON.parse((await readLimited(mappingPath, maxJsonBytes)).toString('utf8'))
    : { version: 1, elements: [] };
  const image = basename(path);
  const review = { ...mapping, image };
  // Preferência: a imagem sobe direto ao Storage por link assinado (não passa pelo servidor do app).
  const prepared = await fetch(localOrigin() + '/api/projetos/upload-link', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'X-Pixelmate': '1', 'Content-Type': 'application/json', ...(personalToken() ? { Authorization: 'Bearer ' + personalToken() } : {}) },
    body: JSON.stringify({ review, contentType: type }),
  });
  if (prepared.ok) {
    const { projectId: newId, upload } = await prepared.json();
    const put = await fetch(upload.url, { method: upload.method, headers: { 'Content-Type': type }, body: bytes, signal: AbortSignal.timeout(600_000) });
    if (!put.ok) throw new Error('O envio ao armazenamento falhou (HTTP ' + put.status + ').');
    await api('/api/projetos/' + newId + '/imagem/confirmar', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: type }),
    });
    return { projectId: newId, ...projectLink(newId) };
  }
  if (prepared.status !== 501) {
    const failure = await prepared.json().catch(() => ({}));
    throw new Error(failure.error || 'O editor retornou HTTP ' + prepared.status + '.');
  }
  const body = new FormData();
  body.set('image', new Blob([bytes], { type }), image);
  body.set('review', JSON.stringify(review));
  const { projectId } = await (await api('/api/projetos', { method: 'POST', body })).json();
  if (!projectPattern.test(projectId)) throw new Error('O servidor não devolveu um ID de projeto válido.');
  return { projectId, ...projectLink(projectId) };
}

async function pending([projectId]) {
  if (projectId && !projectPattern.test(projectId)) throw new Error('ID de projeto inválido.');
  const { projects } = await (await api('/api/projetos')).json();
  const selected = projectId ? projects.filter((project) => project.id === projectId) : projects;
  if (projectId && !selected.length) throw new Error('Projeto não encontrado.');
  const revisions = selected.flatMap((project) => project.versions.filter((version) => !version.applied).map((version) => ({
    projectId: project.id,
    project: project.name,
    image: version.review.image,
    date: version.date,
    key: version.key,
  })));
  revisions.sort((a, b) => b.date.localeCompare(a.date));
  return { pending: revisions };
}

async function readRevision([key]) {
  if (!keyPattern.test(key)) throw new Error('Informe uma chave PM válida.');
  const [metadata, image] = await Promise.all([
    api('/api/revisoes', { key }),
    api('/api/revisoes/imagem', { key }),
  ]);
  const review = await metadata.json();
  const bytes = Buffer.from(await image.arrayBuffer());
  const type = imageType(bytes);
  if (!type || bytes.length > maxImageBytes) throw new Error('O original não é uma imagem aceitável.');
  const directory = await mkdtemp(join(tmpdir(), 'ia-pixelmate-'));
  const original = join(directory, 'original.' + extensions[type]);
  const reviewFile = join(directory, 'revisao.json');
  await Promise.all([
    writeFile(original, bytes, { mode: 0o600 }),
    writeFile(reviewFile, JSON.stringify(review, null, 2) + '\n', { mode: 0o600 }),
  ]);
  return { original, reviewFile, review };
}

async function returnImage([key, path]) {
  if (!keyPattern.test(key)) throw new Error('Informe uma chave PM válida.');
  const bytes = await readLimited(path, maxImageBytes);
  const type = imageType(bytes);
  if (!type) throw new Error('Escolha uma imagem PNG, JPEG ou WebP.');
  const metadata = await api('/api/revisoes', { key });
  const projectId = metadata.headers.get('X-Pixelmate-Project');
  await metadata.body?.cancel();
  const prepared = await fetch(localOrigin() + '/api/revisoes/resultado/link', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'X-Pixelmate': '1', Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: type }),
  });
  if (prepared.ok) {
    // Envio direto ao Storage por link assinado; depois o servidor confere e registra o resultado.
    const upload = await prepared.json();
    const put = await fetch(upload.url, { method: upload.method, headers: { 'Content-Type': type }, body: bytes, signal: AbortSignal.timeout(600_000) });
    if (!put.ok) throw new Error('O envio ao armazenamento falhou (HTTP ' + put.status + ').');
    await api('/api/revisoes/resultado/confirmar', {
      method: 'POST', key, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: type }),
    });
  } else if (prepared.status === 501) {
    await api('/api/revisoes/resultado', { method: 'POST', key, headers: { 'Content-Type': type }, body: bytes });
  } else {
    const failure = await prepared.json().catch(() => ({}));
    throw new Error(failure.error || 'O editor retornou HTTP ' + prepared.status + '.');
  }
  await api('/api/revisoes/resultado', { method: 'HEAD', key });
  return { ready: true, ...projectLink(projectId) };
}

const commands = {
  abrir: { min: 0, max: 1, run: openEditor },
  enviar: { min: 1, max: 2, run: sendImage },
  pendencias: { min: 0, max: 1, run: pending },
  ler: { min: 1, max: 1, run: readRevision },
  devolver: { min: 2, max: 2, run: returnImage },
};
try {
  const selected = Object.hasOwn(commands, command) && commands[command];
  if (!selected || args.length < selected.min || args.length > selected.max) {
    throw new Error('Use: abrir [projeto], enviar <imagem> [marcações], pendencias [projeto], ler <chave> ou devolver <chave> <imagem>.');
  }
  console.log(JSON.stringify(await selected.run(args)));
} catch (error) {
  const message = error.message === 'fetch failed' ? 'O IA Pixelmate não respondeu. Confira PIXELMATE_URL e se o app está rodando.' : error.message;
  console.error(message);
  process.exitCode = 1;
}
