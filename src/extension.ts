import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { CredentialManager } from './storage/CredentialManager';
import { ProjectConfigManager } from './storage/ProjectConfigManager';
import { HookSecretManager } from './storage/HookSecretManager';
import { migrateIfNeeded } from './storage/ConfigMigration';
import { makeUploadSelectedHandler } from './commands/uploadSelectedHandler';
import { makeUploadToServersHandler } from './commands/uploadToServersHandler';
import { makeSyncToRemoteHandler } from './commands/syncToRemoteHandler';
import { makeSyncFolderToRemoteHandler } from './commands/syncFolderToRemoteHandler';
import { makeShowRemoteDiffHandler } from './commands/showRemoteDiffHandler';
import { uploadAllChanged } from './commands/uploadAllChanged';
import { uploadOnlyNewer } from './commands/uploadOnlyNewer';
import { uploadFromCommits } from './commands/uploadFromCommits';
import { WithheldSecretWarning } from './ui/withheldSecretWarning';
import { StatusBarItem } from './ui/StatusBarItem';
import { DeploymentSettingsPanel } from './ui/webviews/DeploymentSettingsPanel';
import { ProjectSettingsPanel } from './ui/webviews/ProjectSettingsPanel';
import { DeploymentReviewPanel } from './ui/webviews/DeploymentReviewPanel';
import { UploadHistoryPanel } from './ui/webviews/UploadHistoryPanel';
import { SshCredentialPanel } from './ui/webviews/SshCredentialPanel';
import { RemoteBrowserConnection } from './remoteBrowser/RemoteBrowserConnection';
import { RemoteOperations } from './remoteBrowser/serverBoundOperations';
import { RemoteFileItem } from './remoteBrowser/RemoteFileItem';
import { toConnectTarget } from './connectTarget';
import { resolveUploadOnSave, uploadOnSaveToggleMessage } from './services/uploadOnSaveResolution';
import { RemoteBrowserProvider } from './remoteBrowser/RemoteBrowserProvider';
import { ServersProvider } from './remoteBrowser/ServersProvider';
import { openRemoteFile } from './commands/openRemoteFile';
import { RemoteEditSessionRegistry } from './services/RemoteEditSessionRegistry';
import { RemoteEditSaveListener } from './services/RemoteEditSaveListener';
import { copyRemotePath } from './commands/copyRemotePath';
import { downloadToWorkspace } from './commands/downloadToWorkspace';
import { diffRemoteWithLocal } from './commands/diffRemoteWithLocal';
import { deleteRemoteItem } from './commands/deleteRemoteItem';
import { privateTempDirectory } from './services/PrivateTempDirectory';
import { onCurrentListing, resolveListedTargets, resolveListedTarget } from './commands/remoteTargets';
import { createRemoteFile } from './commands/createRemoteFile';
import { createRemoteFolder } from './commands/createRemoteFolder';
import { renameRemoteItem } from './commands/renameRemoteItem';
import { duplicateRemoteItem } from './commands/duplicateRemoteItem';
import { moveRemoteItem } from './commands/moveRemoteItem';
import { chmodRemoteItem } from './commands/chmodRemoteItem';
import { uploadFilesHere, uploadFolderHere } from './commands/uploadHere';
import { disconnectRemoteBrowser } from './commands/disconnectRemoteBrowser';
import { openSshTerminal, OpenSshTerminalSelection } from './commands/openSshTerminal';
import { importFromVscodeSftp } from './commands/importFromVscodeSftp';
import { resetConfirmations } from './commands/resetConfirmations';
import { makeSetDefaultServerHandler } from './commands/setDefaultServer';
import { makeTestConnectionFromPaletteHandler } from './commands/testConnectionFromPalette';
import { detectVscodeSftp } from './importers/vscodeSftp/detection';
import { UploadOnSaveService } from './services/UploadOnSaveService';
import { FileWatcherService } from './services/FileWatcherService';
import { DeploymentServer } from './models/DeploymentServer';
import { ProjectBinding } from './models/ProjectBinding';
import { withErrorHandling as wrapErrors } from './utils/withErrorHandling';
import { GitService } from './gitService';
import { ChangedFilesView } from './changedFiles/ChangedFilesView';
import { uploadChangedFilesSelection } from './commands/uploadChangedFilesSelection';
import { uploadChangedFilesOnlyNewer } from './commands/uploadChangedFilesOnlyNewer';
import { connectProviderRegistry } from './ssh/connectProviders';
import { HostKeyManager } from './ssh/HostKeyManager';
import { createHopCredentialResolver } from './ssh/hopCredentialResolver';
import { environmentIdentifier } from './storage/environmentIdentifier';
import { JumpHostPool } from './ssh/JumpHostPool';
import { VscodeHostKeyProvider, VscodeKeyboardInteractiveProvider } from './ssh/vscodeConnectProviders';
import { Client as Ssh2Client } from 'ssh2';
import { ProtectionSetting } from './deployment/protectionSetting';
import { protectionGuard } from './deployment/approvedAction';
import { plainFtpGate } from './deployment/plainFtp';
import { mutationGuardRegistry } from './deployment/mutationGuard';
import { SharedClaims } from './deployment/sharedClaims';
import { vscodeProtectionStorage } from './storage/vscodeProtectionStorage';
import { vscodeApprovalDialog } from './ui/vscodeApprovalDialog';
import { ProtectedDeployments } from './commands/protectedDeployments';
import { ProtectionStatusItem, suggestAgentProtection, switchAgentProtection } from './commands/agentProtection';
import { AutomaticUploads, FollowPanelChange } from './commands/automaticUploads';
import { AutomaticUploadConsents } from './deployment/automaticUpload';

let output: vscode.OutputChannel;

// Per-project keychain store for ${secret:NAME} hook secrets; undefined when
// no workspace folder is open (the settings panel reports that on use).
function makeHookSecretManager(context: vscode.ExtensionContext): HookSecretManager | undefined {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return workspaceRoot ? new HookSecretManager(context, workspaceRoot) : undefined;
}

function withErrorHandling<Args extends unknown[]>(
  label: string,
  fn: (...args: Args) => Promise<void>
): (...args: Args) => Promise<void> {
  return wrapErrors(label, output, fn as (...args: unknown[]) => Promise<void>) as (
    ...args: Args
  ) => Promise<void>;
}

async function readTextFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('FileFerry');
  context.subscriptions.push(output);

  const environmentId = environmentIdentifier(vscode.env.remoteName, context.globalStorageUri.fsPath);
  const credentialManager = new CredentialManager(context, environmentId);
  // R2-1: record the destination of credentials stored by an older version
  // now, at upgrade time, not at whatever moment they are first used.
  credentialManager.migrateDestinationBindings().catch(err => {
    output.appendLine(`[warn] Could not record credential destinations: ${err instanceof Error ? err.message : String(err)}`);
  });
  const withheldSecretWarning = new WithheldSecretWarning(line => output.appendLine(line));
  context.subscriptions.push(
    credentialManager.onDidWithholdSecret(event => withheldSecretWarning.show(event)),
    credentialManager.onDidChange(event => withheldSecretWarning.credentialChanged(event.id))
  );
  const configManager = new ProjectConfigManager();

  // Every SSH connect (deploys, Test Connection, Remote Files, …) reads these
  // providers from the registry unless the caller passes its own. The log
  // goes to the plain (unmasked) channel — callers never pass secrets.
  const sshLog = (line: string): void => output.appendLine(`[ssh] ${line}`);
  // Extension-level jump-host pool singleton (18a-2a, R8-3): every chain
  // connect shares live bastion connections through the registry.
  const jumpHostPool = new JumpHostPool({
    createClient: () => new Ssh2Client(),
    log: sshLog,
  });
  // R2-1: trusted host keys live in SecretStorage. Copy the hosts an older
  // version trusted now, at upgrade time, not at the first connect.
  const hostKeyManager = new HostKeyManager(context.globalStorageUri.fsPath, context.secrets, environmentId);
  hostKeyManager.migrateKnownHosts().catch(err => {
    output.appendLine(`[warn] Could not migrate trusted host keys: ${err instanceof Error ? err.message : String(err)}`);
  });
  connectProviderRegistry.set({
    keyboardInteractive: new VscodeKeyboardInteractiveProvider(),
    hostKey: new VscodeHostKeyProvider(hostKeyManager, sshLog),
    jumpHosts: {
      pool: jumpHostPool,
      resolveCredential: createHopCredentialResolver(credentialManager),
    },
    log: sshLog,
    warn: (message) => {
      sshLog(message);
      void vscode.window.showWarningMessage(message);
    },
  });
  context.subscriptions.push({ dispose: () => connectProviderRegistry.clear() });
  context.subscriptions.push({ dispose: () => jumpHostPool.dispose() });

  // Migrate old servers.json + project binding → new fileferry.json on first activation
  const oldServersPath = path.join(context.globalStorageUri.fsPath, 'servers.json');
  migrateIfNeeded({
    getExistingConfig: () => configManager.getConfig(),
    readOldServers: () => readJsonFile<DeploymentServer[]>(oldServersPath).then(s => s ?? []),
    readOldBinding: () => {
      const folders = vscode.workspace.workspaceFolders;
      if (!folders || folders.length === 0) { return Promise.resolve(null); }
      const bindingPath = path.join(folders[0].uri.fsPath, '.vscode', 'fileferry.json');
      return readJsonFile<ProjectBinding>(bindingPath);
    },
    getCredentials: () => credentialManager.getAll(),
    saveConfig: (config) => configManager.saveConfig(config),
  }).then(migrated => {
    if (migrated) {
      output.appendLine('[info] Migrated legacy server configuration to new project-scoped format.');
    }
  }).catch(err => {
    output.appendLine(`[warn] Config migration failed: ${err instanceof Error ? err.message : String(err)}`);
  });

  const statusBar = new StatusBarItem(context, configManager);
  context.subscriptions.push(statusBar);

  // Agent Protection (feature 45, M2). The guard stands behind every
  // connection; with protection off it lets everything through.
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const protectionSetting = workspaceFolder === undefined
    ? undefined
    : new ProtectionSetting(vscodeProtectionStorage(context, environmentId, workspaceFolder));
  if (protectionSetting) {
    mutationGuardRegistry.set(protectionGuard(protectionSetting), plainFtpGate(protectionSetting, vscodeApprovalDialog));
    context.subscriptions.push({ dispose: () => mutationGuardRegistry.clear() });
  }
  const protection: ProtectedDeployments | undefined = protectionSetting && new ProtectedDeployments({
    context, configManager, credentialManager, output, setting: protectionSetting,
    dialog: vscodeApprovalDialog,
    review: new DeploymentReviewPanel(
      context.extensionUri, (server, remotePath) => protection!.download(server.serverId, remotePath)
    ),
    claims: new SharedClaims(workspaceFolder!),
  });
  const automaticUploads = protectionSetting && protection && new AutomaticUploads({
    configManager, consents: new AutomaticUploadConsents(protectionSetting), dialog: vscodeApprovalDialog,
    readServer: serverId => protection.readServer(serverId),
    turnOff: () => configManager.turnOffAutomaticUpload(),
  });
  if (protectionSetting) {
    context.subscriptions.push(new ProtectionStatusItem(protectionSetting));
    suggestAgentProtection(context.globalState, protectionSetting, async () =>
      Object.keys((await configManager.getConfig())?.servers ?? {}).length > 0
    ).catch(err => {
      output.appendLine(`[warn] ${err instanceof Error ? err.message : String(err)}`);
    });
  }
  const followPanelChange = automaticUploads?.followPanelChange;
  const followCommandChange: FollowPanelChange = automaticUploads?.followCommandChange ?? (change => change());

  const uploadOnSave = new UploadOnSaveService({ credentialManager, configManager, automaticUploads });
  context.subscriptions.push(uploadOnSave.register());

  const fileWatcher = new FileWatcherService({ credentialManager, configManager, output, automaticUploads });
  context.subscriptions.push(fileWatcher.register());

  // Thin void adapter over CredentialManager.onDidChange for UI refreshes
  // (Servers view, Deployment Settings' credential dropdown). Kept separate
  // from the manager's typed event on purpose (18a-2b decision): consumers
  // here only need "something changed", and the manager event is the single
  // source — SshCredentialPanel no longer reports changes itself.
  const credentialsChangedEmitter = new vscode.EventEmitter<void>();
  context.subscriptions.push(credentialsChangedEmitter);
  context.subscriptions.push(credentialManager.onDidChange((event) => {
    // Order matters: evict the stale pooled hop BEFORE the UI refresh events
    // trigger renders that might re-acquire it (H3/Q14).
    jumpHostPool.evictBySourceId(event.id);
    credentialsChangedEmitter.fire();
  }));

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'fileferry.agentProtection',
      withErrorHandling('agentProtection', () => switchAgentProtection(protectionSetting, vscodeApprovalDialog))
    ),

    vscode.commands.registerCommand(
      'fileferry.uploadSelected',
      withErrorHandling('uploadSelected',
        makeUploadSelectedHandler({ credentialManager, configManager, context, output, protection })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.uploadToServers',
      withErrorHandling('uploadToServers',
        makeUploadToServersHandler({ credentialManager, configManager, context, output, protection })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.syncToRemote',
      withErrorHandling('syncToRemote',
        makeSyncToRemoteHandler({ credentialManager, configManager, context, output, protection })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.syncFolderToRemote',
      withErrorHandling('syncFolderToRemote',
        makeSyncFolderToRemoteHandler({ credentialManager, configManager, context, output, protection })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.uploadAllChanged',
      withErrorHandling('uploadAllChanged', async () =>
        uploadAllChanged({ credentialManager, configManager, context, output, protection })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.uploadOnlyNewer',
      withErrorHandling('uploadOnlyNewer', async () =>
        uploadOnlyNewer({ credentialManager, configManager, context, output, protection })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.uploadFromCommits',
      withErrorHandling('uploadFromCommits', async (arg1: unknown, arg2: unknown) =>
        uploadFromCommits(arg1, arg2, { credentialManager, configManager, context, output, protection })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.openSettings',
      withErrorHandling('openSettings', async () =>
        DeploymentSettingsPanel.createOrShow(context, {
          credentialManager,
          configManager,
          credentialsChanged: credentialsChangedEmitter.event,
          hookSecretManager: makeHookSecretManager(context),
          followPanelChange,
        })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.openCredentials',
      // The optional argument preselects a credential (Deployment Settings'
      // Manage… link passes the server's current one). typeof-guarded: a
      // palette invocation passes nothing, other callers could pass anything.
      withErrorHandling('openCredentials', async (credentialId?: unknown) =>
        SshCredentialPanel.createOrShow(
          context,
          { credentialManager, configManager, followPanelChange },
          typeof credentialId === 'string' && credentialId ? { selectCredentialId: credentialId } : undefined
        )
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.switchServer',
      withErrorHandling('switchServer', async () => {
        const config = await configManager.getConfig();
        if (!config || Object.keys(config.servers).length === 0) {
          vscode.window.showWarningMessage(
            'FileFerry: No servers configured. Open Deployment Settings to add one.'
          );
          return;
        }
        const items = Object.entries(config.servers).map(([name, server]) => ({
          label: name,
          description: server.id === config.defaultServerId ? '(current default)' : server.rootPath,
          id: server.id,
        }));
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: 'Select default deployment server for this project',
        });
        if (picked) {
          await followCommandChange(() => configManager.setDefaultServer(picked.id));
          statusBar.refresh();
          vscode.window.showInformationMessage(
            `FileFerry: Default server set to "${picked.label}"`
          );
        }
      })
    ),

    vscode.commands.registerCommand(
      'fileferry.showRemoteDiff',
      withErrorHandling('showRemoteDiff',
        makeShowRemoteDiffHandler({ credentialManager, configManager })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.resetConfirmations',
      withErrorHandling('resetConfirmations', () => resetConfirmations(context.globalState))
    ),

    vscode.commands.registerCommand(
      'fileferry.statusBarMenu',
      withErrorHandling('statusBarMenu', () => statusBar.showMenu())
    ),

    vscode.commands.registerCommand(
      'fileferry.toggleUploadOnSave',
      withErrorHandling('toggleUploadOnSave', async () => {
        const newValue = await followCommandChange(() => configManager.toggleUploadOnSave());
        statusBar.refresh();
        // The default server may override the project toggle (35a) — say so
        // instead of claiming a change that has no effect on it.
        const config = await configManager.getConfig();
        const defaultServer = config ? await configManager.getServerById(config.defaultServerId) : undefined;
        vscode.window.showInformationMessage(
          uploadOnSaveToggleMessage(
            newValue,
            defaultServer?.name,
            resolveUploadOnSave({ uploadOnSave: newValue }, defaultServer?.server)
          )
        );
      })
    ),

    vscode.commands.registerCommand(
      'fileferry.toggleDryRun',
      withErrorHandling('toggleDryRun', async () => {
        const newValue = await configManager.toggleDryRun();
        statusBar.refresh();
        vscode.window.showInformationMessage(
          `FileFerry: Dry run mode ${newValue ? 'enabled' : 'disabled'}.`
        );
      })
    ),

    vscode.commands.registerCommand(
      'fileferry.openProjectSettings',
      withErrorHandling('openProjectSettings', async () =>
        ProjectSettingsPanel.createOrShow(context, { configManager, followPanelChange })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.showUploadHistory',
      withErrorHandling('showUploadHistory', async () =>
        UploadHistoryPanel.createOrShow(context, { configManager })
      )
    )
  );

  // Changed Files view — our own SCM-like tree we can read selection from.
  // VSCode's SCM view doesn't expose its selection to keybinding-invoked
  // commands; owning the tree sidesteps that limitation.
  const gitService = new GitService();
  const changedFilesView = new ChangedFilesView('fileferry.changedFilesView', gitService);
  context.subscriptions.push(changedFilesView);

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'fileferry.changedFiles.refresh',
      withErrorHandling('changedFiles.refresh', async () => changedFilesView.refresh())
    ),
    vscode.commands.registerCommand(
      'fileferry.changedFiles.uploadSelection',
      withErrorHandling('changedFiles.uploadSelection', async () =>
        uploadChangedFilesSelection(
          () => changedFilesView.getSelection(),
          { credentialManager, configManager, context, output, protection }
        )
      )
    ),
    vscode.commands.registerCommand(
      'fileferry.changedFiles.uploadOnlyNewer',
      withErrorHandling('changedFiles.uploadOnlyNewer', async () =>
        uploadChangedFilesOnlyNewer(
          () => changedFilesView.getSelection(),
          { credentialManager, configManager, context, output, protection }
        )
      )
    )
  );

  // Servers View
  const serversProvider = new ServersProvider(configManager, credentialManager);

  const serversTreeView = vscode.window.createTreeView('fileferry.serversView', {
    treeDataProvider: serversProvider,
  });

  // Set context key for welcome views
  async function updateHasServersContext(): Promise<void> {
    const config = await configManager.getConfig();
    const count = config ? Object.keys(config.servers).length : 0;
    await vscode.commands.executeCommand('setContext', 'fileferry.hasServers', count > 0);
  }
  updateHasServersContext();

  const runVscodeSftpImport = (): Promise<unknown> =>
    importFromVscodeSftp({
      workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      readFile: readTextFile,
      configManager,
      credentialManager,
      output,
      afterWrite: async () => {
        credentialsChangedEmitter.fire();
        statusBar.refresh();
        serversProvider.refresh();
        await updateHasServersContext();
      },
    });

  // One-time offer when a vscode-sftp workspace has no fileferry.json yet
  // (35b, Q3); "Not now" is remembered per workspace. Also sets the context
  // key behind the Servers welcome-view hint.
  detectVscodeSftp({
    workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    fileExists,
    joinPath: (...segments) => path.join(...segments),
    workspaceState: context.workspaceState,
    setContext: async (key, value) => { await vscode.commands.executeCommand('setContext', key, value); },
    showToast: () => Promise.resolve(vscode.window.showInformationMessage(
      'FileFerry: this workspace has a vscode-sftp config (.vscode/sftp.json). Import its servers? Passwords move into your OS keychain; sftp.json is left untouched.',
      'Import',
      'Not now'
    )),
    runImport: async () => { await runVscodeSftpImport(); },
    log: (line) => output.appendLine(`[info] ${line}`),
  }).catch(err => {
    output.appendLine(`[warn] vscode-sftp detection failed: ${err instanceof Error ? err.message : String(err)}`);
  });

  // Remote File Browser
  const browserConnection = new RemoteBrowserConnection(credentialManager, configManager, output, jumpHostPool);
  const browserProvider = new RemoteBrowserProvider(browserConnection);
  // Every fileferry.remoteBrowser.* command that acts on a row goes through
  // these two (R2-2): the argument only names a path, and the target is the
  // row the panel itself rendered for it.
  const findListedItem = (remotePath: string): RemoteFileItem | undefined =>
    browserProvider.findListedItem(remotePath);
  const listedTargets = (clickedArgument: unknown, selectedArguments: unknown): RemoteFileItem[] =>
    resolveListedTargets(clickedArgument, selectedArguments, findListedItem);
  const listedTarget = (clickedArgument: unknown): RemoteFileItem | undefined =>
    resolveListedTarget(clickedArgument, findListedItem);
  // Commands that act on a row or on the panel's current path. Not for
  // refresh, navigateTo, disconnect and copyPath, which touch no server path.
  const registerPanelCommand = <Arguments extends unknown[]>(
    command: string,
    handler: (...commandArguments: Arguments) => unknown
  ): vscode.Disposable =>
    vscode.commands.registerCommand(command, onCurrentListing(browserProvider, handler));

  // What those commands work with: the connection bound to the server whose
  // rows the panel shows, so a prompt or a batch that outlives a change of the
  // default server cannot act on the new one (register B-01).
  const panelConnection = (): RemoteOperations => {
    const serverId = browserProvider.getListedServerId();
    return serverId === null ? browserConnection : browserConnection.forServer(serverId);
  };

  // The terminal dials its own raw ssh2 client through the same registry
  // providers (prompts, host keys, pool) as every SFTP connect.
  const openTerminal = (selection: OpenSshTerminalSelection): Promise<void> =>
    openSshTerminal(selection, {
      protection,
      configManager,
      credentialManager,
      terminal: {
        providers: connectProviderRegistry.get(),
        coordinator: connectProviderRegistry.coordinator,
        createClient: () => new Ssh2Client(),
      },
    });
  const remoteEditSessionRegistry = new RemoteEditSessionRegistry();
  const remoteEditSaveListener = new RemoteEditSaveListener({
    protection,
    registry: remoteEditSessionRegistry,
    connection: browserConnection,
    configManager,
    output,
  });
  context.subscriptions.push(remoteEditSaveListener.register());

  const browserTreeView = vscode.window.createTreeView('fileferry.remoteBrowser', {
    treeDataProvider: browserProvider,
    showCollapseAll: true,
    canSelectMany: true,
  });

  // Update path indicator in Remote Files view header
  browserProvider.onDidChangePath(path => {
    browserTreeView.description = path || undefined;
  });

  context.subscriptions.push(
    serversTreeView,
    browserTreeView,
    { dispose: () => browserConnection.dispose() },

    // Servers commands
    vscode.commands.registerCommand(
      'fileferry.servers.setDefault',
      withErrorHandling('setDefault', makeSetDefaultServerHandler({
        configManager: {
          getServerById: id => configManager.getServerById(id),
          setDefaultServer: id => followCommandChange(() => configManager.setDefaultServer(id)),
        },
        onDefaultChanged: () => {
          statusBar.refresh();
          serversProvider.refresh();
          // resume, not refresh: picking a server is an explicit request to
          // browse it, so it also lifts an explicit-disconnect suspension.
          browserProvider.resume();
        },
      }))
    ),

    vscode.commands.registerCommand(
      'fileferry.servers.refresh',
      () => {
        serversProvider.refresh();
        updateHasServersContext();
      }
    ),

    vscode.commands.registerCommand(
      'fileferry.servers.editServer',
      withErrorHandling('editServer', async (item?: { serverId?: string }) =>
        DeploymentSettingsPanel.createOrShow(context, {
          credentialManager,
          configManager,
          credentialsChanged: credentialsChangedEmitter.event,
          hookSecretManager: makeHookSecretManager(context),
          followPanelChange,
        }, { selectServerId: item?.serverId })
      )
    ),

    vscode.commands.registerCommand(
      'fileferry.servers.testConnection',
      withErrorHandling('testConnection', async (item: { serverId?: string } | string | undefined) => {
        const serverId = typeof item === 'object' ? item?.serverId : item;
        const entry = serverId ? await configManager.getServerById(serverId) : undefined;
        if (!entry) {
          vscode.window.showErrorMessage('FileFerry: Server not found.');
          return;
        }
        const credential = await credentialManager.getWithSecret(entry.server.credentialId);
        const { createTransferService } = await import('./transferServiceFactory');
        const transfer = createTransferService(entry.server.type);
        try {
          await transfer.connect(
            toConnectTarget(credential, entry.server.type),
            { password: credential.password, passphrase: credential.passphrase }
          );
          await transfer.disconnect();
          vscode.window.showInformationMessage(`FileFerry: Connection to "${entry.name}" successful.`);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          vscode.window.showErrorMessage(`FileFerry: Connection to "${entry.name}" failed — ${message}`);
        }
      })
    ),

    vscode.commands.registerCommand(
      'fileferry.testConnection',
      withErrorHandling('testConnectionFromPalette', makeTestConnectionFromPaletteHandler({ configManager }))
    ),

    // Remote browser commands
    vscode.commands.registerCommand(
      'fileferry.remoteBrowser.refresh',
      () => browserProvider.resume()
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.openFile',
      (argument: unknown) => {
        const target = listedTarget(argument);
        if (!target) {
          return;
        }
        return openRemoteFile(target.entry, panelConnection(), remoteEditSessionRegistry);
      }
    ),

    vscode.commands.registerCommand(
      'fileferry.remoteBrowser.copyPath',
      (item: unknown, selectedItems?: unknown) =>
        copyRemotePath(listedTargets(item, selectedItems))
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.downloadToWorkspace',
      withErrorHandling('downloadToWorkspace', async (item: unknown, selectedItems?: unknown) => {
        const targetEntries = listedTargets(item, selectedItems).map(target => target.entry);
        await downloadToWorkspace(targetEntries, panelConnection(), configManager, protection);
      })
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.diffWithLocal',
      withErrorHandling('diffWithLocal', async (item: unknown) => {
        const target = listedTarget(item);
        if (!target) {
          return;
        }
        await diffRemoteWithLocal(target.entry, panelConnection(), configManager);
      })
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.delete',
      (item: unknown, selectedItems?: unknown) => deleteRemoteItem(
        listedTargets(item, selectedItems),
        panelConnection(),
        () => browserProvider.refresh(),
        protection
      )
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.rename',
      (item: unknown) => {
        const target = listedTarget(item);
        if (!target) {
          return;
        }
        return renameRemoteItem(target.entry, {
          connection: panelConnection(),
          protection,
          configManager,
          registry: remoteEditSessionRegistry,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.duplicate',
      (item: unknown, selectedItems?: unknown) =>
        duplicateRemoteItem(listedTargets(item, selectedItems), {
          connection: panelConnection(),
          protection,
          configManager,
          output,
          refresh: () => browserProvider.refresh(),
        })
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.move',
      (item: unknown, selectedItems?: unknown) =>
        moveRemoteItem(listedTargets(item, selectedItems), {
          connection: panelConnection(),
          protection,
          configManager,
          registry: remoteEditSessionRegistry,
          output,
          refresh: () => browserProvider.refresh(),
          getCurrentPath: () => browserProvider.getCurrentPath(),
        })
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.chmod',
      (item: unknown, selectedItems?: unknown) =>
        chmodRemoteItem(listedTargets(item, selectedItems), {
          connection: panelConnection(),
          protection,
          configManager,
          output,
          refresh: () => browserProvider.refresh(),
        })
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.uploadFilesHere',
      (item: unknown) => {
        const target = listedTarget(item);
        if (!target) {
          return;
        }
        return uploadFilesHere(target.entry.remotePath, {
          connection: panelConnection(),
          protection,
          configManager,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.uploadFolderHere',
      (item: unknown) => {
        const target = listedTarget(item);
        if (!target) {
          return;
        }
        return uploadFolderHere(target.entry.remotePath, {
          connection: panelConnection(),
          protection,
          configManager,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.uploadFilesToCurrentPath',
      () => {
        const currentPath = browserProvider.getCurrentPath();
        if (!currentPath) {
          vscode.window.showErrorMessage('FileFerry: The Remote Files panel has not listed a folder yet — expand it first.');
          return;
        }
        return uploadFilesHere(currentPath, {
          connection: panelConnection(),
          protection,
          configManager,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.uploadFolderToCurrentPath',
      () => {
        const currentPath = browserProvider.getCurrentPath();
        if (!currentPath) {
          vscode.window.showErrorMessage('FileFerry: The Remote Files panel has not listed a folder yet — expand it first.');
          return;
        }
        return uploadFolderHere(currentPath, {
          connection: panelConnection(),
          protection,
          configManager,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.createFile',
      (item: unknown) => {
        const target = listedTarget(item);
        if (!target) {
          return;
        }
        return createRemoteFile(target.entry.remotePath, {
          connection: panelConnection(),
          protection,
          configManager,
          registry: remoteEditSessionRegistry,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.createFolder',
      (item: unknown) => {
        const target = listedTarget(item);
        if (!target) {
          return;
        }
        return createRemoteFolder(target.entry.remotePath, {
          connection: panelConnection(),
          protection,
          configManager,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.createFileInCurrentPath',
      () => {
        const currentPath = browserProvider.getCurrentPath();
        if (!currentPath) {
          vscode.window.showErrorMessage('FileFerry: The Remote Files panel has not listed a folder yet — expand it first.');
          return;
        }
        return createRemoteFile(currentPath, {
          connection: panelConnection(),
          protection,
          configManager,
          registry: remoteEditSessionRegistry,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    registerPanelCommand(
      'fileferry.remoteBrowser.createFolderInCurrentPath',
      () => {
        const currentPath = browserProvider.getCurrentPath();
        if (!currentPath) {
          vscode.window.showErrorMessage('FileFerry: The Remote Files panel has not listed a folder yet — expand it first.');
          return;
        }
        return createRemoteFolder(currentPath, {
          connection: panelConnection(),
          protection,
          configManager,
          output,
          refresh: () => browserProvider.refresh(),
        });
      }
    ),

    vscode.commands.registerCommand(
      'fileferry.remoteBrowser.navigateTo',
      withErrorHandling('navigateTo', async () => {
        const path = await vscode.window.showInputBox({
          prompt: 'Enter remote path to browse',
          value: browserConnection.getRootPath(),
        });
        if (path) {
          browserProvider.navigateTo(path);
        }
      })
    ),

    vscode.commands.registerCommand(
      'fileferry.remoteBrowser.disconnect',
      withErrorHandling('disconnect', () => disconnectRemoteBrowser(browserProvider, jumpHostPool))
    ),

    // Open SSH Terminal (feature 20, Q11): palette → active server at its
    // root path; Servers tree → that server; Remote Files → that directory.
    vscode.commands.registerCommand(
      'fileferry.openSshTerminal',
      withErrorHandling('openSshTerminal', () => openTerminal({ serverId: null }))
    ),
    vscode.commands.registerCommand(
      'fileferry.servers.openSshTerminal',
      withErrorHandling('servers.openSshTerminal', (item: { serverId?: string } | undefined) =>
        openTerminal({ serverId: item?.serverId ?? null })
      )
    ),
    // Folder context menu → the clicked folder. Kept separate from the title
    // command below: VS Code passes the selected row to a title command that
    // shares its id, which would override the current path (manual §K K7).
    registerPanelCommand(
      'fileferry.remoteBrowser.openSshTerminalHere',
      withErrorHandling('remoteBrowser.openSshTerminalHere', async (item: unknown) => {
        // No argument (palette, keybinding) means the folder the panel shows.
        // An argument must be a listed row; an unlisted one opens nothing.
        if (item === undefined || item === null) {
          return openTerminal({ serverId: null, remotePath: browserProvider.getCurrentPath() ?? undefined });
        }
        const target = listedTarget(item);
        if (!target) {
          return;
        }
        return openTerminal({ serverId: null, remotePath: target.entry.remotePath });
      })
    ),

    // Panel title icon → always the folder the panel is showing, never a
    // selected row.
    registerPanelCommand(
      'fileferry.remoteBrowser.openSshTerminalCurrentPath',
      withErrorHandling('remoteBrowser.openSshTerminalCurrentPath', () =>
        openTerminal({ serverId: null, remotePath: browserProvider.getCurrentPath() ?? undefined })
      )
    ),

    // Import from vscode-sftp (feature 35b): pure parser/mapper/report modules
    // behind thin glue. Credential saves fire CredentialManager.onDidChange
    // (→ credentialsChangedEmitter); the config save fires onDidSaveConfig
    // (→ status bar). The Servers tree is refreshed explicitly because the
    // fileferry.json watcher below only listens for changes, not creation.
    vscode.commands.registerCommand(
      'fileferry.importFromVscodeSftp',
      withErrorHandling('importFromVscodeSftp', async () => {
        await runVscodeSftpImport();
      })
    ),

    // Refresh views when project config changes
    vscode.workspace.createFileSystemWatcher('**/.vscode/fileferry.json').onDidChange(
      () => {
        serversProvider.refresh();
        browserProvider.refresh();
      }
    ),

    // Refresh servers view when credentials change
    credentialsChangedEmitter.event(() => {
      serversProvider.refresh();
      updateHasServersContext();
    })
  );
}

export function deactivate(): Promise<void> {
  // VS Code cleans up context.subscriptions by itself. The window's private
  // temporary folder is ours to remove (R2-4); copies holding edits that
  // never reached a server are kept.
  return privateTempDirectory.dispose();
}
