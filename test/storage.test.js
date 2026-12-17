import test from 'node:test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createDiskStorage } from '../storage-disk.js';
import { createStorage } from '../storage.js';
import { createSupabaseStorage } from '../storage-supabase.js';
import { runStorageContract } from './storage-contract.js';
import { png, png2, review } from './helpers.js';

test('adaptador de disco cumpre o contrato', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pixelmate-test-'));
  try {
    await runStorageContract(t, createDiskStorage({ dataDir: join(dir, 'dados'), legacyDir: join(dir, 'legado') }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('disco: formato de pasta original e migração do .revisoes antigo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pixelmate-test-'));
  try {
    const key = 'PM-' + 'L'.repeat(22);
    const legacy = join(dir, 'legado', key);
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, 'review.json'), JSON.stringify(review('[TESTE] velho.png')));
    await writeFile(join(legacy, 'image'), png);
    await writeFile(join(legacy, 'result'), png2);
    const storage = createDiskStorage({ dataDir: join(dir, 'dados'), legacyDir: join(dir, 'legado') });
    await storage.migrateLegacy();
    const version = await storage.findVersion(key);
    assert.ok((await storage.readResult(version)).equals(png2));
    const [project] = await storage.listProjects();
    assert.equal(project.active.source, 'resultado');
    await storage.migrateLegacy(); // idempotente
    assert.equal((await storage.listProjects()).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createStorage escolhe o adaptador pelo ambiente', () => {
  assert.equal(createStorage({ PIXELMATE_DATA_DIR: '/tmp/x-pixelmate' }).kind, 'disk');
  assert.equal(createStorage({ PIXELMATE_STORAGE: 'disk' }).kind, 'disk');
  assert.equal(createStorage({ PIXELMATE_SUPABASE_URL: 'http://kong:8000', PIXELMATE_SUPABASE_SERVICE_KEY: 'k' }).kind, 'supabase');
  assert.throws(() => createStorage({ PIXELMATE_STORAGE: 'supabase' }), /PIXELMATE_SUPABASE_URL/);
  assert.throws(() => createStorage({ PIXELMATE_STORAGE: 'nuvem' }), /disk ou supabase/);
});

const url = process.env.PIXELMATE_TEST_SUPABASE_URL;
const key = process.env.PIXELMATE_TEST_SUPABASE_KEY;
test('adaptador Supabase cumpre o contrato (precisa de PIXELMATE_TEST_SUPABASE_URL/KEY)', { skip: !(url && key) }, async (t) => {
  await runStorageContract(t, createSupabaseStorage({ url, serviceKey: key, bucket: process.env.PIXELMATE_BUCKET || 'pixelmate' }));
});

test('links assinados: a URL interna (kong) nunca vaza, só a pública', async () => {
  const internal = 'http://kong:8000';
  const fake = {
    storage: {
      from: () => ({
        createSignedUrl: async (path, ttl, options) => ({ data: { signedUrl: internal + '/storage/v1/object/sign/pixelmate/' + path + '?token=t' + (options?.download ? '&download=1' : '') } }),
        createSignedUploadUrl: async (path) => ({ data: { signedUrl: internal + '/storage/v1/object/upload/sign/pixelmate/' + path + '?token=t' } }),
      }),
    },
    from: (table) => {
      const query = { select: () => query, eq: () => query, is: () => query, maybeSingle: async () => ({ data: { id: 'x', result_path: null } }), insert: () => ({ select: async () => ({ data: [{}] }) }) };
      return query;
    },
  };
  const storage = createSupabaseStorage({ url: internal, publicUrl: 'https://db.exemplo.test/', client: fake });
  const link = await storage.fileLink({ id: 'p', key: 'PM-' + 'a'.repeat(22), original: 'projetos/p/versoes/k/original.png', originalSize: 5 }, 'original', 'arte-original.png');
  assert.match(link.url, /^https:\/\/db\.exemplo\.test\/storage\/v1\/object\/sign\//);
  assert.match(link.downloadUrl, /download=1/);
  assert.ok(!JSON.stringify(link).includes('kong'));
  const upload = await storage.prepareResultUpload({ id: 'p', key: 'PM-' + 'a'.repeat(22) }, 'image/png');
  assert.match(upload.url, /^https:\/\/db\.exemplo\.test\/storage\/v1\/object\/upload\/sign\//);
  assert.equal(upload.method, 'PUT');
  assert.ok(!JSON.stringify(upload).includes('kong'));
  await assert.rejects(storage.prepareResultUpload({ id: 'p', key: 'PM-' + 'a'.repeat(22) }, 'image/gif'), { code: 'BADIMAGE' });
});

test('Supabase real: download e upload por link assinado (sem passar pelo app)', { skip: !(url && key) }, async () => {
  const { jpg, testUser } = await import('./helpers.js');
  const storage = createSupabaseStorage({ url, serviceKey: key, publicUrl: url });
  const sent = await storage.saveRevision(review('[TESTE] link.png'), png, undefined, testUser);
  const entrance = await storage.prepareEntranceUpload(review('[TESTE] entrada.png'), 'image/png', testUser);
  try {
    const version = await storage.findVersion(sent.key);
    const original = await storage.fileLink(version, 'original', 'arte-original.png');
    const download = await fetch(original.downloadUrl);
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /attachment; filename=arte-original\.png/);
    assert.ok(Buffer.from(await download.arrayBuffer()).equals(png));
    assert.equal(await storage.fileLink(version, 'resultado', 'x.png'), null);

    // Resultado devolvido pela IA direto ao storage.
    const up = await storage.prepareResultUpload(version, 'image/png');
    assert.equal((await fetch(up.url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: png2 })).status, 200);
    assert.equal(await storage.confirmResultUpload(version, 'image/png', testUser), true);
    assert.equal(await storage.confirmResultUpload(version, 'image/png', testUser), true, 'confirmar de novo é idempotente');
    const result = await storage.fileLink(await storage.findVersion(sent.key), 'resultado', 'rev.png');
    assert.ok(Buffer.from(await (await fetch(result.url)).arrayBuffer()).equals(png2));
    assert.equal(result.size, png2.length);
    await assert.rejects(storage.prepareResultUpload(version, 'image/png'), { code: 'EXISTS' });

    // Arquivo que não é imagem é recusado e apagado.
    const other = await storage.saveRevision(review('[TESTE] link2.png'), png, undefined, testUser);
    const otherVersion = await storage.findVersion(other.key);
    const bad = await storage.prepareResultUpload(otherVersion, 'image/png');
    await fetch(bad.url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: Buffer.from('isto nao e uma imagem') });
    await assert.rejects(storage.confirmResultUpload(otherVersion, 'image/png', testUser), { code: 'BADIMAGE' });
    assert.equal(await storage.hasResult(otherVersion), false);
    await storage.removeProject(other.projectId);

    // Novo projeto com imagem enviada por link: só aparece depois de confirmar.
    assert.ok(!(await storage.listProjects()).some((project) => project.id === entrance.projectId));
    assert.equal((await fetch(entrance.upload.url, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: png })).status, 200);
    await storage.confirmEntranceUpload(entrance.projectId, 'image/png');
    assert.ok((await storage.listProjects()).some((project) => project.id === entrance.projectId));
    const link = await storage.entranceLink(entrance.projectId, 'e.png');
    assert.ok(Buffer.from(await (await fetch(link.url)).arrayBuffer()).equals(png));
  } finally {
    await storage.removeProject(sent.projectId);
    await storage.removeProject(entrance.projectId);
  }
});
