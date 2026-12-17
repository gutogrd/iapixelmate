import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { imageType } from './storage.js';

const [imagePath, mappingPath] = process.argv.slice(2);
try {
  const origin = new URL(process.env.PIXELMATE_URL || 'http://127.0.0.1:' + (process.env.PORT || '3000'));
  if (!imagePath) {
    const response = await fetch(origin);
    if (!response.ok) throw new Error('O IA Pixelmate não está disponível neste endereço.');
    await response.body?.cancel();
    console.log(origin.href);
  } else {
    await importProject(origin);
  }
} catch (error) {
  console.error(error.message === 'fetch failed' ? 'Inicie o IA Pixelmate antes de abrir um projeto.' : error.message);
  process.exitCode = 1;
}

async function importProject(origin) {
  const bytes = await readFile(imagePath);
  const type = imageType(bytes);
  if (!type) throw new Error('Escolha uma imagem PNG, JPEG ou WebP.');
  const mapping = mappingPath ? JSON.parse(await readFile(mappingPath, 'utf8')) : { version: 1, elements: [] };
  const image = basename(imagePath);
  const form = new FormData();
  form.set('image', new Blob([bytes], { type }), image);
  form.set('review', JSON.stringify({ ...mapping, image }));
  const response = await fetch(new URL('/api/projetos', origin), {
    method: 'POST',
    headers: { 'X-Pixelmate': '1', ...(process.env.PIXELMATE_TOKEN ? { Authorization: 'Bearer ' + process.env.PIXELMATE_TOKEN } : {}) },
    body: form,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Não foi possível enviar ao Pixelmate.');
  console.log(new URL(data.openPath, origin).href);
}
