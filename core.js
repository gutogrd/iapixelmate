const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Consulta o GC CORE (service role, só leitura) para saber se uma pessoa AINDA é da equipe:
 * papel em profiles.role e conta não bloqueada. Cache curto (padrão 5 min) para não consultar a cada chamada.
 * Devolve { staff, role, name, email } ou null se a pessoa não existe.
 */
export function createStaffLookup(config, { fetchImpl = fetch, now = () => Date.now(), ttlMs = 5 * 60_000 } = {}) {
  const cache = new Map();
  const base = (config.core.url || '').replace(/\/+$/, '');

  async function query(userId) {
    const headers = { apikey: config.core.serviceKey, Authorization: 'Bearer ' + config.core.serviceKey };
    const [profileResponse, userResponse] = await Promise.all([
      fetchImpl(`${base}/rest/v1/profiles?id=eq.${userId}&select=role,full_name`, { headers, signal: AbortSignal.timeout(8000) }),
      fetchImpl(`${base}/auth/v1/admin/users/${userId}`, { headers, signal: AbortSignal.timeout(8000) }),
    ]);
    if (!profileResponse.ok || (!userResponse.ok && userResponse.status !== 404)) throw new Error('Core respondeu ' + profileResponse.status + '/' + userResponse.status);
    const [profile] = await profileResponse.json();
    const user = userResponse.ok ? await userResponse.json() : null;
    if (!profile || !user) return null;
    const banned = user.banned_until && new Date(user.banned_until).getTime() > now();
    const role = profile.role ?? null;
    return { staff: config.staffRoles.includes(role ?? '') && !banned, role, name: profile.full_name || user.email || '', email: user.email || '' };
  }

  return async function lookup(userId) {
    if (typeof userId !== 'string' || !uuid.test(userId)) return null;
    const hit = cache.get(userId);
    if (hit && hit.until > now()) return hit.value;
    let value;
    try {
      value = await query(userId);
    } catch (error) {
      console.error('Pixelmate: não foi possível consultar o Core:', error.message);
      // Em caso de falha NÃO libera: o token só vale quando o papel foi confirmado.
      return null;
    }
    cache.set(userId, { until: now() + (value?.staff ? ttlMs : 60_000), value });
    if (cache.size > 500) for (const [key, entry] of cache) if (entry.until <= now()) cache.delete(key);
    return value;
  };
}
