import * as vscode from 'vscode';
import { DeploymentSettingsPanel } from '../../../ui/webviews/DeploymentSettingsPanel';
import type { CredentialManager } from '../../../storage/CredentialManager';
import type { ProjectConfigManager } from '../../../storage/ProjectConfigManager';

jest.mock('../../../transferServiceFactory');
jest.mock('../../../services/TimeOffsetDetector');

import { createTransferService } from '../../../transferServiceFactory';
import { TimeOffsetDetector } from '../../../services/TimeOffsetDetector';

const mockDetect = jest.fn().mockResolvedValue(0);
(TimeOffsetDetector as jest.Mock).mockImplementation(() => ({ detect: mockDetect }));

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
const credentialsMock = [{ id: 'cred-1', name: 'Prod SSH', host: 'example.com', port: 22, username: 'deploy', authMethod: 'password' }];

const serverFixture = {
  id: 'srv-1',
  type: 'sftp' as const,
  credentialId: 'cred-1',
  credentialName: 'Prod SSH',
  rootPath: '/var/www',
  mappings: [{ localPath: '/', remotePath: '/var/www' }],
  excludedPaths: ['node_modules'],
};

const configFixture = {
  defaultServerId: 'srv-1',
  servers: {
    Production: serverFixture,
  },
};

// --- Manager mocks ---
const mockCredentialManager = {
  getAll: jest.fn().mockResolvedValue(credentialsMock),
  getWithSecret: jest.fn().mockResolvedValue({ ...credentialsMock[0], password: 'secret' }),
} as unknown as CredentialManager;

const mockConfigManager = {
  getConfig: jest.fn().mockResolvedValue(configFixture),
  getConfigProblem: jest.fn().mockResolvedValue(null),
  saveConfig: jest.fn().mockResolvedValue(undefined),
  addServer: jest.fn().mockResolvedValue(undefined),
  removeServer: jest.fn().mockResolvedValue(undefined),
  renameServer: jest.fn().mockResolvedValue(undefined),
  setDefaultServer: jest.fn().mockResolvedValue(undefined),
  getServerById: jest.fn().mockResolvedValue({ name: 'Production', server: serverFixture }),
  getServer: jest.fn().mockResolvedValue(serverFixture),
  getServerNames: jest.fn().mockResolvedValue(['Production']),
  setServerHooks: jest.fn().mockResolvedValue(undefined),
} as unknown as ProjectConfigManager;

function dependencies() {
  return { credentialManager: mockCredentialManager, configManager: mockConfigManager };
}

describe('DeploymentSettingsPanel message handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDetect.mockResolvedValue(0);
    (vscode.window.createWebviewPanel as jest.Mock).mockReturnValue(mockPanel);
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(configFixture);
    (mockConfigManager.saveConfig as jest.Mock).mockResolvedValue(undefined);
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: serverFixture });
    (mockCredentialManager.getAll as jest.Mock).mockResolvedValue(credentialsMock);
    (mockCredentialManager.getWithSecret as jest.Mock).mockResolvedValue({ ...credentialsMock[0], password: 'secret' });
    // Reset singleton
    (DeploymentSettingsPanel as any).currentPanel = undefined;
  });

  it('sends init message with config and credentials on panel open', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'ready' });
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'init',
      config: configFixture,
      credentials: credentialsMock,
    }));
  });

  // Register AR-5: Edit Server always showed the first server.
  it('opens on the requested server', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies(), { selectServerId: 'srv-2' });
    await messageHandler({ command: 'ready' });
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'init', selectedServerId: 'srv-2' }));
  });

  it('switches an open panel to the requested server', () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies(), { selectServerId: 'srv-2' });
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect(mockWebview.postMessage).toHaveBeenCalledWith({ command: 'selectServer', id: 'srv-2' });
  });

  // Register I-01: a save refused because of a broken fileferry.json.
  it('shows why a server was not saved, and does not say that it was', async () => {
    (mockConfigManager.saveConfig as jest.Mock).mockRejectedValueOnce(new Error('a syntax error. Nothing was saved.'));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('FileFerry: a syntax error. Nothing was saved.');
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('says on opening that the configuration cannot be used', async () => {
    (mockConfigManager.getConfigProblem as jest.Mock).mockResolvedValueOnce('.vscode/fileferry.json has a syntax error.');
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'ready' });
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('has a syntax error'));
  });

  it('openCredentials forwards the selected credential id so the panel opens on it', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'openCredentials', credentialId: 'cred-1' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('fileferry.openCredentials', 'cred-1');
  });

  it('openCredentials without a selected credential opens the panel plainly', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'openCredentials' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('fileferry.openCredentials', undefined);
  });

  it('handles saveServer message: saves to config, posts configUpdated back', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    expect(mockConfigManager.saveConfig).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'configUpdated' }));
  });

  it('saveServer shows info notification with server name after save', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('Production')
    );
  });

  it('saveServer creates new server with generated id when no id provided', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { name: 'Staging', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/staging' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Staging).toBeDefined();
    expect(savedConfig.servers.Staging.id).toBeDefined();
    expect(savedConfig.servers.Staging.credentialId).toBe('cred-1');
  });

  it('saveServer sets credentialName from credential lookup', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { name: 'Staging', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Staging.credentialName).toBe('Prod SSH');
  });

  it('saveServer preserves existing mappings and excludedPaths on edit', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/html' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Production.mappings).toEqual(serverFixture.mappings);
    expect(savedConfig.servers.Production.excludedPaths).toEqual(serverFixture.excludedPaths);
  });

  it('saveServer preserves existing hooks on edit', async () => {
    const hooks = {
      preDeploy: [{ command: 'npm run build', location: 'local' }],
      postDeploy: [{ command: 'systemctl reload nginx', location: 'remote' }],
    };
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
      defaultServerId: 'srv-1',
      servers: { Production: { ...serverFixture, hooks } },
    });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/html' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Production.hooks).toEqual(hooks);
  });

  it('saveServer persists mappings and excludedPaths supplied in the payload for a new server', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = {
      name: 'Staging', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/staging',
      mappings: [{ localPath: '/src', remotePath: 'html' }],
      excludedPaths: ['node_modules', '*.log'],
    };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Staging.mappings).toEqual([{ localPath: '/src', remotePath: 'html' }]);
    expect(savedConfig.servers.Staging.excludedPaths).toEqual(['node_modules', '*.log']);
  });

  // Issue #14 extra finding: the new-server route never validated mappings, so
  // it silently accepted what the edit route rejected. Same rules on both.
  it('saveServer normalises payload mappings before saving a new server', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = {
      name: 'Staging', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/staging',
      mappings: [{ localPath: 'src', remotePath: 'html' }],
      excludedPaths: [],
    };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Staging.mappings).toEqual([{ localPath: '/src', remotePath: 'html' }]);
  });

  it('saveServer rejects duplicate payload mappings on a new server and writes nothing', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = {
      name: 'Staging', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/staging',
      mappings: [{ localPath: '/', remotePath: 'html' }, { localPath: '', remotePath: 'app' }],
      excludedPaths: [],
    };
    await messageHandler({ command: 'saveServer', payload });
    expect(mockConfigManager.saveConfig).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith({
      command: 'validationError',
      errors: { 'mappings[1].localPath': 'Duplicate local path' },
    });
  });

  it('saveServer still accepts a new server with no mappings at all (files map straight to rootPath)', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = {
      name: 'Staging', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/staging',
      mappings: [],
      excludedPaths: [],
    };
    await messageHandler({ command: 'saveServer', payload });
    expect(mockConfigManager.saveConfig).toHaveBeenCalled();
    expect(mockWebview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'validationError' }));
  });

  it('saveServer reports connection-field and mapping errors together in one validationError', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = {
      name: '', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/staging',
      mappings: [{ localPath: '/', remotePath: 'html' }, { localPath: '/', remotePath: 'app' }],
      excludedPaths: [],
    };
    await messageHandler({ command: 'saveServer', payload });
    expect(mockConfigManager.saveConfig).not.toHaveBeenCalled();
    const posted = (mockWebview.postMessage as jest.Mock).mock.calls.find(c => c[0].command === 'validationError')?.[0];
    expect(posted.errors).toEqual(expect.objectContaining({
      name: expect.any(String),
      'mappings[1].localPath': 'Duplicate local path',
    }));
  });

  it('saveServer updates mappings and excludedPaths when the payload provides them on edit', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = {
      id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www',
      mappings: [{ localPath: '/app', remotePath: 'public' }],
      excludedPaths: ['vendor'],
    };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Production.mappings).toEqual([{ localPath: '/app', remotePath: 'public' }]);
    expect(savedConfig.servers.Production.excludedPaths).toEqual(['vendor']);
  });

  it('saveServer renames config key when server name changes', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { id: 'srv-1', name: 'Prod Renamed', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers['Prod Renamed']).toBeDefined();
    expect(savedConfig.servers['Production']).toBeUndefined();
  });

  it('handles deleteServer message: shows confirmation, deletes on confirm', async () => {
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Delete');
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'deleteServer', id: 'srv-1' });
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('Production'), { modal: true }, 'Delete'
    );
    expect(mockConfigManager.removeServer).toHaveBeenCalledWith('Production');
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'configUpdated' }));
  });

  it('handles deleteServer message: does nothing when user cancels', async () => {
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Cancel');
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'deleteServer', id: 'srv-1' });
    expect(mockConfigManager.removeServer).not.toHaveBeenCalled();
  });

  it('handles setDefaultServer message: updates config defaultServerId', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'setDefaultServer', id: 'srv-1' });
    expect(mockConfigManager.setDefaultServer).toHaveBeenCalledWith('srv-1');
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'configUpdated' }));
  });

  it('handles saveMapping message: updates server mappings in config', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const mappings = [{ localPath: '/', remotePath: '/var/www' }];
    const excludedPaths = ['node_modules'];
    await messageHandler({ command: 'saveMapping', serverId: 'srv-1', mappings, excludedPaths });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Production.mappings).toEqual(mappings);
    expect(savedConfig.servers.Production.excludedPaths).toEqual(excludedPaths);
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'configUpdated' }));
  });

  // Issue #14: a second row typed without a leading slash (the tab's hint says
  // "relative to workspace root", so `src` is what people type) used to be
  // rejected — and the rejection was never displayed. Normalise it instead.
  it('saveMapping normalises a localPath without a leading slash and saves it', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const mappings = [{ localPath: '/public', remotePath: 'public_html' }, { localPath: 'src ', remotePath: 'app' }];
    await messageHandler({ command: 'saveMapping', serverId: 'srv-1', mappings, excludedPaths: [] });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Production.mappings).toEqual([
      { localPath: '/public', remotePath: 'public_html' },
      { localPath: '/src', remotePath: 'app' },
    ]);
    expect(mockWebview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'validationError' }));
  });

  it('saveMapping rejects a duplicate localPath with a row-addressed validationError and writes nothing', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const mappings = [{ localPath: '/', remotePath: 'html' }, { localPath: '', remotePath: 'app' }];
    await messageHandler({ command: 'saveMapping', serverId: 'srv-1', mappings, excludedPaths: [] });
    expect(mockConfigManager.saveConfig).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith({
      command: 'validationError',
      errors: { 'mappings[1].localPath': 'Duplicate local path' },
    });
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('saveMapping reports excluded-path errors under their own index', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const mappings = [{ localPath: '/', remotePath: 'html' }];
    await messageHandler({ command: 'saveMapping', serverId: 'srv-1', mappings, excludedPaths: ['node_modules', 'node_['] });
    expect(mockConfigManager.saveConfig).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith({
      command: 'validationError',
      errors: { 'excludedPaths[1]': 'Invalid glob pattern: unclosed bracket' },
    });
  });

  // Issue #14 slice 4: clicking another server used to throw away unsaved
  // mapping rows without a word. The webview asks first; the extension owns
  // the dialog (webviews cannot show confirm()) and echoes the intended
  // navigation back so the webview can carry it out.
  it('confirmDiscardMappings: Discard echoes the intended navigation back to the webview', async () => {
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Discard');
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const next = { selectedServerName: 'Staging', editingNew: false };
    await messageHandler({ command: 'confirmDiscardMappings', next });
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('unsaved'), { modal: true }, 'Discard'
    );
    expect(mockWebview.postMessage).toHaveBeenCalledWith({ command: 'discardMappingsConfirmed', next });
  });

  it('confirmDiscardMappings: Cancel posts nothing back', async () => {
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Cancel');
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'confirmDiscardMappings', next: { editingNew: true } });
    expect(mockWebview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'discardMappingsConfirmed' }));
  });

  it('saveMapping shows info notification with server name after save', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const mappings = [{ localPath: '/', remotePath: '/var/www' }];
    await messageHandler({ command: 'saveMapping', serverId: 'srv-1', mappings, excludedPaths: [] });
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('Production')
    );
  });

  // ── Deploy hooks ──────────────────────────────────────────────────────────────

  it('handles saveHooks message: persists hooks for the server and posts configUpdated', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const hooks = { preDeploy: [{ command: 'npm run build', location: 'local' }], postDeploy: [] };
    await messageHandler({ command: 'saveHooks', serverId: 'srv-1', hooks });
    expect(mockConfigManager.setServerHooks).toHaveBeenCalledWith('Production', hooks);
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'configUpdated' }));
  });

  it('saveHooks shows an info notification with the server name', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const hooks = { preDeploy: [], postDeploy: [{ command: 'systemctl reload nginx', location: 'remote' }] };
    await messageHandler({ command: 'saveHooks', serverId: 'srv-1', hooks });
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('Production'));
  });

  it('saveHooks posts a hookSecretWarning when a command looks like it contains a secret', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const hooks = {
      preDeploy: [{ command: 'mysql -psupersecret123 mydb < dump.sql', location: 'remote' }],
      postDeploy: [],
    };
    await messageHandler({ command: 'saveHooks', serverId: 'srv-1', hooks });
    const posted = (mockWebview.postMessage as jest.Mock).mock.calls.map(c => c[0]);
    const warning = posted.find(m => m.command === 'hookSecretWarning');
    expect(warning).toBeDefined();
    expect(warning.commands).toContain('mysql -psupersecret123 mydb < dump.sql');

    // configUpdated (which re-renders the Hooks tab) must be posted BEFORE the
    // warning, otherwise the re-render wipes the just-shown inline warning.
    const configUpdatedIndex = posted.findIndex(m => m.command === 'configUpdated');
    const warningIndex = posted.findIndex(m => m.command === 'hookSecretWarning');
    expect(configUpdatedIndex).toBeGreaterThanOrEqual(0);
    expect(configUpdatedIndex).toBeLessThan(warningIndex);
  });

  it('saveHooks does not post a hookSecretWarning for benign commands', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const hooks = { preDeploy: [{ command: 'npm run build', location: 'local' }], postDeploy: [] };
    await messageHandler({ command: 'saveHooks', serverId: 'srv-1', hooks });
    const warning = (mockWebview.postMessage as jest.Mock).mock.calls
      .map(c => c[0])
      .find(m => m.command === 'hookSecretWarning');
    expect(warning).toBeUndefined();
  });

  it('saveHooks does nothing when the server id is not found', async () => {
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue(undefined);
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'saveHooks', serverId: 'unknown', hooks: { preDeploy: [], postDeploy: [] } });
    expect(mockConfigManager.setServerHooks).not.toHaveBeenCalled();
  });

  it('handles deleteMapping message: removes mapping entry', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'deleteMapping', serverId: 'srv-1', index: 0 });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers.Production.mappings).toEqual([]);
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'configUpdated' }));
  });

  it('handles testConnection message: calls SftpService, posts result', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockConnect).toHaveBeenCalled();
    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: true,
    }));
  });

  it('testConnection disconnects even when time-offset detection throws — no leaked session (L5)', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    mockDetect.mockRejectedValueOnce(new Error('clock probe failed'));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());

    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });

    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: false,
      message: expect.stringContaining('clock probe failed'),
    }));
  });

  it('detectTimeOffset disconnects even when detection throws — no leaked session (L5)', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    mockDetect.mockRejectedValueOnce(new Error('clock probe failed'));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());

    await messageHandler({ command: 'detectTimeOffset', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });

    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: false,
    }));
  });

  it('posts validation error back if saveServer payload is invalid', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'saveServer', payload: { name: '', type: 'sftp', credentialId: '', rootPath: '/var/www' } });
    expect(mockConfigManager.saveConfig).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'validationError',
    }));
  });

  it('testConnection fails early with testResult if server has invalid credential', async () => {
    const mockConnect = jest.fn();
    (createTransferService as jest.Mock).mockImplementation(() => ({ connect: mockConnect, disconnect: jest.fn() }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: '', rootPath: '/var/www' } });
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: false,
    }));
  });

  it('testConnection pre-check fails an FTP server whose credential has jump hosts, without connecting (18a-2b, Q9/M7)', async () => {
    const chainedCredential = { ...credentialsMock[0], jumpHosts: ['cred-bastion'] };
    (mockCredentialManager.getAll as jest.Mock).mockResolvedValue([chainedCredential]);
    (mockCredentialManager.getWithSecret as jest.Mock).mockResolvedValue({ ...chainedCredential, password: 'secret' });
    const mockConnect = jest.fn();
    (createTransferService as jest.Mock).mockImplementation(() => ({ connect: mockConnect, disconnect: jest.fn() }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'ftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: false,
      message: expect.stringMatching(/jump host/i),
    }));
  });

  it('testConnection still runs an SFTP test when the credential has jump hosts', async () => {
    const chainedCredential = { ...credentialsMock[0], jumpHosts: ['cred-bastion'] };
    (mockCredentialManager.getAll as jest.Mock).mockResolvedValue([chainedCredential]);
    (mockCredentialManager.getWithSecret as jest.Mock).mockResolvedValue({ ...chainedCredential, password: 'secret' });
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect, disconnect: jest.fn(), listDirectory: jest.fn().mockResolvedValue([]),
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockConnect).toHaveBeenCalled();
  });

  it('cloneServer creates a copy with a new id and "(copy)" suffix', async () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'cloneServer', id: 'srv-1' });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    const clone = savedConfig.servers['Production (copy)'];
    expect(clone).toBeDefined();
    expect(clone.id).not.toBe('srv-1');
    expect(clone.credentialId).toBe('cred-1');
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'configUpdated' }));
  });

  it('cloneServer appends timestamp when "(copy)" name is already taken', async () => {
    const configWithCopy = {
      ...configFixture,
      servers: {
        ...configFixture.servers,
        'Production (copy)': { ...serverFixture, id: 'srv-2' },
      },
    };
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(configWithCopy);
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'cloneServer', id: 'srv-1' });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    const cloneNames = Object.keys(savedConfig.servers).filter(n => n.startsWith('Production (copy'));
    expect(cloneNames.length).toBeGreaterThanOrEqual(2);
  });

  it('cloneServer does nothing when server id is not found', async () => {
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue(undefined);
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'cloneServer', id: 'unknown' });
    expect(mockConfigManager.saveConfig).not.toHaveBeenCalled();
  });

  // ── browseDirectory ──────────────────────────────────────────────────────────

  it('browseDirectory: user selects a folder → posts directorySelected', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn().mockResolvedValue([
      { name: 'html', type: 'd' },
      { name: 'logs', type: 'd' },
    ]);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
    }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
      label: '$(check) Select this folder',
      description: '/var/www',
    });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/var/www' });
    expect(mockConnect).toHaveBeenCalled();
    expect(mockListDirectory).toHaveBeenCalledWith('/var/www');
    expect(mockWebview.postMessage).toHaveBeenCalledWith({ command: 'directorySelected', path: '/var/www' });
    expect(mockDisconnect).toHaveBeenCalled();
  });

  it('browseDirectory: user navigates into a subdirectory then selects', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn().mockResolvedValue([{ name: 'html', type: 'd' }]);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
    }));
    (vscode.window.showQuickPick as jest.Mock)
      .mockResolvedValueOnce({ label: '$(folder) html' })
      .mockResolvedValueOnce({ label: '$(check) Select this folder', description: '/var/www/html' });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/var/www' });
    // preflight + /var/www loop + /var/www/html loop = 3 calls
    expect(mockListDirectory).toHaveBeenCalledTimes(3);
    expect(mockWebview.postMessage).toHaveBeenCalledWith({ command: 'directorySelected', path: '/var/www/html' });
  });

  it('browseDirectory: user dismisses QuickPick → no directorySelected message', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: jest.fn().mockResolvedValue([]),
    }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue(undefined);
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/' });
    expect(mockWebview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'directorySelected' }));
    expect(mockDisconnect).toHaveBeenCalled();
  });

  it('browseDirectory: falls back to home directory when startPath is not listable', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn()
      .mockRejectedValueOnce(new Error('Permission denied /'))
      .mockResolvedValue([{ name: 'html', type: 'd' }]);
    const mockResolveRemotePath = jest.fn().mockResolvedValue('/home/deploy');
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
      resolveRemotePath: mockResolveRemotePath,
    }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
      label: '$(check) Select this folder',
      description: '/home/deploy',
    });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/' });
    expect(mockResolveRemotePath).toHaveBeenCalledWith('.');
    expect(mockWebview.postMessage).toHaveBeenCalledWith({ command: 'directorySelected', path: '/home/deploy' });
  });

  it('browseDirectory: connection failure → posts browseError', async () => {
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: jest.fn().mockRejectedValue(new Error('Auth failed')),
      disconnect: jest.fn().mockResolvedValue(undefined),
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/' });
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'browseError',
      message: expect.stringContaining('Auth failed'),
    }));
  });

  it('browseDirectory: credential not found → posts browseError', async () => {
    (mockCredentialManager.getWithSecret as jest.Mock).mockRejectedValue(new Error('Not found'));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'bad-id', startPath: '/' });
    expect(mockWebview.postMessage).toHaveBeenCalledWith({
      command: 'browseError',
      message: 'Credential not found. Save the server first.',
    });
  });

  // Register C-15: a stored secret can be refused, and the keychain can fail.
  describe('when the stored secret of an existing credential cannot be used', () => {
    const refusal = 'Credential "Prod SSH" was changed outside FileFerry';

    beforeEach(() => {
      (mockCredentialManager.getWithSecret as jest.Mock).mockRejectedValue(new Error(refusal));
      DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    });

    it.each(['testConnection', 'detectTimeOffset'])('%s ends with the reason instead of staying on "Connecting"', async (command) => {
      await messageHandler({ command, server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
      expect(mockWebview.postMessage).toHaveBeenCalledWith({ command: 'testResult', success: false, message: refusal });
    });

    it('browseDirectory gives the reason, not "Credential not found"', async () => {
      await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/' });
      expect(mockWebview.postMessage).toHaveBeenCalledWith({ command: 'browseError', message: refusal });
    });
  });

  it('browseDirectory: includes symlinked directories in picker', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn().mockResolvedValue([
      { name: 'html', type: 'd' },
      { name: 'current', type: 'l' },
      { name: 'config.ini', type: 'l' },
    ]);
    const mockStatType = jest.fn()
      .mockResolvedValueOnce('d')   // current -> directory
      .mockResolvedValueOnce('-');  // config.ini -> file
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
      statType: mockStatType,
    }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
      label: '$(check) Select this folder',
      description: '/var/www',
    });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/var/www' });
    // QuickPick should include both 'html' (real dir) and 'current' (symlinked dir)
    // but NOT 'config.ini' (symlink to file)
    const quickPickItems = (vscode.window.showQuickPick as jest.Mock).mock.calls[0][0];
    const labels = quickPickItems.map((item: any) => item.label);
    expect(labels).toContain('$(folder) html');
    expect(labels).toContain('$(folder) current');
    expect(labels).not.toContain('$(folder) config.ini');
  });

  it('pushes credentialsUpdated to webview when credentialsChanged event fires', async () => {
    let fireEvent: () => void = () => {};
    const credentialsChanged = (listener: () => void) => {
      fireEvent = listener;
      return { dispose: jest.fn() };
    };
    DeploymentSettingsPanel.createOrShow(mockContext, { ...dependencies(), credentialsChanged });
    jest.clearAllMocks();
    (mockCredentialManager.getAll as jest.Mock).mockResolvedValue([...credentialsMock, { id: 'cred-2', name: 'Staging SSH', host: 'staging.example.com', port: 22, username: 'deploy', authMethod: 'password' }]);
    fireEvent();
    await new Promise(process.nextTick);
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'credentialsUpdated',
      credentials: expect.arrayContaining([expect.objectContaining({ id: 'cred-2' })]),
    }));
  });

  // 35b manual B5: an import (or any save outside the panel) while the panel
  // is open must refresh its server list — the panel used to re-read only on
  // its own saves.
  describe('config saved outside the panel', () => {
    let fireSave: () => void = () => {};
    const onDidSaveConfig = (listener: () => void) => {
      fireSave = listener;
      return { dispose: jest.fn() };
    };

    it('pushes configUpdated with the fresh config when onDidSaveConfig fires', async () => {
      DeploymentSettingsPanel.createOrShow(mockContext, { ...dependencies(), configManager: { ...(mockConfigManager as any), onDidSaveConfig } });
      jest.clearAllMocks();
      const imported = { ...configFixture, servers: { ...configFixture.servers, Imported: { ...serverFixture, id: 'srv-2' } } };
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue(imported);
      fireSave();
      await new Promise(process.nextTick);
      expect(mockWebview.postMessage).toHaveBeenCalledWith({ command: 'configUpdated', config: imported });
    });

    it('does not post a second configUpdated for the panel\'s own save', async () => {
      const configManager = { ...(mockConfigManager as any), onDidSaveConfig };
      // The real manager fires onDidSaveConfig from inside every save.
      configManager.setDefaultServer = jest.fn(async () => { fireSave(); });
      DeploymentSettingsPanel.createOrShow(mockContext, { ...dependencies(), configManager });
      jest.clearAllMocks();
      await messageHandler({ command: 'setDefaultServer', id: 'srv-1' });
      await new Promise(process.nextTick);
      const configUpdates = (mockWebview.postMessage as jest.Mock).mock.calls.filter(call => call[0].command === 'configUpdated');
      expect(configUpdates).toHaveLength(1);
    });
  });

  it('only creates one panel instance (singleton pattern)', () => {
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect(mockPanel.reveal).toHaveBeenCalledTimes(1);
  });

  // ── FTP/FTPS protocol support ────────────────────────────────────────────────

  it('testConnection creates transfer service matching the server type', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'ftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(createTransferService).toHaveBeenCalledWith('ftp');
  });

  it('testConnection creates transfer service for ftps server type', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'ftps', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(createTransferService).toHaveBeenCalledWith('ftps');
  });

  it('saveServer persists ftp type in project config', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { name: 'FTP Server', type: 'ftp', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers['FTP Server'].type).toBe('ftp');
  });

  it('saveServer persists ftps type in project config', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { name: 'FTPS Server', type: 'ftps', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers['FTPS Server'].type).toBe('ftps');
  });

  it('saveServer persists ftps-implicit type in project config', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({ defaultServerId: '', servers: {} });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { name: 'Implicit FTPS', type: 'ftps-implicit', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers['Implicit FTPS'].type).toBe('ftps-implicit');
  });

  it('browseDirectory passes serverType to createTransferService', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn().mockResolvedValue([]);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
    }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
      label: '$(check) Select this folder',
      description: '/',
    });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/', serverType: 'ftps' });
    expect(createTransferService).toHaveBeenCalledWith('ftps');
  });

  it('browseDirectory defaults to sftp when no serverType provided', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn().mockResolvedValue([]);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
    }));
    (vscode.window.showQuickPick as jest.Mock).mockResolvedValue({
      label: '$(check) Select this folder',
      description: '/',
    });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'browseDirectory', credentialId: 'cred-1', startPath: '/' });
    expect(createTransferService).toHaveBeenCalledWith('sftp');
  });

  it('testConnection rejects FTP server using non-password credential', async () => {
    const keyCredential = { id: 'cred-key', name: 'Key Auth', host: 'example.com', port: 22, username: 'deploy', authMethod: 'key', privateKeyPath: '~/.ssh/id_rsa' };
    (mockCredentialManager.getAll as jest.Mock).mockResolvedValue([keyCredential]);
    (mockCredentialManager.getWithSecret as jest.Mock).mockResolvedValue({ ...keyCredential, passphrase: 'secret' });
    const mockConnect = jest.fn();
    (createTransferService as jest.Mock).mockImplementation(() => ({ connect: mockConnect, disconnect: jest.fn() }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'ftp', credentialId: 'cred-key', rootPath: '/var/www' } });
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: false,
      message: expect.stringContaining('password'),
    }));
  });

  it('saveServer preserves filePermissions and directoryPermissions from payload', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
      defaultServerId: 'srv-1',
      servers: { Production: { ...serverFixture } },
    });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = {
      id: 'srv-1',
      name: 'Production',
      type: 'sftp',
      credentialId: 'cred-1',
      rootPath: '/var/www',
      filePermissions: 0o644,
      directoryPermissions: 0o755,
    };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers['Production'].filePermissions).toBe(0o644);
    expect(savedConfig.servers['Production'].directoryPermissions).toBe(0o755);
  });

  it('saveServer saves server without permissions when fields are omitted', async () => {
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
      defaultServerId: 'srv-1',
      servers: { Production: { ...serverFixture } },
    });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers['Production'].filePermissions).toBeUndefined();
    expect(savedConfig.servers['Production'].directoryPermissions).toBeUndefined();
  });

  it('saveServer preserves existing timeOffsetMs when saving other fields', async () => {
    const serverWithOffset = { ...serverFixture, timeOffsetMs: 250 };
    (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
      defaultServerId: 'srv-1',
      servers: { Production: serverWithOffset },
    });
    (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({ name: 'Production', server: serverWithOffset });
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    const payload = { id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www/html' };
    await messageHandler({ command: 'saveServer', payload });
    const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
    expect(savedConfig.servers['Production'].timeOffsetMs).toBe(250);
  });

  // ── Time offset detection ────────────────────────────────────────────────────

  it('testConnection includes detected timeOffsetMs in testResult', async () => {
    mockDetect.mockResolvedValue(250);
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: true,
      timeOffsetMs: 250,
    }));
  });

  it('testConnection saves detected offset to server config', async () => {
    mockDetect.mockResolvedValue(250);
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockConfigManager.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        servers: expect.objectContaining({
          Production: expect.objectContaining({ timeOffsetMs: 250 }),
        }),
      })
    );
  });

  it('handles detectTimeOffset message: saves offset and posts testResult with timeOffsetMs', async () => {
    mockDetect.mockResolvedValue(500);
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'detectTimeOffset', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockConnect).toHaveBeenCalled();
    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockConfigManager.saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        servers: expect.objectContaining({
          Production: expect.objectContaining({ timeOffsetMs: 500 }),
        }),
      })
    );
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: true,
      timeOffsetMs: 500,
    }));
  });

  it('detectTimeOffset does not hardcode a "Time offset detected" message — webview composes it from timeOffsetMs', async () => {
    mockDetect.mockResolvedValue(0);
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'detectTimeOffset', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });

    const call = (mockWebview.postMessage as jest.Mock).mock.calls.find(c => c[0]?.command === 'testResult');
    expect(call[0].success).toBe(true);
    expect(call[0].timeOffsetMs).toBe(0);
    expect(call[0].message).toBeUndefined();
  });

  // ── Test connection for unsaved (new) servers ────────────────────────────────

  it('testConnection works for an unsaved server before it has been saved', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    // No id — server has not been saved yet
    await messageHandler({ command: 'testConnection', server: { type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockConnect).toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: true,
    }));
  });

  it('testConnection for unsaved server does not save config', async () => {
    mockDetect.mockResolvedValue(100);
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockConfigManager.saveConfig).not.toHaveBeenCalled();
    // offset is still returned to the webview
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: true,
      timeOffsetMs: 100,
    }));
  });

  // ── Root Path probe (non-blocking warning) ───────────────────────────────────

  it('testConnection probes rootPath after connect; no warning when listDirectory succeeds', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn().mockResolvedValue([{ name: 'index.php', type: '-' }]);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });

    expect(mockListDirectory).toHaveBeenCalledWith('/var/www');
    const call = (mockWebview.postMessage as jest.Mock).mock.calls.find(c => c[0]?.command === 'testResult');
    expect(call[0].success).toBe(true);
    expect(call[0].warning).toBeUndefined();
  });

  it('testConnection includes warning when listDirectory throws on rootPath', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn().mockRejectedValue(new Error('No such file'));
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/home/deploy/www' } });

    expect(mockDisconnect).toHaveBeenCalled();
    const call = (mockWebview.postMessage as jest.Mock).mock.calls.find(c => c[0]?.command === 'testResult');
    expect(call[0].success).toBe(true);
    expect(call[0].warning).toMatch(/\/home\/deploy\/www/);
    expect(call[0].warning).toMatch(/No such file/);
  });

  it('testConnection skips probe when rootPath is empty', async () => {
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    const mockListDirectory = jest.fn();
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
      listDirectory: mockListDirectory,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { type: 'sftp', credentialId: 'cred-1', rootPath: '' } });

    expect(mockListDirectory).not.toHaveBeenCalled();
    const call = (mockWebview.postMessage as jest.Mock).mock.calls.find(c => c[0]?.command === 'testResult');
    expect(call[0].success).toBe(true);
    expect(call[0].warning).toBeUndefined();
  });

  it('testConnection does not run probe when connect fails', async () => {
    const mockConnect = jest.fn().mockRejectedValue(new Error('auth failed'));
    const mockListDirectory = jest.fn();
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: jest.fn(),
      listDirectory: mockListDirectory,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { id: 'srv-1', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });

    expect(mockListDirectory).not.toHaveBeenCalled();
    const call = (mockWebview.postMessage as jest.Mock).mock.calls.find(c => c[0]?.command === 'testResult');
    expect(call[0].success).toBe(false);
  });

  it('testConnection fails with testResult when no credential is selected', async () => {
    const mockConnect = jest.fn();
    (createTransferService as jest.Mock).mockImplementation(() => ({ connect: mockConnect, disconnect: jest.fn() }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'testConnection', server: { type: 'sftp', credentialId: '', rootPath: '/var/www' } });
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: false,
    }));
  });

  it('detectTimeOffset for unsaved server detects offset but does not save config', async () => {
    mockDetect.mockResolvedValue(300);
    const mockConnect = jest.fn().mockResolvedValue(undefined);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);
    (createTransferService as jest.Mock).mockImplementation(() => ({
      connect: mockConnect,
      disconnect: mockDisconnect,
    }));
    DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
    await messageHandler({ command: 'detectTimeOffset', server: { type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' } });
    expect(mockConnect).toHaveBeenCalled();
    expect(mockConfigManager.saveConfig).not.toHaveBeenCalled();
    expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'testResult',
      success: true,
      timeOffsetMs: 300,
    }));
  });

  describe('hook secrets (#27b)', () => {
    const mockHookSecretManager = {
      listNames: jest.fn(),
      store: jest.fn(),
      delete: jest.fn(),
      rename: jest.fn(),
      has: jest.fn(),
      get: jest.fn(),
    };

    function dependenciesWithSecrets() {
      return { ...dependencies(), hookSecretManager: mockHookSecretManager as any };
    }

    function postedMessages(): any[] {
      return (mockWebview.postMessage as jest.Mock).mock.calls.map(call => call[0]);
    }

    beforeEach(() => {
      mockHookSecretManager.listNames.mockReturnValue(['API_TOKEN']);
      mockHookSecretManager.store.mockResolvedValue(undefined);
      mockHookSecretManager.delete.mockResolvedValue(undefined);
      mockHookSecretManager.rename.mockResolvedValue(undefined);
    });

    it('includes the stored secret names in the init message', async () => {
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      await messageHandler({ command: 'ready' });
      expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        command: 'init',
        secretNames: ['API_TOKEN'],
      }));
    });

    it('sends an empty name list when no secret manager is available (no workspace open)', async () => {
      DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
      await messageHandler({ command: 'ready' });
      expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        command: 'init',
        secretNames: [],
      }));
    });

    it('storeSecret stores the value and posts the updated name list', async () => {
      mockHookSecretManager.listNames.mockReturnValue(['API_TOKEN', 'DB_PASS']);
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      await messageHandler({ command: 'storeSecret', name: 'DB_PASS', value: 'hunter2' });
      expect(mockHookSecretManager.store).toHaveBeenCalledWith('DB_PASS', 'hunter2');
      expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        command: 'secretsUpdated',
        secretNames: ['API_TOKEN', 'DB_PASS'],
      }));
    });

    it('never echoes a stored value back to the webview', async () => {
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      await messageHandler({ command: 'storeSecret', name: 'DB_PASS', value: 'hunter2-never-echoed' });
      expect(JSON.stringify(postedMessages())).not.toContain('hunter2-never-echoed');
    });

    it('posts a secretError when storing fails (e.g. invalid name), and stores nothing more', async () => {
      mockHookSecretManager.store.mockRejectedValue(new Error('Invalid secret name "BAD-NAME"'));
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      await messageHandler({ command: 'storeSecret', name: 'BAD-NAME', value: 'value' });
      expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        command: 'secretError',
        message: expect.stringContaining('BAD-NAME'),
      }));
    });

    it('posts a secretError when no secret manager is available', async () => {
      DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
      await messageHandler({ command: 'storeSecret', name: 'API_TOKEN', value: 'value' });
      expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        command: 'secretError',
      }));
    });

    it('deleteSecret asks for confirmation and deletes on confirm', async () => {
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Delete');
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      await messageHandler({ command: 'deleteSecret', name: 'API_TOKEN' });
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        expect.stringContaining('API_TOKEN'), { modal: true }, 'Delete'
      );
      expect(mockHookSecretManager.delete).toHaveBeenCalledWith('API_TOKEN');
      expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        command: 'secretsUpdated',
      }));
    });

    it('deleteSecret does nothing when the user cancels', async () => {
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Cancel');
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      await messageHandler({ command: 'deleteSecret', name: 'API_TOKEN' });
      expect(mockHookSecretManager.delete).not.toHaveBeenCalled();
    });

    it('renameSecret renames and posts the updated name list', async () => {
      mockHookSecretManager.listNames.mockReturnValue(['NEW_NAME']);
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      await messageHandler({ command: 'renameSecret', name: 'OLD_NAME', newName: 'NEW_NAME' });
      expect(mockHookSecretManager.rename).toHaveBeenCalledWith('OLD_NAME', 'NEW_NAME');
      expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        command: 'secretsUpdated',
        secretNames: ['NEW_NAME'],
      }));
    });

    it('renameSecret posts a secretError when the rename is rejected', async () => {
      mockHookSecretManager.rename.mockRejectedValue(new Error('Secret "NEW_NAME" already exists.'));
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      await messageHandler({ command: 'renameSecret', name: 'OLD_NAME', newName: 'NEW_NAME' });
      expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        command: 'secretError',
        message: expect.stringContaining('already exists'),
      }));
    });

    describe('moveSecretToKeychain (one-click fix on the detectSecret warning)', () => {
      const flaggedCommand = 'mysql -u root -phunter22secret mydb';

      function serverWithHooks(hooks: any) {
        (mockConfigManager.getServerById as jest.Mock).mockResolvedValue({
          name: 'Production',
          server: { ...serverFixture, hooks },
        });
      }

      it('stores the extracted literal — not the whole command — under the given name', async () => {
        serverWithHooks({ preDeploy: [{ command: flaggedCommand, location: 'remote' }], postDeploy: [] });
        DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
        await messageHandler({ command: 'moveSecretToKeychain', serverId: 'srv-1', hookCommand: flaggedCommand, name: 'DB_PASS' });
        expect(mockHookSecretManager.store).toHaveBeenCalledWith('DB_PASS', 'hunter22secret');
      });

      it('rewrites the flagged command to a ${secret:NAME} reference and persists it', async () => {
        serverWithHooks({ preDeploy: [{ command: flaggedCommand, location: 'remote' }], postDeploy: [] });
        DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
        await messageHandler({ command: 'moveSecretToKeychain', serverId: 'srv-1', hookCommand: flaggedCommand, name: 'DB_PASS' });
        expect(mockConfigManager.setServerHooks).toHaveBeenCalledWith('Production', {
          preDeploy: [{ command: 'mysql -u root -p${secret:DB_PASS} mydb', location: 'remote' }],
          postDeploy: [],
        });
      });

      it('leaves other hooks untouched and posts configUpdated plus secretsUpdated', async () => {
        serverWithHooks({
          preDeploy: [{ command: flaggedCommand, location: 'remote' }],
          postDeploy: [{ command: 'npm run notify', location: 'local' }],
        });
        DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
        await messageHandler({ command: 'moveSecretToKeychain', serverId: 'srv-1', hookCommand: flaggedCommand, name: 'DB_PASS' });
        const savedHooks = (mockConfigManager.setServerHooks as jest.Mock).mock.calls[0][1];
        expect(savedHooks.postDeploy).toEqual([{ command: 'npm run notify', location: 'local' }]);
        const commands = postedMessages().map(message => message.command);
        expect(commands).toContain('configUpdated');
        expect(commands).toContain('secretsUpdated');
      });

      it('does not re-post a hookSecretWarning when nothing flagged remains', async () => {
        serverWithHooks({ preDeploy: [{ command: flaggedCommand, location: 'remote' }], postDeploy: [] });
        DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
        await messageHandler({ command: 'moveSecretToKeychain', serverId: 'srv-1', hookCommand: flaggedCommand, name: 'DB_PASS' });
        expect(postedMessages().find(message => message.command === 'hookSecretWarning')).toBeUndefined();
      });

      it('re-posts a hookSecretWarning for other commands that are still flagged', async () => {
        const otherFlagged = 'deploy --password=stillhere99';
        serverWithHooks({
          preDeploy: [{ command: flaggedCommand, location: 'remote' }],
          postDeploy: [{ command: otherFlagged, location: 'local' }],
        });
        DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
        await messageHandler({ command: 'moveSecretToKeychain', serverId: 'srv-1', hookCommand: flaggedCommand, name: 'DB_PASS' });
        const warning = postedMessages().find(message => message.command === 'hookSecretWarning');
        expect(warning).toBeDefined();
        expect(warning.commands).toEqual([otherFlagged]);
      });

      it('posts a secretError and rewrites nothing when storing fails (e.g. invalid name)', async () => {
        mockHookSecretManager.store.mockRejectedValue(new Error('Invalid secret name "BAD NAME"'));
        serverWithHooks({ preDeploy: [{ command: flaggedCommand, location: 'remote' }], postDeploy: [] });
        DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
        await messageHandler({ command: 'moveSecretToKeychain', serverId: 'srv-1', hookCommand: flaggedCommand, name: 'BAD NAME' });
        expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'secretError' }));
        expect(mockConfigManager.setServerHooks).not.toHaveBeenCalled();
      });

      it('posts a secretError and stores nothing when the command has no detectable secret', async () => {
        const benign = 'npm run build';
        serverWithHooks({ preDeploy: [{ command: benign, location: 'local' }], postDeploy: [] });
        DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
        await messageHandler({ command: 'moveSecretToKeychain', serverId: 'srv-1', hookCommand: benign, name: 'API_TOKEN' });
        expect(mockHookSecretManager.store).not.toHaveBeenCalled();
        expect(mockWebview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'secretError' }));
      });

      it('does nothing when the server id is unknown', async () => {
        (mockConfigManager.getServerById as jest.Mock).mockResolvedValue(undefined);
        DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
        await messageHandler({ command: 'moveSecretToKeychain', serverId: 'gone', hookCommand: flaggedCommand, name: 'DB_PASS' });
        expect(mockHookSecretManager.store).not.toHaveBeenCalled();
        expect(mockConfigManager.setServerHooks).not.toHaveBeenCalled();
      });
    });

    it('saveHooks persists a ${secret:NAME} reference verbatim — never a value', async () => {
      DeploymentSettingsPanel.createOrShow(mockContext, dependenciesWithSecrets());
      const hooks = {
        preDeploy: [{ command: 'deploy --token ${secret:API_TOKEN}', location: 'local' }],
        postDeploy: [],
      };
      await messageHandler({ command: 'saveHooks', serverId: 'srv-1', hooks });
      expect(mockConfigManager.setServerHooks).toHaveBeenCalledWith('Production', expect.objectContaining({
        preDeploy: [expect.objectContaining({ command: 'deploy --token ${secret:API_TOKEN}' })],
      }));
    });
  });

  describe('per-server uploadOnSave override (feature 35a)', () => {
    const base = { id: 'srv-1', name: 'Production', type: 'sftp', credentialId: 'cred-1', rootPath: '/var/www' };

    beforeEach(() => {
      // Earlier tests mutate the shared fixture in place (renames, emptied
      // mappings) — start from a pristine config.
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        defaultServerId: 'srv-1', servers: { Production: { ...serverFixture, mappings: [...serverFixture.mappings] } },
      });
    });

    it.each([true, false])('saveServer persists an explicit uploadOnSave=%s on the server', async (value) => {
      DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
      await messageHandler({ command: 'saveServer', payload: { ...base, uploadOnSave: value } });
      const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
      expect(savedConfig.servers.Production.uploadOnSave).toBe(value);
    });

    it('saveServer without uploadOnSave in the payload writes no field (inherit) — and drops a previous override', async () => {
      (mockConfigManager.getConfig as jest.Mock).mockResolvedValue({
        defaultServerId: 'srv-1', servers: { Production: { ...serverFixture, uploadOnSave: true } },
      });
      DeploymentSettingsPanel.createOrShow(mockContext, dependencies());
      await messageHandler({ command: 'saveServer', payload: base });
      const savedConfig = (mockConfigManager.saveConfig as jest.Mock).mock.calls[0][0];
      expect(savedConfig.servers.Production).not.toHaveProperty('uploadOnSave');
    });
  });
});
