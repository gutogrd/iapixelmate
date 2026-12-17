// Mostra quem está logado e gerencia os tokens pessoais do plugin (a chave de acesso é gerada pelo servidor).
const headers = { 'X-Pixelmate': '1' };
const byId = (id) => document.getElementById(id);
const dateFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short' });
const dialog = byId('token-dialog');
const status = byId('token-status');

function report(message, error = false) {
  status.textContent = message;
  status.dataset.error = String(error);
}

async function loadTokens() {
  const response = await fetch('/api/tokens', { headers });
  if (!response.ok) return report('Não foi possível listar os tokens.', true);
  const { tokens } = await response.json();
  byId('token-list').replaceChildren(...tokens.map((token) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = token.name || 'Sem nome';
    const detail = document.createElement('small');
    detail.textContent = ' · vence em ' + dateFormat.format(new Date(token.expiresAt))
      + (token.lastUsedAt ? ' · usado em ' + dateFormat.format(new Date(token.lastUsedAt)) : ' · nunca usado');
    label.append(detail);
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'button danger';
    revoke.textContent = 'Revogar';
    revoke.addEventListener('click', async () => {
      revoke.disabled = true;
      const result = await fetch('/api/tokens/' + token.id, { method: 'DELETE', headers });
      report(result.ok ? 'Token revogado.' : 'Não foi possível revogar.', !result.ok);
      void loadTokens();
    });
    item.append(label, revoke);
    return item;
  }));
}

const response = await fetch('/api/me', { headers }).catch(() => null);
if (response?.ok) {
  const me = await response.json();
  if (me.role !== 'local') {
    byId('account-user').textContent = me.name && me.name !== me.email ? me.name + ' · ' + me.email : me.email;
    byId('account-user').title = 'Papel: ' + me.role;
    byId('token-days').textContent = me.tokenTtlDays;
    byId('account').hidden = false;
  }
}

byId('token-open').addEventListener('click', () => {
  byId('token-new').hidden = true;
  byId('token-value').value = '';
  report('');
  dialog.showModal();
  void loadTokens();
});
byId('token-close').addEventListener('click', () => dialog.close());
byId('token-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const result = await fetch('/api/tokens', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: byId('token-name').value }),
  });
  const data = await result.json();
  if (!result.ok) return report(data.error || 'Não foi possível gerar o token.', true);
  byId('token-value').value = data.token;
  byId('token-new').hidden = false;
  byId('token-name').value = '';
  report('Copie agora: este valor não aparece de novo.');
  void loadTokens();
});
byId('token-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(byId('token-value').value);
    report('Token copiado.');
  } catch {
    byId('token-value').select();
    report('Selecione e copie o token.', true);
  }
});
