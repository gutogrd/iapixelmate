import { setupDrawing } from './drawing.js';
import { maxElements, parseProject, reviewSelection } from './project.js';

const byId = (id) => document.getElementById(id);
const imageInput = byId('image');
const projectInput = byId('project');
const preview = byId('preview');
const stage = byId('stage');
const actualSize = byId('actual-size');
const markers = byId('markers');
const elements = byId('elements');
const instruction = byId('instruction');
const general = byId('general-instruction');
const master = byId('review-all');
const exportButton = byId('export');
const keyButton = byId('lock');
const keyField = byId('review-key');
const undo = byId('undo');
const remove = byId('remove-annotation');
const drawingTools = byId('drawing-tools');
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);

let image;
let project = parseProject({ version: 1, elements: [] });
let selectedId;
let imageRequest = 0;
let projectRequest = 0;
let saving = false;
let draftVersion = 0;
let created = [];

function report(message, error = false) {
  const status = byId('status');
  status.textContent = message;
  status.dataset.error = error;
}

function selected() {
  return project.elements.find((element) => element.id === selectedId);
}

function setKey(key = '') {
  keyField.value = key;
  byId('locked-review').hidden = !key;
}

function updateReview() {
  const locked = project.elements.filter((element) => element.locked).length;
  const total = project.elements.length;
  const hasGeneral = Boolean(project.generalInstruction.trim());
  const ready = Boolean(image) && (!project.image || project.image === image.name) && (locked > 0 || hasGeneral);
  exportButton.disabled = !ready;
  keyButton.disabled = !ready || saving;
  keyButton.textContent = saving ? 'Gerando…' : 'Gerar chave';
  master.disabled = !total;
  master.checked = total > 0 && locked === total;
  master.indeterminate = locked > 0 && locked < total;
  byId('counter').textContent = total ? locked + ' de ' + total + ' na revisão' : '';
  byId('review-summary').textContent = locked || hasGeneral
    ? [locked && locked + (locked === 1 ? ' elemento ligado' : ' elementos ligados'), hasGeneral && 'Edição geral'].filter(Boolean).join(' · ')
    : 'Ligue as chaves dos elementos ou escreva uma instrução geral.';
  const last = project.elements.find((element) => element.id === created.at(-1));
  undo.disabled = !last || last.locked;
  for (const [index, row] of Array.from(elements.children).entries()) {
    const item = project.elements[index];
    row.querySelector('.switch').checked = item.locked;
    row.querySelector('small').textContent = item.locked ? 'Na revisão' : item.instruction.trim() ? 'Rascunho' : '';
  }
  updateSelectionControls();
}

function changed() {
  draftVersion++;
  setKey();
  updateReview();
}

function updateSelectionControls() {
  const element = selected();
  instruction.readOnly = Boolean(element?.locked);
  byId('locked-note').hidden = !element?.locked;
  remove.hidden = !element?.annotation;
  remove.disabled = Boolean(element?.locked);
}

function select(id) {
  selectedId = id;
  const element = selected();
  byId('details').hidden = !element;
  for (const button of markers.children) {
    button.setAttribute('aria-pressed', String(button.dataset.id === id));
  }
  for (const row of elements.children) {
    const button = row.querySelector('.element');
    button.setAttribute('aria-pressed', String(button.dataset.id === id));
  }
  if (!element) return;
  byId('element-name').textContent = element.label;
  byId('element-description').textContent = element.description;
  byId('element-description').hidden = !element.description;
  instruction.value = element.instruction;
  updateSelectionControls();
}

function makeSelectButton(element, index, isMarker) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.id = element.id;
  button.title = element.label;
  button.addEventListener('click', () => {
    select(element.id);
    if (!instruction.readOnly) instruction.focus({ preventScroll: !isMarker });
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
  byId('empty-elements').hidden = project.elements.length > 0;
  project.elements.forEach((element, index) => {
    const marker = makeSelectButton(element, index, true);
    marker.className = 'marker';
    marker.dataset.annotation = Boolean(element.annotation);
    marker.setAttribute('aria-label', element.label);
    Object.assign(marker.style, {
      left: element.x + '%', top: element.y + '%', width: element.width + '%', height: element.height + '%',
    });
    markers.append(marker);

    const row = document.createElement('div');
    row.className = 'element-row';
    const entry = makeSelectButton(element, index, false);
    entry.className = 'element';
    const title = document.createElement('span');
    title.textContent = element.label;
    entry.append(title, document.createElement('small'));

    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'switch';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', 'Incluir ' + element.label + ' na revisão');
    toggle.addEventListener('change', () => {
      element.locked = toggle.checked;
      changed();
    });
    row.append(entry, toggle);
    elements.append(row);
  });
  drawing.render(project.elements);
  select(selectedId);
  updateReview();
}

master.addEventListener('change', () => {
  project.elements.forEach((element) => { element.locked = master.checked; });
  changed();
});

const drawing = setupDrawing({
  canvas: byId('drawing-layer'),
  preview,
  tools: drawingTools,
  textInput: byId('drawing-text'),
  onError: (message) => report(message, true),
  onCreate(shape) {
    if (project.elements.length >= maxElements) return report('A revisão comporta até 100 elementos.', true);
    const id = crypto.randomUUID();
    const label = shape.annotation.type === 'text'
      ? shape.annotation.text
      : shape.label + ' ' + (project.elements.length + 1);
    project.elements.push({ ...shape, id, label, description: '', instruction: '', locked: false });
    created.push(id);
    selectedId = id;
    render();
    changed();
    report('Anotação adicionada. Ligue a chave para incluí-la na revisão.');
  },
});

function removeAnnotation(id) {
  const element = project.elements.find((item) => item.id === id);
  if (!element?.annotation || element.locked) return;
  project.elements = project.elements.filter((item) => item.id !== id);
  created = created.filter((item) => item !== id);
  if (selectedId === id) selectedId = undefined;
  render();
  changed();
  report('Anotação removida.');
}

undo.addEventListener('click', () => removeAnnotation(created.at(-1)));
remove.addEventListener('click', () => removeAnnotation(selectedId));

function showImage(name, url, isDemo = false, file) {
  if (image) URL.revokeObjectURL(image.url);
  image = { name, url, file };
  preview.src = url;
  byId('filename').textContent = isDemo ? 'Imagem de teste · Café da Serra' : name;
  byId('demo-download').hidden = !isDemo;
  byId('picture').hidden = false;
  byId('empty').hidden = true;
  drawingTools.hidden = false;
  actualSize.disabled = false;
  drawing.reset();
  setActualSize(false);
  updateReview();
}

function setActualSize(enabled) {
  stage.dataset.actualSize = enabled;
  actualSize.setAttribute('aria-pressed', String(enabled));
  stage.scrollTo(0, 0);
}

actualSize.addEventListener('click', () => {
  setActualSize(actualSize.getAttribute('aria-pressed') === 'false');
});

function loadProject(next) {
  project = next;
  selectedId = undefined;
  created = [];
  general.value = next.generalInstruction;
  render();
  changed();
}

imageInput.addEventListener('change', async () => {
  const file = imageInput.files[0];
  imageInput.value = '';
  if (!file) return;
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
  if (request !== imageRequest) return URL.revokeObjectURL(url);
  if (image && file.name !== image.name && project.image !== file.name) {
    loadProject(parseProject({ version: 1, elements: [] }));
  }
  project.image ??= file.name;
  showImage(file.name, url, false, file);
  changed();
  report('Imagem aberta.');
});

projectInput.addEventListener('change', async () => {
  const file = projectInput.files[0];
  projectInput.value = '';
  if (!file) return;
  const request = ++projectRequest;
  try {
    if (file.size > 1024 * 1024) throw new Error('O JSON deve ter até 1 MB.');
    const text = await file.text();
    if (request !== projectRequest) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('O arquivo selecionado não é um JSON válido.');
    }
    const next = parseProject(data);
    next.image ??= image?.name;
    loadProject(next);
    if (image && next.image !== image.name) {
      report('As marcações indicam “' + next.image + '”. Abra a imagem correspondente antes de enviar.', true);
    } else {
      report(image ? 'Marcações abertas.' : 'Agora abra a imagem correspondente.');
    }
  } catch (error) {
    if (request === projectRequest) report(error.message, true);
  }
});

instruction.addEventListener('input', () => {
  const element = selected();
  if (!element || instruction.readOnly) return;
  element.instruction = instruction.value;
  changed();
});

general.addEventListener('input', () => {
  project.generalInstruction = general.value;
  changed();
});

function reviewData() {
  return reviewSelection({ ...project, image: image.name });
}

exportButton.addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(reviewData(), null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = image.name.replace(/\.[^.]+$/, '') + '-revisao.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  report('Anexe o JSON e a imagem original no chat para solicitar a revisão.');
});

keyButton.addEventListener('click', async () => {
  if (keyButton.disabled) return;
  const version = draftVersion;
  const originalImage = image;
  saving = true;
  updateReview();
  report('Salvando a revisão…');
  try {
    const data = new FormData();
    data.set('review', JSON.stringify(reviewData()));
    if (originalImage.file) {
      data.set('image', originalImage.file);
    } else {
      const original = await fetch(originalImage.url);
      if (!original.ok) throw new Error('Não foi possível ler a imagem original.');
      data.set('image', await original.blob(), originalImage.name);
    }
    const response = await fetch('/api/revisoes', {
      method: 'POST',
      headers: { 'X-Pixelmate': '1' },
      body: data,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Não foi possível gerar a chave.');
    if (version !== draftVersion) {
      report('A revisão mudou durante o envio. Gere outra chave.');
      return;
    }
    setKey(result.key);
    byId('copy-key').focus();
    report('Chave gerada. Envie-a no chat.');
  } catch (error) {
    report(error.message || 'Não foi possível gerar a chave.', true);
  } finally {
    saving = false;
    updateReview();
  }
});

byId('copy-key').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(keyField.value);
    report('Chave copiada.');
  } catch {
    keyField.focus();
    keyField.select();
    report('Chave selecionada. Use o comando de copiar.');
  }
});

async function loadDemo() {
  const imageUrl = '/demo/cafe-da-serra.jpg';
  const candidate = new Image();
  candidate.src = imageUrl;
  const version = draftVersion;
  try {
    const [response] = await Promise.all([fetch('/demo/marcacoes.json'), candidate.decode()]);
    if (!response.ok) throw new Error('Marcações indisponíveis.');
    const mapping = parseProject(await response.json());
    if (imageRequest || projectRequest) return;
    if (version !== draftVersion) mapping.generalInstruction = project.generalInstruction;
    loadProject(mapping);
    showImage(mapping.image, imageUrl, true);
  } catch {
    if (!imageRequest && !projectRequest) report('Não foi possível carregar o exemplo. Você pode abrir seus próprios arquivos.', true);
  }
}

void loadDemo();
