import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { destinationText, uploadFlags, visibleText } from '../../deployment/approvalText';
import { DeploymentPlan, ServerPlan } from '../../deployment/deploymentPlan';
import { ReviewView } from '../../deployment/deploymentApproval';
import { privateTempDirectory } from '../../services/PrivateTempDirectory';

type Answer = 'continue' | 'closed';

/**
 * Everything an approval covers, with a diff per file (feature 45, M2). The
 * page cannot approve: it can only bring the approval dialog back. The diff
 * shows a copy of the approved bytes, never the working file.
 */
export class DeploymentReviewPanel implements ReviewView {
  private panel: vscode.WebviewPanel | null = null;
  private shown: { plan: DeploymentPlan; changes: string[]; changedSettings: Record<string, string[]> } | null = null;
  private answer: ((answer: Answer) => void) | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly download: (server: ServerPlan, remotePath: string) => Promise<Buffer>
  ) {}

  show(plan: DeploymentPlan, changes: string[], changedSettings: Record<string, string[]> = {}): Promise<Answer> {
    this.shown = { plan, changes, changedSettings };
    if (this.panel) {
      this.panel.reveal();
      this.render();
    } else {
      this.open();
    }
    return new Promise(resolve => { this.answer = resolve; });
  }

  reveal(): void {
    this.panel?.reveal();
  }

  close(): void {
    this.panel?.dispose();
  }

  private settle(answer: Answer): void {
    const { answer: resolve } = this;
    this.answer = null;
    resolve?.(answer);
  }

  private open(): void {
    const root = vscode.Uri.joinPath(this.extensionUri, 'webview-ui', 'deployment-review');
    const panel = vscode.window.createWebviewPanel(
      'fileferryDeploymentReview', 'FileFerry: Review Deploy', vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true }
    );
    this.panel = panel;
    panel.webview.html = pageHtml(panel.webview, root);
    panel.webview.onDidReceiveMessage((message: unknown) => this.handle(message));
    panel.onDidDispose(() => {
      this.panel = null;
      this.shown = null;
      this.settle('closed');
    });
  }

  private async handle(message: unknown): Promise<void> {
    const { command, server, file, action } = (message ?? {}) as Record<string, unknown>;
    switch (command) {
      case 'ready':
        this.render();
        break;
      case 'continue':
        this.settle('continue');
        break;
      case 'cancel':
        this.close();
        break;
      case 'open':
        await this.openFile(Number(server), Number(file), action === 'delete').catch((error: unknown) => {
          vscode.window.showErrorMessage(`FileFerry: The file could not be shown: ${error instanceof Error ? error.message : String(error)}`);
        });
        break;
    }
  }

  private render(): void {
    if (!this.shown) {
      return;
    }
    const { plan, changes, changedSettings } = this.shown;
    void this.panel?.webview.postMessage({
      command: 'show',
      review: {
        workspace: visibleText(plan.workspace),
        changes: changes.map(visibleText),
        servers: plan.servers.map(server => ({
          name: visibleText(server.serverName),
          destination: `${destinationText(server.destination)}\nRoot path: ${visibleText(server.rootPath)}`,
          changedSettings: changedSettings[server.serverId] ?? [],
          commands: server.hooks.map(hook => `${hook.location === 'local' ? 'on this computer' : 'on the server'}: ${visibleText(hook.command)}`),
          files: [
            ...server.deletions.map((deletion, index) => ({
              action: 'delete', index, remotePath: visibleText(deletion.remotePath),
              flags: deletion.remote.kind === 'missing' ? ['not on the server'] : [],
            })),
            ...server.uploads.map((upload, index) => ({
              action: 'upload', index, remotePath: visibleText(upload.remotePath),
              localPath: visibleText(upload.localPath), flags: uploadFlags(upload),
            })),
          ],
        })),
      },
    });
  }

  private async openFile(serverIndex: number, fileIndex: number, isDeletion: boolean): Promise<void> {
    const server = this.shown?.plan.servers[serverIndex];
    const item = isDeletion ? server?.deletions[fileIndex] : server?.uploads[fileIndex];
    if (!server || !item) {
      return;
    }
    const name = visibleText(path.posix.basename(item.remotePath));
    const copy = async (side: string, contents: Buffer | string): Promise<vscode.Uri> => {
      const id = crypto.createHash('sha256').update(`${server.serverId} ${item.remotePath} ${side}`).digest('hex').slice(0, 12);
      const extension = path.posix.extname(item.remotePath).replace(/[^\w.]/g, '');
      return vscode.Uri.file(await privateTempDirectory.write('diff', `review-${id}${extension}`, contents));
    };
    const onServer = async (): Promise<vscode.Uri> =>
      copy('server', item.remote.kind === 'file' ? await this.download(server, item.remotePath) : '');

    if (isDeletion) {
      await vscode.commands.executeCommand('vscode.open', await onServer(), { preview: true }, `${name} (will be deleted)`);
      return;
    }
    const upload = server.uploads[fileIndex];
    const contents = await fs.readFile(upload.localPath);
    if (crypto.createHash('sha256').update(contents).digest('hex') !== upload.sha256) {
      vscode.window.showWarningMessage(
        `FileFerry: ${name} changed since this review was made. Press Continue to check everything again.`
      );
      return;
    }
    await vscode.commands.executeCommand(
      'vscode.diff', await onServer(), await copy('deploy', contents),
      `${name}: on "${visibleText(server.serverName)}" ↔ what would be deployed`, { preview: true }
    );
  }
}

function pageHtml(webview: vscode.Webview, root: vscode.Uri): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const script = webview.asWebviewUri(vscode.Uri.joinPath(root, 'main.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(root, 'style.css'));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${style}">
  <title>FileFerry: Review Deploy</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
