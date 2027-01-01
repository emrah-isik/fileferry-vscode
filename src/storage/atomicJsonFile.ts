import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

/**
 * `missing` and the two failures are different facts: a missing file means
 * "nothing stored", a file that cannot be read or parsed says nothing about
 * what is stored, and must not be acted on as if it were empty.
 */
export type JsonFileContents =
  | { state: 'read'; value: unknown }
  | { state: 'missing' }
  | { state: 'malformed' }
  | { state: 'unreadable'; error: unknown };

export async function readJsonFile(filePath: string): Promise<JsonFileContents> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
      ? { state: 'missing' }
      : { state: 'unreadable', error };
  }
  try {
    return { state: 'read', value: JSON.parse(raw) };
  } catch {
    return { state: 'malformed' };
  }
}

const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_DELAY_MS = 20;

// Windows refuses to replace a file that another process has open, which
// here is another window reading it for a moment.
async function replaceFile(sourcePath: string, targetPath: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(sourcePath, targetPath);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!retryable || attempt >= RENAME_ATTEMPTS) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_DELAY_MS * attempt));
    }
  }
}

/**
 * Replaces a file in one step, so a reader (another window included) sees the
 * old contents or the new ones, never a truncated file. Keeps the permissions
 * of the file it replaces. Does not serialise writers.
 */
export async function writeFileAtomically(filePath: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const existingMode = await fs.stat(filePath).then(stats => stats.mode & 0o777, () => undefined);
  const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, contents, { encoding: 'utf-8', mode: existingMode });
    await replaceFile(temporaryPath, filePath);
  } catch (error: unknown) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
