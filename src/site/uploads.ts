import { HttpStatus } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';

/** Max upload size for storefront images. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Public URL prefix of uploaded files (served by main.ts). */
export const UPLOADS_URL_PREFIX = '/api/v1/uploads';

/** Local folder for uploads (UPLOADS_DIR, default ./uploads). Production on serverless needs object storage instead. */
export const uploadsDir = (): string => path.resolve(process.env.UPLOADS_DIR ?? 'uploads');

/** Detects JPEG / PNG / WebP from the file's first bytes (the client's content type is never trusted). */
export function sniffImage(buf: Buffer): { ext: string; contentType: string } | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', contentType: 'image/jpeg' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', contentType: 'image/png' };
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', contentType: 'image/webp' };
  return null;
}

/** Stores an image under a random name and returns its public URL. */
export async function saveImage(buf: Buffer | undefined): Promise<{ url: string; bytes: number; contentType: string }> {
  if (!buf?.length || buf.length > MAX_IMAGE_BYTES) throw new AppException(ErrorCode.UPLOAD_INVALID_FILE, HttpStatus.BAD_REQUEST, { maxBytes: MAX_IMAGE_BYTES });
  const kind = sniffImage(buf);
  if (!kind) throw new AppException(ErrorCode.UPLOAD_INVALID_FILE, HttpStatus.BAD_REQUEST, { allowed: ['image/jpeg', 'image/png', 'image/webp'] });
  const name = `${randomBytes(16).toString('hex')}.${kind.ext}`;
  const dir = path.join(uploadsDir(), 'images');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), buf, { flag: 'wx' });
  return { url: `${UPLOADS_URL_PREFIX}/images/${name}`, bytes: buf.length, contentType: kind.contentType };
}
