import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { InMemoryServer } from '../../helpers/inMemoryServer';

jest.mock('../../../transferServiceFactory', () => ({ createTransferService: jest.fn() }));

import { createTransferService } from '../../../transferServiceFactory';
import { ProjectConfigManager } from '../../../storage/ProjectConfigManager';
import { ProjectServer } from '../../../models/ProjectConfig';
import { RemoteBrowserConnection } from '../../../remoteBrowser/RemoteBrowserConnection';
import { RemoteFileItem } from '../../../remoteBrowser/RemoteFileItem';
import { RemoteEditSessionRegistry } from '../../../services/RemoteEditSessionRegistry';
import { RemoteEditSaveListener } from '../../../services/RemoteEditSaveListener';
import { autoUploadFile } from '../../../services/autoUpload';
import { uploadSelected } from '../../../commands/uploadSelected';
import { uploadToServers } from '../../../commands/uploadToServers';
import { syncToRemote } from '../../../commands/syncToRemote';
import { deleteRemoteItem } from '../../../commands/deleteRemoteItem';
import { renameRemoteItem } from '../../../commands/renameRemoteItem';
import { moveRemoteItem } from '../../../commands/moveRemoteItem';
import { chmodRemoteItem } from '../../../commands/chmodRemoteItem';
import { createRemoteFile } from '../../../commands/createRemoteFile';
import { createRemoteFolder } from '../../../commands/createRemoteFolder';
import { duplicateRemoteItem } from '../../../commands/duplicateRemoteItem';
import { uploadFilesHere } from '../../../commands/uploadHere';
import { downloadToWorkspace } from '../../../commands/downloadToWorkspace';
import { openRemoteFile } from '../../../commands/openRemoteFile';
import { openSshTerminal } from '../../../commands/openSshTerminal';

// Feature 45, slice B-2. Pins which questions each action asks while Agent
// Protection is off: their number, their kind and the answer that goes ahead.
// A change here is a change for every user and needs a ruling. The modal for
// clearing the upload history is covered in UploadHistoryPanel.test.ts.
describe('questions per action, protection off', () => {
  let workspace: string;
  let server: InMemoryServer;
  let asked: string[];
  let pickAnswer: (items: vscode.QuickPickItem[]) => vscode.QuickPickItem | undefined;
  let inputAnswer: string;
  let suppressed: boolean;
  let connection: RemoteBrowserConnection;
  let registry: RemoteEditSessionRegistry;
  const configManager = new ProjectConfigManager();
  const output = { appendLine: jest.fn(), append: jest.fn(), show: jest.fn() } as unknown as vscode.OutputChannel;
  const context = {
    globalState: { get: () => suppressed, update: jest.fn(), keys: () => [] },
    workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: jest.fn() },
    secrets: { get: jest.fn(), store: jest.fn() },
  } as unknown as vscode.ExtensionContext;
  const credential = { id: 'cred', name: 'cred', host: 'h', port: 22, username: 'u', authMethod: 'password', password: 'p' };
  const credentialManager = {
    getWithSecret: async () => credential, getAll: async () => [credential], onDidChange: () => ({ dispose: () => undefined }),
  } as never;
  const window = vscode.window as unknown as Record<string, jest.Mock>;

  const serverEntry = (overrides: Partial<ProjectServer> = {}): ProjectServer => ({
    id: 'production', type: 'sftp', credentialId: 'cred', credentialName: 'cred', rootPath: '/www',
    mappings: [{ localPath: '/', remotePath: '' }], excludedPaths: [], ...overrides,
  });
  const configure = (overrides: Partial<ProjectServer> = {}): void => {
    fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.vscode', 'fileferry.json'), JSON.stringify({
      defaultServerId: 'production',
      servers: { Production: serverEntry(overrides), Staging: serverEntry({ ...overrides, id: 'staging', rootPath: '/staging' }) },
    }));
  };
  const local = (name: string, contents = 'local'): string => {
    const filePath = path.join(workspace, name);
    fs.writeFileSync(filePath, contents);
    return filePath;
  };
  const dependencies = () => ({ credentialManager, configManager, context, output });
  const panel = () => ({
    connection, configManager, output, registry, refresh: () => undefined, getCurrentPath: () => '/www',
  });
  const item = (name: string, type: 'd' | '-' = '-'): RemoteFileItem =>
    new RemoteFileItem({ name, type, size: 1, modifyTime: 1000, remotePath: `/www/${name}` });
  const upload = (name: string, options?: { onlyNewer?: boolean }) =>
    uploadSelected({ resourceUri: vscode.Uri.file(path.join(workspace, name)) }, undefined, dependencies(), options);
  const LOCAL_HOOK = { preDeploy: [{ command: 'exit 0', location: 'local' as const }] };
  const REMOTE_HOOK = { postDeploy: [{ command: 'reload', location: 'remote' as const }] };

  beforeEach(() => {
    jest.clearAllMocks();
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-prompts-'));
    (vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: workspace } }];
    server = new InMemoryServer();
    server.add('/www', '', 1000, 'd');
    (createTransferService as jest.Mock).mockImplementation(() => server.connection());
    asked = [];
    suppressed = false;
    inputAnswer = 'new-name';
    pickAnswer = items => items[0];
    configure();
    registry = new RemoteEditSessionRegistry();
    connection = new RemoteBrowserConnection(credentialManager, configManager, output);

    window.withProgress = jest.fn((_options, task) => task(
      { report: () => undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) }
    ));
    window.showQuickPick = jest.fn(async (items: vscode.QuickPickItem[], options?: vscode.QuickPickOptions) => {
      if (options?.canPickMany) {
        asked.push('pick several');
        return items;
      }
      const answer = pickAnswer(items);
      asked.push(`pick: ${answer?.label}`);
      return answer;
    });
    window.showInputBox = jest.fn(async () => { asked.push('input'); return inputAnswer; });
    window.showOpenDialog = jest.fn(async () => { asked.push('file dialog'); return [vscode.Uri.file(path.join(workspace, 'a.php'))]; });
    window.showSaveDialog = jest.fn(async () => { asked.push('save dialog'); return undefined; });
    window.showTextDocument = jest.fn();
    for (const method of ['showWarningMessage', 'showInformationMessage', 'showErrorMessage']) {
      window[method] = jest.fn(async (_message: string, ...rest: unknown[]) => {
        if ((rest[0] as { modal?: boolean } | undefined)?.modal) {
          asked.push(`modal: ${rest[1]}`);
          return rest[1];
        }
        return undefined;
      });
    }
    (vscode.workspace as unknown as Record<string, unknown>).openTextDocument =
      jest.fn(async (filePath: string) => ({ uri: vscode.Uri.file(filePath) }));
  });

  afterEach(() => {
    connection.dispose();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  interface Row {
    action: string;
    run: () => Promise<unknown>;
    asks: string[];
    changes: string[];
  }

  const ROWS: Row[] = [
    { action: 'upload', asks: ['pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { local('a.php'); await upload('a.php'); } },
    { action: 'upload, "don\'t ask again" set', asks: [], changes: ['upload /www/a.php'],
      run: async () => { suppressed = true; local('a.php'); await upload('a.php'); } },
    { action: 'upload with hooks, "don\'t ask again" set', asks: ['pick: Upload'], changes: ['upload /www/a.php', 'exec reload'],
      run: async () => { suppressed = true; configure({ hooks: { ...LOCAL_HOOK, ...REMOTE_HOOK } }); local('a.php'); await upload('a.php'); } },
    { action: 'upload of a locally deleted file', asks: ['pick: Proceed'], changes: ['delete /www/gone.php'],
      run: async () => { suppressed = true; server.add('/www/gone.php'); await upload('gone.php'); } },
    { action: 'upload over a newer file', asks: ['pick: Upload', 'pick: Overwrite'], changes: ['upload /www/a.php'],
      run: async () => { local('a.php'); server.add('/www/a.php', 'x', Date.now() + 60_000); await upload('a.php'); } },
    { action: 'upload of an excluded file', asks: ['pick: Upload anyway', 'pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { configure({ excludedPaths: ['a.php'] }); local('a.php'); await upload('a.php'); } },
    { action: 'upload over a link, FTP', asks: ['pick: Upload', 'pick: Replace link'], changes: ['upload /www/a.php'],
      run: async () => { configure({ type: 'ftp' }); local('a.php'); server.add('/www/a.php', 'x', 1000, 'l'); await upload('a.php'); } },
    { action: 'upload only newer', asks: ['pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { local('a.php'); await upload('a.php', { onlyNewer: true }); } },
    { action: 'upload only newer with a local hook', asks: ['pick: Run', 'pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { configure({ hooks: LOCAL_HOOK }); local('a.php'); await upload('a.php', { onlyNewer: true }); } },

    { action: 'upload to servers', asks: ['pick several'], changes: ['upload /staging/a.php', 'upload /www/a.php'],
      run: async () => { await uploadToServers({ resourceUri: vscode.Uri.file(local('a.php')) }, undefined, dependencies()); } },
    { action: 'upload to servers with hooks', asks: ['pick several', 'pick: Proceed'],
      changes: ['exec reload', 'exec reload', 'upload /staging/a.php', 'upload /www/a.php'],
      run: async () => { configure({ hooks: REMOTE_HOOK }); await uploadToServers({ resourceUri: vscode.Uri.file(local('a.php')) }, undefined, dependencies()); } },

    { action: 'sync', asks: ['pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { local('a.php'); await syncToRemote(dependencies()); } },
    { action: 'sync, "don\'t ask again" set', asks: [], changes: ['upload /www/a.php'],
      run: async () => { suppressed = true; local('a.php'); await syncToRemote(dependencies()); } },
    { action: 'sync with a local hook', asks: ['pick: Run', 'pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { configure({ hooks: LOCAL_HOOK }); local('a.php'); await syncToRemote(dependencies()); } },
    { action: 'sync that deletes', asks: ['pick: $(trash) Upload and delete remote extras', 'modal: Sync and Delete'],
      changes: ['delete /www/extra.php', 'upload /www/a.php'],
      run: async () => {
        suppressed = true;
        local('a.php');
        server.add('/www/extra.php');
        pickAnswer = items => items.find(candidate => candidate.label.includes('delete')) ?? items[0];
        await syncToRemote(dependencies());
      } },

    { action: 'panel: delete', asks: ['modal: Delete'], changes: ['delete /www/a.php', 'delete /www/b.php'],
      run: async () => { server.add('/www/a.php'); server.add('/www/b.php'); await deleteRemoteItem([item('a.php'), item('b.php')], connection, () => undefined); } },
    { action: 'panel: upload files here', asks: ['file dialog', 'modal: Upload'], changes: ['upload /www/a.php'],
      run: async () => { local('a.php'); await uploadFilesHere('/www', panel()); } },
    { action: 'panel: rename', asks: ['input'], changes: ['rename /www/a.php /www/new-name'],
      run: async () => { server.add('/www/a.php'); await renameRemoteItem(item('a.php').entry, panel()); } },
    { action: 'panel: rename over a file', asks: ['input', 'modal: Overwrite'], changes: ['delete /www/new-name', 'rename /www/a.php /www/new-name'],
      run: async () => { server.add('/www/a.php'); server.add('/www/new-name'); await renameRemoteItem(item('a.php').entry, panel()); } },
    { action: 'panel: move', asks: ['pick: $(folder) sub', 'pick: $(check) Select this folder'], changes: ['rename /www/a.php /www/sub/a.php'],
      run: async () => {
        server.add('/www/a.php');
        server.add('/www/sub', '', 1000, 'd');
        pickAnswer = items => items.find(candidate => candidate.label === '$(folder) sub') ?? items[0];
        await moveRemoteItem([item('a.php')], panel());
      } },
    { action: 'panel: move over a file', asks: ['pick: $(folder) sub', 'pick: $(check) Select this folder', 'modal: Overwrite'],
      changes: ['delete /www/sub/a.php', 'rename /www/a.php /www/sub/a.php'],
      run: async () => {
        server.add('/www/a.php');
        server.add('/www/sub/a.php');
        pickAnswer = items => items.find(candidate => candidate.label === '$(folder) sub') ?? items[0];
        await moveRemoteItem([item('a.php')], panel());
      } },
    { action: 'panel: change permissions', asks: ['input'], changes: ['chmod 600 /www/a.php'],
      run: async () => { inputAnswer = '600'; server.add('/www/a.php'); await chmodRemoteItem([item('a.php')], panel()); } },
    { action: 'panel: new file', asks: ['input'], changes: ['upload /www/new-name'],
      run: async () => { await createRemoteFile('/www', panel()); } },
    { action: 'panel: new file over a file', asks: ['input', 'modal: Overwrite'], changes: ['upload /www/new-name'],
      run: async () => { server.add('/www/new-name'); await createRemoteFile('/www', panel()); } },
    { action: 'panel: new folder', asks: ['input'], changes: ['mkdir /www/new-name'],
      run: async () => { await createRemoteFolder('/www', panel()); } },
    { action: 'panel: duplicate a file', asks: ['input'], changes: ['upload /www/new-name'],
      run: async () => { server.add('/www/a.php'); await duplicateRemoteItem([item('a.php')], panel()); } },
    { action: 'panel: duplicate over a file', asks: ['input', 'modal: Overwrite'], changes: ['upload /www/new-name'],
      run: async () => { server.add('/www/a.php'); server.add('/www/new-name'); await duplicateRemoteItem([item('a.php')], panel()); } },
    { action: 'panel: duplicate a folder', asks: ['input', 'modal: Duplicate'], changes: ['mkdir /www/new-name', 'upload /www/new-name/a.php'],
      run: async () => { server.add('/www/sub/a.php'); await duplicateRemoteItem([item('sub', 'd')], panel()); } },

    { action: 'save of an open remote file', asks: [], changes: ['upload /www/a.php'],
      run: async () => { await saveOpenRemoteFile(); } },
    { action: 'save of an open remote file that changed on the server', asks: ['modal: Overwrite'], changes: ['upload /www/a.php'],
      run: async () => { await saveOpenRemoteFile(() => server.add('/www/a.php', 'someone else', 5000)); } },
    { action: 'upload on save', asks: [], changes: ['upload /www/a.php'],
      run: async () => { await automaticUpload('save'); } },
    { action: 'watch', asks: [], changes: ['upload /www/a.php'],
      run: async () => { await automaticUpload('watch'); } },

    { action: 'SSH terminal', asks: [], changes: [],
      run: async () => {
        await openSshTerminal({ serverId: null }, { configManager, credentialManager, terminal: {} as never });
        expect(vscode.window.createTerminal).toHaveBeenCalledTimes(1);
      } },
    { action: 'download over a local file', asks: [], changes: [],
      run: async () => {
        const filePath = local('a.php');
        server.add('/www/a.php', 'from the server');
        await downloadToWorkspace([item('a.php').entry], connection, configManager);
        expect(fs.readFileSync(filePath, 'utf-8')).toBe('from the server');
      } },
  ];

  async function automaticUpload(trigger: 'save' | 'watch'): Promise<void> {
    const config = (await configManager.getConfig())!;
    await autoUploadFile(local('a.php'), workspace, config, { credentialManager, configManager }, trigger, { applyGitIgnore: false });
  }

  async function saveOpenRemoteFile(beforeSaving: () => void = () => undefined): Promise<void> {
    server.add('/www/a.php');
    let save: (document: unknown) => Promise<void> = async () => undefined;
    (vscode.workspace.onDidSaveTextDocument as jest.Mock).mockImplementation(listener => {
      save = listener;
      return { dispose: () => undefined };
    });
    new RemoteEditSaveListener({ registry, connection, configManager, output }).register();
    await connection.listDirectory('/www');
    await openRemoteFile(item('a.php').entry, connection, registry);
    const document = await (vscode.workspace.openTextDocument as jest.Mock).mock.results[0].value;
    fs.writeFileSync(document.uri.fsPath, 'edited');
    beforeSaving();
    await save(document);
  }

  it.each(ROWS.map(row => [row.action, row] as const))('%s', async (_action, row) => {
    await row.run();
    // Several servers are deployed to at the same time, in no fixed order.
    expect([...server.changes].sort()).toEqual([...row.changes].sort());
    expect(asked).toEqual(row.asks);
  });
});
