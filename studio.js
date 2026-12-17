import sharp from 'sharp';
import { createRenderer, imageInfo, makeThumbnail, renderComposition } from './engine/render.js';
import { applyCommands, DocumentError, emptyDocument, imageSources, limits, validateDocument } from './engine/schema.js';
import { fetchImageSafely } from './ssrf.js';
import { author, extensions, imageType, keyPattern, projectPattern } from './storage-common.js';

export class StudioError extends Error {
  constructor(message, code = 'STUDIO') {
    super(message);
    this.code = code;
  }
}

const baseName = (name) => String(name || 'imagem').replace(/\.[^.]+$/, '');

/**
 * Camada de serviço do Pixelmate com IA: projetos, miniaturas, edição por camadas e importação por URL.
 * Usada pelo MCP e pelas rotas REST. Exige o armazenamento Supabase (storage.supportsAi).
 */
export function createStudio({ storage, config, renderer = createRenderer(), fetchImage = fetchImageSafely, render = renderComposition }) {
  let heavy = 0;
  const guardHeavy = async (task) => {
    if (heavy >= 1) throw new StudioError('O servidor está ocupado com outro arquivo grande. Tente de novo em instantes.', 'BUSY');
    heavy++;
    try { return await task(); } finally { heavy--; }
  };

  const assertProject = (id) => {
    if (typeof id !== 'string' || !projectPattern.test(id)) throw new StudioError('Projeto inválido. Use o id de listar_projetos.', 'INPUT');
  };

  async function ensureThumbs(projectId) {
    const project = await storage.getProject(projectId);
    if (project.entrancePath && !project.entranceThumbPath) {
      try {
        const { stream } = await storage.openObject(project.entrancePath);
        const thumb = await makeThumbnail(stream);
        const path = `projetos/${projectId}/thumbs/entrada.webp`;
        await storage.putObject(path, thumb, 'image/webp');
        await storage.setThumb('entrance', projectId, path);
      } catch (error) {
        console.error('Pixelmate: miniatura da entrada falhou:', error.message);
      }
    }
  }

  /** Confirma sozinho uploads por link que ainda não foram confirmados e prepara as miniaturas. */
  async function sync(projectId) {
    assertProject(projectId);
    const done = await storage.autoConfirm(projectId);
    await ensureThumbs(projectId);
    for (const asset of await storage.listAssets(projectId)) {
      if (asset.status === 'ready' && !asset.thumb_path) {
        try {
          const { stream } = await storage.openObject(asset.path);
          const thumb = await makeThumbnail(stream);
          const path = `projetos/${projectId}/thumbs/${asset.id}.webp`;
          await storage.putObject(path, thumb, 'image/webp');
          await storage.setThumb('asset', asset.id, path);
        } catch (error) {
          console.error('Pixelmate: miniatura do anexo falhou:', error.message);
        }
      }
    }
    return done;
  }

  async function sourceDimensions(path) {
    const { stream } = await storage.openObject(path);
    const pipe = sharp({ limitInputPixels: 400_000_000 });
    stream.pipe(pipe);
    try {
      const meta = await pipe.metadata();
      const swap = meta.orientation >= 5;
      return { width: swap ? meta.height : meta.width, height: swap ? meta.width : meta.height };
    } finally {
      stream.destroy();
      pipe.destroy();
    }
  }

  /** Documento atual do projeto: última composição, ou um padrão com a imagem do projeto como base. */
  async function currentDocument(projectId, versions, project) {
    try {
      const latest = await storage.readComposition(projectId);
      return { document: validateDocument(latest.document), rev: latest.rev };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    let source = null;
    let path = null;
    if (project.entrancePath) { source = { kind: 'entrance' }; path = project.entrancePath; }
    else {
      const withResult = [...versions].reverse().find((version) => version.resultPath || version.originalPath);
      if (withResult) {
        const which = withResult.resultPath ? 'resultado' : 'original';
        source = { kind: 'version', key: withResult.key, which };
        path = which === 'resultado' ? withResult.resultPath : withResult.originalPath;
      }
    }
    if (!source) return { document: emptyDocument(), rev: 0 };
    let { width, height } = await sourceDimensions(path).catch(() => ({ width: 1080, height: 1080 }));
    const scale = Math.min(1, limits.maxSide / Math.max(width, height), Math.sqrt(limits.maxPixels / (width * height)));
    width = Math.max(limits.minSide, Math.round(width * scale));
    height = Math.max(limits.minSide, Math.round(height * scale));
    return { document: emptyDocument({ width, height, source }), rev: 0 };
  }

  async function state(projectId) {
    await sync(projectId);
    const [project, versions, assets] = await Promise.all([storage.getProject(projectId), storage.listVersions(projectId), storage.listAssets(projectId)]);
    const composition = await storage.readComposition(projectId).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return { project, versions, assets, composition };
  }

  /** Miniatura leve (WebP ≤512 px) do estado atual: a última versão com resultado, senão a entrada. */
  async function currentThumbnail({ project, versions }) {
    const active = project.active?.key && versions.find((version) => version.key === project.active.key);
    const candidate = (active?.thumbPath && active) || [...versions].reverse().find((version) => version.thumbPath);
    const path = candidate?.thumbPath ?? project.entranceThumbPath;
    if (!path) return null;
    try { return await storage.readObject(path); } catch { return null; }
  }

  async function resolveAll(projectId, doc) {
    const resolved = new Map();
    for (const source of imageSources(doc)) {
      let info;
      try { info = await storage.resolveSource(projectId, source); } catch (error) {
        if (error.code === 'ENOENT') throw new DocumentError(error.message);
        throw error;
      }
      if (info.size && info.size > config.renderInputMaxBytes) {
        throw new StudioError(`Uma das imagens tem ${Math.round(info.size / 1048576)} MB; o motor aceita até ${Math.round(config.renderInputMaxBytes / 1048576)} MB por imagem. Reduza o arquivo.`, 'TOOBIG');
      }
      resolved.set(JSON.stringify(source), info);
    }
    return resolved;
  }

  async function renderAndSave({ projectId, doc, note, format, user, project }) {
    const resolved = await resolveAll(projectId, doc);
    const result = await renderer(() => render(doc, {
      format, timeoutMs: config.renderTimeoutMs,
      loadImage: async (source) => {
        const info = resolved.get(JSON.stringify(source));
        const bytes = await storage.readObject(info.path);
        if (bytes.length > config.renderInputMaxBytes) throw new StudioError('Imagem grande demais para o motor.', 'TOOBIG');
        return bytes;
      },
    }));
    const baseSourcePath = doc.base.type === 'image' ? resolved.get(JSON.stringify(doc.base.source))?.path : null;
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[result.mime];
    const saved = await storage.createRenderVersion({
      projectId, document: result.document, name: `${baseName(project.name)}-editado.${ext}`,
      result: { bytes: result.buffer, mime: result.mime, width: result.width, height: result.height },
      thumb: result.thumb, baseSourcePath, user, note,
    });
    return { ...saved, width: result.width, height: result.height, bytes: result.buffer.length, thumb: result.thumb, ms: result.ms, mime: result.mime, document: result.document };
  }

  async function applyEdit({ projectId, commands, document, note, format = 'png', user }) {
    assertProject(projectId);
    if (!['png', 'jpeg', 'webp'].includes(format)) throw new StudioError('formato_saida deve ser png, jpeg ou webp.', 'INPUT');
    const { project, versions } = await state(projectId);
    let doc;
    if (document) {
      doc = validateDocument(document);
    } else {
      const current = await currentDocument(projectId, versions, project);
      doc = applyCommands(current.document, commands);
    }
    return renderAndSave({ projectId, doc, note, format, user, project });
  }

  async function restoreVersion({ projectId, key, user }) {
    assertProject(projectId);
    if (!keyPattern.test(key || '')) throw new StudioError('Informe a chave PM-… da versão.', 'INPUT');
    const { project, versions } = await state(projectId);
    const version = versions.find((item) => item.key === key);
    if (!version) throw new StudioError('Essa versão não existe neste projeto.', 'INPUT');
    if (version.kind === 'render' && version.compositionRev) {
      const stored = await storage.readComposition(projectId, version.compositionRev);
      const result = await renderAndSave({ projectId, doc: validateDocument(stored.document), note: `restaurada da versão ${key}`, format: 'png', user, project });
      return { mode: 'render', ...result };
    }
    const source = version.resultPath ? 'resultado' : 'original';
    await storage.activateVersion({ id: projectId, key }, source);
    return { mode: 'ativada', key, source };
  }

  async function undo({ projectId, user }) {
    assertProject(projectId);
    const { versions } = await state(projectId);
    const renders = versions.filter((version) => version.kind === 'render');
    if (renders.length < 2) throw new StudioError('Não há uma edição anterior para voltar (só existe uma versão por camadas).', 'INPUT');
    return restoreVersion({ projectId, key: renders.at(-2).key, user });
  }

  async function importFromUrl({ projectId, url, name, as = 'imagem', user }) {
    return guardHeavy(async () => {
      let fetched;
      try {
        fetched = await fetchImage(url, { maxBytes: config.importMaxBytes });
      } catch (error) {
        throw new StudioError(error.message, error.code === 'BLOCKED' || error.code === 'URL' ? 'BLOCKED' : 'FETCH');
      }
      const { bytes, contentType } = fetched;
      const fileName = String(name || new URL(fetched.finalUrl).pathname.split('/').pop() || 'imagem').replace(/[^\p{L}\p{N}._ -]+/gu, '-').slice(0, 100) || 'imagem';
      const finalName = /\.(png|jpe?g|webp)$/i.test(fileName) ? fileName : `${fileName}.${extensions[contentType]}`;
      if (!projectId) {
        const review = { version: 1, image: finalName, elements: [] };
        const created = await storage.createDraftProject(review, bytes, user);
        await sync(created.projectId);
        return { projectId: created.projectId, role: 'entrada', bytes: bytes.length, contentType };
      }
      assertProject(projectId);
      if (as === 'anexo') {
        const prepared = await storage.prepareAssetUpload(projectId, finalName, contentType, user);
        const path = `projetos/${projectId}/assets/${prepared.assetId}.${extensions[contentType]}`;
        await storage.putObject(path, bytes, contentType, true);
        await storage.confirmAssetUpload(projectId, prepared.assetId, contentType);
        await sync(projectId);
        return { projectId, role: 'anexo', assetId: prepared.assetId, bytes: bytes.length, contentType };
      }
      await storage.setEntranceBytes(projectId, bytes, contentType);
      await sync(projectId);
      return { projectId, role: 'entrada', bytes: bytes.length, contentType };
    });
  }

  async function listProjects({ search, limit = 20 } = {}) {
    const all = await storage.listProjects();
    const q = String(search || '').trim().toLowerCase();
    return all.filter((project) => !q || project.name.toLowerCase().includes(q) || project.id.includes(q)).slice(0, Math.min(50, Math.max(1, limit)));
  }

  /** Links de visualização/download de uma versão (ou da entrada). */
  async function linksFor(projectId, key, which) {
    assertProject(projectId);
    if (!key) {
      const project = await storage.getProject(projectId);
      if (!project.entrancePath) throw new StudioError('O projeto ainda não tem imagem de entrada.', 'INPUT');
      return { entrada: await storage.entranceLink(projectId, `${baseName(project.name)}-entrada.${project.entrancePath.split('.').at(-1)}`) };
    }
    const version = await storage.findVersion(key);
    if (version.id !== projectId) throw new StudioError('Essa versão não pertence ao projeto.', 'INPUT');
    const project = await storage.getProject(projectId);
    const out = {};
    if (which !== 'resultado') out.original = version.original ? await storage.fileLink(version, 'original', `${baseName(project.name)}-original.${version.original.split('.').at(-1)}`) : null;
    if (which !== 'original') out.resultado = await storage.fileLink(version, 'resultado', `${baseName(project.name)}-${key.slice(3, 9)}.png`);
    return out;
  }

  return {
    sync, state, currentThumbnail, currentDocument, applyEdit, restoreVersion, undo, importFromUrl, listProjects, linksFor, ensureThumbs,
    createProject: async ({ name, user }) => {
      const review = { version: 1, image: String(name || 'projeto').slice(0, 120).trim() || 'projeto', elements: [] };
      return storage.prepareEntranceUpload(review, 'image/png', user);
    },
    prepareEntrance: (name, contentType, user) => storage.prepareEntranceUpload({ version: 1, image: String(name || 'projeto').slice(0, 120), elements: [] }, contentType, user),
    imageType, author,
  };
}
