import { parseProject } from './project.js';

const byId = (id) => document.getElementById(id);
const imageInput = byId('image');
const projectInput = byId('project');
const preview = byId('preview');
const stage = byId('stage');
const actualSize = byId('actual-size');
const markers = byId('markers');
const elements = byId('elements');
const instruction = byId('instruction');
const exportButton = byId('export');
const lockButton = byId('lock');
const keyField = byId('review-key');
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);

let image;
let project;
let demoProject;
let selectedId;
let imageRequest = 0;
let projectRequest = 0;
let locking = false;
let reviewKey;

function report(message, error = false) {
  const status = byId('status');
  status.textContent = message;
  status.dataset.error = error;
}

function selected() {
  return project?.elements.find((element) => element.id === selectedId);
}

function updateCount() {
  const count = project?.elements.filter((element) => element.instruction.trim()).length ?? 0;
  exportButton.disabled = !image || !count;
  lockButton.disabled = !image || !count || locking || Boolean(reviewKey);
  byId('counter').textContent = project ? count + ' de ' + project.elements.length + ' anotados' : '';
  elements.querySelectorAll('button').forEach((button, index) => {
    const annotated = Boolean(project.elements[index].instruction.trim());
    button.querySelector('small').textContent = annotated ? 'Anotado' : '';
  });
}

function updateLockControls() {
  const readOnly = locking || Boolean(reviewKey);
  imageInput.disabled = readOnly;
  projectInput.disabled = readOnly;
  instruction.readOnly = readOnly;
  lockButton.hidden = Boolean(reviewKey);
  lockButton.textContent = locking ? 'Bloqueando…' : 'Bloquear revisão';
  byId('locked-review').hidden = !reviewKey;
  keyField.value = reviewKey || '';
  updateCount();
}

function select(id) {
  selectedId = id;
  const element = selected();
  byId('details').hidden = !element;
  for (const button of [...markers.children, ...elements.children]) {
    button.setAttribute('aria-pressed', String(button.dataset.id === id));
  }
  if (!element) return;
  byId('element-name').textContent = element.label;
  byId('element-description').textContent = element.description;
  byId('element-description').hidden = !element.description;
  instruction.value = element.instruction;
}

function makeButton(element, index, isMarker) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.id = element.id;
  button.title = element.label;
  button.addEventListener('click', () => {
    select(element.id);
    instruction.focus({ preventScroll: !isMarker });
  });
  const badge = document.createElement('span');
  badge.className = 'number';
  badge.textContent = index + 1;
  badge.setAttribute('aria-hidden', 'true');
  button.append(badge);
  return button;
}

function render() {
  markers.replaceChildren();
  elements.replaceChildren();
  byId('empty-elements').hidden = Boolean(project);
  project?.elements.forEach((element, index) => {
    const marker = makeButton(element, index, true);
    marker.className = 'marker';
    marker.setAttribute('aria-label', element.label);
    marker.style.left = element.x + '%';
    marker.style.top = element.y + '%';
    marker.style.width = element.width + '%';
    marker.style.height = element.height + '%';
    markers.append(marker);

    const entry = makeButton(element, index, false);
    entry.className = 'element';
    const title = document.createElement('span');
    title.textContent = element.label;
    entry.append(title, document.createElement('small'));
    elements.append(entry);
  });
  select(selectedId);
  updateCount();
}

function reportPair(message) {
  if (image && project?.image && project.image !== image.name) {
    report('As marcações indicam “' + project.image + '”. Confira se você abriu a imagem correspondente.', true);
    return;
  }
  report(message);
}

function showImage(name, url, isDemo = false, file) {
  if (image) URL.revokeObjectURL(image.url);
  image = { name, url, file };
  preview.src = url;
  byId('filename').textContent = isDemo ? 'Imagem de teste · Café da Serra' : name;
  byId('demo-download').hidden = !isDemo;
  byId('picture').hidden = false;
  byId('empty').hidden = true;
  actualSize.disabled = false;
  setActualSize(false);
  updateCount();
}

function setActualSize(enabled) {
  stage.dataset.actualSize = enabled;
  actualSize.setAttribute('aria-pressed', String(enabled));
  stage.scrollTo(0, 0);
}

actualSize.addEventListener('click', () => {
  setActualSize(actualSize.getAttribute('aria-pressed') === 'false');
});

imageInput.addEventListener('change', async () => {
  const file = imageInput.files[0];
  imageInput.value = '';
  if (!file || imageInput.disabled) return;
  const request = ++imageRequest;
  if (!imageTypes.has(file.type) || !file.size || file.size > 30 * 1024 * 1024) {
    return report('Escolha uma imagem PNG, JPEG ou WebP de até 30 MB.', true);
  }

  const url = URL.createObjectURL(file);
  try {
    const candidate = new Image();
    candidate.src = url;
    await candidate.decode();
  } catch {
    URL.revokeObjectURL(url);
    if (request === imageRequest) report('Não foi possível abrir a imagem.', true);
    return;
  }
  if (request !== imageRequest || imageInput.disabled) return URL.revokeObjectURL(url);
  if (demoProject && project === demoProject && file.name !== demoProject.image) {
    project = undefined;
    selectedId = undefined;
    render();
  }
  showImage(file.name, url, false, file);
  reportPair(project ? '' : 'Agora abra o JSON com as marcações do ChatGPT.');
});

projectInput.addEventListener('change', async () => {
  const file = projectInput.files[0];
  projectInput.value = '';
  if (!file || projectInput.disabled) return;
  const request = ++projectRequest;
  try {
    if (file.size > 1024 * 1024) throw new Error('O JSON deve ter até 1 MB.');
    const text = await file.text();
    if (request !== projectRequest || projectInput.disabled) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('O arquivo selecionado não é um JSON válido.');
    }
    project = parseProject(data);
    selectedId = undefined;
    render();
    reportPair(image ? '' : 'Agora abra a imagem que corresponde às marcações.');
  } catch (error) {
    if (request === projectRequest) report(error.message, true);
  }
});

instruction.addEventListener('input', () => {
  const element = selected();
  if (!element || instruction.readOnly) return;
  element.instruction = instruction.value;
  updateCount();
});

function reviewData() {
  return {
    ...project,
    image: image.name,
    elements: project.elements.map((element) => ({ ...element, instruction: element.instruction.trim() })),
  };
}

exportButton.addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(reviewData(), null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = image.name.replace(/\.[^.]+$/, '') + '-revisao.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  reportPair('Anexe o JSON e a imagem original no ChatGPT para solicitar a revisão.');
});

lockButton.addEventListener('click', async () => {
  if (lockButton.disabled) return;
  locking = true;
  updateLockControls();
  report('Salvando a revisão…');
  try {
    const data = new FormData();
    data.set('review', JSON.stringify(reviewData()));
    if (image.file) {
      data.set('image', image.file);
    } else {
      const original = await fetch(image.url);
      if (!original.ok) throw new Error('Não foi possível ler a imagem original.');
      data.set('image', await original.blob(), image.name);
    }
    const response = await fetch('/api/revisoes', {
      method: 'POST',
      headers: { 'X-Pixelmate': '1' },
      body: data,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Não foi possível bloquear a revisão.');
    reviewKey = result.key;
    report('Revisão bloqueada. Compartilhe a chave no chat.');
  } catch (error) {
    report(error.message || 'Não foi possível bloquear a revisão.', true);
  } finally {
    locking = false;
    updateLockControls();
    if (reviewKey) byId('copy-key').focus();
  }
});

byId('copy-key').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(reviewKey);
    report('Chave copiada.');
  } catch {
    keyField.focus();
    keyField.select();
    report('Chave selecionada. Use o comando de copiar.');
  }
});

byId('edit-again').addEventListener('click', () => {
  reviewKey = undefined;
  updateLockControls();
  lockButton.focus();
  report('Edição liberada. Bloqueie novamente para gerar outra chave.');
});

async function loadDemo() {
  const imageUrl = '/demo/cafe-da-serra.jpg';
  const candidate = new Image();
  candidate.src = imageUrl;
  try {
    const [response] = await Promise.all([fetch('/demo/marcacoes.json'), candidate.decode()]);
    if (!response.ok) throw new Error('Marcações indisponíveis.');
    const mapping = parseProject(await response.json());
    if (imageRequest || projectRequest) return;
    demoProject = mapping;
    project = demoProject;
    showImage(mapping.image, imageUrl, true);
    render();
  } catch {
    if (!imageRequest && !projectRequest) report('Não foi possível carregar o exemplo. Você pode abrir seus próprios arquivos.', true);
  }
}

void loadDemo();
