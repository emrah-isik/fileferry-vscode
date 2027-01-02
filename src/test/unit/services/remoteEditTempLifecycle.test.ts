// R2-4, lifecycle: the temporary copy of a remote file goes when its editor
// closes, unless it is the only place the user's edits exist.
import * as fs from 'fs/promises';

jest.mock('fs/promises');
jest.mock('../../../services/UploadHistoryService');
jest.mock('../../../services/PrivateTempDirectory', () => ({
  privateTempDirectory: {
    contains: jest.fn(),
    remove: jest.fn().mockResolvedValue(undefined),
    keep: jest.fn(),
    release: jest.fn(),
  },
}));

import { RemoteEditSaveListener } from '../../../services/RemoteEditSaveListener';
import { RemoteEditSessionRegistry } from '../../../services/RemoteEditSessionRegistry';
import { privateTempDirectory } from '../../../services/PrivateTempDirectory';

const vscode = require('vscode');
const mockTemp = privateTempDirectory as unknown as {
  contains: jest.Mock; remove: jest.Mock; keep: jest.Mock; release: jest.Mock;
};

const TEMP_PATH = '/private-temp/browse/index.remote.abc123.php';
const BASE_MTIME_MS = new Date('2026-07-12T10:00:00Z').getTime();

const server = {
  id: 'server-1', type: 'sftp' as const,
  credentialId: 'cred-1', credentialName: 'deploy@prod',
  rootPath: '/var/www', mappings: [], excludedPaths: [],
};
const mockConnection = { forServer: () => mockConnection, statRemote: jest.fn(), downloadFile: jest.fn(), uploadFile: jest.fn() };
const mockConfigManager = { getConfig: jest.fn(), getServerById: jest.fn() };
const mockOutput = { appendLine: jest.fn(), show: jest.fn() };

let saveCallback: (document: unknown) => Promise<void>;
let closeCallback: (document: unknown) => void;
const document = { uri: { fsPath: TEMP_PATH } };

describe('remote-edit temporary file lifecycle (R2-4)', () => {
  let registry: RemoteEditSessionRegistry;

  beforeEach(() => {
    jest.clearAllMocks();
    registry = new RemoteEditSessionRegistry();
    vscode.workspace.onDidSaveTextDocument.mockImplementation((callback: typeof saveCallback) => {
      saveCallback = callback;
      return { dispose: jest.fn() };
    });
    vscode.workspace.onDidCloseTextDocument.mockImplementation((callback: typeof closeCallback) => {
      closeCallback = callback;
      return { dispose: jest.fn() };
    });
    vscode.workspace.onWillSaveTextDocument.mockReturnValue({ dispose: jest.fn() });
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: '/workspace' } }];
    vscode.window.withProgress.mockImplementation(
      (_options: unknown, task: (progress: { report: jest.Mock }) => Promise<unknown>) => task({ report: jest.fn() })
    );
    vscode.window.tabGroups = { all: [] };
    mockTemp.contains.mockReturnValue(true);
    mockConfigManager.getConfig.mockResolvedValue({ defaultServerId: 'server-1', servers: { Production: server }, historyMaxEntries: 0 });
    mockConfigManager.getServerById.mockResolvedValue({ name: 'Production', server });
    mockConnection.statRemote.mockResolvedValue({ mtime: new Date(BASE_MTIME_MS) });
    mockConnection.uploadFile.mockResolvedValue(undefined);
    (fs.readFile as jest.Mock).mockResolvedValue(Buffer.from('edited'));

    registry.register(TEMP_PATH, {
      serverId: 'server-1',
      remotePath: '/var/www/index.php',
      downloadedMtimeMs: BASE_MTIME_MS,
      sha256: 'a'.repeat(64),
    });
    new RemoteEditSaveListener({
      registry,
      connection: mockConnection as any,
      configManager: mockConfigManager as any,
      output: mockOutput as any,
    }).register();
  });

  afterEach(() => {
    delete vscode.window.tabGroups;
  });

  describe('when the editor closes', () => {
    it('removes the temporary copy', () => {
      closeCallback(document);

      expect(mockTemp.remove).toHaveBeenCalledWith(TEMP_PATH);
      expect(registry.get(TEMP_PATH)).toBeUndefined();
    });

    it('leaves a file alone that is not in the private temporary folder', () => {
      mockTemp.contains.mockReturnValue(false);

      closeCallback({ uri: { fsPath: '/workspace/src/app.php' } });

      expect(mockTemp.remove).not.toHaveBeenCalled();
    });

    // VS Code fires the close event when a document's language mode changes
    // while its tab stays open. Removing the file then would pull it out
    // from under a visible editor.
    it('keeps the copy while a tab still shows it', () => {
      vscode.window.tabGroups = { all: [{ tabs: [{ input: { uri: { fsPath: TEMP_PATH } } }] }] };

      closeCallback(document);

      expect(mockTemp.remove).not.toHaveBeenCalled();
    });

    // Changing a document's language mode makes VS Code close and reopen it
    // while its tab stays open. If that close ended the edit session, the
    // next save would upload nothing, say nothing, and the copy holding the
    // edit would be removed with the tab: the edit would be lost.
    it('keeps the edit session while a tab still shows the file, so the next save still uploads', async () => {
      vscode.window.tabGroups = { all: [{ tabs: [{ input: { uri: { fsPath: TEMP_PATH } } }] }] };

      closeCallback(document);

      expect(registry.get(TEMP_PATH)).toBeDefined();
      await saveCallback(document);
      expect(mockConnection.uploadFile).toHaveBeenCalledWith(
        TEMP_PATH, '/var/www/index.php', expect.anything()
      );
    });

    it('keeps the copy while a diff tab shows it on either side', () => {
      vscode.window.tabGroups = {
        all: [{ tabs: [{ input: { original: { fsPath: '/other' }, modified: { fsPath: TEMP_PATH } } }] }],
      };

      closeCallback(document);

      expect(mockTemp.remove).not.toHaveBeenCalled();
    });

    it('works on an editor host without the tab API', () => {
      delete vscode.window.tabGroups;

      closeCallback(document);

      expect(mockTemp.remove).toHaveBeenCalledWith(TEMP_PATH);
    });
  });

  describe('when a save is uploaded or not', () => {
    it('marks the copy as kept for the duration of the save and releases it after the upload', async () => {
      mockTemp.keep.mockReturnValue(7);
      await saveCallback(document);

      expect(mockTemp.keep).toHaveBeenCalledWith(TEMP_PATH);
      expect(mockTemp.release).toHaveBeenCalledWith(TEMP_PATH, 7);
      expect(mockTemp.keep.mock.invocationCallOrder[0]).toBeLessThan(mockConnection.uploadFile.mock.invocationCallOrder[0]);
      expect(mockTemp.release.mock.invocationCallOrder[0]).toBeGreaterThan(mockConnection.uploadFile.mock.invocationCallOrder[0]);
    });

    it('leaves the copy kept when the upload fails: it is the only copy of the edits', async () => {
      mockConnection.uploadFile.mockRejectedValue(new Error('Connection lost'));

      await saveCallback(document);

      expect(mockTemp.keep).toHaveBeenCalledWith(TEMP_PATH);
      expect(mockTemp.release).not.toHaveBeenCalled();
    });

    it('leaves the copy kept in dry run mode, where nothing is uploaded', async () => {
      mockConfigManager.getConfig.mockResolvedValue({
        defaultServerId: 'server-1', servers: { Production: server }, dryRun: true,
      });

      await saveCallback(document);

      expect(mockTemp.release).not.toHaveBeenCalled();
    });

    it('does not mark a file that was not opened from the Remote Files panel', async () => {
      await saveCallback({ uri: { fsPath: '/workspace/src/app.php' } });

      expect(mockTemp.keep).not.toHaveBeenCalled();
    });
  });

  // Register B-06: the first save is still uploading when a second one is
  // refused. The first one's success must not lift the second one's mark.
  it('an upload that finishes late does not release the copy a later save marked', async () => {
    mockTemp.keep.mockReturnValueOnce(1).mockReturnValueOnce(2);
    let finishFirstUpload: () => void = () => undefined;
    const firstUploadStarted = new Promise<void>(started => {
      mockConnection.uploadFile.mockImplementationOnce(() => {
        started();
        return new Promise<void>(finish => { finishFirstUpload = finish; });
      });
    });
    const firstSave = saveCallback(document);
    await firstUploadStarted;
    mockConfigManager.getConfig.mockResolvedValue({ defaultServerId: 'server-1', servers: { Production: server }, dryRun: true });
    await saveCallback(document);

    finishFirstUpload();
    await firstSave;

    expect(mockTemp.release.mock.calls).toEqual([[TEMP_PATH, 1]]);
  });
});
