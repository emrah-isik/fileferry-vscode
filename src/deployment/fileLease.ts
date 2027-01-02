import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { writeFileAtomically } from '../storage/atomicJsonFile';

const RENEW_MILLISECONDS = 10_000;
export const LEASE_EXPIRES_MILLISECONDS = 60_000;
const REFUSED_ATTEMPTS = 4;
const REFUSED_RETRY_MILLISECONDS = 20;

interface LeaseContent {
  owner: string;
  renewedAt: number;
}

export interface Lease {
  isHeld(): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * Something only one process can hold, as a file that only one can create. The
 * holder renews it every ten seconds; without a renewal for a minute anyone may
 * take it. Returns null when someone else holds it, and throws when the file
 * cannot be written. The folder must exist.
 */
export async function takeLease(file: string, now: () => number = Date.now): Promise<Lease | null> {
  const owner = crypto.randomUUID();
  let refusals = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fs.writeFile(file, JSON.stringify({ owner, renewedAt: now() }), { flag: 'wx' });
    } catch (error: unknown) {
      const { code } = error as NodeJS.ErrnoException;
      // Windows answers like this for a file that is removed but still open
      // somewhere, which passes in a moment. A folder that cannot be written
      // answers the same, so it is not tried for long.
      if ((code === 'EPERM' || code === 'EBUSY') && refusals < REFUSED_ATTEMPTS) {
        refusals++;
        attempt--;
        await new Promise(resolve => setTimeout(resolve, REFUSED_RETRY_MILLISECONDS * refusals));
        continue;
      }
      if (code !== 'EEXIST') {
        throw error;
      }
      if (!(await removeExpired(file, now))) {
        return null;
      }
      continue;
    }
    if ((await read(file))?.owner === owner) {
      return hold(file, owner, now);
    }
  }
  return null;
}

function hold(file: string, owner: string, now: () => number): Lease {
  let renewedAt = now();
  // After a minute without renewal (the computer slept) others may take it at
  // any moment, so it counts as lost even if nobody has yet.
  const isHeld = async (): Promise<boolean> =>
    now() - renewedAt <= LEASE_EXPIRES_MILLISECONDS && (await read(file))?.owner === owner;
  const renew = async (): Promise<void> => {
    if (await isHeld()) {
      const at = now();
      // In one step: a reader, the holder included, must never see half of it.
      await writeFileAtomically(file, JSON.stringify({ owner, renewedAt: at }));
      renewedAt = at;
    }
  };
  let renewal: Promise<void> = Promise.resolve();
  const timer = setInterval(() => { renewal = renew().catch(() => undefined); }, RENEW_MILLISECONDS);
  timer.unref?.();
  return {
    isHeld,
    release: async () => {
      clearInterval(timer);
      await renewal; // or it would bring the file back
      if (await isHeld()) {
        await fs.rm(file, { force: true });
      }
    },
  };
}

/** True when the way is free for another attempt. */
async function removeExpired(file: string, now: () => number): Promise<boolean> {
  const seen = await read(file);
  // Just being written, or damaged: then its age decides.
  const lastSign = seen?.renewedAt ?? await fs.stat(file).then(stats => stats.mtimeMs, () => null);
  if (lastSign === null) {
    return true; // gone in the meantime
  }
  if (now() - lastSign <= LEASE_EXPIRES_MILLISECONDS) {
    return false;
  }
  // Moved aside first, which only one process can do. What was moved may be a
  // new lease, taken since the look; then it is put back.
  const aside = path.join(path.dirname(file), `expired-${crypto.randomUUID()}.json`);
  try {
    await fs.rename(file, aside);
  } catch {
    return true;
  }
  const isTheExpiredOne = (await read(aside))?.owner === seen?.owner;
  if (!isTheExpiredOne) {
    await fs.copyFile(aside, file, fs.constants.COPYFILE_EXCL).catch(() => undefined);
  }
  await fs.rm(aside, { force: true });
  return isTheExpiredOne;
}

async function read(file: string): Promise<LeaseContent | null> {
  try {
    const content = JSON.parse(await fs.readFile(file, 'utf-8')) as Partial<LeaseContent>;
    return typeof content.owner === 'string' && typeof content.renewedAt === 'number' ? content as LeaseContent : null;
  } catch {
    return null;
  }
}
