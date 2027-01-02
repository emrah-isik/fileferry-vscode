import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createTransferService } from '../../transferServiceFactory';
import { protectionGuard } from '../../deployment/approvedAction';
import { plainFtpGate } from '../../deployment/plainFtp';
import { guardMutations } from '../../deployment/mutationGuard';
import { ProtectionSetting } from '../../deployment/protectionSetting';
import { DeploymentClaims, unsharedClaims } from '../../deployment/protectedDeployment';
import { ReviewView } from '../../deployment/deploymentApproval';
import { ProtectedDeployments } from '../../commands/protectedDeployments';
import { uploadSelected } from '../../commands/uploadSelected';
import { ProjectConfig, ProjectServer } from '../../models/ProjectConfig';
import { RemoteBrowserConnection } from '../../remoteBrowser/RemoteBrowserConnection';
import { RemoteFileItem } from '../../remoteBrowser/RemoteFileItem';
import { openRemoteFile } from '../../commands/openRemoteFile';
import { RemoteEditSaveListener } from '../../services/RemoteEditSaveListener';
import { RemoteEditSessionRegistry } from '../../services/RemoteEditSessionRegistry';
import { ProjectConfigManager } from '../../storage/ProjectConfigManager';
import { vscodeApprovalDialog } from '../../ui/vscodeApprovalDialog';
import { InMemoryServer } from './inMemoryServer';

/**
 * Runs the real commands against an in-memory server and a real temporary
 * workspace, and records every question they ask. The test file mocks
 * `transferServiceFactory`. Connections are guarded as in production.
 */
export class CommandHarness {
  workspace = '';
  server = new InMemoryServer();
  asked: string[] = [];
  /** Title and detail of every modal, in order. */
  modals: string[] = [];
  messages: string[] = [];
  /** Picks the first row, which goes ahead, unless a test says otherwise. */
  pickAnswer: (items: vscode.QuickPickItem[]) => vscode.QuickPickItem | undefined = items => items[0];
  /** Presses the button that goes ahead: the last one of an approval, else the only one. */
  modalAnswer: (buttons: string[]) => string | undefined = buttons =>
    (buttons.includes('Show Diff') ? 'Overwrite' : buttons[buttons.length - 1]);
  inputAnswer = 'new-name';
  suppressed = false;
  claims: DeploymentClaims = unsharedClaims;
  review: ReviewView | undefined;
  connection!: RemoteBrowserConnection;
  registry = new RemoteEditSessionRegistry();
  readonly configManager = new ProjectConfigManager();
  readonly lines: string[] = [];
  readonly output = {
    appendLine: (line: string) => { this.lines.push(line); }, append: jest.fn(), show: jest.fn(),
  } as unknown as vscode.OutputChannel;
  private stored: string | undefined;
  private marker = false;
  readonly setting = new ProtectionSetting({
    readRecord: async () => this.stored, writeRecord: async text => { this.stored = text; },
    readMarker: () => this.marker, writeMarker: async on => { this.marker = on; },
  });
  readonly context = {
    globalState: { get: () => this.suppressed, update: jest.fn(), keys: () => [] },
    workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: jest.fn() },
    secrets: { get: jest.fn(), store: jest.fn() },
  } as unknown as vscode.ExtensionContext;
  credential = { id: 'cred', name: 'cred', host: 'h', port: 22, username: 'u', authMethod: 'password', password: 'p' };
  readonly credentialManager = {
    getWithSecret: async () => this.credential, getAll: async () => [this.credential], onDidChange: () => ({ dispose: () => undefined }),
  } as never;

  start(): void {
    this.workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-prompts-'));
    (vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: this.workspace } }];
    this.server.add('/www', '', 1000, 'd');
    (createTransferService as jest.Mock).mockImplementation(() => guardMutations(
      this.server.connection(), protectionGuard(this.setting), plainFtpGate(this.setting, vscodeApprovalDialog)
    ));
    this.configure();
    this.connection = new RemoteBrowserConnection(this.credentialManager, this.configManager, this.output);

    const window = vscode.window as unknown as Record<string, jest.Mock>;
    window.withProgress = jest.fn(async (_options, task) => task(
      { report: () => undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) }
    ));
    window.showQuickPick = jest.fn(async (items: vscode.QuickPickItem[], options?: vscode.QuickPickOptions) => {
      if (options?.canPickMany) {
        this.asked.push('pick several');
        return items;
      }
      const answer = this.pickAnswer(items);
      this.asked.push(`pick: ${answer?.label}`);
      return answer;
    });
    window.showInputBox = jest.fn(async () => { this.asked.push('input'); return this.inputAnswer; });
    window.showOpenDialog = jest.fn(async () => { this.asked.push('file dialog'); return [vscode.Uri.file(path.join(this.workspace, 'a.php'))]; });
    window.showSaveDialog = jest.fn(async () => { this.asked.push('save dialog'); return undefined; });
    window.showTextDocument = jest.fn();
    window.createTerminal.mockClear();
    for (const method of ['showWarningMessage', 'showInformationMessage', 'showErrorMessage']) {
      window[method] = jest.fn(async (message: string, ...rest: unknown[]) => {
        const options = rest[0] as { modal?: boolean; detail?: string } | undefined;
        if (!options?.modal) {
          this.messages.push(message);
          return undefined;
        }
        const answer = this.modalAnswer(rest.slice(1) as string[]);
        this.modals.push(`${message}\n${options.detail ?? ''}`);
        this.asked.push(`modal: ${answer}`);
        return answer;
      });
    }
    (vscode.workspace as unknown as Record<string, unknown>).openTextDocument =
      jest.fn(async (filePath: string) => ({ uri: vscode.Uri.file(filePath) }));
  }

  stop(): void {
    delete (vscode.window as unknown as Record<string, unknown>).tabGroups;
    this.connection.dispose();
    fs.rmSync(this.workspace, { recursive: true, force: true });
  }

  serverEntry(overrides: Partial<ProjectServer> = {}): ProjectServer {
    return {
      id: 'production', type: 'sftp', credentialId: 'cred', credentialName: 'cred', rootPath: '/www',
      mappings: [{ localPath: '/', remotePath: '' }], excludedPaths: [], ...overrides,
    };
  }

  configure(overrides: Partial<ProjectServer> = {}, project: Partial<ProjectConfig> = {}): void {
    fs.mkdirSync(path.join(this.workspace, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(this.workspace, '.vscode', 'fileferry.json'), JSON.stringify({
      defaultServerId: 'production',
      servers: {
        Production: this.serverEntry(overrides),
        Staging: this.serverEntry({ ...overrides, id: 'staging', rootPath: '/staging' }),
      },
      ...project,
    }));
  }

  local(name: string, contents = 'local'): string {
    const filePath = path.join(this.workspace, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents);
    return filePath;
  }

  dependencies() {
    const { credentialManager, configManager, context, output, setting, review } = this;
    const protection = new ProtectedDeployments({
      credentialManager, configManager, context, output, setting, review, dialog: vscodeApprovalDialog, claims: this.claims,
    });
    return { credentialManager, configManager, context, output, protection };
  }

  panel() {
    const { connection, configManager, output, registry } = this;
    const { protection } = this.dependencies();
    return { connection, configManager, output, registry, protection, refresh: () => undefined, getCurrentPath: () => '/www' };
  }

  item(name: string, type: 'd' | '-' = '-'): RemoteFileItem {
    return new RemoteFileItem({ name, type, size: 1, modifyTime: 1000, remotePath: `/www/${name}` });
  }

  upload(name: string, options?: { onlyNewer?: boolean }): Promise<void> {
    return uploadSelected({ resourceUri: vscode.Uri.file(path.join(this.workspace, name)) }, undefined, this.dependencies(), options);
  }

  /** Opens /www/a.php as the Remote Files panel does, and returns what the editor can do with it. */
  async openRemote(): Promise<{
    save(contents: string, reason?: vscode.TextDocumentSaveReason): Promise<void>;
    /** The document is gone, which VS Code says some time after its tab is closed. */
    close(): void;
    closeTab(): void;
    filePath: string;
  }> {
    const workspace = vscode.workspace as unknown as Record<string, jest.Mock>;
    const listeners: Record<string, (argument: unknown) => unknown> = {};
    for (const event of ['onWillSaveTextDocument', 'onDidSaveTextDocument', 'onDidCloseTextDocument']) {
      workspace[event].mockImplementation(listener => {
        listeners[event] = listener;
        return { dispose: () => undefined };
      });
    }
    let tabs: Array<{ input: { uri: vscode.Uri } }> = [];
    let tabsChanged: () => void = () => undefined;
    (vscode.window as unknown as Record<string, unknown>).tabGroups = {
      get all() { return [{ tabs }]; },
      onDidChangeTabs: (listener: () => void) => {
        tabsChanged = listener;
        return { dispose: () => undefined };
      },
    };
    const { registry, connection, configManager, output } = this;
    const { protection } = this.dependencies();
    new RemoteEditSaveListener({ registry, connection, configManager, output, protection }).register();
    await connection.listDirectory('/www');
    workspace.openTextDocument.mockClear();
    await openRemoteFile(this.item('a.php').entry, connection, registry);
    const document = await workspace.openTextDocument.mock.results[0].value;
    tabs = [{ input: { uri: document.uri } }];
    const closeTab = (): void => {
      tabs = [];
      tabsChanged();
    };
    return {
      filePath: document.uri.fsPath,
      closeTab,
      close: () => {
        closeTab();
        listeners.onDidCloseTextDocument(document);
      },
      save: async (contents, reason = vscode.TextDocumentSaveReason.Manual) => {
        fs.writeFileSync(document.uri.fsPath, contents);
        listeners.onWillSaveTextDocument({ document, reason });
        await listeners.onDidSaveTextDocument(document);
      },
    };
  }

  async saveOpenRemoteFile(beforeSaving: () => void = () => undefined): Promise<void> {
    this.server.add('/www/a.php');
    const editor = await this.openRemote();
    beforeSaving();
    await editor.save('edited');
  }
}
