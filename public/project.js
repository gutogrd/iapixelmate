export const maxElements = 100;
export const drawingLabels = {
  mark: 'Marcação',
  pencil: 'Traço',
  text: 'Texto',
  circle: 'Círculo',
  rectangle: 'Quadrado',
  arrow: 'Seta',
};

function percentage(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function parseAnnotation(annotation) {
  if (annotation === undefined) return;
  const { type, points, text } = annotation ?? {};
  if (!Object.hasOwn(drawingLabels, type)) throw new Error('Ferramenta de marcação inválida.');
  if (type === 'pencil' || type === 'arrow') {
    if (!Array.isArray(points) || points.length < 2 || points.length > 128
      || (type === 'arrow' && points.length !== 2)
      || !points.every((point) => Array.isArray(point) && point.length === 2 && point.every(percentage))) {
      throw new Error('Os pontos da marcação são inválidos.');
    }
    return { type, points };
  }
  if (type === 'text') {
    if (typeof text !== 'string' || !text.trim() || text.length > 120) {
      throw new Error('Informe um texto de marcação de até 120 caracteres.');
    }
    return { type, text };
  }
  return { type };
}

export function parseProject(data) {
  if (data?.version !== 1 || !Array.isArray(data.elements) || data.elements.length > maxElements) {
    throw new Error('Use um JSON da versão 1 com até 100 elementos.');
  }
  if (data.image !== undefined && (typeof data.image !== 'string' || !data.image.trim() || data.image.length > 255)) {
    throw new Error('Informe um nome de arquivo de imagem válido.');
  }
  const generalInstruction = data.generalInstruction ?? '';
  if (typeof generalInstruction !== 'string' || generalInstruction.length > 3000) {
    throw new Error('A edição geral deve ter até 3.000 caracteres.');
  }
  const ids = new Set();
  const entries = data.elements.map((item, index) => {
    const { id, label, x, y, width, height, description = '', instruction = '', locked, annotation } = item ?? {};
    const validArea = [x, y, width, height].every(percentage)
      && width > 0 && height > 0 && x + width <= 100.000001 && y + height <= 100.000001;
    if (typeof id !== 'string' || !id.trim() || id.length > 100 || ids.has(id)
      || typeof label !== 'string' || !label.trim() || label.length > 120
      || typeof description !== 'string' || description.length > 500
      || typeof instruction !== 'string' || instruction.length > 2000
      || (locked !== undefined && typeof locked !== 'boolean') || !validArea) {
      throw new Error('O elemento ' + (index + 1) + ' tem campos ou coordenadas inválidos.');
    }
    ids.add(id);
    return {
      id, label, description, x, y, width, height, instruction,
      locked: locked ?? Boolean(instruction.trim()),
      annotation: parseAnnotation(annotation),
    };
  });
  return { version: 1, image: data.image, generalInstruction, elements: entries };
}

export function reviewSelection(project) {
  return {
    ...project,
    generalInstruction: project.generalInstruction.trim(),
    elements: project.elements.filter((element) => element.locked)
      .map((element) => ({ ...element, instruction: element.instruction.trim() })),
  };
}
