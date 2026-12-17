/** Limite em memória por IP: falhas de credencial numa janela e requisições por minuto. */
export function createLimiter({ failures, windowMs, perMinute, now = () => Date.now() }) {
  const failed = new Map(); // ip -> [timestamps]
  const hits = new Map(); // ip -> { minute, count }
  let lastSweep = now();

  function sweep() {
    const time = now();
    if (time - lastSweep < 60_000) return;
    lastSweep = time;
    for (const [ip, list] of failed) {
      const fresh = list.filter((stamp) => time - stamp < windowMs);
      if (fresh.length) failed.set(ip, fresh); else failed.delete(ip);
    }
    for (const [ip, entry] of hits) if (time - entry.start >= 60_000) hits.delete(ip);
  }

  /** Devolve 0 se pode seguir, ou os segundos de espera. */
  function check(ip) {
    sweep();
    const time = now();
    const list = (failed.get(ip) ?? []).filter((stamp) => time - stamp < windowMs);
    if (list.length >= failures) return Math.max(1, Math.ceil((list[0] + windowMs - time) / 1000));
    const entry = hits.get(ip);
    if (!entry || time - entry.start >= 60_000) {
      hits.set(ip, { start: time, count: 1 });
    } else if (++entry.count > perMinute) {
      return Math.max(1, Math.ceil((entry.start + 60_000 - time) / 1000));
    }
    return 0;
  }

  function fail(ip) {
    const time = now();
    const list = (failed.get(ip) ?? []).filter((stamp) => time - stamp < windowMs);
    if (list.length < failures) list.push(time);
    failed.set(ip, list);
  }

  return { check, fail };
}
