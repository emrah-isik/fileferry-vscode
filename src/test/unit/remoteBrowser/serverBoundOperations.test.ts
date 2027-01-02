import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../transferServiceFactory');
jest.mock('../../../services/UploadHistoryService');

import { createTransferService } from '../../../transferServiceFactory';
import { UploadHistoryService } from '../../../services/UploadHistoryService';
import { RemoteBrowserConnection } from '../../../remoteBrowser/RemoteBrowserConnection';
import { RemoteFileItem } from '../../../remoteBrowser/RemoteFileItem';
import { deleteRemoteItem } from '../../../commands/deleteRemoteItem';
import { uploadFilesHere } from '../../../commands/uploadHere';
import { chmodRemoteItem } from '../../../commands/chmodRemoteItem';
import { moveRemoteItem } from '../../../commands/moveRemoteItem';
import { duplicateRemoteItem } from '../../../commands/duplicateRemoteItem';
import { downloadToWorkspace } from '../../../commands/downloadToWorkspace';
import { pickRemoteDirectory } from '../../../commands/pickRemoteDirectory';

jest.mock('../../../commands/pickRemoteDirectory');

// Register B-01: every operation used to follow the default server, so a batch
// confirmed for one server continued on another when the default changed.
// The real connection runs here over one fake transport per server.

interface FakeServer { operations: string[] }

function makeProject() {
  let defaultServerId = 'server-a';
  const transports: Record<string, FakeServer> = { 'server-a': { operations: [] }, 'server-b': { operations: [] } };
  const servers: Record<string, unknown> = {};
  for (const id of ['server-a', 'server-b']) {
    servers[id] = {
      id, type: 'sftp', credentialId: id, credentialName: id, rootPath: '/w', mappings: [], excludedPaths: [],
    };
  }
  let afterOperation: (operation: string) => void = () => undefined;

  (createTransferService as jest.Mock).mockImplementation(() => {
    let server: FakeServer | null = null;
    const run = (name: string, result?: unknown) => async (...parameters: unknown[]) => {
      if (!server) { throw new Error('Not connected'); }
      const operation = `${name} ${String(name === 'upload' ? parameters[1] : parameters[0])}`;
      server.operations.push(operation);
      afterOperation(operation);
      return result;
    };
    return {
      get connected() { return server !== null; },
      connect: async (target: { host: string }) => { server = transports[target.host]; },
      disconnect: async () => { server = null; },
      uploadFile: run('upload'),
      deleteFile: run('delete'),
      deleteDirectory: run('rmdir'),
      chmod: run('chmod'),
      rename: run('rename'),
      exists: run('exists', false),
      statType: run('statType', null),
      mkdir: run('mkdir'),
      get: run('get', Buffer.from('content')),
      stat: run('stat', null),
      listDirectoryDetailed: run('list', []),
    };
  });

  const configManager = {
    getConfig: async () => ({ defaultServerId, servers }),
    getServerById: async (id: string) => (servers[id] ? { name: id, server: servers[id] } : undefined),
    onDidSaveConfig: () => ({ dispose: () => undefined }),
  };
  const credentialManager = {
    getWithSecret: async (id: string) => ({ id, name: id, host: id, port: 22, username: 'u', authMethod: 'password' }),
    onDidChange: () => ({ dispose: () => undefined }),
  };
  const output = { appendLine: jest.fn() };
  const connection = new RemoteBrowserConnection(credentialManager as never, configManager as never, output as never);
  return {
    connection, configManager, output, transports,
    // The change comes from outside the window, so nothing fires onDidSaveConfig.
    switchServer: () => { defaultServerId = 'server-b'; },
    switchAfter: (name: string, count: number) => {
      let seen = 0;
      afterOperation = operation => {
        if (operation.startsWith(`${name} `) && ++seen === count) { defaultServerId = 'server-b'; }
      };
    },
  };
}

const item = (name: string): RemoteFileItem =>
  new RemoteFileItem({ name, type: '-', size: 1, modifyTime: 0, remotePath: `/w/${name}` });
const fiveItems = () => ['1', '2', '3', '4', '5'].map(number => item(`${number}.txt`));
const errorMessages = () => (vscode.window.showErrorMessage as jest.Mock).mock.calls.map(call => String(call[0]));

describe('Remote Files operations stay on the server they were started for (B-01)', () => {
  let project: ReturnType<typeof makeProject>;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    project = makeProject();
    (UploadHistoryService as unknown as jest.Mock).mockImplementation(() => ({
      log: jest.fn().mockResolvedValue(undefined), enforceRetention: jest.fn().mockResolvedValue(undefined),
    }));
    (vscode.window.withProgress as jest.Mock).mockImplementation(
      (_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>) =>
        task({ report: jest.fn() }, { isCancellationRequested: false })
    );
    (pickRemoteDirectory as jest.Mock).mockResolvedValue('/w/target');
  });

  afterEach(() => {
    project.connection.dispose();
    jest.useRealTimers();
  });

  const bound = () => project.connection.forServer('server-a');
  const dependencies = () => ({
    connection: bound(), configManager: project.configManager as never, output: project.output as never,
    registry: { rewriteRemotePath: jest.fn() } as never, refresh: jest.fn(), getCurrentPath: () => '/w',
  });

  it('an operation runs while the default server is the expected one', async () => {
    await bound().deleteRemoteFile('/w/a.txt');

    expect(project.transports['server-a'].operations).toEqual(['delete /w/a.txt']);
  });

  it('every operation is refused once the default server is another one', async () => {
    const operations = bound();
    project.switchServer();

    const attempts: Promise<unknown>[] = [
      operations.listDirectory('/w'), operations.downloadFile('/w/a'), operations.uploadFile('/l/a', '/w/a'),
      operations.statRemote('/w/a'), operations.statRemoteType('/w/a'), operations.exists('/w/a'),
      operations.createDirectory('/w/a'), operations.rename('/w/a', '/w/b'), operations.chmod('/w/a', 0o644),
      operations.deleteRemoteFile('/w/a'), operations.deleteRemoteDirectory('/w/a'),
    ];
    for (const attempt of attempts) {
      await expect(attempt).rejects.toThrow(/default server changed/i);
    }
    expect(project.transports['server-b'].operations).toEqual([]);
  });

  it('an operation that waited for its connection is refused when the server changed meanwhile', async () => {
    const operations = bound();
    const attempt = operations.deleteRemoteFile('/w/a.txt');
    project.switchServer();
    await attempt.catch(() => undefined);

    expect(project.transports['server-b'].operations).toEqual([]);
  });

  it('a delete confirmed for one server stops instead of continuing on another', async () => {
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Delete');
    project.switchAfter('delete', 2);

    await deleteRemoteItem(fiveItems(), bound(), jest.fn());

    expect(project.transports['server-a'].operations).toHaveLength(2);
    expect(project.transports['server-b'].operations).toEqual([]);
    expect(errorMessages()).toEqual([expect.stringMatching(/default server changed.*3 of 5/i)]);
  });

  it('a switch while the delete prompt is open deletes nothing', async () => {
    (vscode.window.showWarningMessage as jest.Mock).mockImplementation(async () => { project.switchServer(); return 'Delete'; });

    await deleteRemoteItem(fiveItems(), bound(), jest.fn());

    expect(project.transports['server-b'].operations).toEqual([]);
    expect(errorMessages()).toHaveLength(1);
  });

  it('an upload stops', async () => {
    (vscode.window.showOpenDialog as jest.Mock).mockResolvedValue(
      [1, 2, 3, 4, 5].map(number => ({ fsPath: `/l/${number}.txt` }))
    );
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValue('Upload');
    project.switchAfter('upload', 2);

    await uploadFilesHere('/w', dependencies());

    expect(project.transports['server-a'].operations).toHaveLength(2);
    expect(project.transports['server-b'].operations).toEqual([]);
    expect(errorMessages()).toEqual([expect.stringMatching(/default server changed.*3 of 5/i)]);
  });

  it('a permissions change stops', async () => {
    (vscode.window.showInputBox as jest.Mock).mockResolvedValue('600');
    project.switchAfter('chmod', 2);

    await chmodRemoteItem(fiveItems(), dependencies());

    expect(project.transports['server-b'].operations).toEqual([]);
    expect(errorMessages()).toEqual([expect.stringMatching(/default server changed.*3 of 5/i)]);
  });

  it('a move stops', async () => {
    project.switchAfter('rename', 2);

    await moveRemoteItem(fiveItems(), dependencies());

    expect(project.transports['server-b'].operations).toEqual([]);
    expect(errorMessages()).toEqual([expect.stringMatching(/default server changed.*3 of 5/i)]);
  });

  it('a duplicate stops, and never copies content between two servers', async () => {
    project.switchAfter('get', 2);

    await duplicateRemoteItem(fiveItems(), dependencies());

    expect(project.transports['server-a'].operations.filter(operation => operation.startsWith('upload'))).toHaveLength(1);
    expect(project.transports['server-b'].operations).toEqual([]);
    expect(errorMessages()).toEqual([expect.stringMatching(/default server changed.*4 of 5/i)]);
  });

  it('a download stops', async () => {
    const workspaceFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-test-'));
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: workspaceFolder } }];
    project.switchAfter('get', 2);

    await downloadToWorkspace(fiveItems().map(target => target.entry), bound(), project.configManager as never);

    expect(project.transports['server-a'].operations).toHaveLength(2);
    expect(project.transports['server-b'].operations).toEqual([]);
    expect(errorMessages()).toEqual([expect.stringMatching(/default server changed.*3 of 5/i)]);
    fs.rmSync(workspaceFolder, { recursive: true, force: true });
  });
});
