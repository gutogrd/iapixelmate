const keyPattern = /^PM-[A-Za-z0-9_-]{22}$/;

export function fetchRevision(key, suffix = '', options = {}) {
  return fetch('/api/revisoes' + suffix, {
    ...options,
    headers: { 'X-Pixelmate': '1', Authorization: 'Bearer ' + key, ...options.headers },
  });
}

// Imagens vêm direto do Storage por link assinado de curta duração (sem passar pelo servidor do app).
// Sem links (modo local em disco) cai na rota do próprio app.
export async function fetchRevisionImage(key, suffix) {
  const links = await fetchRevision(key, '/links').catch(() => null);
  if (links?.ok) {
    const data = await links.json();
    const link = suffix === '/resultado' ? data.resultado : data.original;
    if (link) return fetch(link.url);
  }
  return fetchRevision(key, suffix);
}

export async function fetchProjectImage(path) {
  const links = await fetch(path + '/links', { headers: { 'X-Pixelmate': '1' } }).catch(() => null);
  if (links?.ok) return fetch((await links.json()).entrance.url);
  return fetch(path + '/imagem', { headers: { 'X-Pixelmate': '1' } });
}

async function downloadVersion(key, kind, report) {
  const suffix = kind === 'resultado' ? '/resultado' : '/imagem';
  const links = await fetchRevision(key, '/links').catch(() => null);
  const data = links?.ok ? await links.json() : null;
  const link = data && (kind === 'resultado' ? data.resultado : data.original);
  if (link) {
    // Link de download direto: o navegador do celular salva o arquivo em tamanho cheio.
    const anchor = document.createElement('a');
    anchor.href = link.downloadUrl;
    anchor.rel = 'noopener';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    return;
  }
  const response = await fetchRevision(key, suffix);
  if (!response.ok) throw new Error('Esta versão ainda não tem essa imagem.');
  const blob = await response.blob();
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = key + (kind === 'resultado' ? '-revisada' : '-original') + '.' + ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[blob.type] || 'png');
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 10_000);
  report('Download iniciado.');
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
    if (entry.createdBy?.email) {
      const author = document.createElement('span');
      author.className = 'history-author';
      author.textContent = 'por ' + entry.createdBy.email;
      info.append(author);
    }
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
    const save = (kind) => async () => {
      try {
        await downloadVersion(entry.key, kind, report);
      } catch (error) {
        report(error.message || 'Não foi possível baixar.', true);
      }
    };
    const downloadOriginal = document.createElement('button');
    downloadOriginal.type = 'button';
    downloadOriginal.className = 'button secondary';
    downloadOriginal.textContent = 'Baixar original';
    downloadOriginal.addEventListener('click', save('original'));
    const downloadResult = document.createElement('button');
    downloadResult.type = 'button';
    downloadResult.className = 'button secondary';
    downloadResult.textContent = 'Baixar revisada';
    downloadResult.disabled = !entry.applied;
    downloadResult.addEventListener('click', save('resultado'));
    actions.append(original, resultButton, downloadOriginal, downloadResult);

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
