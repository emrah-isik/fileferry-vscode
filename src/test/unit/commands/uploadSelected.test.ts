import * as vscode from 'vscode';

// --- Module mocks (hoisted) ---
jest.mock('../../../scm/ScmResourceResolver');
jest.mock('../../../path/PathResolver');
jest.mock('../../../services/UploadOrchestratorV2');
jest.mock('../../../transferServiceFactory');
jest.mock('../../../services/FileDateGuard');
jest.mock('../../../services/BackupService');
jest.mock('../../../services/DryRunReporter');
jest.mock('../../../services/UploadHistoryService');
jest.mock('../../../services/summaryToHistoryEntries');
jest.mock('../../../commands/localHooksFirst', () => ({
  ...jest.requireActual('../../../commands/localHooksFirst'), runLocalHooksFirst: jest.fn(),
}));

import { ScmResourceResolver } from '../../../scm/ScmResourceResolver';
import { PathResolver } from '../../../path/PathResolver';
import { UploadOrchestratorV2 } from '../../../services/UploadOrchestratorV2';
import { createTransferService } from '../../../transferServiceFactory';
import { FileDateGuard } from '../../../services/FileDateGuard';
import { BackupService } from '../../../services/BackupService';
import { DryRunReporter } from '../../../services/DryRunReporter';
import { runLocalHooksFirst } from '../../../commands/localHooksFirst';
import { uploadSelected } from '../../../commands/uploadSelected';
import { UploadHistoryService } from '../../../services/UploadHistoryService';
import { summaryToHistoryEntries } from '../../../services/summaryToHistoryEntries';
import type { CredentialManager } from '../../../storage/CredentialManager';
import type { ProjectConfigManager } from '../../../storage/ProjectConfigManager';

const mockResolve = jest.fn();
const mockResolveAll = jest.fn();
const mockUpload = jest.fn().mockResolvedValue({ succeeded: [], failed: [], deleted: [], deleteFailed: [] });
const mockDateGuardCheck = jest.fn().mockResolvedValue([]);
const mockPartition = jest.fn().mockResolvedValue({ toUpload: [], skipped: [] });
const mockBackup = jest.fn().mockResolvedValue(undefined);
const mockCleanup = jest.fn().mockResolvedValue(undefined);
const mockDryRunReport = jest.fn();
const mockHistoryLog = jest.fn().mockResolvedValue(undefined);
const mockHistoryEnforceRetention = jest.fn().mockResolvedValue(undefined);
const mockSummaryToHistoryEntries = summaryToHistoryEntries as jest.Mock;
mockSummaryToHistoryEntries.mockReturnValue([{ id: 'h-1' }]);

(ScmResourceResolver as jest.Mock).mockImplementation(() => ({ resolve: mockResolve }));
// A selection of several files goes through resolveDeployable. Unless a test
// says otherwise nothing in it is excluded, and mockResolveAll gives the items.
const mockResolveDeployable = jest.fn();
const nothingExcluded = (...parameters: unknown[]) => ({ items: mockResolveAll(...parameters), excludedPaths: [] });
(PathResolver as jest.Mock).mockImplementation(() => ({
  resolveAll: mockResolveAll,
  resolveDeployable: (localPaths: string[], ...rest: unknown[]) =>
    (localPaths.length === 0 ? { items: [], excludedPaths: [] } : mockResolveDeployable(localPaths, ...rest)),
}));
(UploadOrchestratorV2 as jest.Mock).mockImplementation(() => ({ upload: mockUpload }));

const sentinelTransfer = { connect: jest.fn(), disconnect: jest.fn() };
(createTransferService as jest.Mock).mockReturnValue(sentinelTransfer);
(FileDateGuard as jest.Mock).mockImplementation(() => ({ check: mockDateGuardCheck, partitionByNewerLocal: mockPartition }));
(BackupService as unknown as jest.Mock).mockImplementation(() => ({ backup: mockBackup, cleanup: mockCleanup }));
(DryRunReporter as jest.Mock).mockImplementation(() => ({ report: mockDryRunReport }));
(UploadHistoryService as jest.Mock).mockImplementation(() => ({ log: mockHistoryLog, enforceRetention: mockHistoryEnforceRetention }));

const mockCredentialManager = {
  getWithSecret: jest.fn().mockResolvedValue({
    id: 'cred-1', host: 'example.com', port: 22,
    username: 'deploy', authMethod: 'password', password: 'secret',
  }),
} as unknown as CredentialManager;

const mockConfigManager = {
  getServerHooks: jest.fn().mockResolvedValue(undefined),
  getConfig: jest.fn(),
  getServerById: jest.fn(),
} as unknown as ProjectConfigManager;

const mockContext = {
  globalState: { get: jest.fn().mockReturnValue(false), update: jest.fn() },
} as unknown as vscode.ExtensionContext;

const mockOutput = {
  appendLine: jest.fn(),
  show: jest.fn(),
} as unknown as vscode.OutputChannel;

const serverFixture = {
  id: 'srv-1',
  type: 'sftp',
  credentialId: 'cred-1',
  credentialName: 'deploy@prod',
  rootPath: '/var/www',
  mappings: [{ localPath: '/', remotePath: '' }],
  excludedPaths: [],
};

const configFixture = {
  defaultServerId: 'srv-1',
  uploadOnSave: false,
  servers: {
    Production: serverFixture,
  },
};

const resource = { resourceUri: vscode.Uri.file('/workspace/src/app.php') } as any;

function dependencies() {
  return { credentialManager: mockCredentialManager, configManager: mockConfigManager, context: mockContext, output: mockOutput };
}

// Feature 36: the upload confirmation is a QuickPick; resolve it with the row
// carrying the given label (undefined = Escape / focus loss).
function pickConfirmation(label: string | undefined): void {
  (vscode.window.showQuickPick as jest.Mock).mockImplementation(async (items: Array<{ label: string }>) =>
    label === undefined ? undefined : items.find(item => item.label === label)
  );
}

const mockLocalHooksFirst = runLocalHooksFirst as jest.Mock;
// Nothing to run first: what the real one returns without local hooks.
const noLocalHooks = async (options: any) =>
  ({ proceed: true, ranCount: 0, remainingHooks: options.hooks, output: options.output });

describe('uploadSelected command', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLocalHooksFirst.mockImplementation(noLocalHooks);
    mockResolveDeployable.mockReset().mockImplementation(nothingExcluded);
    mockDateGuardCheck.mockResolvedValue([]);
    mockPartition.mockResolvedValue({
      toUpload: [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
      skipped: [],
    });
    mockResolve.mockReturnValue({ toUpload: ['/workspace/src/app.php'], toDelete: [] });
    mockResolveAll.mockReturnValue([{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }]);
    mockUpload.mockResolvedValue({ succeeded: [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }], failed: [], deleted: [], deleteFailed: [] });
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(configFixture);
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: serverFixture });
    (vscode.workspace as any).workspaceFolders = [{ uri: vscode.Uri.file('/workspace') }];
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue(undefined);
    (vscode.window.showErrorMessage as jest.Mock).mockResolvedValue(undefined);
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue(undefined);
    pickConfirmation('Upload');
    (vscode.window.withProgress as any) = jest.fn().mockImplementation(
      (_opts: any, task: (p: any, token: any) => Promise<any>) => task({ report: jest.fn() }, { isCancellationRequested: false, onCancellationRequested: jest.fn() })
    );
  });

  it('shows warning when no files are resolved (toUpload and toDelete both empty)', async () => {
    mockResolve.mockReturnValue({ toUpload: [], toDelete: [] });
    await uploadSelected(resource, undefined, dependencies());
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('No files selected')
    );
  });

  it('shows error when project config is missing', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(null);
    await uploadSelected(resource, undefined, dependencies());
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('No project configuration')
    );
  });

  it('shows error when default server is not found', async () => {
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue(undefined);
    await uploadSelected(resource, undefined, dependencies());
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('Default server not found')
    );
  });

  it('cancels upload when user dismisses confirmation', async () => {
    pickConfirmation('Cancel');
    await uploadSelected(resource, undefined, dependencies());
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('constructs the orchestrator with the transport matching the server type (SFTP)', async () => {
    await uploadSelected(resource, undefined, dependencies());
    expect(createTransferService).toHaveBeenCalledWith('sftp');
    expect(UploadOrchestratorV2).toHaveBeenCalledWith(sentinelTransfer);
  });

  it('routes an FTP server through the FTP transport, not SFTP', async () => {
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({
      name: 'Production',
      server: { ...serverFixture, type: 'ftp' },
    });
    await uploadSelected(resource, undefined, dependencies());
    expect(createTransferService).toHaveBeenCalledWith('ftp');
  });

  it('calls UploadOrchestratorV2 with resolved upload items', async () => {
    await uploadSelected(resource, undefined, dependencies());
    expect(mockUpload).toHaveBeenCalledWith(
      [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
      expect.objectContaining({ password: 'secret' }),
      expect.any(Object),
      [],
      expect.objectContaining({ isCancellationRequested: false }),
      expect.objectContaining({ workspaceRoot: expect.any(String), isTrusted: expect.any(Boolean) })
    );
  });

  it('shows success notification after upload', async () => {
    await uploadSelected(resource, undefined, dependencies());
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('1 file'),
      'Show History'
    );
  });

  it('shows partial-failure notification when some files fail', async () => {
    mockUpload.mockResolvedValue({
      succeeded: [],
      failed: [{ localPath: '/workspace/src/app.php', error: 'Permission denied' }],
      deleted: [],
      deleteFailed: [],
    });
    await uploadSelected(resource, undefined, dependencies());
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('1 file'),
      'Show Log',
      'Show History'
    );
  });

  describe('deletion flow', () => {
    beforeEach(() => {
      mockResolve.mockReturnValue({
        toUpload: [],
        toDelete: ['/workspace/src/deleted.php'],
      });
      mockResolveAll
        .mockReturnValueOnce([]) // upload items
        .mockReturnValueOnce([{ localPath: '/workspace/src/deleted.php', remotePath: '/var/www/src/deleted.php' }]); // delete items
      mockUpload.mockResolvedValue({ succeeded: [], failed: [], deleted: ['/var/www/src/deleted.php'], deleteFailed: [] });
      pickConfirmation('Proceed');
    });

    it('passes remote delete paths to orchestrator', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).toHaveBeenCalledWith(
        [],
        expect.objectContaining({ password: 'secret' }),
        expect.any(Object),
        ['/var/www/src/deleted.php'],
        expect.objectContaining({ isCancellationRequested: false }),
        expect.objectContaining({ workspaceRoot: expect.any(String) })
      );
    });

    it('always shows confirmation dialog when deletions present, even if suppressed', async () => {
      (mockContext.globalState.get as jest.Mock).mockReturnValue(true);
      pickConfirmation('Proceed');
      await uploadSelected(resource, undefined, dependencies());
      expect(vscode.window.showQuickPick).toHaveBeenCalled();
      expect(mockUpload).toHaveBeenCalled();
    });

    it('cancels when user declines deletion confirmation', async () => {
      pickConfirmation('Cancel');
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('shows error notification when deletions fail', async () => {
      mockUpload.mockResolvedValue({
        succeeded: [], failed: [], deleted: [],
        deleteFailed: [{ remotePath: '/var/www/src/deleted.php', error: 'Permission denied' }],
      });
      await uploadSelected(resource, undefined, dependencies());
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
        expect.stringContaining('1 file'),
        'Show Log',
        'Show History'
      );
    });

    it('shows success notification when all deletions succeed', async () => {
      mockUpload.mockResolvedValue({
        succeeded: [], failed: [], deleted: ['/var/www/src/deleted.php'], deleteFailed: [],
      });
      await uploadSelected(resource, undefined, dependencies());
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('deleted'),
        'Show History'
      );
    });
  });

  describe('force upload excluded files', () => {
    it('prompts user when resolveAll throws an exclusion error', async () => {
      mockResolveAll.mockImplementation(() => { throw new Error('File is excluded: /workspace/debug.log'); });
      pickConfirmation(undefined);
      await uploadSelected(resource, undefined, dependencies());
      const [items, options] = (vscode.window.showQuickPick as jest.Mock).mock.calls[0];
      expect(options.title).toContain('excluded');
      expect(items.map((item: { label: string }) => item.label)).toEqual(['Upload anyway', 'Cancel']);
    });

    it('retries with ignoreExclusions when user clicks "Upload Anyway"', async () => {
      mockResolveAll
        .mockImplementationOnce(() => { throw new Error('File is excluded: /workspace/debug.log'); })
        .mockReturnValueOnce([{ localPath: '/workspace/debug.log', remotePath: '/var/www/debug.log' }])
        .mockReturnValueOnce([]);
      pickConfirmation('Upload anyway');
      await uploadSelected(resource, undefined, dependencies());
      const secondCallConfig = mockResolveAll.mock.calls[1]?.[2];
      expect(secondCallConfig).toHaveProperty('ignoreExclusions', true);
      expect(mockUpload).toHaveBeenCalled();
    });

    it('does not upload when user dismisses the exclusion prompt', async () => {
      mockResolveAll.mockReset();
      mockResolveAll.mockImplementation(() => { throw new Error('File is excluded: /workspace/debug.log'); });
      pickConfirmation(undefined);
      (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue(undefined);
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).not.toHaveBeenCalled();
    });
  });

  // Register U-03: one excluded file in a folder used to offer "Upload anyway"
  // for that file, and accepting uploaded every excluded file of the selection.
  describe('excluded files in a selection of several files', () => {
    const kept = { localPath: '/workspace/app/x.php', remotePath: '/var/www/app/x.php' };

    beforeEach(() => {
      (mockContext.globalState.get as jest.Mock).mockReturnValue(false);
      mockResolve.mockReturnValue({
        toUpload: ['/workspace/app/.env', '/workspace/app/a.log', '/workspace/app/x.php'], toDelete: [],
      });
      mockResolveDeployable.mockReturnValue({
        items: [kept], excludedPaths: ['/workspace/app/.env', '/workspace/app/a.log'],
      });
    });

    it('uploads the other files and says in the confirmation how many are skipped', async () => {
      pickConfirmation('Upload');
      await uploadSelected(resource, undefined, dependencies());

      const [, options] = (vscode.window.showQuickPick as jest.Mock).mock.calls[0];
      expect(options.title).toBe('Upload 1 file to "Production"? 2 excluded files are skipped.');
      expect(mockUpload.mock.calls[0][0]).toEqual([kept]);
    });

    it('names the skipped files in the output', async () => {
      pickConfirmation('Upload');
      await uploadSelected(resource, undefined, dependencies());

      const lines = (mockOutput.appendLine as jest.Mock).mock.calls.map(call => call[0]).join('\n');
      expect(lines).toContain('/workspace/app/.env');
      expect(lines).toContain('/workspace/app/a.log');
    });

    it('uploads nothing and says so when every file is excluded', async () => {
      mockResolveDeployable.mockReturnValue({ items: [], excludedPaths: ['/workspace/app/.env', '/workspace/app/a.log'] });
      await uploadSelected(resource, undefined, dependencies());

      expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
      expect(mockUpload).not.toHaveBeenCalled();
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        'FileFerry: Nothing to upload. All 2 selected files match an excluded path.'
      );
    });
  });

  describe('active editor fallback', () => {
    it('uses activeTextEditor URI when called with no resource args', async () => {
      (vscode.window as any).activeTextEditor = {
        document: { uri: vscode.Uri.file('/workspace/src/app.php') },
      };
      mockResolve.mockReturnValue({ toUpload: ['/workspace/src/app.php'], toDelete: [] });
      await uploadSelected(undefined, undefined, dependencies());
      expect(mockResolve).toHaveBeenCalledWith(
        expect.objectContaining({ resourceUri: expect.objectContaining({ fsPath: '/workspace/src/app.php' }) }),
        undefined
      );
    });

    it('shows warning when no resource args and no active editor', async () => {
      (vscode.window as any).activeTextEditor = undefined;
      mockResolve.mockReturnValue({ toUpload: [], toDelete: [] });
      await uploadSelected(undefined, undefined, dependencies());
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('No files selected')
      );
    });
  });

  it("runs hooks in the user's own shell", async () => {
    (vscode.env as { shell?: string }).shell = '/usr/bin/zsh';
    await uploadSelected(resource, undefined, dependencies());
    (vscode.env as { shell?: string }).shell = undefined;
    expect(mockUpload.mock.calls[0][5].shell).toBe('/usr/bin/zsh');
  });

  describe('links on an FTP server (register B-03)', () => {
    const listing = [{ name: 'app.php', type: 'l' }];
    const answerLinkQuestion = (label: string) => (vscode.window.showQuickPick as jest.Mock).mockImplementation(
      async (items: Array<{ label: string }>) => items.find(row => row.label === label) ?? items.find(row => row.label === 'Upload')
    );
    const linkQuestions = () => (vscode.window.showQuickPick as jest.Mock).mock.calls.filter(call => /is a link on/.test(call[1]?.title ?? ''));

    beforeEach(() => {
      (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: { ...serverFixture, type: 'ftp' } });
      (createTransferService as jest.Mock).mockReturnValue({ ...sentinelTransfer, listDirectoryDetailed: jest.fn().mockResolvedValue(listing) });
    });
    afterEach(() => (createTransferService as jest.Mock).mockReturnValue(sentinelTransfer));

    it('uploads nothing when the user keeps the link, also with confirmations suppressed', async () => {
      (mockContext.globalState.get as jest.Mock).mockReturnValueOnce(true);
      answerLinkQuestion('Cancel');
      await uploadSelected(resource, undefined, dependencies());
      expect(linkQuestions()).toHaveLength(1);
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('uploads when the user agrees to replace the link', async () => {
      answerLinkQuestion('Replace link');
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).toHaveBeenCalled();
    });

    it('does not ask over SFTP', async () => {
      (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: serverFixture });
      await uploadSelected(resource, undefined, dependencies());
      expect(linkQuestions()).toHaveLength(0);
      expect(mockUpload).toHaveBeenCalled();
    });
  });

  describe('file date guard', () => {
    it('proceeds with upload when no remote files are newer', async () => {
      mockDateGuardCheck.mockResolvedValue([]);
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).toHaveBeenCalled();
    });

    it('warns user when remote files are newer and aborts on dismiss', async () => {
      mockDateGuardCheck.mockResolvedValue([
        { localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' },
      ]);
      // The upload confirmation is answered, then the date-guard pick is dismissed.
      (vscode.window.showQuickPick as jest.Mock).mockImplementation(async (items: Array<{ label: string }>, options: { title?: string }) =>
        /newer on/.test(options?.title ?? '') ? undefined : items.find(item => item.label === 'Upload')
      );
      await uploadSelected(resource, undefined, dependencies());
      const dateGuardCall = (vscode.window.showQuickPick as jest.Mock).mock.calls.find(call => /newer on/.test(call[1]?.title ?? ''));
      expect(dateGuardCall).toBeDefined();
      expect(dateGuardCall[0].map((item: { label: string }) => item.label)).toEqual(['Overwrite', 'Cancel']);
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('uploads when user clicks Overwrite on date guard warning', async () => {
      mockDateGuardCheck.mockResolvedValue([
        { localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' },
      ]);
      (vscode.window.showQuickPick as jest.Mock).mockImplementation(async (items: Array<{ label: string }>) =>
        items.find(item => item.label === 'Overwrite') ?? items.find(item => item.label === 'Upload')
      );
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).toHaveBeenCalled();
    });

    it('passes credential and server timeOffsetMs to date guard check', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockDateGuardCheck).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ password: 'secret' }),
        undefined
      );
    });

    it('skips date guard entirely when config.fileDateGuard is false', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, fileDateGuard: false });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockDateGuardCheck).not.toHaveBeenCalled();
      expect(mockUpload).toHaveBeenCalled();
    });

    it('runs date guard when config.fileDateGuard is undefined (default on)', async () => {
      const noFlag = { ...configFixture };
      delete (noFlag as any).fileDateGuard;
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(noFlag);
      await uploadSelected(resource, undefined, dependencies());
      expect(mockDateGuardCheck).toHaveBeenCalled();
    });
  });

  describe('cancellation support', () => {
    it('passes cancellable: true to withProgress', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(vscode.window.withProgress).toHaveBeenCalledWith(
        expect.objectContaining({ cancellable: true }),
        expect.any(Function)
      );
    });

    it('forwards CancellationToken to orchestrator.upload', async () => {
      const fakeToken = { isCancellationRequested: false, onCancellationRequested: jest.fn() };
      (vscode.window.withProgress as any) = jest.fn().mockImplementation(
        (_opts: any, task: (p: any, token: any) => Promise<any>) => task({ report: jest.fn() }, fakeToken)
      );
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(Object),
        expect.any(Object),
        expect.any(Array),
        fakeToken,
        expect.objectContaining({ workspaceRoot: expect.any(String) })
      );
    });

    it('shows cancelled notification when transfer is cancelled', async () => {
      const fakeToken = { isCancellationRequested: true, onCancellationRequested: jest.fn() };
      (vscode.window.withProgress as any) = jest.fn().mockImplementation(
        (_opts: any, task: (p: any, token: any) => Promise<any>) => task({ report: jest.fn() }, fakeToken)
      );
      mockUpload.mockResolvedValue({
        succeeded: [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
        failed: [], deleted: [], deleteFailed: [],
        cancelled: [{ localPath: '/workspace/src/b.php', remotePath: '/var/www/src/b.php' }],
      });
      await uploadSelected(resource, undefined, dependencies());
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('cancelled')
      );
    });
  });

  describe('backup before overwrite', () => {
    it('runs cleanup and backup when backupBeforeOverwrite is true', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        ...configFixture,
        backupBeforeOverwrite: true,
        backupRetentionDays: 14,
        backupMaxSizeMB: 200,
      });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockCleanup).toHaveBeenCalledWith('/workspace', 14, 200);
      expect(mockBackup).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ password: 'secret' }),
        'Production',
        '/workspace'
      );
      expect(mockUpload).toHaveBeenCalled();
    });

    it('uses default retention (7) and max size (100) when not configured', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        ...configFixture,
        backupBeforeOverwrite: true,
      });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockCleanup).toHaveBeenCalledWith('/workspace', 7, 100);
    });

    it('skips backup when backupBeforeOverwrite is false', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        ...configFixture,
        backupBeforeOverwrite: false,
      });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockBackup).not.toHaveBeenCalled();
      expect(mockCleanup).not.toHaveBeenCalled();
      expect(mockUpload).toHaveBeenCalled();
    });

    it('skips backup when backupBeforeOverwrite is undefined', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockBackup).not.toHaveBeenCalled();
      expect(mockCleanup).not.toHaveBeenCalled();
    });

    it('runs backup after FileDateGuard but before upload', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        ...configFixture,
        backupBeforeOverwrite: true,
      });
      const callOrder: string[] = [];
      mockDateGuardCheck.mockImplementation(async () => { callOrder.push('dateGuard'); return []; });
      mockCleanup.mockImplementation(async () => { callOrder.push('cleanup'); });
      mockBackup.mockImplementation(async () => { callOrder.push('backup'); });
      mockUpload.mockImplementation(async () => { callOrder.push('upload'); return { succeeded: [], failed: [], deleted: [], deleteFailed: [] }; });

      await uploadSelected(resource, undefined, dependencies());

      expect(callOrder).toEqual(['dateGuard', 'cleanup', 'backup', 'upload']);
    });

    it('reports all three progress stages in order when backup is enabled', async () => {
      const mockReport = jest.fn();
      (vscode.window.withProgress as any) = jest.fn().mockImplementation(
        (_opts: any, task: (p: any, token: any) => Promise<any>) =>
          task({ report: mockReport }, { isCancellationRequested: false, onCancellationRequested: jest.fn() })
      );
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        ...configFixture,
        backupBeforeOverwrite: true,
      });
      await uploadSelected(resource, undefined, dependencies());
      const messages = mockReport.mock.calls.map((c: any[]) => c[0].message);
      expect(messages).toEqual([
        'Checking remote files...',
        'Backing up remote files...',
        'Uploading...',
      ]);
    });

    it('reports "Checking remote files..." then "Uploading..." when backup is disabled', async () => {
      const mockReport = jest.fn();
      (vscode.window.withProgress as any) = jest.fn().mockImplementation(
        (_opts: any, task: (p: any, token: any) => Promise<any>) =>
          task({ report: mockReport }, { isCancellationRequested: false, onCancellationRequested: jest.fn() })
      );
      await uploadSelected(resource, undefined, dependencies());
      const messages = mockReport.mock.calls.map((c: any[]) => c[0].message);
      expect(messages).toEqual([
        'Checking remote files...',
        'Uploading...',
      ]);
    });

    it('skips "Checking remote files..." when fileDateGuard is false', async () => {
      const mockReport = jest.fn();
      (vscode.window.withProgress as any) = jest.fn().mockImplementation(
        (_opts: any, task: (p: any, token: any) => Promise<any>) =>
          task({ report: mockReport }, { isCancellationRequested: false, onCancellationRequested: jest.fn() })
      );
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        ...configFixture,
        fileDateGuard: false,
      });
      await uploadSelected(resource, undefined, dependencies());
      const messages = mockReport.mock.calls.map((c: any[]) => c[0].message);
      expect(messages).toEqual(['Uploading...']);
    });
  });

  describe('dry run mode', () => {
    beforeEach(() => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, dryRun: true });
    });

    it('calls DryRunReporter.report() when dryRun is true', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockDryRunReport).toHaveBeenCalledWith([
        expect.objectContaining({ serverName: 'Production' }),
      ]);
    });

    it('does NOT call UploadOrchestratorV2.upload() when dryRun is true', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('does NOT call FileDateGuard.check() when dryRun is true', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockDateGuardCheck).not.toHaveBeenCalled();
    });

    it('does NOT call BackupService.backup() when dryRun is true', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, dryRun: true, backupBeforeOverwrite: true });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockBackup).not.toHaveBeenCalled();
    });

    it('shows informational dry run notification', async () => {
      (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue(undefined);
      await uploadSelected(resource, undefined, dependencies());
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('dry run'),
        'Show Log'
      );
    });

    it('runs normal upload flow when dryRun is false', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, dryRun: false });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockUpload).toHaveBeenCalled();
      expect(mockDryRunReport).not.toHaveBeenCalled();
    });
  });

  describe('upload only newer', () => {
    function onlyNewer() {
      return { onlyNewer: true };
    }

    it('runs partitionByNewerLocal with credential and server timeOffsetMs', async () => {
      await uploadSelected(resource, undefined, dependencies(), onlyNewer());
      expect(mockPartition).toHaveBeenCalledWith(
        [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
        expect.objectContaining({ password: 'secret' }),
        undefined
      );
    });

    it('uploads only the toUpload subset returned by the partition', async () => {
      mockPartition.mockResolvedValue({
        toUpload: [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
        skipped: [
          { item: { localPath: '/workspace/src/old.php', remotePath: '/var/www/src/old.php' }, remoteMtimeMs: 1, reason: 'remote-newer' },
        ],
      });
      await uploadSelected(resource, undefined, dependencies(), onlyNewer());
      expect(mockUpload).toHaveBeenCalledWith(
        [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
        expect.objectContaining({ password: 'secret' }),
        expect.any(Object),
        [],
        expect.anything(),
        expect.objectContaining({ workspaceRoot: expect.any(String) })
      );
    });

    it('does not run the file date guard when onlyNewer is set', async () => {
      await uploadSelected(resource, undefined, dependencies(), onlyNewer());
      expect(mockDateGuardCheck).not.toHaveBeenCalled();
    });

    it('shows up-to-date message and does not upload when nothing remains', async () => {
      mockPartition.mockResolvedValue({
        toUpload: [],
        skipped: [
          { item: { localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }, remoteMtimeMs: 1, reason: 'same-age' },
        ],
      });
      await uploadSelected(resource, undefined, dependencies(), onlyNewer());
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('up to date')
      );
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('writes skipped files to the output channel', async () => {
      mockPartition.mockResolvedValue({
        toUpload: [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
        skipped: [
          { item: { localPath: '/workspace/src/old.php', remotePath: '/var/www/src/old.php' }, remoteMtimeMs: 1, reason: 'remote-newer' },
        ],
      });
      await uploadSelected(resource, undefined, dependencies(), onlyNewer());
      const lines = (mockOutput.appendLine as jest.Mock).mock.calls.map(c => c[0]).join('\n');
      expect(lines).toContain('/var/www/src/old.php');
      expect(lines).toContain('remote-newer');
    });

    describe('with local pre-deploy hooks (register M2-1)', () => {
      const build = { command: 'npm run build', location: 'local' };
      const hooks = { preDeploy: [build], postDeploy: [] };
      const maskedOutput = { appendLine: jest.fn() };
      const messages = () => (vscode.window.showInformationMessage as jest.Mock).mock.calls.map(call => call[0]).join('\n');

      beforeEach(() => {
        (mockConfigManager.getServerHooks as jest.Mock).mockResolvedValueOnce(hooks);
        mockLocalHooksFirst.mockResolvedValue({
          proceed: true, ranCount: 1, remainingHooks: { preDeploy: [], postDeploy: [] }, output: maskedOutput,
        });
      });

      it('runs them before it compares, and not again', async () => {
        await uploadSelected(resource, undefined, dependencies(), onlyNewer());
        expect(mockLocalHooksFirst).toHaveBeenCalledWith(expect.objectContaining({ hooks, label: 'Production' }));
        expect(mockLocalHooksFirst.mock.invocationCallOrder[0]).toBeLessThan(mockPartition.mock.invocationCallOrder[0]);
        expect(mockUpload.mock.calls[0][5]).toMatchObject({ localPreDeployHooksDone: true, output: maskedOutput });
      });

      it('compares nothing when they were declined or failed', async () => {
        mockLocalHooksFirst.mockResolvedValue({ proceed: false, ranCount: 0, remainingHooks: hooks, output: maskedOutput });
        await uploadSelected(resource, undefined, dependencies(), onlyNewer());
        expect(mockPartition).not.toHaveBeenCalled();
        expect(mockUpload).not.toHaveBeenCalled();
      });

      it('says that they have run when everything is up to date', async () => {
        mockPartition.mockResolvedValue({ toUpload: [], skipped: [] });
        await uploadSelected(resource, undefined, dependencies(), onlyNewer());
        expect(messages()).toMatch(/up to date.*The local command has run\./);
      });

      it('says that they have run when the upload is cancelled', async () => {
        pickConfirmation(undefined);
        await uploadSelected(resource, undefined, dependencies(), onlyNewer());
        expect(messages()).toContain('Cancelled. The local command has run, nothing was deployed.');
        expect(mockUpload).not.toHaveBeenCalled();
      });

      it('says that they were not run in a dry run', async () => {
        (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, dryRun: true });
        mockLocalHooksFirst.mockImplementation(noLocalHooks);
        await uploadSelected(resource, undefined, dependencies(), onlyNewer());
        expect(messages()).toContain('The local pre-deploy command was not run, so the real list may differ.');
      });

      it('leaves other uploads as they were: one question, hooks run by the deploy', async () => {
        await uploadSelected(resource, undefined, dependencies());
        expect(mockLocalHooksFirst).not.toHaveBeenCalled();
        expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1);
        expect(mockUpload.mock.calls[0][5].localPreDeployHooksDone).toBeFalsy();
      });
    });

    it('does not run the partition when onlyNewer is not set', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockPartition).not.toHaveBeenCalled();
    });

    it('partitions before the dry-run report and reports only the surviving items', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, dryRun: true });
      mockPartition.mockResolvedValue({
        toUpload: [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
        skipped: [
          { item: { localPath: '/workspace/src/old.php', remotePath: '/var/www/src/old.php' }, remoteMtimeMs: 1, reason: 'same-age' },
        ],
      });
      await uploadSelected(resource, undefined, dependencies(), onlyNewer());
      expect(mockPartition).toHaveBeenCalled();
      expect(mockDryRunReport).toHaveBeenCalledWith([
        expect.objectContaining({
          uploadItems: [{ localPath: '/workspace/src/app.php', remotePath: '/var/www/src/app.php' }],
        }),
      ]);
      expect(mockUpload).not.toHaveBeenCalled();
    });
  });

  describe('upload history', () => {
    it('logs history entries after successful upload', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockSummaryToHistoryEntries).toHaveBeenCalledWith(
        expect.objectContaining({ succeeded: expect.any(Array) }),
        'srv-1',
        'Production',
        expect.any(Number),
        'manual'
      );
      expect(mockHistoryLog).toHaveBeenCalledWith([{ id: 'h-1' }]);
      expect(mockHistoryEnforceRetention).toHaveBeenCalled();
    });

    it('logs history entries even when some files fail', async () => {
      mockUpload.mockResolvedValue({
        succeeded: [],
        failed: [{ localPath: '/workspace/src/app.php', error: 'Permission denied' }],
        deleted: [], deleteFailed: [],
      });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockHistoryLog).toHaveBeenCalled();
    });

    it('does not log history during dry run', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, dryRun: true });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockHistoryLog).not.toHaveBeenCalled();
    });

    it('does not log history when historyMaxEntries is 0', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, historyMaxEntries: 0 });
      await uploadSelected(resource, undefined, dependencies());
      expect(mockHistoryLog).not.toHaveBeenCalled();
    });
  });

  describe('FTPS type drop (feature 35 pre-work)', () => {
    const ftpsServer = { ...serverFixture, type: 'ftps' };
    const carriesType = expect.objectContaining({ type: 'ftps', host: 'example.com', password: 'secret' });

    beforeEach(() => {
      (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: ftpsServer });
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        ...configFixture, backupBeforeOverwrite: true, servers: { Production: ftpsServer },
      });
    });

    it('hands the date guard, backup, and orchestrator a connect target carrying the server type', async () => {
      await uploadSelected(resource, undefined, dependencies());
      expect(mockDateGuardCheck.mock.calls[0][1]).toEqual(carriesType);
      expect(mockBackup.mock.calls[0][1]).toEqual(carriesType);
      expect(mockUpload.mock.calls[0][1]).toEqual(carriesType);
    });

    it('upload only newer: the partition connect target carries the server type too', async () => {
      await uploadSelected(resource, undefined, dependencies(), { onlyNewer: true });
      expect(mockPartition.mock.calls[0][1]).toEqual(carriesType);
    });
  });
});
