import { randomBytes } from 'node:crypto';

export const keyPattern = /^PM-[A-Za-z0-9_-]{22}$/;
export const projectPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{16}$/;
export const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

export function imageType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

export function token() {
  return randomBytes(8).toString('hex');
}

export function newKey() {
  return 'PM-' + randomBytes(16).toString('base64url');
}

export function newProjectId(name) {
  return slug(name) + '-' + token();
}

export function slug(name) {
  return name.replace(/\.[^.]+$/, '').normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-+|-+$/g, '') || 'projeto';
}

export function notFound(message) {
  const error = new Error(message);
  error.code = 'ENOENT';
  return error;
}

/** Identifica o autor de um registro: { id, email } (modo local não tem autor). */
export function author(user) {
  return user ? { id: user.id ?? null, email: user.email ?? null } : null;
}
