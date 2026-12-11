import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
const key = process.env.OPENAI_API_KEY?.trim();
const model = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1.5';
const password = process.env.EDITOR_PASSWORD;
const maxImageBytes = 10 * 1024 * 1024;
const maxBodyBytes = maxImageBytes + 32 * 1024;
const sizes = new Set(['auto', '1024x1024', '1024x1536', '1536x1024']);
const types = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp']]);
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/editor.js', ['editor.js', 'text/javascript; charset=utf-8']],
]);

if (key && !password && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
  throw new Error('Defina EDITOR_PASSWORD ao habilitar IA em uma interface de rede.');
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function authorized(header) {
  if (!password) return true;
  const expected = Buffer.from('Basic ' + Buffer.from('editor:' + password).toString('base64'));
  const received = Buffer.from(header || '');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function reply(res, status, contentType, body) {
  res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
  res.end(body);
}

function json(res, status, payload) {
  reply(res, status, 'application/json; charset=utf-8', JSON.stringify(payload));
}

async function formData(req) {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data;')) {
    throw new RequestError(415, 'Envie a imagem pelo formulário do editor.');
  }
  if (Number(req.headers['content-length']) > maxBodyBytes) {
    throw new RequestError(413, 'A imagem deve ter até 10 MB.');
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBodyBytes) {
      throw new RequestError(413, 'A imagem deve ter até 10 MB.');
    }
    chunks.push(chunk);
  }

  try {
    return await new Response(Buffer.concat(chunks), {
      headers: { 'Content-Type': contentType },
    }).formData();
  } catch {
    throw new RequestError(400, 'O formulário enviado é inválido.');
  }
}

function matchesType(bytes, type) {
  if (type === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (type === 'image/jpeg') return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
}

let editing = false;
async function edit(req, res) {
  // The custom header prevents ordinary cross-origin forms from invoking the paid endpoint.
  if (req.headers['x-image-editor'] !== '1' || req.headers['sec-fetch-site'] === 'cross-site') {
    throw new RequestError(403, 'Abra o editor para enviar imagens.');
  }
  const data = await formData(req);
  const prompt = data.get('prompt');
  const size = data.get('size') ?? 'auto';
  const image = data.get('image');

  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000 || !sizes.has(size)) {
    throw new RequestError(400, 'Informe uma instrução de até 2.000 caracteres e um formato válido.');
  }
  if (!(image instanceof File) || !types.has(image.type) || !image.size) {
    throw new RequestError(400, 'Selecione uma imagem PNG, JPEG ou WebP.');
  }
  if (image.size > maxImageBytes) throw new RequestError(413, 'A imagem deve ter até 10 MB.');
  const bytes = Buffer.from(await image.arrayBuffer());
  if (!matchesType(bytes, image.type)) throw new RequestError(400, 'O conteúdo não corresponde ao formato da imagem.');
  if (!key) throw new RequestError(503, 'Configure OPENAI_API_KEY no servidor para habilitar a edição.');
  if (editing) throw new RequestError(429, 'Já existe uma edição em andamento. Tente novamente em instantes.');

  const form = new FormData();
  form.set('image', image, 'original.' + types.get(image.type));
  form.set('prompt', prompt.trim());
  form.set('size', size);
  form.set('model', model);
  form.set('output_format', 'png');

  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  editing = true;
  try {
    const upstream = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key },
      body: form,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]),
    });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      console.error('OpenAI Images', upstream.status, upstream.headers.get('x-request-id'));
      if (upstream.status === 400) throw new RequestError(422, 'A IA recusou a edição. Revise a imagem e a instrução.');
      if (upstream.status === 429) throw new RequestError(429, 'A API atingiu um limite de uso. Verifique a cota ou tente novamente.');
      throw new RequestError(502, 'O serviço de IA retornou um erro. Verifique a configuração do servidor.');
    }
    const result = await upstream.json();
    const output = result.data?.[0]?.b64_json;
    if (typeof output !== 'string' || !output) throw new RequestError(502, 'A IA não retornou uma imagem.');
    reply(res, 200, 'image/png', Buffer.from(output, 'base64'));
  } catch (error) {
    if (error.name === 'TimeoutError') throw new RequestError(504, 'A edição demorou demais. Tente novamente.');
    if (error instanceof RequestError || controller.signal.aborted) throw error;
    throw new RequestError(502, 'Não foi possível receber a imagem do serviço de IA.');
  } finally {
    editing = false;
    res.off('close', abort);
  }
}

const server = createServer({ requestTimeout: 60_000 }, async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  try {
    if (!authorized(req.headers.authorization)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Imagemeditor", charset="UTF-8"');
      throw new RequestError(401, 'Autenticação necessária.');
    }

    if (req.method === 'GET' && req.url === '/api/status') return json(res, 200, { configured: Boolean(key) });
    if (req.method === 'POST' && req.url === '/api/edit') return await edit(req, res);
    const asset = req.method === 'GET' && assets.get(req.url);
    if (!asset) throw new RequestError(404, 'Página não encontrada.');
    const [name, contentType] = asset;
    const body = await readFile(new URL('./public/' + name, import.meta.url));
    reply(res, 200, contentType, body);
  } catch (error) {
    if (res.destroyed || res.headersSent) return;
    if (error instanceof RequestError) {
      req.resume();
      return json(res, error.status, { error: error.message });
    }
    console.error(error.message);
    json(res, 500, { error: 'Erro interno do editor.' });
  }
});

server.listen(port, host, () => console.log('Imagemeditor ouvindo em ' + host + ':' + server.address().port));
