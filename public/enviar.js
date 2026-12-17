// Página de envio para o celular: o arquivo sobe direto ao armazenamento por link assinado e o app confirma.
const headers = { 'X-Pixelmate': '1', 'Content-Type': 'application/json' };
const projectId = location.pathname.split('/').filter(Boolean).at(-1);
const byId = (id) => document.getElementById(id);
const status = byId('status');
const say = (message, error = false) => { status.textContent = message; status.dataset.error = String(error); };

const info = await fetch('/api/projetos/' + encodeURIComponent(projectId) + '/resumo', { headers }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
byId('project-name').textContent = info ? 'Projeto: ' + info.name : 'Projeto não encontrado.';
if (!info) byId('upload-form').hidden = true;

function put(url, file, type) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.setRequestHeader('Content-Type', type);
    request.upload.onprogress = (event) => { if (event.lengthComputable) byId('progress').value = Math.round((event.loaded / event.total) * 100); };
    request.onload = () => (request.status < 300 ? resolve() : reject(new Error('O armazenamento recusou o arquivo (' + request.status + ').')));
    request.onerror = () => reject(new Error('Falha de rede no envio.'));
    request.send(file);
  });
}

byId('upload-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const file = byId('file').files[0];
  if (!file) return;
  const type = file.type;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(type)) return say('Use PNG, JPEG ou WebP.', true);
  const asset = byId('as-asset').checked || info.hasEntrance;
  byId('progress').hidden = false;
  say('Enviando…');
  try {
    const route = asset ? '/api/projetos/' + projectId + '/anexos' : '/api/projetos/' + projectId + '/imagem/link';
    const prepared = await fetch(route, { method: 'POST', headers, body: JSON.stringify({ contentType: type, name: file.name }) });
    const link = await prepared.json();
    if (!prepared.ok) throw new Error(link.error || 'Não foi possível preparar o envio.');
    await put(link.upload.url, file, type);
    const confirmRoute = asset ? '/api/projetos/' + projectId + '/anexos/' + link.assetId + '/confirmar' : '/api/projetos/' + projectId + '/imagem/confirmar';
    const confirmed = await fetch(confirmRoute, { method: 'POST', headers, body: JSON.stringify({ contentType: type }) });
    if (!confirmed.ok) throw new Error((await confirmed.json()).error || 'Não foi possível confirmar o envio.');
    say(asset ? 'Anexo enviado. Peça à IA para usá-lo.' : 'Imagem enviada. Já dá para editar.');
    byId('open').href = '/?projeto=' + projectId;
    byId('open').hidden = false;
  } catch (error) {
    say(error.message, true);
  } finally {
    byId('progress').hidden = true;
  }
});
