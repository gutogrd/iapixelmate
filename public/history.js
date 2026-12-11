const keyPattern = /^PM-[A-Za-z0-9_-]{22}$/;

export function fetchRevision(key, suffix = '', options = {}) {
  return fetch('/api/revisoes' + suffix, {
    ...options,
    headers: { Authorization: 'Bearer ' + key, ...options.headers },
  });
}

function describeReview(review) {
  return [
    review.generalInstruction && 'Edição geral: ' + review.generalInstruction,
    ...review.elements.map((element) => element.label + (element.instruction ? ': ' + element.instruction : '')),
  ].filter(Boolean);
}

export function setupHistory({ openVersion, openProject }) {
  const list = document.getElementById('history-list');
  const empty = document.getElementById('history-empty');
  const refreshButton = document.getElementById('refresh-history');
  const form = document.getElementById('open-result');
  const input = document.getElementById('result-key');
  const status = document.getElementById('history-status');
  const dateFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  let signature;
  let checking = false;
  let opening = false;

  function report(message, error = false) {
    status.textContent = message;
    status.dataset.error = error;
  }

  async function open(key, result) {
    if (opening) return;
    if (!keyPattern.test(key)) return report('Informe uma chave PM válida.', true);
    opening = true;
    report('Carregando a imagem…');
    try {
      await openVersion(key, result);
      input.value = key;
      await refresh();
      report(result ? 'Imagem revisada aberta em uma nova rodada.' : 'Versão original restaurada no editor.');
    } catch (error) {
      report(error.message || 'Não foi possível abrir a versão.', true);
    } finally {
      opening = false;
    }
  }

  function versionEntry(entry, index, active, expanded) {
    const item = document.createElement('li');
    item.className = 'history-item';
    item.dataset.key = entry.key;
    const info = document.createElement('div');
    info.className = 'history-info';
    const title = document.createElement('strong');
    title.textContent = 'Versão ' + String(index + 1).padStart(2, '0');
    const state = document.createElement('span');
    state.className = 'history-state';
    state.textContent = entry.applied ? 'Aplicada' : 'Enviada · aguardando imagem';
    state.dataset.applied = String(entry.applied);
    const time = document.createElement('time');
    time.dateTime = entry.date;
    time.textContent = dateFormat.format(new Date(entry.date));
    info.append(title, state, time);
    if (active?.key === entry.key) {
      const current = document.createElement('span');
      current.className = 'history-current';
      current.textContent = active.source === 'resultado' ? 'Resultado ativo' : 'Original ativa';
      info.append(current);
    }

    const actions = document.createElement('div');
    actions.className = 'review-actions';
    const original = document.createElement('button');
    original.type = 'button';
    original.className = 'button secondary';
    original.textContent = 'Restaurar original';
    original.addEventListener('click', () => void open(entry.key, false));
    const resultButton = document.createElement('button');
    resultButton.type = 'button';
    resultButton.className = 'button secondary';
    resultButton.textContent = 'Abrir revisada';
    resultButton.disabled = !entry.applied;
    resultButton.addEventListener('click', () => void open(entry.key, true));
    actions.append(original, resultButton);

    const details = document.createElement('details');
    details.open = expanded;
    const summary = document.createElement('summary');
    summary.textContent = 'Ver alterações enviadas';
    const notes = document.createElement('ul');
    describeReview(entry.review).forEach((note) => {
      const line = document.createElement('li');
      line.textContent = note;
      notes.append(line);
    });
    details.append(summary, notes);
    item.append(info, actions, details);
    return item;
  }

  function render(projects) {
    const expanded = new Set([...list.querySelectorAll('.history-item:has(details[open])')].map((item) => item.dataset.key));
    list.replaceChildren(...projects.map((project) => {
      const group = document.createElement('li');
      group.className = 'history-project';
      const title = document.createElement('h3');
      title.textContent = project.name;
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'button secondary';
      open.textContent = 'Abrir projeto';
      open.addEventListener('click', async () => {
        try {
          await openProject(project.id);
          report('Projeto aberto.');
        } catch (error) {
          report(error.message || 'Não foi possível abrir o projeto.', true);
        }
      });
      const heading = document.createElement('div');
      heading.className = 'history-heading';
      heading.append(title, open);
      const versions = document.createElement('ul');
      versions.className = 'history-versions';
      [...project.versions].reverse().forEach((entry, index) => {
        versions.append(versionEntry(entry, project.versions.length - 1 - index, project.active, expanded.has(entry.key)));
      });
      group.append(heading, versions);
      return group;
    }));
    empty.hidden = Boolean(projects.length);
    input.value ||= projects.find((project) => project.versions.length)?.versions.at(-1)?.key || '';
  }

  async function refresh({ manual = false } = {}) {
    if (checking || (!manual && document.hidden)) return;
    checking = true;
    refreshButton.disabled = true;
    try {
      const response = await fetch('/api/projetos', { headers: { 'X-Pixelmate': '1' } });
      if (!response.ok) throw new Error('O histórico local está indisponível.');
      const text = await response.text();
      if (text !== signature) {
        render(JSON.parse(text).projects);
        signature = text;
      }
      if (manual) report('Histórico atualizado.');
    } catch {
      if (manual || signature === undefined) report('Não foi possível carregar o histórico local.', true);
    } finally {
      checking = false;
      refreshButton.disabled = false;
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void open(input.value.trim(), true);
  });
  refreshButton.hidden = false;
  refreshButton.addEventListener('click', () => void refresh({ manual: true }));
  document.addEventListener('visibilitychange', () => void refresh());
  setInterval(() => void refresh(), 8000);
  void refresh();

  return {
    refresh,
    register(key) {
      input.value = key;
      void refresh();
    },
  };
}
