import * as vscode from 'vscode';
import * as child_process from 'child_process';

jest.mock('../../../path/PathResolver');
jest.mock('../../../services/UploadOrchestratorV2');
jest.mock('../../../services/FileDateGuard');
jest.mock('../../../services/UploadHistoryService');
jest.mock('../../../services/summaryToHistoryEntries');
jest.mock('child_process');

import { PathResolver } from '../../../path/PathResolver';
import { UploadOrchestratorV2 } from '../../../services/UploadOrchestratorV2';
import * as remoteLinks from '../../../services/remoteLinks';
import { FileDateGuard } from '../../../services/FileDateGuard';
import { UploadHistoryService } from '../../../services/UploadHistoryService';
import { summaryToHistoryEntries } from '../../../services/summaryToHistoryEntries';
import { UploadOnSaveService } from '../../../services/UploadOnSaveService';
import { HostNotTrustedError } from '../../../ssh/connectErrors';
import type { CredentialManager } from '../../../storage/CredentialManager';
import type { ProjectConfigManager } from '../../../storage/ProjectConfigManager';

const mockResolve = jest.fn();
const mockUpload = jest.fn().mockResolvedValue({ succeeded: [], failed: [], deleted: [], deleteFailed: [] });
const mockDateGuardCheck = jest.fn().mockResolvedValue([]);
const mockHistoryLog = jest.fn().mockResolvedValue(undefined);
const mockHistoryEnforceRetention = jest.fn().mockResolvedValue(undefined);
const mockSummaryToHistoryEntries = summaryToHistoryEntries as jest.Mock;
mockSummaryToHistoryEntries.mockReturnValue([{ id: 'h-1' }]);

(PathResolver as jest.Mock).mockImplementation(() => ({ resolve: mockResolve }));
(UploadOrchestratorV2 as jest.Mock).mockImplementation(() => ({ upload: mockUpload }));
(FileDateGuard as jest.Mock).mockImplementation(() => ({ check: mockDateGuardCheck }));
(UploadHistoryService as jest.Mock).mockImplementation(() => ({ log: mockHistoryLog, enforceRetention: mockHistoryEnforceRetention }));

const mockCredentialManager = {
  getWithSecret: jest.fn().mockResolvedValue({
    id: 'cred-1', host: 'example.com', port: 22,
    username: 'deploy', authMethod: 'password', password: 'secret',
  }),
} as unknown as CredentialManager;

const mockConfigManager = {
  getConfig: jest.fn(),
  getServerById: jest.fn(),
  toggleUploadOnSave: jest.fn(),
} as unknown as ProjectConfigManager;

const serverFixture = {
  id: 'srv-1', type: 'sftp',
  credentialId: 'cred-1', credentialName: 'deploy@prod',
  rootPath: '/var/www',
  mappings: [{ localPath: '/', remotePath: '' }],
  excludedPaths: [],
};

const configFixture = {
  defaultServerId: 'srv-1',
  uploadOnSave: true,
  servers: {
    Production: {
      id: 'srv-1',
      type: 'sftp',
      credentialId: 'cred-1',
      credentialName: 'deploy@prod',
      rootPath: '/var/www',
      mappings: [{ localPath: '/', remotePath: '' }],
      excludedPaths: [],
    },
  },
};

// Capture the onDidSaveTextDocument callback
let saveCallback: (doc: any) => void;
const mockDisposable = { dispose: jest.fn() };

// Mock execFile to simulate git check-ignore
const mockExecFile = child_process.execFile as unknown as jest.Mock;

function deps() {
  return { credentialManager: mockCredentialManager, configManager: mockConfigManager };
}

function createService() {
  return new UploadOnSaveService(deps());
}

function makeSavedDoc(fsPath: string) {
  return { uri: { fsPath }, fileName: fsPath };
}

describe('UploadOnSaveService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDateGuardCheck.mockResolvedValue([]);
    (vscode.workspace.onDidSaveTextDocument as jest.Mock).mockImplementation((cb: any) => {
      saveCallback = cb;
      return mockDisposable;
    });
    (vscode.workspace as any).workspaceFolders = [{ uri: { fsPath: '/workspace' } }];
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(configFixture);
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: serverFixture });
    mockResolve.mockReturnValue({ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' });
    mockUpload.mockResolvedValue({
      succeeded: [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
      failed: [], deleted: [], deleteFailed: [],
    });
    // Default: file is NOT ignored by git (exit code 1 = not ignored)
    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: (error: Error | null, stdout: string, stderr: string) => void) => {
      cb(Object.assign(new Error('not ignored'), { code: 1 }), '', '');
    });
  });

  it('registers an onDidSaveTextDocument listener', () => {
    const service = createService();
    const disposable = service.register();
    expect(vscode.workspace.onDidSaveTextDocument).toHaveBeenCalledWith(expect.any(Function));
    disposable.dispose();
  });

  it('returns a disposable that cleans up the listener', () => {
    const service = createService();
    const disposable = service.register();
    disposable.dispose();
    expect(mockDisposable.dispose).toHaveBeenCalled();
  });

  it('does nothing when uploadOnSave is false', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, uploadOnSave: false });
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('does nothing when uploadOnSave is undefined', async () => {
    const { uploadOnSave, ...configWithout } = configFixture;
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(configWithout);
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('does nothing when no config exists', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(null);
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('does nothing when default server is not found', async () => {
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue(undefined);
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('does nothing when server has no mappings', async () => {
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({
      name: 'Production',
      server: { ...serverFixture, mappings: [] },
    });
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('does nothing when file is outside workspace', async () => {
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/other-project/src/app.php'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('does nothing when PathResolver throws (excluded file)', async () => {
    mockResolve.mockImplementation(() => { throw new Error('File is excluded: node_modules/foo.js'); });
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/node_modules/foo.js'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('does nothing when no workspace folders exist', async () => {
    (vscode.workspace as any).workspaceFolders = undefined;
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('uploads the saved file via orchestrator on successful save', async () => {
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(mockUpload).toHaveBeenCalledWith(
      [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
      expect.objectContaining({ password: 'secret' }),
      expect.any(Object),
      [],
      undefined,
      undefined,
      { interactive: false },
    );
  });

  it('shows status bar flash on successful upload', async () => {
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(vscode.window.setStatusBarMessage).toHaveBeenCalledWith(
      expect.stringContaining('app.php'),
      expect.any(Number),
    );
  });

  it('shows error notification on upload failure', async () => {
    mockUpload.mockResolvedValue({
      succeeded: [],
      failed: [{ localPath: '/workspace/src/app.php', error: 'Permission denied' }],
      deleted: [], deleteFailed: [],
    });
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('Permission denied'),
    );
  });

  it('shows error notification when orchestrator throws', async () => {
    mockUpload.mockRejectedValue(new Error('Connection refused'));
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('Connection refused'),
    );
  });

  it('shows the verification-required warning (not an error) when the background connect is refused (18a-1b)', async () => {
    mockDateGuardCheck.mockRejectedValue(new HostNotTrustedError('example.com', 22, 'unknown'));
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringMatching(/not yet trusted|verification required/i),
      'Test Connection'
    );
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('skips fileferry.json saves to avoid recursive triggers', async () => {
    const service = createService();
    service.register();

    await saveCallback(makeSavedDoc('/workspace/.vscode/fileferry.json'));

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('skips a link on an FTP server and says so (register B-03)', async () => {
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: { ...serverFixture, type: 'ftp' } });
    const findLinked = jest.spyOn(remoteLinks, 'findLinkedItems').mockImplementation(async (_transfer, items) => items);
    createService().register();

    await saveCallback(makeSavedDoc('/workspace/src/app.php'));

    expect(mockUpload).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('is a link on the server'));
    findLinked.mockRestore();
  });

  describe('file date guard', () => {
    it('skips upload and warns when remote file is newer', async () => {
      mockDateGuardCheck.mockResolvedValue([
        { localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' },
      ]);
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockUpload).not.toHaveBeenCalled();
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('newer on the remote')
      );
    });

    it('uploads normally when date guard returns no conflicts', async () => {
      mockDateGuardCheck.mockResolvedValue([]);
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockUpload).toHaveBeenCalled();
    });

    it('still uploads when date guard check throws (non-blocking)', async () => {
      mockDateGuardCheck.mockRejectedValue(new Error('Connection timeout'));
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockUpload).toHaveBeenCalled();
    });

    it('skips date guard entirely when config.fileDateGuard is false', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, fileDateGuard: false });
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockDateGuardCheck).not.toHaveBeenCalled();
      expect(mockUpload).toHaveBeenCalled();
    });

    it('runs date guard when config.fileDateGuard is undefined (default on)', async () => {
      const noFlag = { ...configFixture };
      delete (noFlag as any).fileDateGuard;
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(noFlag);
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockDateGuardCheck).toHaveBeenCalled();
    });
  });

  describe('gitignore respect', () => {
    it('does not upload files ignored by git', async () => {
      // exit code 0 = file IS ignored
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: (error: Error | null, stdout: string, stderr: string) => void) => {
        cb(null, '/workspace/vendor/autoload.php\n', '');
      });
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/vendor/autoload.php'));

      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('uploads files not ignored by git', async () => {
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockUpload).toHaveBeenCalled();
    });

    it('calls git check-ignore with the correct file path', async () => {
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockExecFile).toHaveBeenCalledWith(
        'git',
        ['check-ignore', '-q', '/workspace/src/app.php'],
        { cwd: '/workspace' },
        expect.any(Function),
      );
    });

    it('still uploads when git check-ignore errors unexpectedly', async () => {
      // e.g. git not installed — don't block uploads
      mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: (error: Error | null, stdout: string, stderr: string) => void) => {
        cb(Object.assign(new Error('git not found'), { code: 127 }), '', '');
      });
      const service = createService();
      service.register();

      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockUpload).toHaveBeenCalled();
    });
  });

  describe('dry run mode', () => {
    it('does nothing when dryRun is true and uploadOnSave is true', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, dryRun: true, uploadOnSave: true });
      const service = createService();
      service.register();
      await saveCallback(makeSavedDoc('/workspace/src/app.php'));
      expect(mockUpload).not.toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });
  });

  describe('upload history', () => {
    it('logs history entry after successful upload-on-save', async () => {
      const service = createService();
      service.register();
      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockSummaryToHistoryEntries).toHaveBeenCalledWith(
        expect.objectContaining({ succeeded: expect.any(Array) }),
        'srv-1',
        'Production',
        expect.any(Number),
        'save'
      );
      expect(mockHistoryLog).toHaveBeenCalledWith([{ id: 'h-1' }]);
      expect(mockHistoryEnforceRetention).toHaveBeenCalled();
    });

    it('does not log history when upload fails with exception', async () => {
      mockUpload.mockRejectedValue(new Error('Connection refused'));
      const service = createService();
      service.register();
      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockHistoryLog).not.toHaveBeenCalled();
    });

    it('does not log history when historyMaxEntries is 0', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, historyMaxEntries: 0 });
      const service = createService();
      service.register();
      await saveCallback(makeSavedDoc('/workspace/src/app.php'));

      expect(mockHistoryLog).not.toHaveBeenCalled();
    });
  });
});

describe('UploadOnSaveService — per-server uploadOnSave override (feature 35a)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDateGuardCheck.mockResolvedValue([]);
    (vscode.workspace.onDidSaveTextDocument as jest.Mock).mockImplementation((cb: any) => {
      saveCallback = cb;
      return mockDisposable;
    });
    (vscode.workspace as any).workspaceFolders = [{ uri: { fsPath: '/workspace' } }];
    mockResolve.mockReturnValue({ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' });
    mockUpload.mockResolvedValue({ succeeded: [], failed: [], deleted: [], deleteFailed: [] });
    mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb: (error: Error | null, stdout: string, stderr: string) => void) => {
      cb(Object.assign(new Error('not ignored'), { code: 1 }), '', '');
    });
  });

  async function saveWith(projectToggle: boolean | undefined, serverOverride: boolean | undefined): Promise<void> {
    const server = { ...serverFixture, ...(serverOverride !== undefined ? { uploadOnSave: serverOverride } : {}) };
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
      defaultServerId: 'srv-1', uploadOnSave: projectToggle, servers: { Production: server },
    });
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server });
    createService().register();
    await saveCallback(makeSavedDoc('/workspace/src/app.php'));
  }

  it('uploads when the default server overrides ON while the project toggle is OFF', async () => {
    await saveWith(false, true);
    expect(mockUpload).toHaveBeenCalledTimes(1);
  });

  it('does not upload when the default server overrides OFF while the project toggle is ON (switch-to-prod footgun)', async () => {
    await saveWith(true, false);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('inherits the project toggle when the server has no override', async () => {
    await saveWith(true, undefined);
    expect(mockUpload).toHaveBeenCalledTimes(1);
    mockUpload.mockClear();
    await saveWith(false, undefined);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('with no default server resolvable, an ON project toggle still leads to the no-server skip, never a crash', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: 'missing', uploadOnSave: true, servers: {} });
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue(undefined);
    createService().register();
    await saveCallback(makeSavedDoc('/workspace/src/app.php'));
    expect(mockUpload).not.toHaveBeenCalled();
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });
});
