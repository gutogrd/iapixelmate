import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { imageType } from './storage-common.js';

export class FetchError extends Error {
  constructor(message, code = 'FETCH') {
    super(message);
    this.code = code;
  }
}

function ipv4Parts(ip) {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

/** true se o IP NÃO é um endereço público roteável (privado, loopback, link-local, metadados, CGNAT, multicast, reservado...). */
export function isBlockedAddress(ip) {
  const lower = String(ip).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const version = isIP(lower);
  if (!version) return true;
  if (version === 4) {
    const [a, b, c] = ipv4Parts(lower);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }
  // IPv6
  if (lower === '::' || lower === '::1') return true;
  const mapped = lower.match(/^(?:0{0,4}:){2,5}(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/) || lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedAddress(mapped[1]);
  const hexMapped = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return isBlockedAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = parseInt(lower.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x2001 && /^2001:(0)?db8:/.test(lower)) return true; // documentação
  if (lower.startsWith('64:ff9b:')) return true; // NAT64
  if (lower.startsWith('2002:')) return true; // 6to4
  return false;
}

/** Valida a URL (sem consultar a rede). */
export function checkUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new FetchError('URL inválida.', 'URL'); }
  if (url.protocol !== 'https:') throw new FetchError('Só são aceitas URLs https.', 'URL');
  if (url.username || url.password) throw new FetchError('A URL não pode ter usuário/senha.', 'URL');
  if (url.port && url.port !== '443') throw new FetchError('Só a porta 443 é aceita.', 'URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new FetchError('Endereço não permitido.', 'BLOCKED');
  }
  if (isIP(host) && isBlockedAddress(host)) throw new FetchError('Endereço IP não permitido.', 'BLOCKED');
  return url;
}

/** `lookup` do node:https que resolve o DNS, recusa QUALQUER resposta privada e conecta no IP já validado (sem janela de rebinding). */
export function safeLookup(resolver = (host) => dnsLookup(host, { all: true, verbatim: true })) {
  return (host, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    Promise.resolve(resolver(host)).then((answers) => {
      const list = Array.isArray(answers) ? answers : [answers];
      if (!list.length) throw new FetchError('Não foi possível resolver o endereço.', 'DNS');
      if (list.some((answer) => isBlockedAddress(answer.address))) throw new FetchError('O endereço resolve para uma rede interna.', 'BLOCKED');
      // O https do Node (autoSelectFamily) pede todas as respostas (all: true); todas já foram validadas acima.
      if (typeof options === 'object' && options?.all) return cb(null, list.map(({ address, family }) => ({ address, family })));
      const pick = list.find((answer) => answer.family === 4) ?? list[0];
      cb(null, pick.address, pick.family);
    }).catch((error) => cb(error));
  };
}

function defaultTransport(url, { lookup, signal }) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      method: 'GET', lookup, servername: isIP(url.hostname) ? undefined : url.hostname, signal,
      headers: { 'User-Agent': 'IA-Pixelmate/1 (+importar_imagem_url)', Accept: 'image/png,image/jpeg,image/webp,*/*;q=0.1', 'Accept-Encoding': 'identity' },
    }, (res) => resolve({ status: res.statusCode, headers: res.headers, body: res }));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Baixa uma imagem de uma URL https pública com proteção contra SSRF:
 * https/443 apenas, IPs internos bloqueados (inclusive por DNS), no máximo 3 redirecionamentos revalidados,
 * limite de tamanho, tempo máximo e tipo conferido pelos bytes. Devolve { bytes, contentType, finalUrl }.
 */
export async function fetchImageSafely(value, {
  maxBytes = 25 * 1024 * 1024, maxRedirects = 3, timeoutMs = 20_000, resolver, transport = defaultTransport,
} = {}) {
  const lookup = safeLookup(resolver);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = checkUrl(value);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      // Pré-checagem do DNS (mensagem clara); a conexão real revalida no `lookup`.
      let response;
      try {
        response = await transport(current, { lookup, signal: controller.signal });
      } catch (error) {
        if (error instanceof FetchError) throw error;
        if (error.cause instanceof FetchError) throw error.cause;
        if (controller.signal.aborted) throw new FetchError('A URL demorou demais para responder.', 'TIMEOUT');
        throw new FetchError('Não foi possível baixar a URL (' + (error.code || error.message) + ').', 'NETWORK');
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        response.body?.resume?.();
        if (hop === maxRedirects) throw new FetchError('Redirecionamentos demais (máximo ' + maxRedirects + ').', 'REDIRECT');
        const location = response.headers.location;
        if (!location) throw new FetchError('Redirecionamento sem destino.', 'REDIRECT');
        current = checkUrl(new URL(location, current).href);
        continue;
      }
      if (response.status !== 200) {
        response.body?.resume?.();
        throw new FetchError('A URL respondeu HTTP ' + response.status + '.', 'HTTP');
      }
      if (Number(response.headers['content-length']) > maxBytes) {
        response.body?.destroy?.();
        throw new FetchError('A imagem passa do limite de ' + Math.round(maxBytes / 1048576) + ' MB.', 'TOOBIG');
      }
      const chunks = [];
      let total = 0;
      try {
        for await (const chunk of response.body) {
          total += chunk.length;
          if (total > maxBytes) {
            response.body.destroy?.();
            throw new FetchError('A imagem passa do limite de ' + Math.round(maxBytes / 1048576) + ' MB.', 'TOOBIG');
          }
          chunks.push(chunk);
        }
      } catch (error) {
        if (error instanceof FetchError) throw error;
        if (controller.signal.aborted) throw new FetchError('A URL demorou demais para responder.', 'TIMEOUT');
        throw new FetchError('Falha ao baixar a imagem.', 'NETWORK');
      }
      const bytes = Buffer.concat(chunks, total);
      const contentType = imageType(bytes);
      if (!contentType) throw new FetchError('O arquivo baixado não é uma imagem PNG, JPEG ou WebP.', 'TYPE');
      return { bytes, contentType, finalUrl: current.href };
    }
    throw new FetchError('Redirecionamentos demais.', 'REDIRECT');
  } finally {
    clearTimeout(timer);
  }
}
