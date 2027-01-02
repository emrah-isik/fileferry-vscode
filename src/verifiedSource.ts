import * as crypto from 'crypto';
import * as fs from 'fs';
import { Readable } from 'stream';
import { privateTempDirectory } from './services/PrivateTempDirectory';

/** The local file is no longer the one that was approved. Nothing was replaced on the server. */
export class ContentChangedError extends Error {
  constructor(readonly localPath: string) {
    super(`${localPath} changed after it was approved`);
    this.name = 'ContentChangedError';
  }
}

/**
 * Sends a local file and checks that the bytes that were sent are the expected
 * ones. `send` must write to a temporary place: the check comes after it.
 */
export async function sendVerified(
  localPath: string, expectedSha256: string, send: (source: Readable) => Promise<unknown>
): Promise<void> {
  const hash = crypto.createHash('sha256');
  const source = Readable.from((async function* () {
    for await (const chunk of fs.createReadStream(localPath)) {
      hash.update(chunk as Buffer);
      yield chunk as Buffer;
    }
  })(), { objectMode: false });
  try {
    await send(source);
  } finally {
    source.destroy(); // a failed transfer leaves it half read
  }
  if (hash.digest('hex') !== expectedSha256) {
    throw new ContentChangedError(localPath);
  }
}

/**
 * For a server folder that takes no temporary file: the live file is written
 * directly, so the bytes must be known to be right before the first one is
 * sent. Hands `send` a private copy that nobody else changes.
 */
export async function withVerifiedCopy(
  localPath: string, expectedSha256: string, send: (copyPath: string) => Promise<void>
): Promise<void> {
  const copyPath = await privateTempDirectory.filePath('upload', crypto.randomUUID());
  try {
    await sendVerified(localPath, expectedSha256, source => new Promise<void>((resolve, reject) => {
      source.once('error', reject);
      source.pipe(fs.createWriteStream(copyPath, { mode: 0o600 })).once('error', reject).once('finish', () => resolve());
    }));
    await send(copyPath);
  } finally {
    await privateTempDirectory.remove(copyPath);
  }
}
