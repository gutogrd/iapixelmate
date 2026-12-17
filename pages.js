export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Página HTML simples no estilo do app (sem scripts; CSP do app só libera arquivos próprios). */
export function page(response, status, title, body, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="theme-color" content="#090909"><title>${esc(title)}</title><link rel="icon" href="/pixelmate-symbol.png" type="image/png">`
    + `<link rel="stylesheet" href="/style.css"></head><body><main class="plain"><h1>${esc(title)}</h1>${body}</main></body></html>`);
}
