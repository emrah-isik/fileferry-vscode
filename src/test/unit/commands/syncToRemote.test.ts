import * as vscode from 'vscode';

// --- Module mocks (hoisted) ---
jest.mock('../../../path/PathResolver');
jest.mock('../../../sftpService');
jest.mock('../../../transferServiceFactory');
jest.mock('../../../services/UploadOrchestratorV2');
jest.mock('../../../services/BackupService');
jest.mock('../../../services/DryRunReporter');
jest.mock('../../../services/UploadHistoryService');
jest.mock('../../../services/summaryToHistoryEntries');
jest.mock('../../../services/SyncReconciler');
jest.mock('../../../services/SyncTreeWalker');
jest.mock('../../../uploadConfirmation');
jest.mock('../../../commands/localHooksFirst', () => ({
  ...jest.requireActual('../../../commands/localHooksFirst'), runLocalHooksFirst: jest.fn(),
}));
jest.mock('fs');

import * as fs from 'fs';
import { PathResolver } from '../../../path/PathResolver';
import { SftpService } from '../../../sftpService';
import { createTransferService } from '../../../transferServiceFactory';
import { UploadOrchestratorV2 } from '../../../services/UploadOrchestratorV2';
import { BackupService } from '../../../services/BackupService';
import { DryRunReporter } from '../../../services/DryRunReporter';
import { UploadHistoryService } from '../../../services/UploadHistoryService';
import { summaryToHistoryEntries } from '../../../services/summaryToHistoryEntries';
import { reconcile } from '../../../services/SyncReconciler';
import { walkLocalTree, walkRemoteTree } from '../../../services/SyncTreeWalker';
import { UploadConfirmation } from '../../../uploadConfirmation';
import { runLocalHooksFirst } from '../../../commands/localHooksFirst';
import { syncToRemote } from '../../../commands/syncToRemote';
import type { CredentialManager } from '../../../storage/CredentialManager';
import type { ProjectConfigManager } from '../../../storage/ProjectConfigManager';
import type { ProjectConfig, ProjectServer } from '../../../models/ProjectConfig';

const mockResolve = jest.fn().mockReturnValue({ localPath: '/workspace', remotePath: '/var/www' });
const mockResolveLocalPath = jest.fn().mockReturnValue('/workspace/x');
const mockConnect = jest.fn().mockResolvedValue(undefined);
const mockDisconnect = jest.fn().mockResolvedValue(undefined);
const mockUpload = jest.fn().mockResolvedValue({ succeeded: [], failed: [], deleted: [], deleteFailed: [] });
const mockBackup = jest.fn().mockResolvedValue(undefined);
const mockCleanup = jest.fn().mockResolvedValue(undefined);
const mockDryRunReport = jest.fn();
const mockHistoryLog = jest.fn().mockResolvedValue(undefined);
const mockEnforceRetention = jest.fn().mockResolvedValue(undefined);
const mockConfirm = jest.fn().mockResolvedValue(true);
const mockConfirmSyncDeletions = jest.fn().mockResolvedValue(true);

(PathResolver as jest.Mock).mockImplementation(() => ({
  resolve: mockResolve,
  resolveLocalPath: mockResolveLocalPath,
}));
(SftpService as jest.Mock).mockImplementation(() => ({ connect: mockConnect, disconnect: mockDisconnect }));
(createTransferService as jest.Mock).mockReturnValue({ connect: mockConnect, disconnect: mockDisconnect });
(UploadOrchestratorV2 as jest.Mock).mockImplementation(() => ({ upload: mockUpload }));
(BackupService as unknown as jest.Mock).mockImplementation(() => ({ backup: mockBackup, cleanup: mockCleanup }));
(DryRunReporter as jest.Mock).mockImplementation(() => ({ report: mockDryRunReport }));
(UploadHistoryService as jest.Mock).mockImplementation(() => ({
  log: mockHistoryLog,
  enforceRetention: mockEnforceRetention,
}));
(UploadConfirmation as jest.Mock).mockImplementation(() => ({
  confirm: mockConfirm,
  confirmSyncDeletions: mockConfirmSyncDeletions,
}));

const mockReconcile = reconcile as jest.Mock;
const mockWalkLocalTree = walkLocalTree as jest.Mock;
const mockWalkRemoteTree = walkRemoteTree as jest.Mock;
const mockSummaryToHistoryEntries = summaryToHistoryEntries as jest.Mock;
const mockCreateTransferService = createTransferService as jest.Mock;

const server: ProjectServer = {
  id: 'srv-1',
  type: 'sftp',
  credentialId: 'cred-1',
  credentialName: 'deploy@prod',
  rootPath: '/var/www',
  mappings: [{ localPath: '/', remotePath: '' }],
  excludedPaths: [],
  timeOffsetMs: 0,
};

function makeConfig(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return { defaultServerId: 'srv-1', servers: { Production: server }, ...overrides };
}

const uploadItem = { localPath: '/workspace/a.php', remotePath: '/var/www/a.php' };

const mockConfigManager = {
  getServerHooks: jest.fn().mockResolvedValue(undefined),
  getConfig: jest.fn(),
  getServerById: jest.fn().mockResolvedValue({ name: 'Production', server }),
} as unknown as ProjectConfigManager;

const mockCredentialManager = {
  getWithSecret: jest.fn().mockResolvedValue({ id: 'cred-1', password: 'secret' }),
} as unknown as CredentialManager;

const dependencies = {
  credentialManager: mockCredentialManager,
  configManager: mockConfigManager,
  context: { globalState: { get: jest.fn(), update: jest.fn() } },
  output: { appendLine: jest.fn(), show: jest.fn() },
} as any;

function planWith(overrides: {
  toUpload?: typeof uploadItem[];
  upToDate?: typeof uploadItem[];
  remoteExtras?: string[];
  skippedLinks?: typeof uploadItem[];
}) {
  return {
    toUpload: overrides.toUpload ?? [],
    upToDate: overrides.upToDate ?? [],
    remoteExtras: overrides.remoteExtras ?? [],
    skippedLinks: overrides.skippedLinks ?? [],
  };
}

const mockLocalHooksFirst = runLocalHooksFirst as jest.Mock;
// Nothing to run first: what the real one returns without local hooks.
const noLocalHooks = async (options: any) =>
  ({ proceed: true, ranCount: 0, remainingHooks: options.hooks, output: options.output });

describe('syncToRemote', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLocalHooksFirst.mockImplementation(noLocalHooks);
    mockResolve.mockReturnValue({ localPath: '/workspace', remotePath: '/var/www' });
    mockResolveLocalPath.mockReturnValue('/workspace/x');
    mockUpload.mockResolvedValue({ succeeded: [uploadItem], failed: [], deleted: [], deleteFailed: [] });
    mockWalkLocalTree.mockReturnValue([]);
    mockWalkRemoteTree.mockResolvedValue([]);
    mockCleanup.mockResolvedValue(undefined);
    (fs.statSync as jest.Mock).mockReturnValue({ mtimeMs: 1000 });
    mockCreateTransferService.mockReturnValue({ connect: mockConnect, disconnect: mockDisconnect });
    mockConfirm.mockResolvedValue(true);
    mockConfirmSyncDeletions.mockResolvedValue(true);
    mockSummaryToHistoryEntries.mockReturnValue([{ id: 'h-1' }]);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(makeConfig());
    (vscode.workspace as any).workspaceFolders = [{ uri: vscode.Uri.file('/workspace') }];
    (vscode.window.showInformationMessage as jest.Mock).mockResolvedValue(undefined);
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue(undefined);
    (vscode.window.showErrorMessage as jest.Mock).mockResolvedValue(undefined);
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue(undefined);
    (vscode.window.withProgress as any) = jest.fn().mockImplementation(
      (_opts: any, task: (p: any, token: any) => Promise<any>) =>
        task({ report: jest.fn() }, { isCancellationRequested: false, onCancellationRequested: jest.fn() })
    );
  });

  it('passes an empty delete list when delete-extras is OFF', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: false });

    await syncToRemote(dependencies);

    expect(mockUpload).toHaveBeenCalledTimes(1);
    expect(mockUpload.mock.calls[0][3]).toEqual([]); // deleteRemotePaths
  });

  it('passes the remote extras as the delete list when delete-extras is ON', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: true });

    await syncToRemote(dependencies);

    expect(mockUpload.mock.calls[0][3]).toEqual(['/var/www/stale.php']);
  });

  it('backs up each extra before deletion when syncBackupBeforeDelete is ON (default)', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: true });

    await syncToRemote(dependencies);

    expect(mockBackup).toHaveBeenCalledTimes(1);
    expect(mockBackup.mock.calls[0][0]).toEqual([{ localPath: '', remotePath: '/var/www/stale.php' }]);
    // Backed up strictly before the orchestrator deletes.
    expect(mockBackup.mock.invocationCallOrder[0]).toBeLessThan(mockUpload.mock.invocationCallOrder[0]);
  });

  it('does NOT back up before delete when syncBackupBeforeDelete is OFF', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(makeConfig({ syncBackupBeforeDelete: false }));
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: true });

    await syncToRemote(dependencies);

    expect(mockBackup).not.toHaveBeenCalled();
    expect(mockUpload.mock.calls[0][3]).toEqual(['/var/www/stale.php']);
  });

  it('never calls the orchestrator when the delete confirmation is declined', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: true });
    mockConfirmSyncDeletions.mockResolvedValue(false);

    await syncToRemote(dependencies);

    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockBackup).not.toHaveBeenCalled();
  });

  it('returns without uploading when the QuickPick is cancelled', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue(undefined);

    await syncToRemote(dependencies);

    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('dry-run reports uploads AND deletes and does not transfer', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(makeConfig({ dryRun: true }));
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: true });

    await syncToRemote(dependencies);

    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockDryRunReport).toHaveBeenCalledTimes(1);
    const reportedPlan = mockDryRunReport.mock.calls[0][0][0];
    expect(reportedPlan.uploadItems).toEqual([uploadItem]);
    expect(reportedPlan.deleteRemotePaths).toEqual(['/var/www/stale.php']);
  });

  it('throws rather than delete a path outside the mapped remote root (safety #5)', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/etc/passwd'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: true });

    await expect(syncToRemote(dependencies)).rejects.toThrow(/outside the mapped remote root/);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('logs history with the sync trigger', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] })); // no extras → no QuickPick

    await syncToRemote(dependencies);

    expect(mockUpload).toHaveBeenCalledTimes(1);
    const triggerArgument = mockSummaryToHistoryEntries.mock.calls[0][4];
    expect(triggerArgument).toBe('sync');
    expect(mockHistoryLog).toHaveBeenCalled();
  });

  it('reports a cancelled sync (deletes skipped by the orchestrator)', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: true });
    mockUpload.mockResolvedValue({
      succeeded: [], failed: [], deleted: [], deleteFailed: [], cancelled: [uploadItem],
    });

    await syncToRemote(dependencies);

    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('cancelled')
    );
  });

  // Register U-02: the walk returns what it has listed so far when it is
  // cancelled, and every file missing from that list looked new.
  it('does nothing when the comparison is cancelled', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/old.php'] }));
    (vscode.window.withProgress as jest.Mock).mockImplementationOnce(
      (_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>) => {
        const token = { isCancellationRequested: false };
        mockWalkRemoteTree.mockImplementationOnce(async () => { token.isCancellationRequested = true; return []; });
        return task({ report: jest.fn() }, token);
      }
    );

    await syncToRemote(dependencies);

    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockUpload).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      'FileFerry: Sync cancelled. Nothing was uploaded or deleted.'
    );
  });

  it('reports up-to-date and skips everything when there is nothing to do', async () => {
    mockReconcile.mockReturnValue(planWith({ upToDate: [uploadItem] }));

    await syncToRemote(dependencies);

    expect(mockUpload).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('up to date')
    );
  });

  it('connects for the remote walk via the transfer factory using the server type (FTP support)', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] }));

    await syncToRemote(dependencies);

    // The walk must honour the configured protocol, not hard-code SFTP.
    expect(mockCreateTransferService).toHaveBeenCalledWith('sftp');
    expect(SftpService).not.toHaveBeenCalled();
  });

  it('constructs the upload orchestrator with the factory transport, not hard-coded SFTP', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] }));

    await syncToRemote(dependencies);

    expect(UploadOrchestratorV2).toHaveBeenCalledWith(
      expect.objectContaining({ connect: expect.any(Function), disconnect: expect.any(Function) })
    );
    expect(SftpService).not.toHaveBeenCalled();
  });

  it('excludes .git and node_modules from the local and remote walks', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] }));

    await syncToRemote(dependencies);

    const localIgnored = mockWalkLocalTree.mock.calls[0][1] as Set<string>;
    expect(localIgnored).toBeInstanceOf(Set);
    expect(localIgnored.has('.git')).toBe(true);
    expect(localIgnored.has('node_modules')).toBe(true);

    const remoteIgnored = mockWalkRemoteTree.mock.calls[0][3] as Set<string>;
    expect(remoteIgnored).toBeInstanceOf(Set);
    expect(remoteIgnored.has('.git')).toBe(true);
    expect(remoteIgnored.has('node_modules')).toBe(true);
  });

  it("runs hooks in the user's own shell", async () => {
    (vscode.env as { shell?: string }).shell = '/usr/bin/zsh';
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] }));
    await syncToRemote(dependencies);
    (vscode.env as { shell?: string }).shell = undefined;
    expect(mockUpload.mock.calls[0][5].shell).toBe('/usr/bin/zsh');
  });

  describe('links on the server (register M2-3)', () => {
    const askedDate = async (remotePath: string): Promise<number | null> => mockWalkRemoteTree.mock.calls[0][4](remotePath);
    const transfer = { connect: mockConnect, disconnect: mockDisconnect, statType: jest.fn(), stat: jest.fn() };

    beforeEach(() => {
      mockReconcile.mockReturnValue(planWith({}));
      mockWalkLocalTree.mockReturnValue(['/workspace/.env']);
      mockResolve.mockReturnValue({ localPath: '/workspace/.env', remotePath: '/var/www/.env' });
      transfer.statType.mockReset().mockResolvedValue('-');
      transfer.stat.mockReset().mockResolvedValue({ mtime: new Date(900) });
      mockCreateTransferService.mockReturnValue(transfer);
    });

    it('takes the date of the real file, and asks only about links that have a local file', async () => {
      await syncToRemote(dependencies);
      await expect(askedDate('/var/www/.env')).resolves.toBe(900);
      await expect(askedDate('/var/www/other')).resolves.toBeNull();
      expect(transfer.stat).toHaveBeenCalledTimes(1);
    });

    it('has no date for a broken link, a link to a folder and a link that cannot be read', async () => {
      await syncToRemote(dependencies);
      transfer.statType.mockResolvedValueOnce(null).mockResolvedValueOnce('d');
      await expect(askedDate('/var/www/.env')).resolves.toBeNull();
      await expect(askedDate('/var/www/.env')).resolves.toBeNull();
      transfer.stat.mockRejectedValueOnce(new Error('Permission denied'));
      await expect(askedDate('/var/www/.env')).resolves.toBeNull();
    });

    it('has no date over FTP, which only reports that of the link', async () => {
      (mockConfigManager.getServerById as jest.Mock).mockResolvedValueOnce({ name: 'Production', server: { ...server, type: 'ftp' } });
      await syncToRemote(dependencies);
      await expect(askedDate('/var/www/.env')).resolves.toBeNull();
      expect(transfer.stat).not.toHaveBeenCalled();
    });

    it('names the files it held back, also when nothing else is to be done', async () => {
      mockReconcile.mockReturnValue(planWith({ skippedLinks: [uploadItem] }));
      await syncToRemote(dependencies);
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('1 file(s) not uploaded'));
      expect(dependencies.output.appendLine).toHaveBeenCalledWith(expect.stringContaining('/var/www/a.php'));
      expect(mockUpload).not.toHaveBeenCalled();
    });
  });

  describe('local pre-deploy hooks (register U-14)', () => {
    const hooks = { preDeploy: [{ command: 'npm run build', location: 'local' }], postDeploy: [{ command: 'up', location: 'remote' }] };
    const remainingHooks = { preDeploy: [], postDeploy: hooks.postDeploy };
    const maskedOutput = { appendLine: jest.fn() };
    const messages = () => (vscode.window.showInformationMessage as jest.Mock).mock.calls.map(call => call[0]).join('\n');

    beforeEach(() => {
      (mockConfigManager.getServerHooks as jest.Mock).mockResolvedValueOnce(hooks);
      mockLocalHooksFirst.mockResolvedValue({ proceed: true, ranCount: 1, remainingHooks, output: maskedOutput });
      mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] }));
    });

    it('run before the local files are read and before connecting, and not again', async () => {
      await syncToRemote(dependencies);
      const order = mockLocalHooksFirst.mock.invocationCallOrder[0];
      expect(order).toBeLessThan(mockWalkLocalTree.mock.invocationCallOrder[0]);
      expect(order).toBeLessThan(mockConnect.mock.invocationCallOrder[0]);
      expect(mockUpload.mock.calls[0][5]).toMatchObject({ localPreDeployHooksDone: true, output: maskedOutput });
    });

    it('leave only the later hooks for the deploy confirmation', async () => {
      await syncToRemote(dependencies);
      expect(mockConfirm).toHaveBeenCalledWith('srv-1', 1, 'Production', remainingHooks);
    });

    it('stop the sync when they were declined or failed', async () => {
      mockLocalHooksFirst.mockResolvedValue({ proceed: false, ranCount: 0, remainingHooks, output: maskedOutput });
      await syncToRemote(dependencies);
      expect(mockWalkLocalTree).not.toHaveBeenCalled();
      expect(mockConnect).not.toHaveBeenCalled();
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('are named when the user cancels afterwards', async () => {
      mockConfirm.mockResolvedValue(false);
      await syncToRemote(dependencies);
      expect(messages()).toContain('Cancelled. The local command has run, nothing was deployed.');
      expect(mockUpload).not.toHaveBeenCalled();
    });

    it('are named when the user leaves the delete choice', async () => {
      mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
      await syncToRemote(dependencies);
      expect(messages()).toContain('Cancelled. The local command has run, nothing was deployed.');
    });

    it('are named when everything is up to date', async () => {
      mockReconcile.mockReturnValue(planWith({ upToDate: [uploadItem] }));
      await syncToRemote(dependencies);
      expect(messages()).toMatch(/already up to date.*The local command has run\./);
    });

    it.each([['files to upload', { toUpload: [uploadItem] }], ['everything up to date', {}]])(
      'are named as not run in a dry run with %s', async (_case, plan) => {
        (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(makeConfig({ dryRun: true }));
        mockLocalHooksFirst.mockImplementation(noLocalHooks);
        mockReconcile.mockReturnValue(planWith(plan));
        await syncToRemote(dependencies);
        expect(mockLocalHooksFirst).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
        expect(messages()).toContain('The local pre-deploy command was not run, so the real list may differ.');
      }
    );
  });

  it('skips a local file that disappears between walk and stat (per-file, no abort)', async () => {
    mockWalkLocalTree.mockReturnValue(['/workspace/gone.php', '/workspace/ok.php']);
    (fs.statSync as jest.Mock).mockImplementation((filePath: string) => {
      if (filePath === '/workspace/gone.php') {
        const error = new Error('ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return { mtimeMs: 1234 };
    });
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] }));

    await syncToRemote(dependencies);

    // The run completes; reconcile only sees the file that still exists.
    const localFilesArgument = mockReconcile.mock.calls[0][0];
    expect(localFilesArgument).toHaveLength(1);
    expect(localFilesArgument[0].localPath).toBe('/workspace/ok.php');
  });

  it('backs up remote files before overwrite when backupBeforeOverwrite is ON', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(makeConfig({ backupBeforeOverwrite: true }));
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] })); // no extras → no QuickPick

    await syncToRemote(dependencies);

    expect(mockCleanup).toHaveBeenCalled();
    expect(mockBackup).toHaveBeenCalledTimes(1);
    expect(mockBackup.mock.calls[0][0]).toEqual([uploadItem]);
    // Backed up strictly before the orchestrator uploads.
    expect(mockBackup.mock.invocationCallOrder[0]).toBeLessThan(mockUpload.mock.invocationCallOrder[0]);
  });

  it('does NOT back up overwrites when backupBeforeOverwrite is OFF (default)', async () => {
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] }));

    await syncToRemote(dependencies);

    expect(mockBackup).not.toHaveBeenCalled();
    expect(mockCleanup).not.toHaveBeenCalled();
    expect(mockUpload).toHaveBeenCalledTimes(1);
  });

  it('backs up overwrites and deletes (overwrite first), cleaning up once', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(makeConfig({ backupBeforeOverwrite: true }));
    mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem], remoteExtras: ['/var/www/stale.php'] }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({ deleteExtras: true });

    await syncToRemote(dependencies);

    expect(mockCleanup).toHaveBeenCalledTimes(1);
    expect(mockBackup).toHaveBeenCalledTimes(2);
    expect(mockBackup.mock.calls[0][0]).toEqual([uploadItem]); // overwrite backup first
    expect(mockBackup.mock.calls[1][0]).toEqual([{ localPath: '', remotePath: '/var/www/stale.php' }]);
  });

  it('errors when there is no project configuration', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(undefined);

    await syncToRemote(dependencies);

    expect(vscode.window.showErrorMessage).toHaveBeenCalled();
    expect(mockUpload).not.toHaveBeenCalled();
  });

  describe('FTPS type drop (feature 35 pre-work)', () => {
    it('the remote walk, backup, and orchestrator all receive a connect target carrying the server type', async () => {
      const ftpsServer = { ...server, type: 'ftps' as const };
      (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: ftpsServer });
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(
        makeConfig({ backupBeforeOverwrite: true, servers: { Production: ftpsServer } })
      );
      mockReconcile.mockReturnValue(planWith({ toUpload: [uploadItem] }));

      await syncToRemote(dependencies);

      const carriesType = expect.objectContaining({ type: 'ftps', password: 'secret' });
      expect(mockCreateTransferService).toHaveBeenCalledWith('ftps');
      expect(mockConnect.mock.calls[0][0]).toEqual(carriesType); // the remote walk
      expect(mockBackup.mock.calls[0][1]).toEqual(carriesType);
      expect(mockUpload.mock.calls[0][1]).toEqual(carriesType);
    });
  });
});
