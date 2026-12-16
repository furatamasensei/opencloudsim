import { randomBytes } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { getSimulatorManager } from '../../utils/simulator-manager';

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

export default defineEventHandler(async (event) => {
  const manager = getSimulatorManager();
  if (manager.state !== 'running') {
    throw createError({ statusCode: 409, message: 'The simulator is not running yet' });
  }

  const parts = await readMultipartFormData(event).catch(() => undefined);
  const part = parts?.find((entry) => entry.name === 'file' && entry.filename);
  if (!part || !part.filename) {
    throw createError({ statusCode: 400, message: 'Expected multipart form data with a "file" field' });
  }

  const filename =
    part.filename
      .split(/[\\/]/)
      .pop()!
      .replace(/[^\w.\- ()+]/g, '_')
      .slice(0, 120) || 'app.zip';
  if (extname(filename).toLowerCase() !== '.zip') {
    throw createError({ statusCode: 400, message: 'Upload a .zip containing a simulator .app bundle' });
  }
  if (!part.data || part.data.length === 0) {
    throw createError({ statusCode: 400, message: 'File is empty' });
  }
  if (part.data.length > MAX_UPLOAD_BYTES) {
    throw createError({ statusCode: 413, message: 'File is larger than 512 MB' });
  }

  const tempPath = join(tmpdir(), `opencloudsim-${randomBytes(8).toString('hex')}-${filename}`);
  await writeFile(tempPath, part.data);
  try {
    const message = await manager.install(tempPath, filename);
    return { ok: true, message };
  } catch (error) {
    throw createError({ statusCode: 422, message: error instanceof Error ? error.message : String(error) });
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
});
