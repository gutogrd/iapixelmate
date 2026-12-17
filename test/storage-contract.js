import assert from 'node:assert/strict';
import { imageType, keyPattern, projectPattern } from '../storage-common.js';
import { jpg, otherUser, png, png2, review, testUser } from './helpers.js';

/** Contrato que TODO adaptador de armazenamento (disco, supabase) precisa cumprir. */
export async function runStorageContract(t, storage) {
  const created = [];
  const cleanup = async () => { for (const id of created) await storage.removeProject(id); };
  try {
    await t.test('projeto rascunho: cria, lê entrada e rascunho, salva e valida a origem', async () => {
      const { projectId, openPath } = await storage.createDraftProject(review(), png, testUser);
      created.push(projectId);
      assert.match(projectId, projectPattern);
      assert.equal(openPath, '/?projeto=' + projectId);
      assert.ok((await storage.readDraftEntrance(projectId)).equals(png));
      assert.deepEqual((await storage.readDraft(projectId)).source, null);
      await storage.saveDraft(projectId, review('[TESTE] arte.png', { generalInstruction: 'novo' }), null);
      assert.equal((await storage.readDraft(projectId)).review.generalInstruction, 'novo');
      await assert.rejects(storage.saveDraft(projectId, review(), { key: 'PM-' + 'a'.repeat(22), kind: 'original' }), { code: 'ENOENT' });
      await assert.rejects(storage.readDraft('naoexiste-0123456789abcdef'), { code: 'ENOENT' });
      await assert.rejects(storage.readDraft('../etc'), { code: 'ENOENT' });
    });

    await t.test('revisão: chave, autor, original, resultado único e idempotente', async () => {
      const { key, projectId } = await storage.saveRevision(review('[TESTE] rev.png'), png, undefined, testUser);
      created.push(projectId);
      assert.match(key, keyPattern);
      const version = await storage.findVersion(key);
      assert.equal(version.id, projectId);
      assert.equal(version.createdBy?.email, testUser.email);
      assert.equal(JSON.parse(await storage.readReview(version)).generalInstruction, 'trocar o fundo');
      assert.ok((await storage.readOriginal(version)).equals(png));
      assert.equal(await storage.hasResult(version), false);
      await assert.rejects(storage.readResult(version), { code: 'ENOENT' });
      assert.equal(await storage.saveResult(version, png2, otherUser), true);
      assert.equal(await storage.hasResult(version), true);
      assert.ok((await storage.readResult(await storage.findVersion(key))).equals(png2));
      assert.equal(await storage.saveResult(version, png2, otherUser), true, 'reenviar o mesmo arquivo é permitido');
      assert.equal(await storage.saveResult(version, jpg, otherUser), false, 'outro arquivo conflita');
      assert.equal(imageType(await storage.readResult(version)), 'image/png');
      await assert.rejects(storage.findVersion('PM-' + 'z'.repeat(22)), { code: 'ENOENT' });
    });

    await t.test('segunda rodada no mesmo projeto, histórico e restaurar', async () => {
      const first = await storage.saveRevision(review('[TESTE] hist.png'), png, undefined, testUser);
      created.push(first.projectId);
      const second = await storage.saveRevision(review('[TESTE] hist-revisada.png'), jpg, first.projectId, otherUser);
      assert.equal(second.projectId, first.projectId);
      await assert.rejects(storage.saveRevision(review(), png, 'naoexiste-0123456789abcdef', testUser), { code: 'ENOENT' });
      const v1 = await storage.findVersion(first.key);
      await storage.saveResult(v1, png2, testUser);
      await storage.activateVersion(v1, 'resultado');
      const draft = await storage.readDraft(first.projectId);
      assert.ok(draft.review.image === '[TESTE] hist-revisada.png' || draft.source !== null);
      const listed = (await storage.listProjects()).find((project) => project.id === first.projectId);
      assert.equal(listed.versions.length, 2);
      assert.deepEqual(listed.versions.map((v) => v.key).sort(), [first.key, second.key].sort());
      assert.equal(listed.versions.find((v) => v.key === first.key).applied, true);
      assert.equal(listed.versions.find((v) => v.key === second.key).applied, false);
      assert.equal(listed.versions.find((v) => v.key === second.key).createdBy.email, otherUser.email);
      assert.equal(listed.active.key, first.key);
      assert.equal(listed.active.source, 'resultado');
      await storage.saveDraft(first.projectId, review('[TESTE] hist.png'), { key: first.key, kind: 'resultado' });
      await assert.rejects(storage.saveDraft(first.projectId, review(), { key: second.key, kind: 'resultado' }), { code: 'ENOENT' });
    });

    await t.test('composição em camadas: documento versionado e imutável por projeto', async () => {
      const { projectId } = await storage.createDraftProject(review('[TESTE] comp.png'), png, testUser);
      created.push(projectId);
      await assert.rejects(storage.readComposition(projectId), { code: 'ENOENT' });
      const doc1 = { schema: 1, canvas: { w: 1080, h: 1350 }, layers: [{ id: 'base', type: 'image' }, { id: 't1', type: 'text', text: 'Olá' }] };
      assert.deepEqual(await storage.saveComposition(projectId, doc1, { note: 'inicial', user: testUser }), { rev: 1 });
      const doc2 = { ...doc1, layers: [...doc1.layers, { id: 'logo', type: 'logo' }] };
      assert.deepEqual(await storage.saveComposition(projectId, doc2, { user: otherUser }), { rev: 2 });
      assert.deepEqual((await storage.readComposition(projectId)).document, doc2);
      assert.deepEqual((await storage.readComposition(projectId, 1)).document, doc1);
      assert.equal((await storage.listCompositions(projectId)).length, 2);
      await assert.rejects(storage.readComposition(projectId, 9), { code: 'ENOENT' });
    });

    await t.test('tokens: guarda só o hash, lista, revoga e acha por hash', async () => {
      const expiresAt = new Date(Date.now() + 86400000).toISOString();
      const row = await storage.createToken({ hash: 'h'.repeat(63) + 'a', name: '[TESTE] meu token', user: testUser, expiresAt });
      assert.equal(row.email, testUser.email);
      assert.equal((await storage.findToken('h'.repeat(63) + 'a')).id, row.id);
      assert.ok(!(await storage.findToken('x'.repeat(64))));
      assert.equal((await storage.listTokens(testUser.id)).length, 1);
      assert.equal((await storage.listTokens(otherUser.id)).length, 0);
      await storage.touchToken(row.id);
      assert.ok((await storage.findToken('h'.repeat(63) + 'a')).lastUsedAt);
      assert.equal(await storage.revokeToken(row.id, otherUser.id), false, 'só o dono revoga');
      assert.equal(await storage.revokeToken(row.id, testUser.id), true);
      assert.equal((await storage.listTokens(testUser.id)).length, 0);
      assert.ok((await storage.findToken('h'.repeat(63) + 'a')).revokedAt);
      await storage.removeTokensOf(testUser.id);
    });
  } finally {
    await cleanup();
  }
}
