import { DocumentError, limits } from './engine/schema.js';
import { RenderError, makeThumbnail } from './engine/render.js';
import { fetchImageSafely } from './ssrf.js';
import { keyPattern, projectPattern } from './storage-common.js';
import { CORS } from './oauth.js';
import { StudioError } from './studio.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];

export const INSTRUCTIONS = `IA Pixelmate: ferramenta interna da GC para editar imagens por camadas. Você é o "diretor": lê o projeto, decide e manda COMANDOS pequenos em JSON; o Pixelmate aplica, gera a imagem e guarda cada resultado como uma nova versão. Você não gera imagem por IA aqui: monta com texto, formas, logo/fotos e ajustes.

Fluxo recomendado:
1. listar_projetos (ou criar_projeto, ou importar_imagem_url para trazer uma imagem de um link https público).
2. ver_projeto: mostra versões, a composição atual (documento), miniatura e links. Olhe a miniatura antes de editar.
3. formato_composicao: leia uma vez para saber os comandos e os limites.
4. aplicar_edicao com "comandos" (ex.: [{"op":"text","text":"Oferta","x":8,"y":70}]). Cada chamada cria uma versão nova. Confira a miniatura devolvida e ajuste se precisar.
5. desfazer ou restaurar_versao se não gostou.
6. Entregue ao usuário os LINKS (resultado) devolvidos: abrem/baixam a imagem em tamanho real. Não tente baixar arquivos grandes por aqui; as ferramentas trocam links e miniaturas pequenas.

Revisões marcadas no editor (setas e notas): pendencias lista o que está esperando; ler_revisao traz as marcações e a imagem original; devolver_resultado entrega a imagem revisada (por link de envio ou por url pública).

Regras: tudo fica registrado com o nome de quem autorizou esta conexão. Imagens de clientes são dados da GC: não as copie para fora. Se uma ferramenta devolver erro, leia a mensagem: ela diz o que corrigir.`;

export const COMPOSITION_SPEC = `Documento de composição (schema 1). Posições e tamanhos em % do canvas, origem no canto superior esquerdo.

{
  "schema": 1,
  "canvas": { "format": "1:1|4:5|9:16|16:9|free", "width": 1080, "background": "#ffffff" },   // formato fixo: informe só width OU height; "free": width e height (16 a ${limits.maxSide} px, até ${limits.maxPixels / 1e6} megapixels)
  "base": { "type": "solid", "color": "#112233" }  ou  { "type": "image", "source": SOURCE, "fit": "cover|contain|fill", "crop": {"x":0,"y":0,"width":100,"height":100} },
  "layers": [ ... até ${limits.maxLayers} camadas, de baixo para cima ... ],
  "adjust": { "brightness": 1, "contrast": 1, "saturation": 1 }   // 0.2 a 3 (saturation 0 a 3)
}

SOURCE (de onde vem a imagem): {"kind":"entrance"} (imagem de entrada do projeto) | {"kind":"version","key":"PM-…","which":"original|resultado"} | {"kind":"asset","id":"<uuid do anexo>"}.

Camadas (todas aceitam id, visible, opacity 0-1):
- text: {type:"text", text, x, y, width (largura da caixa em %), fontSize (% da ALTURA do canvas, ex.: 5), color "#rrggbb[aa]", weight 100-900, align left|center|right, lineHeight 0.8-3, background:{color, padding (px), radius (px)}}. Fonte Inter; quebra de linha automática pela largura. Sem emoji.
- shape: {type:"shape", shape:"rect|circle", x, y, width, height, fill, stroke, strokeWidth, radius} ou {shape:"line|arrow", x1, y1, x2, y2, stroke, strokeWidth}.
- image (logo/foto): {type:"image", source, x, y, width, height, fit:"contain|cover|fill", crop}.

COMANDOS de aplicar_edicao (lista de objetos com "op"; até ${limits.maxCommands} por chamada):
- canvas {format, width|height, background} | base {type, ...} | crop {x,y,width,height} (ou {clear:true}) — recorte da imagem base, em %.
- text|shape|image {...campos da camada, id opcional} — adiciona no topo.
- update {id, set:{campos}} | remove {id} | move {id, to:"top"|"bottom"|posição} | clear_layers {}
- adjust {brightness, contrast, saturation}

Exemplo: formato 4:5, foto de entrada com faixa escura e título:
[{"op":"canvas","format":"4:5","width":1080},{"op":"shape","shape":"rect","x":0,"y":70,"width":100,"height":30,"fill":"#000000b3"},{"op":"text","text":"Sorria com confiança","x":6,"y":74,"width":88,"fontSize":5.5,"weight":700,"color":"#ffffff"}]

Alternativa: "documento" com o documento inteiro (substitui o atual). Dica: logo/foto adicional entra com anexar_imagem (link de envio) ou importar_imagem_url com como:"anexo".`;

const idProp = { type: 'string', description: 'Id do projeto (de listar_projetos).' };
const keyProp = { type: 'string', description: 'Chave da versão, formato PM-…' };
const imageType = { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Tipo da imagem que será enviada.' };

const TOOLS = [
  {
    name: 'listar_projetos', description: 'Lista os projetos de imagem da equipe (mais recentes primeiro).', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { busca: { type: 'string', description: 'Parte do nome ou id.' }, limite: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false },
  },
  {
    name: 'ver_projeto', description: 'Estado de um projeto: versões, composição atual (documento), anexos, miniatura leve da versão ativa e links de visualização/download em tamanho real.',
    annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { projeto_id: idProp }, required: ['projeto_id'], additionalProperties: false },
  },
  {
    name: 'criar_projeto', description: 'Cria um projeto vazio e devolve um link de envio (PUT direto no armazenamento) e a página para a pessoa enviar a imagem pelo navegador. Para trazer uma imagem de um link público, prefira importar_imagem_url.',
    inputSchema: { type: 'object', properties: { nome: { type: 'string', maxLength: 120 }, tipo_imagem: imageType }, required: ['nome'], additionalProperties: false },
  },
  {
    name: 'importar_imagem_url', description: 'Baixa uma imagem de um link https público (PNG, JPEG ou WebP, até 25 MB) para um projeto. Sem projeto_id cria um projeto novo. Links privados, de rede interna ou que redirecionem para eles são recusados.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, projeto_id: idProp, nome: { type: 'string', maxLength: 100 }, como: { type: 'string', enum: ['entrada', 'anexo'], description: 'entrada = imagem principal do projeto (padrão); anexo = logo/foto extra para usar como camada.' } }, required: ['url'], additionalProperties: false },
  },
  {
    name: 'anexar_imagem', description: 'Prepara o envio de uma imagem extra (logo, foto) para um projeto: devolve um link de envio por PUT. Depois use o id do anexo em {"kind":"asset","id":"..."}; ver_projeto confirma o envio sozinho.',
    inputSchema: { type: 'object', properties: { projeto_id: idProp, nome: { type: 'string', maxLength: 100 }, tipo_imagem: imageType }, required: ['projeto_id', 'nome'], additionalProperties: false },
  },
  {
    name: 'formato_composicao', description: 'Explica o documento de composição e os comandos aceitos por aplicar_edicao (leia antes de editar).', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'aplicar_edicao', description: 'Aplica comandos JSON (ou um documento inteiro) à composição do projeto, renderiza e guarda como NOVA versão. Devolve a versão, uma miniatura e links para a imagem em tamanho real.',
    inputSchema: {
      type: 'object', properties: {
        projeto_id: idProp, comandos: { type: 'array', items: { type: 'object' }, maxItems: limits.maxCommands, description: 'Lista de comandos (veja formato_composicao).' },
        documento: { type: 'object', description: 'Alternativa: documento de composição completo (substitui o atual).' },
        nota: { type: 'string', maxLength: 200, description: 'Resumo curto do que foi feito (aparece no histórico).' },
        formato_saida: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
      }, required: ['projeto_id'], additionalProperties: false,
    },
  },
  {
    name: 'desfazer', description: 'Volta para a edição por camadas anterior (cria uma nova versão com a composição anterior).',
    inputSchema: { type: 'object', properties: { projeto_id: idProp }, required: ['projeto_id'], additionalProperties: false },
  },
  {
    name: 'restaurar_versao', description: 'Restaura uma versão antiga: versões por camadas são renderizadas de novo como versão nova; as demais voltam a ser a ativa.',
    inputSchema: { type: 'object', properties: { projeto_id: idProp, chave: keyProp }, required: ['projeto_id', 'chave'], additionalProperties: false },
  },
  {
    name: 'pendencias', description: 'Lista as revisões marcadas no editor que ainda esperam uma imagem revisada.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ler_revisao', description: 'Lê uma revisão marcada no editor: instrução geral, marcações (posições em % da imagem) e a imagem original (miniatura + link).', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { chave: keyProp }, required: ['chave'], additionalProperties: false },
  },
  {
    name: 'devolver_resultado', description: 'Entrega a imagem revisada de uma revisão. Informe "url" (link https público da imagem), OU peça o link de envio (sem parâmetros extras) e depois chame com confirmar:true.',
    inputSchema: { type: 'object', properties: { chave: keyProp, url: { type: 'string' }, tipo_imagem: imageType, confirmar: { type: 'boolean', description: 'true depois de enviar a imagem pelo link de envio.' } }, required: ['chave'], additionalProperties: false },
  },
  {
    name: 'obter_links', description: 'Links assinados e temporários (tamanho real) de uma versão ou da imagem de entrada do projeto.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { projeto_id: idProp, chave: { type: 'string', description: 'PM-… (omita para a imagem de entrada).' }, qual: { type: 'string', enum: ['original', 'resultado', 'ambos'] } }, required: ['projeto_id'], additionalProperties: false },
  },
];

const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
const types = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };

const text = (value) => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) });
const thumbContent = (bytes) => (bytes ? [{ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: 'image/webp' }] : []);
const toolError = (message) => ({ isError: true, content: [text(message)] });

class InputError extends Error {}
function need(args, field, label = field) {
  const value = args?.[field];
  if (typeof value !== 'string' || !value.trim()) throw new InputError(`Informe ${label}.`);
  return value.trim();
}

/** Servidor MCP (JSON-RPC sobre HTTP, sem sessão). Cada chamada de ferramenta é registrada com quem usou. */
export function createMcp({ storage, studio, config, oauth, limiter, fetchImage = fetchImageSafely }) {
  const base = (request) => oauth.baseUrl(request);

  const summarize = (project) => ({
    id: project.id, nome: project.name, criado_em: project.createdAt, por: project.createdBy?.email ?? null,
    versoes: project.versions.length, ultima_versao: project.versions.at(-1)?.date ?? null, tem_entrada: Boolean(project.entrance),
  });

  const versionView = (version) => ({
    chave: version.key, tipo: version.kind === 'render' ? 'camadas' : 'revisao', data: version.date, nota: version.note ?? null,
    tem_resultado: version.applied, largura: version.width ?? null, altura: version.height ?? null, por: version.createdBy?.email ?? null,
    ...(version.compositionRev ? { composicao_rev: version.compositionRev } : {}),
  });

  const handlers = {
    async listar_projetos(args) {
      const projects = await studio.listProjects({ search: args.busca, limit: args.limite ?? 20 });
      return { content: [text({ projetos: projects.map(summarize) })] };
    },

    async ver_projeto(args, ctx) {
      const projectId = need(args, 'projeto_id');
      const { project, versions, assets, composition } = await studio.state(projectId);
      const current = composition ? { document: composition.document, rev: composition.rev } : await studio.currentDocument(projectId, versions, project);
      const thumb = await studio.currentThumbnail({ project, versions });
      const latest = [...versions].reverse().find((version) => version.resultPath);
      const links = {};
      if (project.entrancePath) links.entrada = (await studio.linksFor(projectId, null)).entrada;
      if (latest) Object.assign(links, { ultima_versao: { chave: latest.key, ...(await studio.linksFor(projectId, latest.key, 'resultado')) } });
      ctx.projectId = projectId;
      return {
        content: [text({
          projeto: { id: project.id, nome: project.name, criado_em: project.createdAt, versao_ativa: project.active?.key ?? null, tem_entrada: Boolean(project.entrancePath) },
          versoes: versions.map(versionView),
          anexos: assets.map((asset) => ({ id: asset.id, nome: asset.name, estado: asset.status, tamanho: asset.size })),
          composicao_atual: { rev: current.rev, documento: current.document },
          links, abrir_no_navegador: `${base(ctx.request)}/?projeto=${projectId}`,
        }), ...thumbContent(thumb)],
      };
    },

    async criar_projeto(args, ctx) {
      const name = need(args, 'nome');
      const type = types[args.tipo_imagem ?? 'png'];
      if (!type) throw new InputError('tipo_imagem deve ser png, jpeg ou webp.');
      const created = await studio.prepareEntrance(name, type, ctx.user);
      ctx.projectId = created.projectId;
      return {
        content: [text({
          projeto_id: created.projectId, enviar_imagem_por_link: created.upload,
          como_enviar: 'Faça PUT dos bytes da imagem em upload.url com o cabeçalho Content-Type igual ao tipo escolhido. Não precisa confirmar: ver_projeto confirma sozinho.',
          pagina_para_a_pessoa_enviar: `${base(ctx.request)}/enviar/${created.projectId}`, abrir_no_navegador: `${base(ctx.request)}/?projeto=${created.projectId}`,
        })],
      };
    },

    async importar_imagem_url(args, ctx) {
      const url = need(args, 'url');
      if (args.como && !['entrada', 'anexo'].includes(args.como)) throw new InputError('como deve ser entrada ou anexo.');
      const done = await studio.importFromUrl({ projectId: args.projeto_id, url, name: args.nome, as: args.como === 'anexo' ? 'anexo' : 'imagem', user: ctx.user });
      ctx.projectId = done.projectId;
      const { project, versions } = await studio.state(done.projectId);
      const thumb = await studio.currentThumbnail({ project, versions });
      return {
        content: [text({
          projeto_id: done.projectId, papel: done.role, ...(done.assetId ? { anexo_id: done.assetId } : {}), tamanho_bytes: done.bytes, tipo: done.contentType,
          proximo_passo: done.role === 'entrada' ? 'Use ver_projeto e depois aplicar_edicao.' : `Use {"kind":"asset","id":"${done.assetId}"} como source de uma camada image.`,
        }), ...thumbContent(done.role === 'entrada' ? thumb : null)],
      };
    },

    async anexar_imagem(args, ctx) {
      const projectId = need(args, 'projeto_id');
      const type = types[args.tipo_imagem ?? 'png'];
      if (!type) throw new InputError('tipo_imagem deve ser png, jpeg ou webp.');
      const prepared = await storage.prepareAssetUpload(projectId, need(args, 'nome'), type, ctx.user);
      ctx.projectId = projectId;
      return {
        content: [text({
          anexo_id: prepared.assetId, enviar_imagem_por_link: prepared.upload,
          como_enviar: 'Faça PUT dos bytes em upload.url com Content-Type igual ao tipo. Depois chame ver_projeto (confirma sozinho).',
          usar_como: { kind: 'asset', id: prepared.assetId },
        })],
      };
    },

    async formato_composicao() {
      return { content: [text(COMPOSITION_SPEC)] };
    },

    async aplicar_edicao(args, ctx) {
      const projectId = need(args, 'projeto_id');
      if (!args.comandos && !args.documento) throw new InputError('Envie "comandos" (lista) ou "documento".');
      if (args.comandos && args.documento) throw new InputError('Use só um: "comandos" ou "documento".');
      const done = await studio.applyEdit({
        projectId, commands: args.comandos, document: args.documento, note: args.nota ? String(args.nota).slice(0, 200) : undefined,
        format: args.formato_saida ?? 'png', user: ctx.user,
      });
      ctx.projectId = projectId;
      const links = await studio.linksFor(projectId, done.key, 'resultado');
      return {
        content: [text({
          versao: { chave: done.key, composicao_rev: done.rev, largura: done.width, altura: done.height, tamanho_bytes: done.bytes, tipo: done.mime, renderizado_em_ms: done.ms },
          links, abrir_no_navegador: `${base(ctx.request)}/?projeto=${projectId}`, camadas: done.document.layers.map((layer) => ({ id: layer.id, tipo: layer.type })),
        }), ...thumbContent(done.thumb)],
      };
    },

    async desfazer(args, ctx) {
      const projectId = need(args, 'projeto_id');
      const done = await studio.undo({ projectId, user: ctx.user });
      ctx.projectId = projectId;
      return handlers._restored(done, projectId, ctx);
    },

    async restaurar_versao(args, ctx) {
      const projectId = need(args, 'projeto_id');
      const done = await studio.restoreVersion({ projectId, key: need(args, 'chave'), user: ctx.user });
      ctx.projectId = projectId;
      return handlers._restored(done, projectId, ctx);
    },

    async _restored(done, projectId, ctx) {
      if (done.mode === 'ativada') {
        const { project, versions } = await studio.state(projectId);
        return { content: [text({ restaurada: done.key, tipo: done.source, links: await studio.linksFor(projectId, done.key, done.source) }), ...thumbContent(await studio.currentThumbnail({ project, versions }))] };
      }
      return {
        content: [text({
          nova_versao: { chave: done.key, largura: done.width, altura: done.height },
          links: await studio.linksFor(projectId, done.key, 'resultado'), abrir_no_navegador: `${base(ctx.request)}/?projeto=${projectId}`,
        }), ...thumbContent(done.thumb)],
      };
    },

    async pendencias() {
      const projects = await storage.listProjects();
      const pending = [];
      for (const project of projects) {
        for (const version of project.versions) {
          if (version.applied) continue;
          const review = version.review ?? {};
          if (!review.generalInstruction && !(review.elements ?? []).length) continue;
          pending.push({
            projeto_id: project.id, projeto: project.name, chave: version.key, data: version.date, por: version.createdBy?.email ?? null,
            instrucao_geral: String(review.generalInstruction ?? '').slice(0, 300), marcacoes: (review.elements ?? []).length,
          });
        }
      }
      return { content: [text({ pendencias: pending.slice(0, 50), total: pending.length })] };
    },

    async ler_revisao(args, ctx) {
      const key = need(args, 'chave');
      if (!keyPattern.test(key)) throw new InputError('Chave inválida (formato PM-…).');
      const version = await storage.findVersion(key);
      const review = JSON.parse(await storage.readReview(version));
      const links = await studio.linksFor(version.id, key, 'original');
      let thumb = null;
      if (version.original) {
        try {
          const { stream } = await storage.openObject(version.original);
          thumb = await makeThumbnail(stream);
        } catch { /* sem miniatura */ }
      }
      ctx.projectId = version.id;
      return { content: [text({ projeto_id: version.id, chave: key, ja_tem_resultado: await storage.hasResult(version), revisao: review, links }), ...thumbContent(thumb)] };
    },

    async devolver_resultado(args, ctx) {
      const key = need(args, 'chave');
      if (!keyPattern.test(key)) throw new InputError('Chave inválida (formato PM-…).');
      const version = await storage.findVersion(key);
      ctx.projectId = version.id;
      const by = { id: ctx.user.id, email: `${ctx.user.email} (via IA: ${ctx.client})` };
      if (args.url) {
        const fetched = await fetchImage(String(args.url), { maxBytes: config.importMaxBytes }).catch((error) => { throw new StudioError(error.message, 'FETCH'); });
        if (!(await storage.saveResult(version, fetched.bytes, by))) throw new InputError('Esta revisão já tem um resultado. Peça outra chave.');
        return { content: [text({ devolvido: true, chave: key, links: await studio.linksFor(version.id, key, 'resultado') })] };
      }
      const type = types[args.tipo_imagem ?? 'png'];
      if (!type) throw new InputError('tipo_imagem deve ser png, jpeg ou webp.');
      if (args.confirmar) {
        await storage.confirmResultUpload(version, type, by);
        return { content: [text({ devolvido: true, chave: key, links: await studio.linksFor(version.id, key, 'resultado') })] };
      }
      return {
        content: [text({
          enviar_imagem_por_link: await storage.prepareResultUpload(version, type),
          proximo_passo: 'Faça PUT dos bytes da imagem revisada em upload.url (Content-Type igual ao tipo) e chame devolver_resultado de novo com confirmar:true.',
        })],
      };
    },

    async obter_links(args) {
      const projectId = need(args, 'projeto_id');
      const key = args.chave ? String(args.chave) : null;
      if (key && !keyPattern.test(key)) throw new InputError('Chave inválida (formato PM-…).');
      const which = args.qual === 'ambos' ? undefined : args.qual;
      await studio.sync(projectId);
      return { content: [text({ links: await studio.linksFor(projectId, key, which), validade: 'links temporários (cerca de 1 hora)' })] };
    },
  };

  async function callTool(name, args, ctx) {
    const started = Date.now();
    let ok = true;
    let detail = null;
    try {
      if (!byName.has(name)) return toolError(`Ferramenta desconhecida: ${name}`);
      if (typeof args !== 'object' || args === null || Array.isArray(args)) return toolError('Os argumentos precisam ser um objeto.');
      return await handlers[name](args, ctx);
    } catch (error) {
      ok = false;
      if (error instanceof InputError) { detail = error.message; return toolError(error.message); }
      if (error instanceof DocumentError || error instanceof StudioError || error instanceof RenderError) { detail = `${error.code}: ${error.message}`; return toolError(error.message); }
      if (error?.code === 'ENOENT') { detail = 'não encontrado'; return toolError(error.message || 'Não encontrado.'); }
      if (['BADIMAGE', 'TOOBIG', 'EXISTS'].includes(error?.code)) { detail = error.code; return toolError(error.message); }
      detail = 'erro interno';
      console.error('Pixelmate MCP:', name, error.code || error.name, error.message);
      return toolError('Erro interno ao executar a ferramenta. Tente de novo; se repetir, avise a equipe.');
    } finally {
      const ms = Date.now() - started;
      console.log(JSON.stringify({ t: new Date().toISOString(), event: 'mcp_tool', user: ctx.user.email, client: ctx.client, tool: name, projeto: ctx.projectId ?? null, ok, ms }));
      void storage.logMcp({ user: ctx.user, client: ctx.client, tool: name, projectId: ctx.projectId, ok, ms, detail }).catch(() => {});
    }
  }

  async function handleMessage(message, ctx) {
    if (typeof message !== 'object' || message === null || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Requisição JSON-RPC inválida.' } };
    }
    const { id, method, params } = message;
    if (id === undefined) return null; // notificação
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, text_) => ({ jsonrpc: '2.0', id, error: { code, message: text_ } });
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        return ok({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ia-pixelmate', title: 'IA Pixelmate (GC)', version: '2.0.0' }, instructions: INSTRUCTIONS,
        });
      }
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: TOOLS });
      case 'tools/call': {
        if (typeof params?.name !== 'string') return fail(-32602, 'Informe o nome da ferramenta.');
        return ok(await callTool(params.name, params.arguments ?? {}, ctx));
      }
      default: return fail(-32601, `Método não suportado: ${method}`);
    }
  }

  async function readJson(request, limit = 512 * 1024) {
    let length = 0;
    const chunks = [];
    for await (const chunk of request) {
      length += chunk.length;
      if (length > limit) return undefined;
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')); } catch { return null; }
  }

  function json(response, status, data, headers = {}) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS, ...headers });
    response.end(data === undefined ? '' : JSON.stringify(data));
  }

  /** Rota POST /mcp. */
  async function handle(request, response, ip) {
    if (request.method !== 'POST') return json(response, 405, { error: 'Use POST (JSON-RPC).' }, { Allow: 'POST, OPTIONS' });
    const wait = limiter.check(ip);
    if (wait) return json(response, 429, { error: 'Muitas chamadas. Aguarde um instante.' }, { 'Retry-After': String(wait) });
    const identity = await oauth.authenticate(request);
    if (!identity) {
      limiter.fail(ip);
      return json(response, 401, { error: 'Conecte este aplicativo ao IA Pixelmate (login da GC).' },
        { 'WWW-Authenticate': `Bearer resource_metadata="${base(request)}/.well-known/oauth-protected-resource"` });
    }
    const body = await readJson(request);
    if (body === undefined) return json(response, 413, { error: 'Pedido grande demais.' });
    if (body === null) return json(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido.' } });
    const ctx = { user: identity.user, client: identity.client, request, projectId: null };
    const batch = Array.isArray(body);
    if (batch && (body.length === 0 || body.length > 20)) return json(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Lote vazio ou grande demais.' } });
    const replies = [];
    for (const item of batch ? body : [body]) {
      const reply = await handleMessage(item, { ...ctx, projectId: null });
      if (reply) replies.push(reply);
    }
    if (!replies.length) { response.writeHead(202, { ...CORS, 'Cache-Control': 'no-store' }); return response.end(); }
    return json(response, 200, batch ? replies : replies[0]);
  }

  return { handle, handleMessage, tools: TOOLS };
}
