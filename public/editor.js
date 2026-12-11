const byId = (id) => document.getElementById(id);
const form = byId('editor');
const input = byId('image');
const prompt = byId('prompt');
const size = byId('size');
const stage = byId('stage');
const preview = byId('preview');
const submit = byId('submit');
const replace = byId('replace');
const reuse = byId('reuse');
const download = byId('download');
const originalView = byId('view-original');
const editedView = byId('view-edited');
const supported = new Set(['image/png', 'image/jpeg', 'image/webp']);
const maxBytes = 10 * 1024 * 1024;

let original;
let result;
let configured = false;
let busy = false;

function report(message, error = false) {
  const status = byId('status');
  status.textContent = message;
  status.dataset.error = error;
}

function renderControls() {
  submit.disabled = busy || !configured || !original || !prompt.value.trim();
  byId('submit-label').textContent = busy ? 'Aguarde…' : 'Editar com IA';
  input.disabled = busy;
  replace.disabled = busy;
  prompt.disabled = busy;
  size.disabled = busy;
  reuse.disabled = busy;
  originalView.disabled = !original;
  editedView.disabled = !result;
  byId('drop-zone').hidden = Boolean(original);
  replace.hidden = !original;
  reuse.hidden = !result;
  download.hidden = !result;
  if (result) download.href = result.url;
  else download.removeAttribute('href');
}

function show(edited = false) {
  const image = edited ? result : original;
  if (!image) return;
  preview.src = image.url;
  preview.alt = edited ? 'Imagem editada' : 'Imagem original';
  preview.hidden = false;
  originalView.setAttribute('aria-pressed', String(!edited));
  editedView.setAttribute('aria-pressed', String(edited));
}

async function selectImage(file) {
  if (!file || busy) return;
  if (!supported.has(file.type) || !file.size || file.size > maxBytes) {
    report('Selecione um arquivo PNG, JPEG ou WebP de até 10 MB.', true);
    return;
  }
  busy = true;
  renderControls();
  const url = URL.createObjectURL(file);
  try {
    const candidate = new Image();
    candidate.src = url;
    await candidate.decode();
    if (original) URL.revokeObjectURL(original.url);
    if (result) URL.revokeObjectURL(result.url);
    original = { file, url };
    result = undefined;
    byId('filename').textContent = file.name;
    show();
    report('');
  } catch {
    URL.revokeObjectURL(url);
    report('Não foi possível abrir esta imagem.', true);
  } finally {
    busy = false;
    renderControls();
  }
}

input.addEventListener('change', () => {
  const file = input.files[0];
  input.value = '';
  void selectImage(file);
});
replace.addEventListener('click', () => input.click());
reuse.addEventListener('click', () => {
  const file = new File([result.blob], 'imagem-editada.png', { type: 'image/png' });
  void selectImage(file);
});
originalView.addEventListener('click', () => show());
editedView.addEventListener('click', () => show(true));
prompt.addEventListener('input', renderControls);

stage.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (!busy) stage.classList.add('dragging');
});
stage.addEventListener('dragleave', (event) => {
  if (!stage.contains(event.relatedTarget)) stage.classList.remove('dragging');
});
stage.addEventListener('drop', (event) => {
  event.preventDefault();
  stage.classList.remove('dragging');
  void selectImage(event.dataTransfer.files[0]);
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  const body = new FormData();
  body.set('image', original.file);
  body.set('prompt', prompt.value.trim());
  body.set('size', size.value);
  busy = true;
  renderControls();
  report('Editando imagem. Isso pode levar alguns minutos…');
  try {
    const response = await fetch('/api/edit', {
      method: 'POST',
      headers: { 'X-Image-Editor': '1' },
      body,
    });
    if (!response.ok) {
      const details = await response.json().catch(() => ({}));
      throw new Error(details.error || 'O servidor não concluiu a edição.');
    }
    const blob = await response.blob();
    if (blob.type !== 'image/png' || !blob.size) throw new Error('O servidor não retornou uma imagem válida.');
    if (result) URL.revokeObjectURL(result.url);
    result = { blob, url: URL.createObjectURL(blob) };
    show(true);
    report('Edição concluída.');
  } catch (error) {
    report(error.message || 'Não foi possível concluir a edição.', true);
  } finally {
    busy = false;
    renderControls();
  }
});

const configuration = byId('configuration');
try {
  const response = await fetch('/api/status');
  if (!response.ok) throw new Error();
  configured = (await response.json()).configured;
  if (!configured) {
    configuration.textContent = 'A edição com IA fica disponível quando o servidor é configurado.';
    configuration.hidden = false;
  }
} catch {
  report('Não foi possível conectar ao servidor. Recarregue a página para tentar novamente.', true);
}
renderControls();
