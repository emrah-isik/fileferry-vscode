import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SharedClaims } from '../../../deployment/sharedClaims';
import { writeFileAtomically } from '../../../storage/atomicJsonFile';
import { PathResolver } from '../../../path/PathResolver';

const SECOND = 1000;
// The module itself: the namespace of an import cannot be spied on.
const fsPromises: typeof import('fs/promises') = jest.requireActual('fs/promises');

describe('SharedClaims (feature 45, M2)', () => {
  let workspace: string;
  let now: number;
  const opened: SharedClaims[] = [];
  // Each stands for a window of its own.
  const window = (): SharedClaims => {
    const claims = new SharedClaims(workspace, () => now);
    opened.push(claims);
    return claims;
  };
  const folder = (): string => path.join(workspace, '.vscode', 'fileferry-deployments');

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-claims-'));
    now = Date.now();
  });
  afterEach(async () => {
    await Promise.all(opened.splice(0).map(claims => claims.dispose()));
    fs.chmodSync(workspace, 0o755);
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  describe('running', () => {
    it('only one window at a time', async () => {
      const claim = await window().claim();
      expect(claim).not.toBeNull();
      await expect(window().claim()).resolves.toBeNull();
      await claim!.release(true);
      await expect(window().claim()).resolves.not.toBeNull();
    });

    it('a claim without a sign of life for a minute can be taken over, and its owner notices', async () => {
      const abandoned = await window().claim();
      now += 59 * SECOND;
      await expect(window().claim()).resolves.toBeNull();
      now += 2 * SECOND;
      const taken = await window().claim();
      expect(taken).not.toBeNull();
      await expect(abandoned!.check()).rejects.toThrow('another window');
      await abandoned!.release(true); // must not remove the claim of the other
      await expect(taken!.check()).resolves.toBeUndefined();
    });

    it('is renewed while it is held', async () => {
      // setTimeout stays real: Windows refuses a renewal while the file is
      // being read, and the write then waits a moment and tries again.
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'setTimeout'] });
      const claim = await window().claim();
      for (let step = 0; step < 12; step++) {
        now += 10 * SECOND;
        jest.advanceTimersByTime(10 * SECOND);
        while (JSON.parse(fs.readFileSync(path.join(folder(), 'running.json'), 'utf-8')).renewedAt !== now) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      }
      jest.useRealTimers();
      await expect(window().claim()).resolves.toBeNull();
      await expect(claim!.check()).resolves.toBeUndefined();
    });

    it('a check never fails because the claim is being renewed at that moment', async () => {
      const claim = (await window().claim())!;
      const file = path.join(folder(), 'running.json');
      const content = fs.readFileSync(file, 'utf-8');
      let renewing = true;
      const renewals = (async () => {
        for (let count = 0; count < 50; count++) {
          // Windows can refuse a write while the file is being read. The
          // holder then skips that renewal, as here.
          await writeFileAtomically(file, content).catch(() => undefined);
        }
        renewing = false;
      })();
      while (renewing) {
        await claim.check();
      }
      await renewals;
    }, 30_000);

    it('a file that cannot be read as a claim blocks for a minute, not for ever', async () => {
      fs.mkdirSync(folder(), { recursive: true });
      fs.writeFileSync(path.join(folder(), 'running.json'), '{');
      await expect(window().claim()).resolves.toBeNull();
      now += 61 * SECOND;
      await expect(window().claim()).resolves.not.toBeNull();
    });

    it('remembers when the last run ended, but not one that did nothing', async () => {
      await expect(window().lastFinishedAt()).resolves.toBe(0);
      await (await window().claim())!.release(false);
      await expect(window().lastFinishedAt()).resolves.toBe(0);
      now += SECOND;
      await (await window().claim())!.release(true);
      await expect(window().lastFinishedAt()).resolves.toBe(now);
    });

    it('never lets two processes run at once', async () => {
      const logFile = path.join(workspace, 'log');
      fs.writeFileSync(logFile, '');
      const racer = path.resolve(__dirname, '../../helpers/claimRacer.js');
      await Promise.all(Array.from({ length: 4 }, () => new Promise<void>((resolve, reject) => {
        spawn(process.execPath, [racer, workspace, logFile, '60'], { stdio: 'inherit' })
          .once('error', reject).once('exit', () => resolve());
      })));
      const lines = fs.readFileSync(logFile, 'utf-8').trim().split('\n');
      expect(lines.filter(line => line.startsWith('error'))).toEqual([]);
      expect(lines.length).toBeGreaterThan(20);
      for (let index = 0; index < lines.length; index += 2) {
        expect(lines[index + 1]).toBe(lines[index].replace('start', 'end'));
      }
      expect(new Set(lines.map(line => line.split(' ')[1])).size).toBeGreaterThan(1);
    }, 30_000);
  });

  describe('waiting for an approval', () => {
    it('the identical deployment waits in one window only, another one may wait beside it', async () => {
      const first = window();
      await expect(first.announce('same')).resolves.toBe(true);
      await expect(window().announce('same')).resolves.toBe(false);
      await expect(window().announce('other')).resolves.toBe(true);
      await first.withdraw();
      await expect(window().announce('same')).resolves.toBe(true);
    });

    it('never in two when they start at the same moment', async () => {
      for (let round = 0; round < 20; round++) {
        const windows = [window(), window(), window()];
        const answers = await Promise.all(windows.map(claims => claims.announce(`round ${round}`)));
        expect(answers.filter(Boolean)).toHaveLength(1);
      }
    });

    it('a window that is gone no longer counts after a minute', async () => {
      await window().announce('same');
      now += 61 * SECOND;
      await expect(window().announce('same')).resolves.toBe(true);
    });

    it('the same window may announce again', async () => {
      const claims = window();
      await claims.announce('same');
      await expect(claims.announce('same')).resolves.toBe(true);
    });
  });

  it('names no server and no path, and stays out of git and of every upload', async () => {
    const claims = window();
    await claims.announce('fingerprint');
    await claims.claim();
    const files = fs.readdirSync(folder());
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(Object.keys(JSON.parse(fs.readFileSync(path.join(folder(), file), 'utf-8'))).sort()).toEqual(['owner', 'renewedAt']);
    }
    expect(fs.readFileSync(path.join(workspace, '.gitignore'), 'utf-8')).toContain('.vscode/fileferry-deployments/');
    expect(() => new PathResolver().resolve(path.join(folder(), 'running.json'), workspace, {
      rootPath: '/www', mappings: [{ localPath: '/', remotePath: '' }], excludedPaths: [], ignoreExclusions: true,
    })).toThrow();
  });

  describe('a file that Windows is still removing', () => {
    // Windows answers EPERM, not EEXIST, for a file that another process has
    // removed and a third still has open.
    const refuseTheLease = (times: number): jest.SpyInstance => {
      const writeFile = fsPromises.writeFile;
      let refused = 0;
      return jest.spyOn(fsPromises, 'writeFile').mockImplementation(async (...parameters) => {
        if (String(parameters[0]).endsWith('running.json') && refused < times) {
          refused++;
          throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
        }
        return writeFile(...parameters);
      });
    };
    afterEach(() => jest.restoreAllMocks());

    it('is tried again a moment later', async () => {
      const refusals = refuseTheLease(2);
      await expect(window().claim()).resolves.not.toBeNull();
      expect(refusals).toHaveBeenCalledTimes(3);
    });

    it('is an error when it stays that way', async () => {
      refuseTheLease(Infinity);
      await expect(window().claim()).rejects.toThrow(/fileferry-deployments.*could not be written.*EPERM/);
    });
  });

  (process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it)('says why when the folder cannot be written', async () => {
    fs.chmodSync(workspace, 0o555);
    await expect(window().announce('x')).rejects.toThrow(/fileferry-deployments.*could not be written/);
    await expect(window().claim()).rejects.toThrow(/fileferry-deployments.*could not be written/);
  });
});
