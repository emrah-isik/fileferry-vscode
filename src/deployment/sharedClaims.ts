import * as fs from 'fs/promises';
import * as path from 'path';
import { writeFileAtomically } from '../storage/atomicJsonFile';
import { ensureGitignored } from '../utils/ensureGitignored';
import { Lease, takeLease } from './fileLease';
import type { Claim, DeploymentClaims } from './protectedDeployment';

const FOLDER = '.vscode/fileferry-deployments';

/**
 * What the windows on one workspace tell each other, in a folder of the
 * workspace: other editors, and a WSL and a Windows window, see it as well.
 * One lease per deployment that waits for its approval, and one for running.
 *
 * An agent can delete these files or make some up. That approves nothing: it
 * can only undo the protection against two runs at once, or hold deployments
 * up. They hold fingerprints, random ids and times, no server names or paths.
 */
export class SharedClaims implements DeploymentClaims {
  private readonly folder: string;
  private waiting: Lease | null = null;

  constructor(private readonly workspaceRoot: string, private readonly now: () => number = Date.now) {
    this.folder = path.join(workspaceRoot, ...FOLDER.split('/'));
  }

  async announce(fingerprint: string): Promise<boolean> {
    await this.withdraw();
    this.waiting = await this.take(`waiting-${fingerprint.replace(/[^\w]/g, '').slice(0, 32)}.json`);
    return this.waiting !== null;
  }

  async withdraw(): Promise<void> {
    const { waiting } = this;
    this.waiting = null;
    await waiting?.release();
  }

  async claim(): Promise<Claim | null> {
    const lease = await this.take('running.json');
    if (lease === null) {
      return null;
    }
    return {
      check: async () => {
        if (!(await lease.isHeld())) {
          throw new Error('another window took over deploying in this workspace');
        }
      },
      release: async ran => {
        if (ran && await lease.isHeld()) {
          await writeFileAtomically(this.finishedFile(), JSON.stringify({ at: this.now() })).catch(() => undefined);
        }
        await lease.release();
      },
    };
  }

  async lastFinishedAt(): Promise<number> {
    try {
      const { at } = JSON.parse(await fs.readFile(this.finishedFile(), 'utf-8')) as { at?: unknown };
      return typeof at === 'number' ? at : 0;
    } catch {
      return 0;
    }
  }

  dispose(): Promise<void> {
    return this.withdraw();
  }

  private finishedFile(): string {
    return path.join(this.folder, 'finished.json');
  }

  private async take(name: string): Promise<Lease | null> {
    try {
      await fs.mkdir(this.folder, { recursive: true });
      await ensureGitignored(this.workspaceRoot, `${FOLDER}/`).catch(() => undefined);
      return await takeLease(path.join(this.folder, name), this.now);
    } catch (error: unknown) {
      throw new Error(`The folder ${FOLDER}, where windows tell each other about deploys, could not be written `
        + `(${error instanceof Error ? error.message : String(error)}).`);
    }
  }
}
