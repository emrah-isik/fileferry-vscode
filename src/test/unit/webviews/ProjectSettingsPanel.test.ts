import * as vscode from 'vscode';
import { ProjectSettingsPanel } from '../../../ui/webviews/ProjectSettingsPanel';
import type { ProjectConfigManager } from '../../../storage/ProjectConfigManager';

// --- Webview + panel mock setup ---
let messageHandler: (msg: any) => void | Promise<void>;

const mockWebview = {
  postMessage: jest.fn(),
  onDidReceiveMessage: jest.fn((handler: any) => {
    messageHandler = handler;
    return { dispose: jest.fn() };
  }),
  asWebviewUri: jest.fn((uri: any) => ({ toString: () => `webview://${uri.fsPath}` })),
  cspSource: 'vscode-resource:',
  html: '',
};

const mockPanel = {
  webview: mockWebview,
  reveal: jest.fn(),
  onDidDispose: jest.fn((_handler: any) => {
    return { dispose: jest.fn() };
  }),
  dispose: jest.fn(),
};

(vscode.window.createWebviewPanel as jest.Mock).mockReturnValue(mockPanel);

// --- Context mock ---
const mockContext = {
  extensionUri: { fsPath: '/ext' },
  subscriptions: [],
} as unknown as vscode.ExtensionContext;

// --- Fixtures ---
const configFixture = {
  defaultServerId: 'srv-1',
  uploadOnSave: false,
  fileDateGuard: true,
  servers: {
    Production: {
      id: 'srv-1',
      type: 'sftp' as const,
      credentialId: 'cred-1',
      credentialName: 'Prod SSH',
      rootPath: '/var/www',
      mappings: [],
      excludedPaths: [],
    },
  },
};

// --- Manager mock ---
const mockConfigManager = {
  getConfig: jest.fn().mockResolvedValue(configFixture),
  getConfigProblem: jest.fn().mockResolvedValue(null),
  saveConfig: jest.fn().mockResolvedValue(undefined),
  toggleUploadOnSave: jest.fn().mockResolvedValue(true),
  toggleFileDateGuard: jest.fn().mockResolvedValue(false),
  toggleBackupBeforeOverwrite: jest.fn().mockResolvedValue(true),
  toggleSyncBackupBeforeDelete: jest.fn().mockResolvedValue(false),
  setBackupRetentionDays: jest.fn().mockResolvedValue(undefined),
  setBackupMaxSizeMB: jest.fn().mockResolvedValue(undefined),
  toggleDryRun: jest.fn().mockResolvedValue(true),
  toggleWatch: jest.fn().mockResolvedValue(true),
  setWatchPatterns: jest.fn().mockResolvedValue(undefined),
} as unknown as ProjectConfigManager;

describe('ProjectSettingsPanel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (vscode.window.createWebviewPanel as jest.Mock).mockReturnValue(mockPanel);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(configFixture);
    // Reset singleton
    (ProjectSettingsPanel as any).currentPanel = undefined;
  });

  it('sends init with config on ready', async () => {
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'ready' });
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'init',
      config: configFixture,
    }));
  });

  // Register I-01: a save refused because of a broken fileferry.json.
  it('shows why a change was not saved and puts the saved state back', async () => {
    (mockConfigManager.toggleDryRun as jest.Mock).mockRejectedValueOnce(new Error('a syntax error. Nothing was saved.'));
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'toggleDryRun' });
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('FileFerry: a syntax error. Nothing was saved.');
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'configUpdated' }));
  });

  it('says on opening that the configuration cannot be used', async () => {
    (mockConfigManager.getConfigProblem as jest.Mock).mockResolvedValueOnce('.vscode/fileferry.json has a syntax error.');
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'ready' });
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('has a syntax error'));
  });

  it('only creates one panel instance (singleton pattern)', () => {
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect(mockPanel.reveal).toHaveBeenCalledTimes(1);
  });

  it('handles toggleUploadOnSave: calls manager and posts configUpdated', async () => {
    (mockConfigManager.toggleUploadOnSave as jest.Mock).mockResolvedValue(true);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, uploadOnSave: true });
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'toggleUploadOnSave' });
    expect(mockConfigManager.toggleUploadOnSave).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });

  it('handles toggleFileDateGuard: calls manager and posts configUpdated', async () => {
    (mockConfigManager.toggleFileDateGuard as jest.Mock).mockResolvedValue(false);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, fileDateGuard: false });
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'toggleFileDateGuard' });
    expect(mockConfigManager.toggleFileDateGuard).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });

  it('disposes cleanly and allows re-creation', () => {
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);
    // Trigger dispose
    const disposeHandler = mockPanel.onDidDispose.mock.calls[0][0];
    disposeHandler();
    // Now creating again should make a new panel
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(2);
  });

  it('handles toggleBackupBeforeOverwrite: calls manager and posts configUpdated', async () => {
    (mockConfigManager.toggleBackupBeforeOverwrite as jest.Mock).mockResolvedValue(true);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, backupBeforeOverwrite: true });
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'toggleBackupBeforeOverwrite' });
    expect(mockConfigManager.toggleBackupBeforeOverwrite).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });

  it('handles toggleSyncBackupBeforeDelete: calls manager and posts configUpdated', async () => {
    (mockConfigManager.toggleSyncBackupBeforeDelete as jest.Mock).mockResolvedValue(false);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, syncBackupBeforeDelete: false });
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'toggleSyncBackupBeforeDelete' });
    expect(mockConfigManager.toggleSyncBackupBeforeDelete).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });

  it('handles setBackupRetentionDays: calls manager and posts configUpdated', async () => {
    (mockConfigManager.setBackupRetentionDays as jest.Mock).mockResolvedValue(undefined);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, backupRetentionDays: 14 });
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'setBackupRetentionDays', value: 14 });
    expect(mockConfigManager.setBackupRetentionDays).toHaveBeenCalledWith(14);
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });

  it('handles setBackupMaxSizeMB: calls manager and posts configUpdated', async () => {
    (mockConfigManager.setBackupMaxSizeMB as jest.Mock).mockResolvedValue(undefined);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, backupMaxSizeMB: 200 });
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'setBackupMaxSizeMB', value: 200 });
    expect(mockConfigManager.setBackupMaxSizeMB).toHaveBeenCalledWith(200);
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });

  it('handles toggleDryRun: calls manager and posts configUpdated', async () => {
    (mockConfigManager.toggleDryRun as jest.Mock).mockResolvedValue(true);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ ...configFixture, dryRun: true });
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'toggleDryRun' });
    expect(mockConfigManager.toggleDryRun).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });

  it('handles toggleWatch: calls manager and posts configUpdated', async () => {
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'toggleWatch' });
    expect(mockConfigManager.toggleWatch).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });

  it('handles setWatchPatterns: forwards the patterns array and posts configUpdated', async () => {
    ProjectSettingsPanel.createOrShow(mockContext, { configManager: mockConfigManager });
    await messageHandler({ command: 'setWatchPatterns', value: ['dist/**', 'build/**'] });
    expect(mockConfigManager.setWatchPatterns).toHaveBeenCalledWith(['dist/**', 'build/**']);
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'configUpdated',
    }));
  });
});
