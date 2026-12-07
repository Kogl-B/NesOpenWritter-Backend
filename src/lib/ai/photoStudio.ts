import { z } from 'zod';
import { AiHttpError } from './aiError.js';
import { OPENAI_IMAGE_MODELS, normalizeImageOptions } from './openaiImage.js';

export const photoSessionId = z.string().uuid();
export const studioRequest = z.object({
  requestId: z.string().uuid(),
  prompt: z.string().trim().min(1).max(4000),
  mode: z.enum(OPENAI_IMAGE_MODELS).optional(),
  reference: z.string().max(1_500_000).optional(),
  generation: z.object({
    size: z.enum(['auto', '1024x1024', '1536x1024', '1024x1536']),
    quality: z.enum(['auto', 'low', 'medium', 'high']),
    output_format: z.enum(['png', 'jpeg', 'webp']),
    background: z.enum(['auto', 'opaque', 'transparent']),
  }).optional(),
}).strict();

export function personalImageAllowed(input: { galleryArea?: string; deliver?: { type: string }; projectId?: string }, projectId: string) {
  return !projectId && !input.projectId && input.galleryArea === 'personal' && input.deliver?.type === 'file';
}

export function validateStudioReference(reference: string | undefined, userId: string, publicBase: string) {
  if (!reference) return;
  if (/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(reference)) return;
  try {
    const base = new URL(publicBase);
    const url = new URL(reference);
    if (url.origin === base.origin && !url.search && !url.hash && !decodeURIComponent(url.pathname).split('/').some(part => part === '..' || part === '.') && decodeURIComponent(url.pathname).startsWith(`${base.pathname.replace(/\/$/, '')}/users/${userId}/`)) return;
  } catch { /* Invalid addresses are rejected before contacting the provider. */ }
  throw new AiHttpError(400, 'Образец должен быть файлом или изображением из ваших фото');
}

export function validateStudioGeneration(mode: string, generation?: z.infer<typeof studioRequest>['generation']) {
  try { return generation ? normalizeImageOptions({ ...generation, model: mode }) : undefined; }
  catch (error) { throw new AiHttpError(400, error instanceof Error ? error.message : 'Неверные настройки изображения'); }
}

/** Guard against a future regression that places personal images into a hidden project. */
export function personalStorageMatches(userId: string, key: string, projectId: string | null) {
  const prefix=`users/${userId}/photos/`;
  return projectId === null && key.startsWith(prefix) && !key.slice(prefix.length).includes('/') && !key.includes('..');
}
