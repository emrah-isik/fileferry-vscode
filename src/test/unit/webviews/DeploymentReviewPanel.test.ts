import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { DeploymentPlan, PlannedUpload } from '../../../deployment/deploymentPlan';
import { privateTempDirectory } from '../../../services/PrivateTempDirectory';
import { DeploymentReviewPanel } from '../../../ui/webviews/DeploymentReviewPanel';

describe('DeploymentReviewPanel (feature 45, M2)', () => {
  let folder: string;
  let receive: (message: unknown) => Promise<void>;
  let closed: () => void;
  const webview = {
    html: '', cspSource: 'csp', postMessage: jest.fn(), asWebviewUri: (uri: vscode.Uri) => uri.fsPath,
    onDidReceiveMessage: (listener: typeof receive) => { receive = listener; },
  };
  const panel = {
    webview, reveal: jest.fn(), onDidDispose: (listener: typeof closed) => { closed = listener; }, dispose: jest.fn(() => closed()),
  };
  const download = jest.fn(async () => Buffer.from('on the server'));
  const review = (): DeploymentReviewPanel => new DeploymentReviewPanel({ fsPath: '/ext' } as vscode.Uri, download);
  const executed = (): unknown[][] => (vscode.commands.executeCommand as jest.Mock).mock.calls;
  const read = (uri: unknown): string => fs.readFileSync((uri as vscode.Uri).fsPath, 'utf-8');

  const upload = (contents: string, overrides: Partial<PlannedUpload> = {}): PlannedUpload => {
    const localPath = path.join(folder, 'a.php');
    fs.writeFileSync(localPath, contents);
    return {
      localPath, remotePath: '/www/a\u202E.php', size: 1, sha256: crypto.createHash('sha256').update(contents).digest('hex'),
      remote: { kind: 'file', size: 1, modifyTimeMs: 1, isLink: false }, newerOnServer: true,
      outsideRoot: false, outsideWorkspace: false, excluded: false, ...overrides,
    };
  };
  const plan = (uploads: PlannedUpload[]): DeploymentPlan => ({
    workspace: '/w', createdAt: 0, fingerprint: 'f',
    servers: [{
      serverId: 's', serverName: 'Production', rootPath: '/www', settings: {}, uploads,
      destination: { protocol: 'sftp', host: 'h', port: 22, username: 'u', jumpHosts: [] },
      deletions: [{ remotePath: '/www/old.php', remote: { kind: 'file', size: 1, modifyTimeMs: 1, isLink: false } }],
      hooks: [{ command: 'reload', location: 'remote' }],
    }],
  });

  beforeEach(() => {
    jest.clearAllMocks();
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-review-'));
    (vscode.window.createWebviewPanel as jest.Mock).mockReturnValue(panel);
    (vscode.ViewColumn as unknown as Record<string, number>).Active = -1;
  });
  afterEach(async () => {
    fs.rmSync(folder, { recursive: true, force: true });
    await privateTempDirectory.dispose();
  });

  it('shows every file, flag, command and change, with misleading characters made visible', async () => {
    void review().show(plan([upload('x')]), ['/www/a.php has other contents'], { s: ['hooks'] });
    await receive({ command: 'ready' });
    expect(webview.postMessage).toHaveBeenCalledWith({ command: 'show', review: {
      workspace: '/w', changes: ['/www/a.php has other contents'],
      servers: [{
        name: 'Production', destination: 'SFTP u@h:22\nRoot path: /www', changedSettings: ['hooks'], commands: ['on the server: reload'],
        files: [
          { action: 'delete', index: 0, remotePath: '/www/old.php', flags: [] },
          { action: 'upload', index: 0, remotePath: '/www/a[U+202E].php', localPath: path.join(folder, 'a.php'), flags: ['newer on the server'] },
        ],
      }],
    } });
  });

  it('loads only its own script and style', () => {
    void review().show(plan([]), []);
    expect(webview.html).toContain("default-src 'none'");
    expect(webview.html).not.toContain('unsafe-inline');
  });

  it('continues or is closed; no message of the page means approval', async () => {
    const view = review();
    const first = view.show(plan([]), []);
    await receive({ command: 'continue' });
    await expect(first).resolves.toBe('continue');
    const second = view.show(plan([]), []);
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);
    await receive({ command: 'approve' });
    await receive({ command: 'deploy' });
    await receive({ command: 'cancel' });
    await expect(second).resolves.toBe('closed');
    const third = view.show(plan([]), []);
    closed();
    await expect(third).resolves.toBe('closed');
  });

  it('compares the server with a copy of the approved bytes, not with the working file', async () => {
    void review().show(plan([upload('approved')]), []);
    await receive({ command: 'open', server: 0, file: 0, action: 'upload' });
    const [command, onServer, deployed] = executed()[0];
    fs.writeFileSync(path.join(folder, 'a.php'), 'changed later');
    expect([command, read(onServer), read(deployed)]).toEqual(['vscode.diff', 'on the server', 'approved']);
  });

  it('refuses to show a file that is no longer the one in the plan', async () => {
    const item = upload('approved');
    void review().show(plan([item]), []);
    fs.writeFileSync(item.localPath, 'changed');
    await receive({ command: 'open', server: 0, file: 0, action: 'upload' });
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('changed since this review was made'));
    expect(executed().filter(([command]) => command === 'vscode.diff')).toEqual([]);
  });

  it('shows a new file against nothing, and what a deletion removes', async () => {
    void review().show(plan([upload('new', { remote: { kind: 'missing' } })]), []);
    await receive({ command: 'open', server: 0, file: 0, action: 'upload' });
    expect(download).not.toHaveBeenCalled();
    expect(read(executed()[0][1])).toBe('');
    await receive({ command: 'open', server: 0, file: 0, action: 'delete' });
    expect([executed()[1][0], read(executed()[1][1])]).toEqual(['vscode.open', 'on the server']);
  });

  it('ignores a file the plan does not have', async () => {
    void review().show(plan([]), []);
    await receive({ command: 'open', server: 7, file: 7, action: 'upload' });
    await receive(null);
    expect(executed()).toEqual([]);
  });
});
