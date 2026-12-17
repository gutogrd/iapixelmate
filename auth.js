import { createHash, randomBytes } from 'node:crypto';
import { createStaffLookup } from './core.js';

export const tokenPattern = /^PMT-[A-Za-z0-9_-]{32}$/;

export const hashToken = (value) => createHash('sha256').update(value).digest('hex');

export function newToken() {
  return 'PMT-' + randomBytes(24).toString('base64url');
}

function parseCookies(header = '') {
  return header.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const index = part.indexOf('=');
    if (index < 1) return null;
    let value = part.slice(index + 1);
    try { value = decodeURIComponent(value); } catch { /* mantém o valor original */ }
    return { name: part.slice(0, index), value };
  }).filter(Boolean);
}

function serializeCookie({ name, value, options = {} }) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push('Path=' + (options.path || '/'));
  if (options.domain) parts.push('Domain=' + options.domain);
  if (options.maxAge !== undefined) parts.push('Max-Age=' + Math.floor(options.maxAge));
  if (options.expires) parts.push('Expires=' + new Date(options.expires).toUTCString());
  if (options.httpOnly) parts.push('HttpOnly');
  if (options.secure !== false) parts.push('Secure');
  parts.push('SameSite=' + (options.sameSite === true ? 'Strict' : String(options.sameSite || 'lax').replace(/^./, (c) => c.toUpperCase())));
  return parts.join('; ');
}

/**
 * Autenticação do IA Pixelmate. Três modos:
 * - core: login único da GC. Lê o cookie `gc-auth` (domínio .estrategiagc.com.br) — uma sessão do Supabase do GC CORE —,
 *   valida o usuário nesse Supabase e libera só a equipe (profiles.role em staffRoles).
 * - none: uso local em 127.0.0.1 (um usuário, sem login), como era.
 * - test: SÓ fora de produção (loadConfig recusa em produção); o usuário vem do cabeçalho X-Test-User.
 */
export function createAuth(config, { clientFactory, staffLookup: injectedLookup, now = () => Date.now() } = {}) {
  const sessions = new Map(); // hash do cookie -> { until, value }
  const inflight = new Map();

  const localUser = { id: 'local', email: 'local', name: 'Uso local', role: 'local', staff: true };
  const testUsers = {
    staff: { id: 'teste-staff-1', email: 'staff@gc.test', name: '[TESTE] Equipe', role: 'admin', staff: true },
    staff2: { id: 'teste-staff-2', email: 'staff2@gc.test', name: '[TESTE] Equipe 2', role: 'colaborador', staff: true },
    cliente: { id: 'teste-cliente-1', email: 'cliente@gc.test', name: '[TESTE] Cliente', role: 'client', staff: false },
  };

  // Revalidação do papel (tokens PMT e MCP): consulta o Core com cache curto. Em teste/local usa os usuários conhecidos.
  const demoted = new Set();
  const staffLookup = injectedLookup ?? (config.authMode === 'core'
    ? createStaffLookup(config, { ttlMs: (config.staffCacheSeconds ?? 300) * 1000 })
    : async (userId) => {
      const known = Object.values(testUsers).find((user) => user.id === userId) ?? (userId === localUser.id ? localUser : null);
      return known ? { staff: known.staff && !demoted.has(userId), role: known.role, name: known.name, email: known.email } : null;
    });

  async function coreSession(request) {
    const cookies = parseCookies(request.headers.cookie).filter(({ name }) =>
      name === config.cookie.name || name.startsWith(config.cookie.name + '.'));
    if (!cookies.length) return { user: null, cookies: [] };
    const cacheKey = createHash('sha256').update(cookies.map((cookie) => cookie.name + '=' + cookie.value).join(';')).digest('hex');
    const hit = sessions.get(cacheKey);
    if (hit && hit.until > now()) return hit.value;
    if (inflight.has(cacheKey)) return inflight.get(cacheKey);
    const work = (async () => {
      const setCookies = [];
      const factory = clientFactory ?? (async (options) => {
        const { createServerClient } = await import('@supabase/ssr');
        return createServerClient(config.core.url, config.core.anonKey, options);
      });
      const supabase = await factory({
        cookieOptions: { name: config.cookie.name, domain: config.cookie.domain, path: '/', sameSite: 'lax', secure: true },
        cookies: {
          getAll: () => cookies,
          setAll: (list) => { for (const item of list) setCookies.push(serializeCookie(item)); },
        },
      });
      let value = { user: null, cookies: setCookies };
      try {
        const { data: { user } = {}, error: authError } = await supabase.auth.getUser();
        if (!user && authError && (authError.name === 'AuthRetryableFetchError' || authError.status >= 500)) throw authError;
        if (user) {
          const { data: profile, error } = await supabase.from('profiles').select('role, full_name').eq('id', user.id).maybeSingle();
          if (error) console.error('Pixelmate: não foi possível ler o perfil:', error.message);
          const role = profile?.role ?? null;
          value = {
            user: {
              id: user.id, email: user.email ?? '', role,
              name: profile?.full_name || user.user_metadata?.full_name || user.email || '',
              staff: config.staffRoles.includes(role ?? ''),
            },
            cookies: setCookies,
          };
        }
      } catch (error) {
        // Cookie ilegível/forjado = sem sessão. Só falha de rede/servidor do Core vira "indisponível" (503).
        const network = /fetch failed|network|timeout|ECONN|ENOTFOUND|EAI_AGAIN|Retryable/i.test(error.name + ' ' + error.message) || error.status >= 500;
        if (!network) return { user: null, cookies: [] };
        console.error('Pixelmate: falha ao validar a sessão:', error.message);
        return { user: null, cookies: setCookies, failed: true };
      }
      sessions.set(cacheKey, { until: now() + (value.user ? 30_000 : 10_000), value });
      if (sessions.size > 500) for (const [key, entry] of sessions) if (entry.until <= now()) sessions.delete(key);
      return value;
    })().finally(() => inflight.delete(cacheKey));
    inflight.set(cacheKey, work);
    return work;
  }

  /** Sessão do navegador: { user|null, failed? }. Aplica cookies renovados na resposta. */
  async function session(request, response) {
    if (config.authMode === 'none') return { user: localUser };
    if (config.authMode === 'test') {
      const name = request.headers['x-test-user'];
      return { user: (typeof name === 'string' && testUsers[name]) || null };
    }
    const result = await coreSession(request);
    if (result.cookies.length && response && !response.headersSent) {
      const previous = response.getHeader('Set-Cookie') ?? [];
      response.setHeader('Set-Cookie', [].concat(previous, result.cookies));
    }
    return { user: result.user, failed: result.failed };
  }

  /** Token pessoal do plugin (Authorization: Bearer PMT-…). Devolve { user, token } | { invalid: true } | null. */
  async function bearerToken(request, storage) {
    const match = request.headers.authorization?.match(/^Bearer (PMT-.+)$/);
    if (!match) return null;
    if (!tokenPattern.test(match[1])) return { invalid: true };
    const row = await storage.findToken(hashToken(match[1]));
    if (!row || row.revokedAt || new Date(row.expiresAt).getTime() <= now()) return { invalid: true };
    // A pessoa que gerou o token precisa continuar na equipe (consulta ao Core com cache de ~5 min).
    const who = await staffLookup(row.userId);
    if (!who?.staff) return { invalid: true };
    void storage.touchToken(row.id).catch(() => {});
    return { user: { id: row.userId, email: row.email, name: who.name || row.email, role: who.role ?? 'token', staff: true }, token: row };
  }

  return { session, bearerToken, staffLookup, localUser, testUsers, demoted };
}
