// Finding R2-2: Remote Files commands trusted the entry they were handed. A
// caller that built its own entry could make the prompt name one file while
// the command acted on another. Two defences, both covered: commands take
// their targets from the panel's own listing (remoteTargets.test.ts and
// RemoteBrowserProvider.test.ts), and, tested here, every prompt names the
// full remote path it acts on. The entry below never came from the tree: its
// name and its path disagree.
import { deleteRemoteItem } from '../../../commands/deleteRemoteItem';
import { renameRemoteItem } from '../../../commands/renameRemoteItem';
import { chmodRemoteItem } from '../../../commands/chmodRemoteItem';
import { duplicateRemoteItem } from '../../../commands/duplicateRemoteItem';
import { moveRemoteItem } from '../../../commands/moveRemoteItem';
import { describeRemotePaths } from '../../../commands/remoteTargets';
import { RemoteFileItem, RemoteEntry } from '../../../remoteBrowser/RemoteFileItem';
import { RemoteEditSessionRegistry } from '../../../services/RemoteEditSessionRegistry';

const vscode = require('vscode');

const ACTED_ON_PATH = '/var/www/html/index.php';

const forgedEntry: RemoteEntry = {
  name: 'cache.tmp',
  type: '-',
  size: 12,
  modifyTime: 1710000000000,
  remotePath: ACTED_ON_PATH,
};

const mockConnection = {
  deleteRemoteFile: jest.fn().mockResolvedValue(undefined),
  deleteRemoteDirectory: jest.fn().mockResolvedValue(undefined),
  statRemoteType: jest.fn(),
  rename: jest.fn(),
  chmod: jest.fn(),
  getCurrentServerId: jest.fn().mockReturnValue('server-1'),
};

const server = {
  id: 'server-1', type: 'sftp' as const,
  credentialId: 'cred-1', credentialName: 'deploy@prod',
  rootPath: '/var/www', mappings: [], excludedPaths: [],
};
const mockConfigManager = {
  getConfig: jest.fn().mockResolvedValue({ defaultServerId: 'server-1', servers: { Production: server }, dryRun: false }),
  getServerById: jest.fn().mockResolvedValue({ name: 'Production', server }),
};
const mockOutput = { appendLine: jest.fn() };

describe('R2-2: Remote Files prompts name the path that is acted on', () => {
  beforeEach(() => {
    vscode.window.showWarningMessage.mockReset();
    vscode.window.showInputBox.mockReset();
    vscode.window.withProgress.mockImplementation(
      (_options: unknown, task: (progress: { report: jest.Mock }) => Promise<unknown>) => task({ report: jest.fn() })
    );
  });

  it('delete: the confirmation shows the remote path that will be deleted', async () => {
    vscode.window.showWarningMessage.mockResolvedValue(undefined);

    await deleteRemoteItem([new RemoteFileItem(forgedEntry)], mockConnection as any, jest.fn());

    const [message, options] = vscode.window.showWarningMessage.mock.calls[0];
    expect(`${message} ${options?.detail ?? ''}`).toContain(ACTED_ON_PATH);
  });

  it('rename: the prompt shows the remote path that will be renamed', async () => {
    vscode.window.showInputBox.mockResolvedValue(undefined);

    await renameRemoteItem(forgedEntry, {
      connection: mockConnection as any,
      configManager: mockConfigManager as any,
      registry: new RemoteEditSessionRegistry(),
      output: mockOutput as any,
      refresh: jest.fn(),
    });

    const inputOptions = vscode.window.showInputBox.mock.calls[0][0];
    expect(`${inputOptions.title ?? ''} ${inputOptions.prompt ?? ''}`).toContain(ACTED_ON_PATH);
  });

  it('change permissions: the prompt shows the remote path that will be changed', async () => {
    vscode.window.showInputBox.mockResolvedValue(undefined);

    await chmodRemoteItem([new RemoteFileItem(forgedEntry)], {
      connection: mockConnection as any,
      configManager: mockConfigManager as any,
      output: mockOutput as any,
      refresh: jest.fn(),
    });

    const inputOptions = vscode.window.showInputBox.mock.calls[0][0];
    expect(`${inputOptions.title ?? ''} ${inputOptions.prompt ?? ''}`).toContain(ACTED_ON_PATH);
  });

  it('duplicate: the prompt shows the remote path that will be copied', async () => {
    vscode.window.showInputBox.mockResolvedValue(undefined);

    await duplicateRemoteItem([new RemoteFileItem(forgedEntry)], {
      connection: mockConnection as any,
      configManager: mockConfigManager as any,
      output: mockOutput as any,
      refresh: jest.fn(),
    });

    const inputOptions = vscode.window.showInputBox.mock.calls[0][0];
    expect(`${inputOptions.title ?? ''} ${inputOptions.prompt ?? ''}`).toContain(ACTED_ON_PATH);
  });

  it('move: the destination picker shows the remote path that will be moved', async () => {
    const quickPick = {
      items: [] as unknown[],
      title: '',
      placeholder: '',
      busy: false,
      show: jest.fn(),
      hide: jest.fn(),
      dispose: jest.fn(),
      onDidAccept: jest.fn(),
      onDidHide: jest.fn((listener: () => void) => { listener(); return { dispose: jest.fn() }; }),
    };
    vscode.window.createQuickPick = jest.fn().mockReturnValue(quickPick);
    vscode.window.showQuickPick = jest.fn().mockResolvedValue(undefined);
    const listingConnection = {
      ...mockConnection,
      getRootPath: jest.fn().mockReturnValue('/var/www'),
      listDirectory: jest.fn().mockResolvedValue([]),
      resolveSymlinkTargets: jest.fn().mockResolvedValue(new Map()),
    };

    await moveRemoteItem([new RemoteFileItem(forgedEntry)], {
      connection: listingConnection as any,
      configManager: mockConfigManager as any,
      registry: new RemoteEditSessionRegistry(),
      output: mockOutput as any,
      refresh: jest.fn(),
      getCurrentPath: () => '/var/www',
    });

    const shownTitles = [
      quickPick.title,
      ...vscode.window.showQuickPick.mock.calls.map((call: unknown[]) => (call[1] as { title?: string })?.title ?? ''),
    ];
    expect(shownTitles.join(' ')).toContain(ACTED_ON_PATH);
  });

  describe('multi-target delete', () => {
    const makeFile = (remotePath: string): RemoteFileItem => new RemoteFileItem({
      name: remotePath.split('/').pop() as string,
      type: '-',
      size: 1,
      modifyTime: 0,
      remotePath,
    });

    it('lists every remote path it will delete in the confirmation detail', async () => {
      vscode.window.showWarningMessage.mockResolvedValue(undefined);

      await deleteRemoteItem(
        [makeFile('/var/www/a.txt'), makeFile('/var/www/html/b.txt')],
        mockConnection as any,
        jest.fn()
      );

      const [message, options] = vscode.window.showWarningMessage.mock.calls[0];
      expect(message).toBe('Delete 2 items from the server?');
      expect(options.detail).toBe('/var/www/a.txt\n/var/www/html/b.txt');
    });

    it('cuts a long list off with a count', () => {
      const remotePaths = Array.from({ length: 13 }, (_unused, index) => `/var/www/file-${index}.txt`);

      const description = describeRemotePaths(remotePaths);

      expect(description.split('\n')).toHaveLength(11);
      expect(description).toContain('/var/www/file-9.txt');
      expect(description).not.toContain('/var/www/file-10.txt');
      expect(description).toMatch(/and 3 more$/);
    });
  });
});
