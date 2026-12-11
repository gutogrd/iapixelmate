const storageKey = 'pixelmate-review-history-v1';
const keyPattern = /^PM-[A-Za-z0-9_-]{22}$/;

export function fetchRevision(key, suffix = '', method = 'GET') {
  return fetch('/api/revisoes' + suffix, { method, headers: { Authorization: 'Bearer ' + key } });
}

function describeReview(review) {
  return [
    review.generalInstruction && 'Edição geral: ' + review.generalInstruction,
    ...review.elements.map((element) => element.label + (element.instruction ? ': ' + element.instruction : '')),
  ].filter(Boolean);
}

export function setupHistory({ openVersion }) {
  const list = document.getElementById('history-list');
  const empty = document.getElementById('history-empty');
  const refreshButton = document.getElementById('refresh-history');
  const form = document.getElementById('open-result');
  const input = document.getElementById('result-key');
  const status = document.getElementById('history-status');
  const records = new Map();
  const dateFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  let checking = false;
  let opening = false;

  function report(message, error = false) {
    status.textContent = message;
    status.dataset.error = error;
  }

  function persist() {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...records.values()].map(({ data }) => data)));
    } catch {
      report('O navegador não conseguiu guardar o histórico entre sessões.', true);
    }
  }

  function setApplied(entry) {
    entry.data.applied = true;
    entry.state.textContent = 'Aplicada';
    entry.state.dataset.applied = 'true';
    entry.resultButton.disabled = false;
  }

  async function open(key, result) {
    if (opening) return;
    if (!keyPattern.test(key)) return report('Informe uma chave PM válida.', true);
    opening = true;
    report('Carregando a imagem…');
    try {
      const review = await openVersion(key, result);
      register(key, review, result);
      report(result ? 'Imagem revisada aberta em uma nova rodada.' : 'Versão original restaurada no editor.');
    } catch (error) {
      report(error.message || 'Não foi possível abrir a versão.', true);
    } finally {
      opening = false;
    }
  }

  function addEntry(data) {
    const item = document.createElement('li');
    item.className = 'history-item';
    const info = document.createElement('div');
    info.className = 'history-info';
    const title = document.createElement('strong');
    title.textContent = data.image;
    const state = document.createElement('span');
    state.className = 'history-state';
    state.textContent = 'Enviada · aguardando imagem';
    const time = document.createElement('time');
    time.dateTime = data.date;
    time.textContent = dateFormat.format(new Date(data.date));
    info.append(title, state, time);

    const actions = document.createElement('div');
    actions.className = 'review-actions';
    const original = document.createElement('button');
    original.type = 'button';
    original.className = 'button secondary';
    original.textContent = 'Restaurar original';
    original.addEventListener('click', () => void open(data.key, false));
    const resultButton = document.createElement('button');
    resultButton.type = 'button';
    resultButton.className = 'button secondary';
    resultButton.textContent = 'Abrir revisada';
    resultButton.disabled = true;
    resultButton.addEventListener('click', () => void open(data.key, true));
    actions.append(original, resultButton);

    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Ver alterações enviadas';
    const notes = document.createElement('ul');
    data.notes.forEach((note) => {
      const line = document.createElement('li');
      line.textContent = note;
      notes.append(line);
    });
    details.append(summary, notes);
    item.append(info, actions, details);

    const entry = { data, state, resultButton };
    if (data.applied) setApplied(entry);
    list.prepend(item);
    records.set(data.key, entry);
    empty.hidden = true;
    refreshButton.hidden = false;
  }

  function register(key, review, applied = false) {
    const entry = records.get(key);
    if (entry) {
      if (applied && !entry.data.applied) {
        setApplied(entry);
        persist();
      }
    } else {
      addEntry({ key, image: review.image, notes: describeReview(review), applied, date: new Date().toISOString() });
      persist();
    }
    input.value = key;
  }

  async function refresh({ manual = false } = {}) {
    if (checking || (!manual && document.hidden)) return;
    const pending = [...records.values()].filter((entry) => !entry.data.applied);
    if (!pending.length) {
      if (manual) report('Histórico atualizado.');
      return;
    }
    checking = true;
    refreshButton.disabled = true;
    let found = false;
    let failed = false;
    const targets = manual ? pending : pending.slice(-6);
    try {
      await Promise.all(targets.map(async (entry) => {
        try {
          const reply = await fetchRevision(entry.data.key, '/resultado', 'HEAD');
          if (reply.ok) {
            setApplied(entry);
            found = true;
          } else if (reply.status !== 404) {
            failed = true;
          }
        } catch {
          failed = true;
        }
      }));
      if (found) persist();
      if (manual) report(failed ? 'Algumas revisões não puderam ser verificadas.' : 'Histórico atualizado.', failed);
    } finally {
      checking = false;
      refreshButton.disabled = false;
    }
  }

  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
    if (Array.isArray(saved)) {
      saved.forEach((entry) => {
        if (keyPattern.test(entry?.key) && !records.has(entry.key) && typeof entry.image === 'string'
          && Array.isArray(entry.notes) && Number.isFinite(Date.parse(entry.date))) addEntry(entry);
      });
      input.value = [...records.keys()].at(-1) || '';
    }
  } catch {
    report('Não foi possível carregar o histórico deste navegador.', true);
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void open(input.value.trim(), true);
  });
  refreshButton.addEventListener('click', () => void refresh({ manual: true }));
  document.addEventListener('visibilitychange', () => void refresh());
  setInterval(() => void refresh(), 8000);
  void refresh();

  return { register };
}
