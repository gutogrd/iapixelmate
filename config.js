const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function list(value, fallback) {
  return (value ?? fallback).split(',').map((item) => item.trim()).filter(Boolean);
}

function integer(value, fallback, min, max) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error('Valor numérico inválido na configuração: ' + value);
  }
  return number;
}

/**
 * Lê e VALIDA a configuração do servidor. Falha cedo (antes de abrir a porta) em combinações inseguras:
 * - sem login só em 127.0.0.1 (uso local no próprio computador);
 * - o modo de teste de login NUNCA em produção.
 */
export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const host = env.HOST || '127.0.0.1';
  const storageMode = env.PIXELMATE_STORAGE || (env.PIXELMATE_SUPABASE_URL ? 'supabase' : 'disk');
  const authMode = env.PIXELMATE_AUTH || (env.CORE_SUPABASE_URL ? 'core' : 'none');
  if (!['none', 'core', 'test'].includes(authMode)) throw new Error('PIXELMATE_AUTH deve ser none, core ou test.');
  if (authMode === 'test' && (production || env.PIXELMATE_TEST_AUTH !== '1')) {
    throw new Error('O login de teste só existe fora de produção (NODE_ENV diferente de production e PIXELMATE_TEST_AUTH=1).');
  }
  if (env.PIXELMATE_TEST_AUTH && production) {
    throw new Error('PIXELMATE_TEST_AUTH não pode existir em produção.');
  }
  if (authMode === 'none' && !loopback.has(host)) {
    throw new Error('Sem login (PIXELMATE_AUTH=none) o servidor só pode escutar em 127.0.0.1. Configure o login da GC.');
  }
  if (authMode === 'core' && (!env.CORE_SUPABASE_URL || !env.CORE_SUPABASE_ANON_KEY)) {
    throw new Error('Configure CORE_SUPABASE_URL e CORE_SUPABASE_ANON_KEY para o login da GC.');
  }
  if (authMode === 'core' && !env.CORE_SUPABASE_SERVICE_KEY) {
    throw new Error('Configure CORE_SUPABASE_SERVICE_KEY (leitura de profiles/usuários no Core) para revalidar tokens da equipe.');
  }
  const keyDefault = storageMode === 'supabase' ? 7 : 0;
  return {
    production,
    host,
    port: Number(env.PORT || 3000),
    trustProxy: env.TRUST_PROXY === '1',
    storageMode,
    storageOrigin: storageMode === 'supabase' && (env.PIXELMATE_SUPABASE_PUBLIC_URL || env.PIXELMATE_SUPABASE_URL)
      ? new URL(env.PIXELMATE_SUPABASE_PUBLIC_URL || env.PIXELMATE_SUPABASE_URL).origin : undefined,
    authMode,
    core: { url: env.CORE_SUPABASE_URL, anonKey: env.CORE_SUPABASE_ANON_KEY, serviceKey: env.CORE_SUPABASE_SERVICE_KEY },
    publicUrl: (env.PIXELMATE_PUBLIC_URL || '').replace(/\/+$/, '') || undefined,
    maxFileBytes: integer(env.PIXELMATE_MAX_FILE_BYTES, 200 * 1024 ** 2, 1024, 5 * 1024 ** 3),
    importMaxBytes: integer(env.PIXELMATE_IMPORT_MAX_BYTES, 25 * 1024 ** 2, 1024, 200 * 1024 ** 2),
    renderInputMaxBytes: integer(env.PIXELMATE_RENDER_INPUT_MAX_BYTES, 60 * 1024 ** 2, 1024, 400 * 1024 ** 2),
    renderTimeoutMs: integer(env.PIXELMATE_RENDER_TIMEOUT_MS, 30000, 1000, 120000),
    cleanupEveryHours: integer(env.PIXELMATE_CLEANUP_EVERY_HOURS, 6, 1, 168),
    cleanupOlderThanHours: integer(env.PIXELMATE_CLEANUP_OLDER_THAN_HOURS, 24, 1, 720),
    staffCacheSeconds: integer(env.PIXELMATE_STAFF_CACHE_SECONDS, 300, 1, 3600),
    cookie: {
      name: env.AUTH_COOKIE_NAME || 'gc-auth',
      domain: env.AUTH_COOKIE_DOMAIN === undefined ? '.estrategiagc.com.br' : env.AUTH_COOKIE_DOMAIN || undefined,
    },
    loginUrl: env.CENTRAL_LOGIN_URL || 'https://app.estrategiagc.com.br/login',
    staffRoles: list(env.PIXELMATE_STAFF_ROLES, 'super_admin,agency_admin,admin,colaborador'),
    // Validade da chave PM-… para quem usa SÓ a chave (plugin). 0 = não expira (uso local em disco).
    keyTtlDays: integer(env.PIXELMATE_KEY_TTL_DAYS, keyDefault, 0, 365),
    tokenTtlDays: integer(env.PIXELMATE_TOKEN_TTL_DAYS, 30, 1, 90),
    // Limite por IP para chaves/tokens inválidos nas rotas de chave.
    rateFailures: integer(env.PIXELMATE_RATE_FAILURES, 20, 1, 10000),
    rateWindowMinutes: integer(env.PIXELMATE_RATE_WINDOW_MIN, 15, 1, 1440),
    rateRequestsPerMinute: integer(env.PIXELMATE_RATE_PER_MIN, 240, 1, 100000),
  };
}
