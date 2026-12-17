/** URL de login da Central com ?next= para voltar ao Pixelmate (só caminho relativo deste serviço). */
export function loginUrlWithNext(config, request) {
  const base = config.publicUrl || (config.production ? 'https://pixelmate.estrategiagc.com.br' : `http://${request.headers.host}`);
  const path = typeof request.url === 'string' && request.url.startsWith('/') && !request.url.startsWith('//') ? request.url : '/';
  const sep = config.loginUrl.includes('?') ? '&' : '?';
  return `${config.loginUrl}${sep}next=${encodeURIComponent(base + path)}`;
}
