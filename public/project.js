export function parseProject(data) {
  if (data?.version !== 1 || !Array.isArray(data.elements) || data.elements.length < 1 || data.elements.length > 100) {
    throw new Error('Use um JSON da versão 1 com 1 a 100 elementos.');
  }
  if (data.image !== undefined && (typeof data.image !== 'string' || !data.image.trim() || data.image.length > 255)) {
    throw new Error('Informe um nome de arquivo de imagem válido.');
  }
  const ids = new Set();
  const entries = data.elements.map((item, index) => {
    const { id, label, x, y, width, height, description = '', instruction: note = '' } = item ?? {};
    const coordinates = [x, y, width, height];
    const validArea = coordinates.every((value) => Number.isFinite(value) && value >= 0 && value <= 100)
      && width > 0 && height > 0 && x + width <= 100 && y + height <= 100;
    if (typeof id !== 'string' || !id.trim() || id.length > 100 || ids.has(id)
      || typeof label !== 'string' || !label.trim() || label.length > 120
      || typeof description !== 'string' || description.length > 500
      || typeof note !== 'string' || note.length > 2000 || !validArea) {
      throw new Error('O elemento ' + (index + 1) + ' tem campos ou coordenadas inválidos.');
    }
    ids.add(id);
    return { id, label, description, x, y, width, height, instruction: note };
  });
  return { version: 1, image: data.image, elements: entries };
}
