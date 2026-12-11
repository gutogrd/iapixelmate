import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProject, reviewSelection } from './public/project.js';

const directory = process.env.REVIEW_DIR
  ? resolve(process.env.REVIEW_DIR)
  : fileURLToPath(new URL('./.revisoes', import.meta.url));
const maxImage = 30 * 1024 * 1024;
const maxProject = 1024 * 1024;
const maxBody = maxImage + maxProject + 16 * 1024;
const keyPattern = /^PM-[A-Za-z0-9_-]{22}$/;

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

function imageType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

async function save(project, image) {
  const key = 'PM-' + randomBytes(16).toString('base64url');
  await mkdir(directory, { mode: 0o700, recursive: true });
  const draft = await mkdtemp(join(directory, '.tmp-'));
  try {
    await writeFile(join(draft, 'review.json'), JSON.stringify(project, null, 2) + '\n', { mode: 0o600 });
    await writeFile(join(draft, 'image'), image, { mode: 0o600 });
    await rename(draft, join(directory, key));
  } catch (error) {
    await rm(draft, { recursive: true, force: true });
    throw error;
  }
  return key;
}

async function createRevision(request, response) {
  const type = request.headers['content-type'] || '';
  if (request.headers['x-pixelmate'] !== '1' || request.headers['sec-fetch-site'] === 'cross-site') {
    return send(response, 403, { error: 'Abra o IA Pixelmate para gerar uma chave de revisão.' });
  }
  if (!type.toLowerCase().startsWith('multipart/form-data;')) {
    return send(response, 415, { error: 'Formulário de revisão inválido.' });
  }
  if (Number(request.headers['content-length']) > maxBody) {
    return send(response, 413, { error: 'A imagem deve ter até 30 MB e o JSON até 1 MB.' });
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBody) {
      return send(response, 413, { error: 'A imagem deve ter até 30 MB e o JSON até 1 MB.' });
    }
    chunks.push(chunk);
  }

  let review;
  let image;
  try {
    const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': type } }).formData();
    const data = form.get('review');
    image = form.get('image');
    if (typeof data !== 'string' || Buffer.byteLength(data) > maxProject || !(image instanceof File)) {
      return send(response, 400, { error: 'Inclua a revisão e a imagem original.' });
    }
    review = reviewSelection(parseProject(JSON.parse(data)));
    if (!review.image || (!review.generalInstruction && !review.elements.length)) {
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
  return send(response, 201, { key: await save(review, bytes) });
}

export async function handleRevision(request, response) {
  response.setHeader('Cache-Control', 'no-store');

  try {
    if (request.method === 'POST' && request.url === '/api/revisoes') {
      return await createRevision(request, response);
    }
    const image = request.url === '/api/revisoes/imagem';
    if (request.method !== 'GET' || (!image && request.url !== '/api/revisoes')) {
      return send(response, 404, { error: 'Rota não encontrada.' });
    }
    const key = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!keyPattern.test(key || '')) {
      return send(response, 401, { error: 'Informe uma chave de revisão válida.' });
    }
    const body = await readFile(join(directory, key, image ? 'image' : 'review.json'));
    response.writeHead(200, { 'Content-Type': image ? imageType(body) : 'application/json; charset=utf-8' });
    response.end(body);
  } catch (error) {
    if (response.destroyed || response.headersSent) return;
    if (error.code === 'ENOENT') return send(response, 404, { error: 'Revisão não encontrada.' });
    console.error('Erro ao acessar revisão:', error.code || error.name);
    send(response, 500, { error: 'Não foi possível acessar a revisão.' });
  } finally {
    request.resume();
  }
}
