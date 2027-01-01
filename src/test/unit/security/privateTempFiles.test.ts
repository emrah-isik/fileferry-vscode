// Finding R2-4: remote files opened for editing were written to a shared,
// predictable location under the system temporary folder. Runs the real
// open-file command against the real file system, with a scratch folder
// standing in for a shared /tmp. The folder itself is covered in
// PrivateTempDirectory.test.ts, the clean-up in remoteEditTempLifecycle.test.ts.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import type { RemoteEntry } from '../../../remoteBrowser/RemoteFileItem';

const describeOnPosix = process.platform === 'win32' ? describe.skip : describe;

const entry: RemoteEntry = {
  name: 'wp-config.php',
  type: '-',
  size: 64,
  modifyTime: 1710100000000,
  remotePath: '/var/www/html/wp-config.php',
};

// The name 0.16.1 gives this file: base name plus eight hex characters of the
// md5 of the remote path. Anyone who knows the remote path can compute it.
function predictablePath(systemTempDirectory: string): string {
  const hash = crypto.createHash('md5').update(entry.remotePath).digest('hex').slice(0, 8);
  return path.join(systemTempDirectory, 'fileferry-browse', `wp-config.remote.${hash}.php`);
}

describeOnPosix('R2-4: temporary copies of remote files are private', () => {
  let systemTempDirectory: string;
  let originalUmask: number;
  let openedPath: string;

  async function openEntry(): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('os', () => ({ ...jest.requireActual('os'), tmpdir: () => systemTempDirectory }));
      const vscode = require('vscode');
      const { openRemoteFile } = require('../../../commands/openRemoteFile');
      const { RemoteEditSessionRegistry } = require('../../../services/RemoteEditSessionRegistry');

      vscode.window.withProgress.mockImplementation(
        (_options: unknown, task: (progress: { report: jest.Mock }) => Promise<unknown>) => task({ report: jest.fn() })
      );
      vscode.workspace.openTextDocument = jest.fn(async (filePath: string) => {
        openedPath = filePath;
        return { uri: { fsPath: filePath } };
      });
      vscode.window.showTextDocument = jest.fn().mockResolvedValue(undefined);

      const connection = {
        statRemote: jest.fn().mockResolvedValue({ mtime: new Date('2026-07-12T10:00:00Z') }),
        downloadFile: jest.fn().mockResolvedValue(Buffer.from("define('DB_PASSWORD', 'hunter2');")),
        getCurrentServerId: jest.fn().mockReturnValue('server-1'),
      };
      await openRemoteFile(entry, connection, new RemoteEditSessionRegistry());
    });
  }

  beforeEach(() => {
    // A stand-in for a shared /tmp: the module under test is loaded fresh
    // inside openEntry() with os.tmpdir() pointing here.
    systemTempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-r2-4-'));
    originalUmask = process.umask(0o022);
    openedPath = '';
  });

  afterEach(() => {
    process.umask(originalUmask);
    jest.dontMock('os');
    fs.rmSync(systemTempDirectory, { recursive: true, force: true });
  });

  it('keeps the folder closed to other local users', async () => {
    await openEntry();

    const folderMode = fs.statSync(path.dirname(openedPath)).mode;
    expect((folderMode & 0o077).toString(8)).toBe('0');
  });

  it('keeps the file closed to other local users', async () => {
    await openEntry();

    const fileMode = fs.statSync(openedPath).mode;
    expect((fileMode & 0o077).toString(8)).toBe('0');
  });

  it('does not write to a path another user can compute from the remote path', async () => {
    await openEntry();

    expect(openedPath).not.toBe(predictablePath(systemTempDirectory));
  });

  it('does not write through a link planted at the predictable name', async () => {
    // Another local user got there first: they own the folder and left a link.
    const victimPath = path.join(systemTempDirectory, 'victim.txt');
    fs.writeFileSync(victimPath, 'original');
    fs.mkdirSync(path.join(systemTempDirectory, 'fileferry-browse'));
    fs.symlinkSync(victimPath, predictablePath(systemTempDirectory));

    await openEntry();

    expect(fs.readFileSync(victimPath, 'utf-8')).toBe('original');
  });
});
