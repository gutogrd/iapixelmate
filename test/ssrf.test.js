import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { checkUrl, FetchError, fetchImageSafely, isBlockedAddress, safeLookup } from '../ssrf.js';
import { png } from './helpers.js';

const blocked = [
  '127.0.0.1', '127.1.2.3', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.0.1', '192.168.15.15', '169.254.169.254', '169.254.0.1',
  '0.0.0.0', '100.64.0.1', '100.127.255.255', '192.0.0.1', '192.0.2.5', '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '255.255.255.255', '240.0.0.1',
  '::1', '::', 'fe80::1', 'fe80::abcd%eth0', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.5', '::ffff:7f00:1', '::ffff:a9fe:a9fe',
  '2001:db8::1', '64:ff9b::7f00:1', '2002:7f00:1::1', '[::1]', 'não é ip', '', '1.2.3', '256.1.1.1',
];
const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '11.0.0.1', '2606:4700:4700::1111', '2a00:1450:4001:81d::200e'];

test('SSRF: endereços internos, de metadados e reservados são bloqueados', () => {
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, ip + ' deveria ser bloqueado');
  for (const ip of allowed) assert.equal(isBlockedAddress(ip), false, ip + ' deveria ser permitido');
});

test('SSRF: validação da URL (https, porta 443, sem usuário, sem hosts internos)', () => {
  const code = (value) => { try { checkUrl(value); return 'ok'; } catch (error) { return error.code; } };
  assert.equal(code('https://exemplo.com/a.png'), 'ok');
  assert.equal(code('https://exemplo.com:443/a.png'), 'ok');
  assert.equal(code('http://exemplo.com/a.png'), 'URL');
  assert.equal(code('ftp://exemplo.com/a.png'), 'URL');
  assert.equal(code('file:///etc/passwd'), 'URL');
  assert.equal(code('javascript:alert(1)'), 'URL');
  assert.equal(code('https://exemplo.com:8443/a.png'), 'URL');
  assert.equal(code('https://user:senha@exemplo.com/a.png'), 'URL');
  assert.equal(code('não é url'), 'URL');
  assert.equal(code('https://localhost/a.png'), 'BLOCKED');
  assert.equal(code('https://api.localhost/a.png'), 'BLOCKED');
  assert.equal(code('https://metadata.google.internal/a.png'), 'BLOCKED');
  assert.equal(code('https://servidor.local/a.png'), 'BLOCKED');
  assert.equal(code('https://127.0.0.1/a.png'), 'BLOCKED');
  assert.equal(code('https://[::1]/a.png'), 'BLOCKED');
  assert.equal(code('https://169.254.169.254/latest/meta-data/'), 'BLOCKED');
  assert.equal(code('https://10.0.0.5/a.png'), 'BLOCKED');
  assert.equal(code('https://2130706433/a.png'), 'BLOCKED', 'IP em decimal vira 127.0.0.1 pelo parser de URL');
  assert.equal(code('https://0x7f.0.0.1/a.png'), 'BLOCKED', 'IP em hexadecimal');
  assert.equal(code('https://[::ffff:127.0.0.1]/a.png'), 'BLOCKED');
  assert.equal(code('https://8.8.8.8/a.png'), 'ok');
});

/** Transporte falso: resolve o DNS pelo `lookup` seguro (como o https real faria) e responde conforme o IP escolhido. */
function fakeTransport(sites, log = []) {
  return async (url, { lookup }) => {
    const address = await new Promise((resolve, reject) => lookup(url.hostname, {}, (error, ip) => (error ? reject(error) : resolve(ip))));
    log.push({ host: url.hostname, address, path: url.pathname });
    const site = sites[url.hostname + url.pathname] ?? sites[url.hostname];
    if (!site) return { status: 404, headers: {}, body: Readable.from([]) };
    const reply = typeof site === 'function' ? site(address) : site;
    return { status: reply.status ?? 200, headers: reply.headers ?? {}, body: Readable.from(reply.chunks ?? [reply.body ?? Buffer.alloc(0)]) };
  };
}
const publicResolver = (map = {}) => async (host) => map[host] ?? [{ address: '93.184.216.34', family: 4 }];

test('SSRF: baixa uma imagem pública e confere o tipo pelos bytes', async () => {
  const log = [];
  const done = await fetchImageSafely('https://cdn.exemplo.com/logo.png', { resolver: publicResolver(), transport: fakeTransport({ 'cdn.exemplo.com': { body: png, headers: { 'content-type': 'text/html' } } }, log) });
  assert.equal(done.contentType, 'image/png');
  assert.equal(done.bytes.length, png.length);
  assert.equal(log[0].address, '93.184.216.34');
  await assert.rejects(fetchImageSafely('https://cdn.exemplo.com/x', { resolver: publicResolver(), transport: fakeTransport({ 'cdn.exemplo.com': { body: Buffer.from('<html>oi</html>'), headers: { 'content-type': 'image/png' } } }) }), (e) => e.code === 'TYPE');
});

test('SSRF: DNS que resolve para IP interno é recusado (inclusive se UMA das respostas for interna)', async () => {
  const transport = fakeTransport({ 'evil.exemplo.com': { body: png } });
  await assert.rejects(fetchImageSafely('https://evil.exemplo.com/a.png', { resolver: publicResolver({ 'evil.exemplo.com': [{ address: '127.0.0.1', family: 4 }] }), transport }), (e) => e.code === 'BLOCKED');
  await assert.rejects(fetchImageSafely('https://evil.exemplo.com/a.png', { resolver: publicResolver({ 'evil.exemplo.com': [{ address: '169.254.169.254', family: 4 }] }), transport }), (e) => e.code === 'BLOCKED');
  await assert.rejects(fetchImageSafely('https://evil.exemplo.com/a.png', { resolver: publicResolver({ 'evil.exemplo.com': [{ address: '::1', family: 6 }] }), transport }), (e) => e.code === 'BLOCKED');
  await assert.rejects(fetchImageSafely('https://evil.exemplo.com/a.png', {
    resolver: publicResolver({ 'evil.exemplo.com': [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }] }), transport,
  }), (e) => e.code === 'BLOCKED', 'resposta mista (pública + privada) é recusada');
  await assert.rejects(fetchImageSafely('https://evil.exemplo.com/a.png', { resolver: async () => [], transport }), (e) => e.code === 'DNS');
});

test('SSRF: DNS rebinding (1ª resposta pública, 2ª interna) não passa: a conexão usa o IP validado na hora', async () => {
  let calls = 0;
  const rebinding = async () => (++calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
  const log = [];
  const transport = fakeTransport({ 'rebind.exemplo.com': { status: 302, headers: { location: 'https://rebind.exemplo.com/segunda' } }, 'rebind.exemplo.com/segunda': { body: png } }, log);
  // 1º salto resolve público; o redirecionamento volta ao mesmo host e o DNS "muda" para 127.0.0.1 → bloqueado.
  await assert.rejects(fetchImageSafely('https://rebind.exemplo.com/a.png', { resolver: rebinding, transport }), (e) => e.code === 'BLOCKED');
  assert.equal(log.length, 1, 'só o primeiro salto chegou a conectar');
  // O lookup entrega sempre o IP já validado (nunca devolve o nome para uma 2ª resolução do sistema).
  const lookup = safeLookup(async () => [{ address: '93.184.216.34', family: 4 }]);
  const got = await new Promise((resolve) => lookup('x.exemplo.com', {}, (error, address, family) => resolve({ error, address, family })));
  assert.deepEqual([got.error, got.address, got.family], [null, '93.184.216.34', 4]);
  // Com all:true (como o https do Node 22 chama) devolve a lista, também só de endereços validados.
  const all = await new Promise((resolve) => lookup('x.exemplo.com', { all: true }, (error, list) => resolve({ error, list })));
  assert.deepEqual(all.list, [{ address: '93.184.216.34', family: 4 }]);
  const mixed = safeLookup(async () => [{ address: '93.184.216.34', family: 4 }, { address: '::1', family: 6 }]);
  assert.equal((await new Promise((resolve) => mixed('x.exemplo.com', { all: true }, (error) => resolve(error)))).code, 'BLOCKED');
});

test('SSRF: transporte real (https do Node) baixa de um servidor público e recusa o que é interno', async () => {
  // Servidor https local com certificado autoassinado só prova que o lookup/https funcionam juntos; o IP local é recusado antes.
  await assert.rejects(fetchImageSafely('https://127.0.0.1/', { timeoutMs: 3000 }), (e) => e.code === 'BLOCKED');
  await assert.rejects(fetchImageSafely('https://localhost/', { timeoutMs: 3000 }), (e) => e.code === 'BLOCKED');
  await assert.rejects(fetchImageSafely('https://meu-host-interno.exemplo.com/', { timeoutMs: 3000, resolver: async () => [{ address: '10.1.2.3', family: 4 }] }), (e) => e.code === 'BLOCKED');
});

test('SSRF: redirecionamento para IP interno ou protocolo proibido é recusado em cada salto', async () => {
  const mk = (location) => fakeTransport({ 'cdn.exemplo.com': { status: 302, headers: { location } } });
  for (const location of ['http://127.0.0.1/admin', 'https://127.0.0.1/admin', 'https://169.254.169.254/latest/meta-data/', 'https://[::1]/x', 'http://cdn.exemplo.com/a.png', 'file:///etc/passwd', 'https://localhost/x', 'https://cdn.exemplo.com:8080/x']) {
    await assert.rejects(fetchImageSafely('https://cdn.exemplo.com/a.png', { resolver: publicResolver(), transport: mk(location) }), (e) => ['BLOCKED', 'URL'].includes(e.code), location);
  }
  // redirecionamento por host cujo DNS é interno
  const transport = fakeTransport({ 'cdn.exemplo.com': { status: 301, headers: { location: 'https://interno.exemplo.com/a.png' } }, 'interno.exemplo.com': { body: png } });
  await assert.rejects(fetchImageSafely('https://cdn.exemplo.com/a.png', { resolver: publicResolver({ 'interno.exemplo.com': [{ address: '192.168.1.10', family: 4 }] }), transport }), (e) => e.code === 'BLOCKED');
});

test('SSRF: no máximo 3 redirecionamentos, todos revalidados', async () => {
  const hops = (count) => {
    const sites = {};
    for (let i = 0; i < count; i++) sites[`h${i}.exemplo.com`] = { status: 302, headers: { location: `https://h${i + 1}.exemplo.com/` } };
    sites[`h${count}.exemplo.com`] = { body: png };
    return fakeTransport(sites);
  };
  assert.equal((await fetchImageSafely('https://h0.exemplo.com/', { resolver: publicResolver(), transport: hops(3) })).contentType, 'image/png');
  await assert.rejects(fetchImageSafely('https://h0.exemplo.com/', { resolver: publicResolver(), transport: hops(4) }), (e) => e.code === 'REDIRECT');
  await assert.rejects(fetchImageSafely('https://h0.exemplo.com/', { resolver: publicResolver(), transport: fakeTransport({ 'h0.exemplo.com': { status: 302, headers: {} } }) }), (e) => e.code === 'REDIRECT');
});

test('SSRF: limite de tamanho (cabeçalho e fluxo), erro HTTP e tempo máximo', async () => {
  const big = Buffer.concat([png, Buffer.alloc(2048)]);
  await assert.rejects(fetchImageSafely('https://cdn.exemplo.com/a.png', { maxBytes: 1024, resolver: publicResolver(), transport: fakeTransport({ 'cdn.exemplo.com': { body: big, headers: { 'content-length': String(big.length) } } }) }), (e) => e.code === 'TOOBIG');
  await assert.rejects(fetchImageSafely('https://cdn.exemplo.com/a.png', { maxBytes: 1024, resolver: publicResolver(), transport: fakeTransport({ 'cdn.exemplo.com': { chunks: [big.subarray(0, 700), big.subarray(700)] } }) }), (e) => e.code === 'TOOBIG', 'sem content-length: corta pelo fluxo');
  await assert.rejects(fetchImageSafely('https://cdn.exemplo.com/a.png', { resolver: publicResolver(), transport: fakeTransport({ 'cdn.exemplo.com': { status: 500 } }) }), (e) => e.code === 'HTTP');
  await assert.rejects(fetchImageSafely('https://cdn.exemplo.com/a.png', { resolver: publicResolver(), transport: fakeTransport({}) }), (e) => e.code === 'HTTP');
  const slow = async (url, { signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(Object.assign(new Error('abortado'), { name: 'AbortError' }))); });
  await assert.rejects(fetchImageSafely('https://cdn.exemplo.com/a.png', { timeoutMs: 50, resolver: publicResolver(), transport: slow }), (e) => e instanceof FetchError && e.code === 'TIMEOUT');
});
