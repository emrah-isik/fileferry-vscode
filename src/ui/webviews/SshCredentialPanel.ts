import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import { randomBytes } from 'crypto';
import { CredentialManager, CredentialDestinationChangedError } from '../../storage/CredentialManager';
import { ProjectConfigManager } from '../../storage/ProjectConfigManager';
import { createTransferService } from '../../transferServiceFactory';
import { toConnectTarget } from '../../connectTarget';
import { generateId } from '../../utils/uuid';
import { SshCredential, SshCredentialWithSecret } from '../../models/SshCredential';
import { validateSshCredential } from '../../utils/validation';
import { describeResolution } from '../../ssh/SshConfigResolver';
import { HopConnectError } from '../../ssh/connectErrors';

// Change notification is NOT a panel concern (18a-2b): CredentialManager
// fires onDidChange on every save/delete; subscribers wire up in extension.ts.
// The panel is one such subscriber (35b): a save from outside it (the
// vscode-sftp import) refreshes its list; its own saves post credentialSaved.
import type { FollowPanelChange } from '../../commands/automaticUploads';

interface Deps {
  credentialManager: CredentialManager;
  configManager: ProjectConfigManager;
  /** Agent Protection: the automatic-upload consent moves along with a change made here. */
  followPanelChange?: FollowPanelChange;
}

// Messages posted from the webview. `command` selects the handler; the other
// fields are optional because each command carries only the data it needs.
interface SshCredentialMessage {
  command: string;
  payload?: {
    credential: Partial<SshCredential>;
    password?: string;
    passphrase?: string;
  };
  id?: string;
  credential?: SshCredential;
  password?: string;
  passphrase?: string;
}

export class SshCredentialPanel {
  private static currentPanel: SshCredentialPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];

  static createOrShow(
    context: vscode.ExtensionContext,
    deps: Deps,
    options?: { selectCredentialId?: string }
  ): void {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (SshCredentialPanel.currentPanel) {
      const openPanel = SshCredentialPanel.currentPanel;
      openPanel.panel.reveal(column);
      // credentials.json can change without a change event (an edit made
      // outside FileFerry, R2-1): re-read it on every reveal, so the form and
      // its "changed outside FileFerry" notice reflect the file as it is now.
      // The selection message follows the refresh, because selecting is what
      // redraws the form.
      void openPanel.pushUpdatedCredentials().then(() => {
        if (options?.selectCredentialId) {
          // Deliberate switch: the caller (e.g. Deployment Settings' Manage…
          // link) wants THIS credential in front, even if another is selected.
          openPanel.panel.webview.postMessage({
            command: 'selectCredential',
            id: options.selectCredentialId,
          });
        }
      });
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'fileferryCredentials',
      'FileFerry: Credentials',
      column,
      {
        enableScripts: true,
        localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, 'webview-ui', 'ssh-credentials'),
        ],
        retainContextWhenHidden: true,
      }
    );

    SshCredentialPanel.currentPanel = new SshCredentialPanel(panel, context, deps, options?.selectCredentialId);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    private readonly deps: Deps,
    private readonly initialSelectedCredentialId?: string
  ) {
    this.panel = panel;
    this.panel.webview.html = this.buildHtml(context);

    this.panel.webview.onDidReceiveMessage(
      (msg) => this.handleMessage(msg),
      undefined,
      this.disposables
    );

    deps.credentialManager.onDidChange?.(() => {
      if (!this.handlingOwnMessage) { void this.pushUpdatedCredentials(); }
    }, null, this.disposables);

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  private handlingOwnMessage = false;

  private async handleMessage(msg: SshCredentialMessage): Promise<void> {
    this.handlingOwnMessage = true;
    try {
      const follow = msg.command === 'saveCredential' ? this.deps.followPanelChange : undefined;
      await (follow ? follow(() => this.dispatchMessage(msg)) : this.dispatchMessage(msg));
    } finally {
      this.handlingOwnMessage = false;
    }
  }

  // Secret fields never reach the webview: getAll() carries none.
  private async pushUpdatedCredentials(): Promise<void> {
    const credentials = await this.deps.credentialManager.getAll();
    this.panel.webview.postMessage({
      command: 'credentialsUpdated',
      credentials,
      destinationChanges: await this.deps.credentialManager.getDestinationChanges(),
    });
  }

  private async dispatchMessage(msg: SshCredentialMessage): Promise<void> {
    switch (msg.command) {
      case 'ready':
        await this.sendInitialState();
        break;

      case 'saveCredential':
        if (!msg.payload) break;
        await this.handleSaveCredential(msg.payload);
        break;

      case 'deleteCredential':
        if (!msg.id) break;
        await this.handleDeleteCredential(msg.id);
        break;

      case 'testConnection':
        if (!msg.credential) break;
        await this.handleTestConnection(msg.credential, msg.password, msg.passphrase);
        break;

      case 'browsePrivateKey':
        await this.handleBrowsePrivateKey();
        break;

      case 'cloneCredential':
        if (!msg.id) break;
        await this.handleCloneCredential(msg.id);
        break;
    }
  }

  private async sendInitialState(): Promise<void> {
    // getAll() returns credentials without secret fields — passwords never go to the webview
    const credentials = await this.deps.credentialManager.getAll();
    this.panel.webview.postMessage({
      command: 'init',
      credentials,
      // R2-1: credentials whose host, port or user in credentials.json no
      // longer match what their secret was saved for, with the saved values.
      // The form shows a notice; saving the credential confirms the new ones.
      destinationChanges: await this.deps.credentialManager.getDestinationChanges(),
      // Preselects the credential the opener asked for (Manage… from a
      // server's credential dropdown); the webview falls back to the first.
      ...(this.initialSelectedCredentialId ? { selectedId: this.initialSelectedCredentialId } : {}),
    });
  }

  private async handleSaveCredential(payload: {
    credential: Partial<SshCredential>;
    password?: string;
    passphrase?: string;
  }): Promise<void> {
    const { credential, password, passphrase } = payload;

    const existing = await this.deps.credentialManager.getAll();
    const validationErrors = validateSshCredential(
      { ...credential, password },
      existing,
      credential.id || undefined
    );
    if (validationErrors.length > 0) {
      const errors = Object.fromEntries(validationErrors.map(e => [e.field, e.message]));
      this.panel.webview.postMessage({ command: 'validationError', errors });
      return;
    }

    const saved: SshCredential = {
      id: credential.id || generateId(),
      name: credential.name!.trim(),
      host: credential.host!.trim(),
      port: Number(credential.port) || 22,
      username: credential.username!.trim(),
      authMethod: credential.authMethod!,
      privateKeyPath: credential.privateKeyPath?.trim() || undefined,
      agentSocketPath: credential.agentSocketPath?.trim() || undefined,
      useSshConfig: credential.useSshConfig || undefined,
      jumpHosts: credential.jumpHosts && credential.jumpHosts.length > 0 ? credential.jumpHosts : undefined,
    };

    // Empty string → undefined → CredentialManager.save() skips the keychain write
    await this.deps.credentialManager.save(saved, password || undefined, passphrase || undefined);

    // Check private key file permissions (informational only — does not block save)
    if (saved.authMethod === 'key' && saved.privateKeyPath) {
      try {
        const stats = await fs.stat(saved.privateKeyPath);
        const mode = stats.mode & 0o777;
        if (mode !== 0o600) {
          this.panel.webview.postMessage({
            command: 'warning',
            field: 'privateKeyPath',
            message: `Key file has permissions ${mode.toString(8)} — SSH requires 600. Run: chmod 600 ${saved.privateKeyPath}`,
          });
        }
      } catch {
        // File not accessible — will fail at connect time
      }
    }

    this.panel.webview.postMessage({
      command: 'credentialSaved',
      credential: saved,
      destinationChanges: await this.deps.credentialManager.getDestinationChanges(),
    });
    if (saved.useSshConfig) {
      this.postSshConfigSummary(saved);
    }
    vscode.window.showInformationMessage(`FileFerry: Credential "${saved.name}" saved.`);
  }

  // Surfaces what ~/.ssh/config resolution did for an alias credential, so alias
  // mode is never silent (no file / no match / resolved target / overrides).
  private postSshConfigSummary(credential: {
    host: string; port?: number; username?: string; privateKeyPath?: string; authMethod?: string; jumpHosts?: string[];
  }): void {
    const summary = describeResolution({
      host: credential.host,
      port: credential.port,
      username: credential.username,
      privateKeyPath: credential.privateKeyPath,
      authMethod: credential.authMethod,
      // 18b: the summary shows the ProxyJump route, or that explicit hops win.
      jumpHosts: credential.jumpHosts,
    });
    this.panel.webview.postMessage({
      command: 'sshConfigSummary',
      status: summary.status,
      lines: summary.lines,
    });
  }

  private async handleDeleteCredential(id: string): Promise<void> {
    const credentials = await this.deps.credentialManager.getAll();
    const credential = credentials.find(c => c.id === id);
    const config = await this.deps.configManager.getConfig();

    // Delete guard (18a-2b, Q28/H5): a referenced credential cannot be
    // deleted — neither cascade-delete nor a dangling id is acceptable. Scans
    // servers AND every other credential's jumpHosts; names are display-only.
    const serverReferences = config
      ? Object.entries(config.servers).filter(([, s]) => s.credentialId === id).map(([name]) => name)
      : [];
    const hopReferences = credentials
      .filter(c => c.id !== id && (c.jumpHosts ?? []).includes(id))
      .map(c => c.name);
    if (serverReferences.length > 0 || hopReferences.length > 0) {
      const reasons: string[] = [];
      if (serverReferences.length > 0) {
        reasons.push(`used by server${serverReferences.length > 1 ? 's' : ''}: ${serverReferences.join(', ')}`);
      }
      if (hopReferences.length > 0) {
        reasons.push(`used as a jump host by: ${hopReferences.join(', ')}`);
      }
      vscode.window.showErrorMessage(
        `FileFerry: Cannot delete "${credential?.name ?? 'this credential'}" — ${reasons.join('; ')}. Reassign those first.`
      );
      return;
    }

    const answer = await vscode.window.showWarningMessage(
      `Delete "${credential?.name ?? 'this credential'}"? This cannot be undone.`,
      { modal: true },
      'Delete'
    );
    if (answer !== 'Delete') return;

    await this.deps.credentialManager.delete(id);
    this.panel.webview.postMessage({ command: 'credentialDeleted', id });
  }

  private async handleTestConnection(
    credential: SshCredential,
    password?: string,
    passphrase?: string
  ): Promise<void> {
    let resolvedPassword = password || undefined;
    let resolvedPassphrase = passphrase || undefined;

    // If the form's secret fields are blank and this is an existing credential,
    // fetch the stored secrets from the keychain so the test can actually connect.
    if (credential.id && (resolvedPassword === undefined || resolvedPassphrase === undefined)) {
      try {
        const stored = await this.deps.credentialManager.getWithSecret(credential.id);
        if (resolvedPassword === undefined) resolvedPassword = stored.password;
        if (resolvedPassphrase === undefined) resolvedPassphrase = stored.passphrase;
      } catch (err: unknown) {
        // R2-1: the stored secret is withheld because the credential was
        // changed outside FileFerry. Say so here; a test that went on without
        // the secret would only report a misleading authentication failure.
        if (err instanceof CredentialDestinationChangedError) {
          this.panel.webview.postMessage({ command: 'testResult', success: false, message: err.message });
          return;
        }
        // Credential not yet saved — proceed with whatever was typed
      }
    }

    // Assemble a temporary credential with the resolved secrets — never persisted
    const tempCredential: SshCredentialWithSecret = {
      ...credential,
      password: resolvedPassword,
      passphrase: resolvedPassphrase,
    };

    // Show what ~/.ssh/config resolved (before connecting, so it's visible even
    // if the connection then fails).
    if (credential.useSshConfig) {
      this.postSshConfigSummary(credential);
    }

    const service = createTransferService('sftp');
    try {
      await service.connect(toConnectTarget(tempCredential, 'sftp'), { password: tempCredential.password, passphrase: tempCredential.passphrase });
      await service.disconnect();
      this.panel.webview.postMessage({ command: 'testResult', success: true, message: 'Connected successfully' });
    } catch (err: unknown) {
      // Chain-aware reporting (18a-2b, Q16): a HopConnectError says WHICH hop
      // failed — pass the attribution through so the webview can show it.
      // (SftpService already unwraps hop failures whose cause is an
      // InteractionRequiredError; those messages name host:port themselves.)
      if (err instanceof HopConnectError) {
        this.panel.webview.postMessage({
          command: 'testResult',
          success: false,
          message: err.cause.message,
          hopIndex: err.hopIndex,
          hopHost: err.hopHost,
        });
        return;
      }
      this.panel.webview.postMessage({
        command: 'testResult',
        success: false,
        message: (err as Error).message,
      });
    }
  }

  private async handleCloneCredential(id: string): Promise<void> {
    const original = await this.deps.credentialManager.getWithSecret(id);
    if (!original) { return; }
    const all = await this.deps.credentialManager.getAll();
    let cloneName = `${original.name} (copy)`;
    if (all.some(c => c.name.toLowerCase() === cloneName.toLowerCase())) {
      cloneName = `${original.name} (copy ${Date.now()})`;
    }
    const clone: SshCredential = {
      id: generateId(),
      name: cloneName,
      host: original.host,
      port: original.port,
      username: original.username,
      authMethod: original.authMethod,
      privateKeyPath: original.privateKeyPath,
      agentSocketPath: original.agentSocketPath,
      useSshConfig: original.useSshConfig,
      jumpHosts: original.jumpHosts,
    };
    await this.deps.credentialManager.save(clone, original.password, original.passphrase);
    await this.sendInitialState();
    this.panel.webview.postMessage({
      command: 'credentialSaved',
      credential: clone,
      destinationChanges: await this.deps.credentialManager.getDestinationChanges(),
    });
  }

  private async handleBrowsePrivateKey(): Promise<void> {
    const result = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      title: 'Select Private Key File',
      filters: { 'Key Files': ['pem', 'key', 'ppk'], 'All Files': ['*'] },
    });
    if (result && result.length > 0) {
      this.panel.webview.postMessage({
        command: 'privateKeySelected',
        path: result[0].fsPath,
      });
    }
  }

  private buildHtml(context: vscode.ExtensionContext): string {
    const webview = this.panel.webview;
    const nonce = randomBytes(16).toString('hex');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, 'webview-ui', 'ssh-credentials', 'main.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(context.extensionUri, 'webview-ui', 'ssh-credentials', 'style.css')
    );

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${styleUri}">
  <title>FileFerry: Credentials</title>
</head>
<body>
  <div id="app">
    <div id="credential-list-panel"></div>
    <div id="credential-detail-panel"></div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    SshCredentialPanel.currentPanel = undefined;
    this.panel.dispose();
    this.disposables.forEach(d => d.dispose());
    this.disposables.length = 0;
  }
}
