import { parseProject, reviewSelection } from './public/project.js';

import { readFile } from 'node:fs/promises';
import {
  activateVersion, findVersion, imageType, keyPattern, listProjects, migrateLegacy,
  readOriginal, readReview, resultFile, saveResult, saveRevision,
} from './storage.js';

const maxImage = 30 * 1024 * 1024;
const maxProject = 1024 * 1024;
const maxBody = maxImage + maxProject + 16 * 1024;
const resultPath = '/api/revisoes/resultado';

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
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

async function createRevision(request, response) {
  const type = request.headers['content-type'] || '';
  if (request.headers['x-pixelmate'] !== '1' || request.headers['sec-fetch-site'] === 'cross-site') {
    return send(response, 403, { error: 'Abra o IA Pixelmate para gerar uma chave de revisão.' });
  }
  if (!type.toLowerCase().startsWith('multipart/form-data;')) {
    return send(response, 415, { error: 'Formulário de revisão inválido.' });
  }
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
  return send(response, 201, await saveRevision(review, bytes, projectId));
}

async function uploadResult(request, response, version) {
  const bytes = await requestBytes(request, maxImage);
  if (!bytes) return send(response, 413, { error: 'A imagem revisada deve ter até 30 MB.' });
  const type = imageType(bytes);
  if (!type || type !== request.headers['content-type']) {
    return send(response, 415, { error: 'Envie a imagem revisada como PNG, JPEG ou WebP.' });
  }
  if (!(await saveResult(version, bytes))) {
    return send(response, 409, { error: 'Esta revisão já tem um resultado. Gere uma nova chave para outra versão.' });
  }
  return send(response, 200, { ready: true });
}

let migration;

export async function handleRevision(request, response) {
  response.setHeader('Cache-Control', 'no-store');

  try {
    if (request.url === '/api/projetos') {
      if (request.method !== 'GET') return send(response, 404, { error: 'Rota não encontrada.' });
      if (request.headers['x-pixelmate'] !== '1' || request.headers['sec-fetch-site'] === 'cross-site') {
        return send(response, 403, { error: 'Abra o IA Pixelmate para consultar o histórico local.' });
      }
    }
    migration ??= migrateLegacy().catch((error) => {
      migration = undefined;
      throw error;
    });
    await migration;
    if (request.url === '/api/projetos') return send(response, 200, { projects: await listProjects() });
    if (request.method === 'POST' && request.url === '/api/revisoes') {
      return await createRevision(request, response);
    }
    const result = request.url === resultPath;
    const original = request.url === '/api/revisoes/imagem';
    const review = request.url === '/api/revisoes';
    const activate = request.url === '/api/revisoes/ativa';
    const valid = (request.method === 'GET' && (result || original || review))
      || (request.method === 'POST' && (result || activate))
      || (request.method === 'HEAD' && result);
    if (!valid) return send(response, 404, { error: 'Rota não encontrada.' });

    const key = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!keyPattern.test(key || '')) {
      return send(response, 401, { error: 'Informe uma chave de revisão válida.' });
    }
    const version = await findVersion(key);
    if (activate) {
      const source = request.headers['x-pixelmate-version'];
      if (source !== 'original' && source !== 'resultado') return send(response, 400, { error: 'Versão inválida.' });
      if (source === 'resultado') await resultFile(version);
      await activateVersion(version, source);
      return send(response, 200, { projectId: version.id });
    }
    if (request.method === 'POST') return await uploadResult(request, response, version);
    if (request.method === 'HEAD') {
      await resultFile(version);
      response.writeHead(200);
      return response.end();
    }
    const body = result ? await readFile(await resultFile(version)) : original ? await readOriginal(version) : await readReview(version);
    if (review) response.setHeader('Link', '<' + resultPath + '>; rel="related"; title="Imagem revisada"');
    response.setHeader('X-Pixelmate-Project', version.id);
    response.writeHead(200, { 'Content-Type': review ? 'application/json; charset=utf-8' : imageType(body) });
    response.end(body);
  } catch (error) {
    if (response.destroyed || response.headersSent) return;
    if (error.code === 'ENOENT') {
      const message = request.method === 'GET' && request.url === resultPath
        ? 'Ainda não há uma imagem revisada para esta chave.'
        : 'Revisão ou projeto não encontrado.';
      return send(response, 404, { error: message });
    }
    console.error('Erro ao acessar revisão:', error.code || error.name);
    send(response, 500, { error: 'Não foi possível acessar a revisão.' });
  } finally {
    request.resume();
  }
}
