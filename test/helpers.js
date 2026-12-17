// Imagens mínimas válidas e utilitários compartilhados pelos testes.
export const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
export const png2 = Buffer.concat([png, Buffer.from('outra')]);
export const jpg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(32, 1)]);

export const testUser = { id: 'teste-user-1', email: 'teste@gc.test', name: '[TESTE] Pessoa' };
export const otherUser = { id: 'teste-user-2', email: 'outra@gc.test', name: '[TESTE] Outra' };

export function review(image = '[TESTE] arte.png', extra = {}) {
  return { version: 1, image, elements: [], generalInstruction: 'trocar o fundo', ...extra };
}
