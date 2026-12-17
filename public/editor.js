import { setupDrawing } from './drawing.js';
import { fetchProjectImage, fetchRevision, fetchRevisionImage, setupHistory } from './history.js';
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
const moveButton = byId('move-element');
const drawingTools = byId('drawing-tools');
const picture = byId('picture');
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const arrows = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };

let image;
let project = parseProject({ version: 1, elements: [] });
let selectedId;
let imageRequest = 0;
let projectRequest = 0;
let saving = false;
let draftVersion = 0;
let history = [];
let saveQueue = Promise.resolve();
let saveTimer;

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
  byId('chat-request').hidden = true;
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
  undo.disabled = !history.length;
  for (const [index, row] of Array.from(elements.children).entries()) {
    const item = project.elements[index];
    row.querySelector('.switch').checked = item.locked;
    row.querySelector('small').textContent = item.locked ? 'Na revisão' : item.instruction.trim() ? 'Rascunho' : '';
  }
  updateSelectionControls();
}

function changed(persist = true) {
  draftVersion++;
  setKey();
  updateReview();
  if (persist) scheduleDraft();
}

function projectLocation(id) {
  const locationUrl = new URL(location.href);
  if (id) locationUrl.searchParams.set('projeto', id);
  else locationUrl.searchParams.delete('projeto');
  window.history.replaceState(null, '', locationUrl);
}

function scheduleDraft(immediate = false) {
  clearTimeout(saveTimer);
  if (!image || (project.image && project.image !== image.name)) return;
  const target = image;
  byId('draft-status').textContent = 'Alterações a salvar…';
  if (immediate) void persistDraft(target).catch(() => {});
  else saveTimer = setTimeout(() => { void persistDraft(target).catch(() => {}); }, 450);
}

// Com armazenamento Supabase o navegador envia a imagem por link assinado (o servidor informa em /api/me).
const directUploads = fetch('/api/me', { headers: { 'X-Pixelmate': '1' } })
  .then((response) => (response.ok ? response.json() : {})).then((me) => Boolean(me.links)).catch(() => false);

function persistDraft(target) {
  const task = saveQueue.then(async () => {
    if (!target || target !== image || target.savedVersion === draftVersion
      || (project.image && project.image !== target.name)) return;
    const version = draftVersion;
    const review = { ...project, image: target.name };
    let response;
    if (target.projectId) {
      response = await fetch('/api/projetos/' + target.projectId, {
        method: 'PUT',
        headers: { 'X-Pixelmate': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ review, source: target.source }),
      });
    } else {
      const file = target.file ?? await fetch(target.url).then((original) => {
        if (!original.ok) throw new Error('Imagem original indisponível.');
        return original.blob();
      });
      const type = file.type;
      if (await directUploads && ['image/png', 'image/jpeg', 'image/webp'].includes(type)) {
        // A imagem sobe direto ao armazenamento por link assinado, sem passar pelo servidor do app.
        const prepared = await fetch('/api/projetos/upload-link', {
          method: 'POST', headers: { 'X-Pixelmate': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ review, contentType: type }),
        });
        const link = await prepared.json();
        if (!prepared.ok) throw new Error(link.error || 'Não foi possível preparar o envio da imagem.');
        const sent = await fetch(link.upload.url, { method: 'PUT', headers: { 'Content-Type': type }, body: file });
        if (!sent.ok) throw new Error('Não foi possível enviar a imagem ao armazenamento.');
        response = await fetch('/api/projetos/' + link.projectId + '/imagem/confirmar', {
          method: 'POST', headers: { 'X-Pixelmate': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ contentType: type }),
        });
      } else {
        const form = new FormData();
        form.set('review', JSON.stringify(review));
        form.set('image', file, target.name);
        response = await fetch('/api/projetos', {
          method: 'POST', headers: { 'X-Pixelmate': '1' }, body: form,
        });
      }
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Não foi possível salvar o projeto.');
    target.savedVersion = version;
    if (data.projectId) {
      target.projectId = data.projectId;
      if (target === image) projectLocation(target.projectId);
      void reviewHistory.refresh();
    }
    if (target === image && version === draftVersion) byId('draft-status').textContent = 'Projeto salvo no disco.';
  });
  saveQueue = task.catch(() => {
    if (target === image) byId('draft-status').textContent = 'Não foi possível salvar no disco. Tente novamente antes de fechar.';
  });
  return task;
}

function updateSelectionControls() {
  const element = selected();
  instruction.readOnly = Boolean(element?.locked);
  byId('locked-note').hidden = !element?.locked;
  moveButton.disabled = !image;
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
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'Delete') return;
    event.preventDefault();
    removeElement(element.id);
    undo.focus({ preventScroll: true });
  });
  button.addEventListener('click', (event) => {
    if (event.defaultPrevented) return;
    select(element.id);
    if (isMarker && picture.dataset.tool === 'move') return;
    if (!instruction.readOnly) instruction.focus({ preventScroll: !isMarker });
  });
  const badge = document.createElement('span');
  badge.className = 'number';
  badge.textContent = index + 1;
  badge.setAttribute('aria-hidden', 'true');
  button.append(badge);
  return button;
}

function positionMarker(marker, element) {
  Object.assign(marker.style, {
    left: element.x + '%', top: element.y + '%', width: element.width + '%', height: element.height + '%',
  });
}

function translated(marker, element, from, dx, dy) {
  const points = from.annotation?.points || [];
  const xs = [from.x, from.x + from.width, ...points.map(([x]) => x)];
  const ys = [from.y, from.y + from.height, ...points.map(([, y]) => y)];
  dx = Math.max(-Math.min(...xs), Math.min(100 - Math.max(...xs), dx));
  dy = Math.max(-Math.min(...ys), Math.min(100 - Math.max(...ys), dy));
  element.x = from.x + dx;
  element.y = from.y + dy;
  if (points.length) {
    element.annotation = { ...from.annotation, points: points.map(([x, y]) => [x + dx, y + dy]) };
  }
  positionMarker(marker, element);
  drawing.render(project.elements);
}

function rememberMove(element, from) {
  if (element.x === from.x && element.y === from.y) return;
  history.push({ type: 'move', id: element.id, from });
  changed();
  report('Elemento reposicionado.');
}

function bindMovement(marker, element) {
  let drag;
  let suppressClick = false;
  marker.addEventListener('click', (event) => {
    if (suppressClick && event.detail) event.preventDefault();
  }, true);
  marker.addEventListener('pointerdown', (event) => {
    suppressClick = false;
    const tool = picture.dataset.tool;
    if (event.button !== 0 || drag || (tool !== 'move' && (tool !== 'select' || event.pointerType !== 'mouse'))) return;
    drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, from: { ...element } };
    marker.setPointerCapture(event.pointerId);
  });
  marker.addEventListener('pointermove', (event) => {
    if (drag?.pointer !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!suppressClick && Math.hypot(dx, dy) < 4) return;
    if (!suppressClick) {
      select(element.id);
      suppressClick = true;
    }
    marker.classList.add('dragging');
    const area = preview.getBoundingClientRect();
    translated(marker, element, drag.from, 100 * dx / area.width, 100 * dy / area.height);
  });
  marker.addEventListener('pointerup', (event) => {
    if (drag?.pointer !== event.pointerId) return;
    const { from } = drag;
    drag = undefined;
    marker.classList.remove('dragging');
    rememberMove(element, from);
  });
  marker.addEventListener('lostpointercapture', () => {
    if (!drag) return;
    if (suppressClick) translated(marker, element, drag.from, 0, 0);
    drag = undefined;
    marker.classList.remove('dragging');
  });
  marker.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') drawing.reset();
    if (!Object.hasOwn(arrows, event.key)) return;
    event.preventDefault();
    select(element.id);
    const [x, y] = arrows[event.key];
    const step = event.shiftKey ? 5 : 1;
    const from = { ...element };
    translated(marker, element, from, x * step, y * step);
    rememberMove(element, from);
  });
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
    positionMarker(marker, element);
    bindMovement(marker, element);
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
    history.push({ type: 'add', id });
    selectedId = id;
    render();
    changed();
    report('Anotação adicionada. Ligue a chave para incluí-la na revisão.');
  },
});

function removeElement(id) {
  const index = project.elements.findIndex((item) => item.id === id);
  if (index === -1) return;
  const [element] = project.elements.splice(index, 1);
  history.push({ type: 'remove', index, element });
  if (selectedId === id) selectedId = project.elements[Math.min(index, project.elements.length - 1)]?.id;
  render();
  changed();
  report('Elemento excluído. Use Desfazer para recuperá-lo.');
}

undo.addEventListener('click', () => {
  const action = history.pop();
  if (!action) return;
  if (action.type === 'remove') {
    project.elements.splice(action.index, 0, action.element);
    selectedId = action.element.id;
  } else if (action.type === 'add') {
    project.elements = project.elements.filter((element) => element.id !== action.id);
    if (selectedId === action.id) selectedId = undefined;
  } else {
    const element = project.elements.find((item) => item.id === action.id);
    if (element) {
      const { x, y, annotation } = action.from;
      Object.assign(element, { x, y, annotation });
      selectedId = element.id;
    }
  }
  render();
  changed();
  report('Última alteração na imagem desfeita.');
});

remove.addEventListener('click', () => {
  removeElement(selectedId);
  (selectedId ? remove : byId('elements-heading')).focus();
});

moveButton.addEventListener('click', () => {
  if (!image || !selectedId) return;
  drawing.selectTool('move');
  const marker = [...markers.children].find((button) => button.dataset.id === selectedId);
  marker?.focus({ preventScroll: true });
  marker?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  report('Arraste o elemento ou use as setas do teclado.');
});

function showImage(name, url, isDemo = false, file) {
  if (image) URL.revokeObjectURL(image.url);
  image = { name, url, file };
  preview.src = url;
  byId('filename').textContent = isDemo ? 'Imagem de teste · Café da Serra' : name;
  byId('demo-download').hidden = !isDemo;
  const download = byId('image-download');
  download.href = url;
  download.download = name;
  download.hidden = isDemo;
  byId('draft-status').textContent = '';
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
  history = [];
  general.value = next.generalInstruction;
  render();
  changed(false);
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
  await persistDraft(image).catch(() => {});
  if (request !== imageRequest) return URL.revokeObjectURL(url);
  if (image && file.name !== image.name && project.image !== file.name) {
    loadProject(parseProject({ version: 1, elements: [] }));
  }
  project.image ??= file.name;
  showImage(file.name, url, false, file);
  projectLocation();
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
    scheduleDraft();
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
    await persistDraft(originalImage);
    if (version !== draftVersion) throw new Error('O rascunho mudou. Gere a chave novamente.');
    const snapshot = reviewData();
    let response;
    if (originalImage.projectId && await directUploads) {
      // O servidor copia a imagem do projeto dentro do armazenamento: nenhum byte de imagem passa de novo pelo app.
      response = await fetch('/api/revisoes', {
        method: 'POST',
        headers: { 'X-Pixelmate': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ review: snapshot, projectId: originalImage.projectId }),
      });
    } else {
      const data = new FormData();
      data.set('review', JSON.stringify(snapshot));
      if (originalImage.projectId) data.set('projectId', originalImage.projectId);
      if (originalImage.file) {
        data.set('image', originalImage.file);
      } else {
        const original = await fetch(originalImage.url);
        if (!original.ok) throw new Error('Não foi possível ler a imagem original.');
        data.set('image', await original.blob(), originalImage.name);
      }
      response = await fetch('/api/revisoes', {
        method: 'POST',
        headers: { 'X-Pixelmate': '1' },
        body: data,
      });
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Não foi possível gerar a chave.');
    if (image === originalImage) image.projectId = result.projectId;
    reviewHistory.register(result.key);
    if (version !== draftVersion) {
      report('A revisão mudou durante o envio. Gere outra chave.');
      return;
    }
    setKey(result.key);
    byId('copy-key').focus();
    report('Chave gerada. Copie o pedido e envie no chat.');
  } catch (error) {
    report(error.message || 'Não foi possível gerar a chave.', true);
  } finally {
    saving = false;
    updateReview();
  }
});

byId('copy-key').addEventListener('click', async () => {
  const key = keyField.value;
  const prompt = 'Revise a imagem no IA Pixelmate (' + location.origin + ') usando a chave ' + key + '. ' +
    'Use Authorization: Bearer ' + key + ' nas três chamadas. Leia GET /api/revisoes e GET /api/revisoes/imagem, ' +
    'aplique a edição geral e as instruções dos elementos incluídos. Depois devolva a imagem ao mesmo Pixelmate ' +
    'para uma nova avaliação: envie os bytes da imagem para POST /api/revisoes/resultado com o Content-Type da imagem. ' +
    'Confirme o envio e indique que posso abrir o resultado no Histórico de alterações.';
  try {
    await navigator.clipboard.writeText(prompt);
    report('Pedido copiado.');
  } catch {
    const field = byId('chat-request');
    field.value = prompt;
    field.hidden = false;
    field.focus();
    field.select();
    report('Pedido selecionado. Use o comando de copiar.');
  }
});

async function openVersion(key, result) {
  const request = ++imageRequest;
  projectRequest++;
  await persistDraft(image).catch(() => {});
  const version = draftVersion;
  const [metadata, imageResponse] = await Promise.all([
    fetchRevision(key),
    fetchRevisionImage(key, result ? '/resultado' : '/imagem'),
  ]);
  if (!metadata.ok) throw new Error('Não foi possível localizar a revisão com esta chave.');
  if (!imageResponse.ok) {
    const message = await imageResponse.json().catch(() => ({}));
    throw new Error(message.error || 'Não foi possível abrir a imagem da revisão.');
  }
  const review = parseProject(await metadata.json());
  const blob = await imageResponse.blob();
  const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[blob.type];
  if (!extension) throw new Error('O servidor devolveu um formato de imagem inválido.');
  const name = result ? review.image.replace(/\.[^.]+$/, '') + '-revisada.' + extension : review.image;
  const file = new File([blob], name, { type: blob.type });
  const url = URL.createObjectURL(file);
  try {
    const candidate = new Image();
    candidate.src = url;
    await candidate.decode();
    if (version !== draftVersion || request !== imageRequest) throw new Error('O rascunho mudou. Abra a versão novamente quando terminar de editar.');
    const active = await fetchRevision(key, '/ativa', {
      method: 'POST', headers: { 'X-Pixelmate-Version': result ? 'resultado' : 'original' },
    });
    if (!active.ok) throw new Error('Não foi possível salvar a versão ativa.');
    if (version !== draftVersion || request !== imageRequest) throw new Error('O rascunho mudou. Abra a versão novamente quando terminar de editar.');
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  loadProject(result ? parseProject({ version: 1, image: name, elements: [] }) : review);
  showImage(file.name, url, false, file);
  image.projectId = metadata.headers.get('X-Pixelmate-Project');
  image.source = { key, kind: result ? 'resultado' : 'original' };
  projectLocation(image.projectId);
  scheduleDraft(true);
  stage.scrollIntoView({ block: 'nearest' });
  if (result) report('Imagem revisada aberta. Você já pode iniciar uma nova avaliação.');
  return review;
}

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
    const edited = version !== draftVersion;
    if (edited) mapping.generalInstruction = project.generalInstruction;
    loadProject(mapping);
    showImage(mapping.image, imageUrl, true);
    if (edited) scheduleDraft();
    else image.savedVersion = draftVersion;
  } catch {
    if (!imageRequest && !projectRequest) report('Não foi possível carregar o exemplo. Você pode abrir seus próprios arquivos.', true);
  }
}

async function openProject(id) {
  await persistDraft(image).catch(() => {});
  const request = ++imageRequest;
  projectRequest++;
  const path = '/api/projetos/' + encodeURIComponent(id);
  const response = await fetch(path, { headers: { 'X-Pixelmate': '1' } });
  if (!response.ok) throw new Error('Projeto não encontrado neste ambiente.');
  const { review: raw, source } = await response.json();
  const review = parseProject(raw);
  const original = source
    ? await fetchRevisionImage(source.key, source.kind === 'resultado' ? '/resultado' : '/imagem')
    : await fetchProjectImage(path);
  if (!original.ok) throw new Error('A imagem do projeto não está disponível.');
  const blob = await original.blob();
  const file = new File([blob], review.image, { type: blob.type });
  const url = URL.createObjectURL(file);
  try {
    const candidate = new Image();
    candidate.src = url;
    await candidate.decode();
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  if (request !== imageRequest) return URL.revokeObjectURL(url);
  loadProject(review);
  showImage(file.name, url, false, file);
  Object.assign(image, { projectId: id, source, savedVersion: draftVersion });
  projectLocation(id);
  byId('draft-status').textContent = 'Projeto salvo no disco.';
}

const reviewHistory = setupHistory({ openVersion, openProject });
const incomingProject = new URLSearchParams(location.search).get('projeto');
if (incomingProject) {
  void openProject(incomingProject).catch((error) => report(error.message, true));
} else {
  void loadDemo();
}
