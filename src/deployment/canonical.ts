import * as crypto from 'crypto';
import * as fs from 'fs';

/** JSON with sorted keys and without undefined values: equal contents give equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, member: unknown) => {
    if (typeof member !== 'object' || member === null || Array.isArray(member)) {
      return member;
    }
    return Object.fromEntries(Object.entries(member).sort(([first], [second]) => (first < second ? -1 : 1)));
  }) ?? 'null';
}

export function digestOf(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export interface FileFingerprint {
  sha256: string;
  size: number;
}

/** Hashes a file in pieces, so that a large one is never held in memory. */
export async function fingerprintFile(filePath: string): Promise<FileFingerprint> {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), size };
}
