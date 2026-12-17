// Documento de composição em camadas: validação ESTRITA (chaves desconhecidas são recusadas) e comandos pequenos.
// Posições e tamanhos em % do canvas (como as marcações do editor), origem no canto superior esquerdo.

export const limits = {
  maxLayers: 50,
  maxSide: 8000,
  minSide: 16,
  maxPixels: 16_000_000,
  maxText: 2000,
  maxDocBytes: 200 * 1024,
  maxCommands: 100,
};

export class DocumentError extends Error {
  constructor(problems) {
    const list = Array.isArray(problems) ? problems : [problems];
    super('Documento de composição inválido: ' + list.slice(0, 8).join('; '));
    this.code = 'DOCUMENT';
    this.problems = list;
  }
}

const ratios = { '1:1': [1, 1], '4:5': [4, 5], '9:16': [9, 16], '16:9': [16, 9] };
export const formats = [...Object.keys(ratios), 'free'];
const color = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const idPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const keyPattern = /^PM-[A-Za-z0-9_-]{22}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class Checker {
  constructor() { this.problems = []; }
  fail(path, message) { this.problems.push(path + ': ' + message); }
  object(value, path, allowed) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) { this.fail(path, 'precisa ser um objeto'); return false; }
    for (const key of Object.keys(value)) if (!allowed.includes(key)) this.fail(path + '.' + key, 'campo desconhecido');
    return true;
  }
  number(value, path, min, max, fallback) {
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) { this.fail(path, `número entre ${min} e ${max}`); return fallback; }
    return value;
  }
  integer(value, path, min, max, fallback) {
    const number = this.number(value, path, min, max, fallback);
    if (typeof number === 'number' && !Number.isInteger(number)) { this.fail(path, 'precisa ser inteiro'); return fallback; }
    return number;
  }
  enum(value, path, options, fallback) {
    if (value === undefined && fallback !== undefined) return fallback;
    if (!options.includes(value)) { this.fail(path, 'use um de: ' + options.join(', ')); return fallback; }
    return value;
  }
  color(value, path, fallback) {
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value !== 'string' || !color.test(value)) { this.fail(path, 'cor no formato #rrggbb ou #rrggbbaa'); return fallback; }
    return value.toLowerCase();
  }
  boolean(value, path, fallback) {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') { this.fail(path, 'verdadeiro ou falso'); return fallback; }
    return value;
  }
}

function source(c, value, path) {
  if (!c.object(value, path, ['kind', 'key', 'which', 'id'])) return { kind: 'entrance' };
  const kind = c.enum(value.kind, path + '.kind', ['entrance', 'version', 'asset']);
  if (kind === 'version') {
    if (typeof value.key !== 'string' || !keyPattern.test(value.key)) c.fail(path + '.key', 'chave PM-… da versão');
    return { kind, key: value.key, which: c.enum(value.which, path + '.which', ['original', 'resultado'], 'resultado') };
  }
  if (kind === 'asset') {
    if (typeof value.id !== 'string' || !uuid.test(value.id)) c.fail(path + '.id', 'id do arquivo anexado');
    return { kind, id: value.id };
  }
  return { kind: 'entrance' };
}

function crop(c, value, path) {
  if (value === undefined || value === null) return undefined;
  if (!c.object(value, path, ['x', 'y', 'width', 'height'])) return undefined;
  const result = {
    x: c.number(value.x, path + '.x', 0, 100), y: c.number(value.y, path + '.y', 0, 100),
    width: c.number(value.width, path + '.width', 0.1, 100), height: c.number(value.height, path + '.height', 0.1, 100),
  };
  if (result.x + result.width > 100.0001 || result.y + result.height > 100.0001) c.fail(path, 'o recorte sai da imagem');
  return result;
}

export function canvasSize(canvas) {
  if (canvas.format === 'free') return { width: canvas.width, height: canvas.height };
  const [rw, rh] = ratios[canvas.format];
  const width = canvas.width ?? (canvas.height ? Math.round((canvas.height * rw) / rh) : 1080);
  return { width, height: Math.round((width * rh) / rw) };
}

const layerKeys = {
  text: ['id', 'type', 'visible', 'opacity', 'x', 'y', 'width', 'text', 'fontSize', 'color', 'weight', 'align', 'lineHeight', 'background'],
  shape: ['id', 'type', 'visible', 'opacity', 'shape', 'x', 'y', 'width', 'height', 'x1', 'y1', 'x2', 'y2', 'fill', 'stroke', 'strokeWidth', 'radius'],
  image: ['id', 'type', 'visible', 'opacity', 'x', 'y', 'width', 'height', 'source', 'fit', 'crop'],
};

function layer(c, value, path) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { c.fail(path, 'camada precisa ser um objeto'); return; }
  const type = c.enum(value.type, path + '.type', ['text', 'shape', 'image']);
  if (!type || !c.object(value, path, layerKeys[type])) return;
  if (typeof value.id !== 'string' || !idPattern.test(value.id)) c.fail(path + '.id', 'id de 1 a 32 caracteres (a-z, 0-9, _ e -)');
  const base = {
    id: value.id, type, visible: c.boolean(value.visible, path + '.visible', true), opacity: c.number(value.opacity, path + '.opacity', 0, 1, 1),
  };
  if (type === 'text') {
    if (typeof value.text !== 'string' || !value.text.length || value.text.length > limits.maxText) c.fail(path + '.text', `texto de 1 a ${limits.maxText} caracteres`);
    let background;
    if (value.background !== undefined && value.background !== null) {
      if (c.object(value.background, path + '.background', ['color', 'padding', 'radius'])) {
        background = {
          color: c.color(value.background.color, path + '.background.color', '#000000b3'),
          padding: c.number(value.background.padding, path + '.background.padding', 0, 200, 40),
          radius: c.number(value.background.radius, path + '.background.radius', 0, 200, 30),
        };
      }
    }
    return {
      ...base, text: value.text, x: c.number(value.x, path + '.x', -100, 200, 5), y: c.number(value.y, path + '.y', -100, 200, 5),
      width: c.number(value.width, path + '.width', 1, 200, 90), fontSize: c.number(value.fontSize, path + '.fontSize', 0.5, 50, 5),
      color: c.color(value.color, path + '.color', '#ffffff'), weight: c.integer(value.weight, path + '.weight', 100, 900, 600),
      align: c.enum(value.align, path + '.align', ['left', 'center', 'right'], 'left'), lineHeight: c.number(value.lineHeight, path + '.lineHeight', 0.8, 3, 1.2),
      ...(background ? { background } : {}),
    };
  }
  if (type === 'shape') {
    const shape = c.enum(value.shape, path + '.shape', ['rect', 'circle', 'line', 'arrow']);
    const common = {
      ...base, shape, stroke: value.stroke === undefined || value.stroke === null ? undefined : c.color(value.stroke, path + '.stroke'),
      strokeWidth: c.number(value.strokeWidth, path + '.strokeWidth', 0, 20, 0.5),
    };
    if (shape === 'line' || shape === 'arrow') {
      return {
        ...common, x1: c.number(value.x1, path + '.x1', -100, 200), y1: c.number(value.y1, path + '.y1', -100, 200),
        x2: c.number(value.x2, path + '.x2', -100, 200), y2: c.number(value.y2, path + '.y2', -100, 200),
        stroke: common.stroke ?? c.color(value.fill, path + '.stroke', '#ffffff'),
      };
    }
    return {
      ...common, x: c.number(value.x, path + '.x', -100, 200), y: c.number(value.y, path + '.y', -100, 200),
      width: c.number(value.width, path + '.width', 0.1, 200), height: c.number(value.height, path + '.height', 0.1, 200),
      fill: value.fill === undefined || value.fill === null ? undefined : c.color(value.fill, path + '.fill'),
      radius: c.number(value.radius, path + '.radius', 0, 50, 0),
    };
  }
  return {
    ...base, x: c.number(value.x, path + '.x', -100, 200, 5), y: c.number(value.y, path + '.y', -100, 200, 5),
    width: c.number(value.width, path + '.width', 0.1, 200, 20), height: c.number(value.height, path + '.height', 0.1, 200, 20),
    source: source(c, value.source, path + '.source'), fit: c.enum(value.fit, path + '.fit', ['contain', 'cover', 'fill'], 'contain'),
    ...(value.crop ? { crop: crop(c, value.crop, path + '.crop') } : {}),
  };
}

/** Valida e normaliza (aplica padrões). Lança DocumentError com todos os problemas encontrados. */
export function validateDocument(doc) {
  const c = new Checker();
  if (JSON.stringify(doc ?? null).length > limits.maxDocBytes) throw new DocumentError('documento maior que ' + limits.maxDocBytes / 1024 + ' KB');
  if (!c.object(doc, 'documento', ['schema', 'canvas', 'base', 'layers', 'adjust'])) throw new DocumentError(c.problems);
  if (doc.schema !== 1) c.fail('schema', 'use schema: 1');

  const cv = doc.canvas ?? {};
  c.object(cv, 'canvas', ['format', 'width', 'height', 'background']);
  const format = c.enum(cv.format, 'canvas.format', formats, '1:1');
  const canvas = { format, background: c.color(cv.background, 'canvas.background', '#ffffff') };
  if (format === 'free') {
    canvas.width = c.integer(cv.width, 'canvas.width', limits.minSide, limits.maxSide);
    canvas.height = c.integer(cv.height, 'canvas.height', limits.minSide, limits.maxSide);
  } else {
    if (cv.width !== undefined) canvas.width = c.integer(cv.width, 'canvas.width', limits.minSide, limits.maxSide);
    if (cv.height !== undefined && cv.width === undefined) canvas.height = c.integer(cv.height, 'canvas.height', limits.minSide, limits.maxSide);
    else if (cv.height !== undefined && cv.width !== undefined) {
      // Largura e altura juntas só valem se respeitam a proporção (é como o documento já validado é guardado).
      const [rw, rh] = ratios[format];
      if (Math.abs(Math.round((cv.width * rh) / rw) - cv.height) > 1) c.fail('canvas.height', 'em formato fixo informe só a largura (ou só a altura)');
    }
  }
  const size = canvasSize(canvas);
  if (size.width && size.height) {
    if (size.width > limits.maxSide || size.height > limits.maxSide || size.width < limits.minSide || size.height < limits.minSide) {
      c.fail('canvas', `lados entre ${limits.minSide} e ${limits.maxSide} px (resultado: ${size.width}x${size.height})`);
    } else if (size.width * size.height > limits.maxPixels) {
      c.fail('canvas', `no máximo ${limits.maxPixels / 1e6} megapixels (resultado: ${size.width}x${size.height})`);
    }
  }
  Object.assign(canvas, size);

  const b = doc.base ?? { type: 'solid', color: canvas.background };
  let base;
  if (b.type === 'solid') {
    c.object(b, 'base', ['type', 'color']);
    base = { type: 'solid', color: c.color(b.color, 'base.color', '#ffffff') };
  } else if (b.type === 'image') {
    c.object(b, 'base', ['type', 'source', 'fit', 'crop']);
    base = {
      type: 'image', source: source(c, b.source ?? { kind: 'entrance' }, 'base.source'),
      fit: c.enum(b.fit, 'base.fit', ['cover', 'contain', 'fill'], 'cover'), ...(b.crop ? { crop: crop(c, b.crop, 'base.crop') } : {}),
    };
  } else {
    c.fail('base.type', 'use image ou solid');
  }

  const layers = [];
  if (doc.layers !== undefined && !Array.isArray(doc.layers)) c.fail('layers', 'precisa ser uma lista');
  else if ((doc.layers ?? []).length > limits.maxLayers) c.fail('layers', `no máximo ${limits.maxLayers} camadas`);
  else {
    const seen = new Set();
    (doc.layers ?? []).forEach((item, index) => {
      const normalized = layer(c, item, `layers[${index}]`);
      if (!normalized) return;
      if (seen.has(normalized.id)) c.fail(`layers[${index}].id`, 'id repetido');
      seen.add(normalized.id);
      layers.push(normalized);
    });
  }

  const a = doc.adjust ?? {};
  c.object(a, 'adjust', ['brightness', 'contrast', 'saturation']);
  const adjust = {
    brightness: c.number(a.brightness, 'adjust.brightness', 0.2, 3, 1), contrast: c.number(a.contrast, 'adjust.contrast', 0.2, 3, 1),
    saturation: c.number(a.saturation, 'adjust.saturation', 0, 3, 1),
  };
  if (c.problems.length) throw new DocumentError(c.problems);
  return { schema: 1, canvas, base, layers, adjust };
}

export function emptyDocument({ width, height, source: base } = {}) {
  const free = Boolean(width && height);
  return validateDocument({
    schema: 1,
    canvas: free ? { format: 'free', width, height } : { format: '1:1', width: 1080 },
    base: base ? { type: 'image', source: base, fit: 'cover' } : { type: 'solid', color: '#ffffff' },
    layers: [],
  });
}

const clone = (value) => JSON.parse(JSON.stringify(value));

/** Aplica comandos pequenos (JSON) a um documento e devolve o novo documento já validado. */
export function applyCommands(doc, commands) {
  if (!Array.isArray(commands) || !commands.length) throw new DocumentError('envie uma lista de comandos');
  if (commands.length > limits.maxCommands) throw new DocumentError(`no máximo ${limits.maxCommands} comandos por chamada`);
  const next = clone(doc);
  next.layers ??= [];
  const used = new Set(next.layers.map((item) => item.id));
  const newId = (prefix) => {
    for (let n = 1; ; n++) if (!used.has(prefix + n)) { used.add(prefix + n); return prefix + n; }
  };
  const find = (id, index) => {
    const found = next.layers.find((item) => item.id === id);
    if (!found) throw new DocumentError(`comando ${index + 1}: camada "${id}" não existe`);
    return found;
  };
  commands.forEach((command, index) => {
    if (typeof command !== 'object' || command === null || Array.isArray(command)) throw new DocumentError(`comando ${index + 1}: precisa ser um objeto com "op"`);
    const { op, ...rest } = command;
    switch (op) {
      case 'canvas': {
        next.canvas = { ...next.canvas, ...rest };
        if (rest.format && rest.format !== 'free') {
          if (rest.width === undefined) delete next.canvas.width;
          if (rest.height === undefined) delete next.canvas.height;
          if (rest.width === undefined && rest.height === undefined) next.canvas.width = doc.canvas.width && doc.canvas.format !== 'free' ? doc.canvas.width : 1080;
        }
        break;
      }
      case 'base': next.base = rest; break;
      case 'crop':
        if (next.base?.type !== 'image') throw new DocumentError(`comando ${index + 1}: recorte só vale para base do tipo image`);
        next.base = { ...next.base };
        if (rest.clear) delete next.base.crop; else next.base.crop = rest;
        break;
      case 'text': case 'shape': case 'image': {
        const id = rest.id ?? newId(op === 'text' ? 't' : op === 'shape' ? 's' : 'i');
        if (next.layers.some((item) => item.id === id)) throw new DocumentError(`comando ${index + 1}: id "${id}" já existe (use update)`);
        used.add(id);
        next.layers.push({ ...rest, id, type: op });
        break;
      }
      case 'update': {
        const target = find(rest.id, index);
        if (typeof rest.set !== 'object' || rest.set === null || 'type' in rest.set || 'id' in rest.set) throw new DocumentError(`comando ${index + 1}: use set:{campos} sem type/id`);
        Object.assign(target, rest.set);
        for (const key of Object.keys(target)) if (target[key] === null && key !== 'fill' && key !== 'stroke') delete target[key];
        break;
      }
      case 'remove': find(rest.id, index); next.layers = next.layers.filter((item) => item.id !== rest.id); break;
      case 'move': {
        const target = find(rest.id, index);
        next.layers = next.layers.filter((item) => item !== target);
        const to = rest.to === 'top' ? next.layers.length : rest.to === 'bottom' ? 0 : rest.to;
        if (!Number.isInteger(to) || to < 0 || to > next.layers.length) throw new DocumentError(`comando ${index + 1}: to = top, bottom ou posição inteira`);
        next.layers.splice(to, 0, target);
        break;
      }
      case 'adjust': next.adjust = { ...next.adjust, ...rest }; break;
      case 'clear_layers': next.layers = []; break;
      default: throw new DocumentError(`comando ${index + 1}: op "${String(op)}" desconhecida (canvas, base, crop, text, shape, image, update, remove, move, adjust, clear_layers)`);
    }
  });
  return validateDocument(next);
}

/** Referências de imagem usadas pelo documento (base + camadas), sem repetir. */
export function imageSources(doc) {
  const list = [];
  if (doc.base.type === 'image') list.push(doc.base.source);
  for (const item of doc.layers) if (item.type === 'image') list.push(item.source);
  const seen = new Set();
  return list.filter((value) => {
    const key = JSON.stringify(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const sourceKey = (value) => JSON.stringify(value);
