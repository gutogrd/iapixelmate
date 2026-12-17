import { fileURLToPath } from 'node:url';
import { createDiskStorage } from './storage-disk.js';
import { createSupabaseStorage } from './storage-supabase.js';

export { imageType, keyPattern, projectPattern } from './storage-common.js';

/**
 * Escolhe o armazenamento por variável de ambiente:
 * - PIXELMATE_STORAGE=disk|supabase (padrão: supabase se PIXELMATE_SUPABASE_URL existir, senão disco).
 * - disco: PIXELMATE_DATA_DIR (ou REVIEW_DIR); supabase: PIXELMATE_SUPABASE_URL, PIXELMATE_SUPABASE_SERVICE_KEY, PIXELMATE_BUCKET.
 */
export function createStorage(env = process.env) {
  const mode = env.PIXELMATE_STORAGE || (env.PIXELMATE_SUPABASE_URL ? 'supabase' : 'disk');
  if (mode === 'supabase') {
    if (!env.PIXELMATE_SUPABASE_URL || !env.PIXELMATE_SUPABASE_SERVICE_KEY) {
      throw new Error('Configure PIXELMATE_SUPABASE_URL e PIXELMATE_SUPABASE_SERVICE_KEY para usar o Supabase.');
    }
    return createSupabaseStorage({
      url: env.PIXELMATE_SUPABASE_URL,
      serviceKey: env.PIXELMATE_SUPABASE_SERVICE_KEY,
      publicUrl: env.PIXELMATE_SUPABASE_PUBLIC_URL,
      bucket: env.PIXELMATE_BUCKET || 'pixelmate',
      linkTtl: Number(env.PIXELMATE_LINK_TTL_SECONDS || 300),
      maxFileBytes: Number(env.PIXELMATE_MAX_FILE_BYTES || 5 * 1024 ** 3),
    });
  }
  if (mode !== 'disk') throw new Error('PIXELMATE_STORAGE deve ser disk ou supabase.');
  return createDiskStorage({
    dataDir: env.PIXELMATE_DATA_DIR || env.REVIEW_DIR || fileURLToPath(new URL('../ia-pixelmate-dados', import.meta.url)),
    legacyDir: env.REVIEW_DIR || fileURLToPath(new URL('./.revisoes', import.meta.url)),
  });
}
