import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import { RemoteEntry } from '../remoteBrowser/RemoteFileItem';
import { DefaultServerChangedError, RemoteOperations, showBatchStopped } from '../remoteBrowser/serverBoundOperations';
import { PathResolver } from '../path/PathResolver';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';
import { ActionApprovals, activeApprovals } from './actionApprovals';
import { countOf, pathLines } from '../deployment/approvalText';

export async function downloadToWorkspace(
  entries: RemoteEntry[],
  connection: RemoteOperations,
  configManager: ProjectConfigManager,
  protection?: ActionApprovals
): Promise<void> {
  if (entries.length === 0) {
    return;
  }

  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showErrorMessage('FileFerry: No workspace open.');
    return;
  }
  const workspaceRoot = workspaceFolders[0].uri.fsPath;

  // The command is offered on files, but a multi-selection can still contain
  // folders. There is no recursive download here — skip them, visibly.
  const downloadableEntries = entries.filter(
    entry => entry.type !== 'd' && !(entry.type === 'l' && entry.symlinkTarget === 'd')
  );
  const skippedFolderCount = entries.length - downloadableEntries.length;
  const isMultiTarget = entries.length > 1;

  // Resolve the reverse path mapping once for all entries
  type ResolveLocalPathOptions = Parameters<PathResolver['resolveLocalPath']>[2];
  let mappingOptions: ResolveLocalPathOptions | null = null;
  const config = await configManager.getConfig();
  if (config?.defaultServerId) {
    const match = await configManager.getServerById(config.defaultServerId);
    if (match) {
      const { server } = match;
      mappingOptions = {
        rootPath: server.rootPath,
        mappings: server.mappings,
        excludedPaths: server.excludedPaths,
      };
    }
  }
  const resolver = new PathResolver();

  // Resolve every local path up front — an unmapped entry prompts a save
  // dialog, and a cancelled dialog skips just that entry. Dialogs must not
  // appear under the progress notification.
  const downloadTasks: { entry: RemoteEntry; localPath: string }[] = [];
  for (const entry of downloadableEntries) {
    let localPath: string | null = null;
    if (mappingOptions) {
      localPath = resolver.resolveLocalPath(entry.remotePath, workspaceRoot, mappingOptions);
    }
    if (!localPath) {
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(workspaceRoot, entry.name)),
        filters: { 'All Files': ['*'] },
      });
      if (!saveUri) {
        continue;
      }
      localPath = saveUri.fsPath;
    }
    downloadTasks.push({ entry, localPath });
  }

  if (downloadTasks.length === 0) {
    return;
  }

  const approvals = await activeApprovals(protection);
  if (approvals) {
    const replaced = await locallyDifferent(downloadTasks, connection);
    if (replaced.length > 0) {
      await approvals.runApproved(connection.getCurrentServerId(), {
        title: `replace ${countOf(replaced.length, 'local file')}?`,
        lines: [...pathLines(replaced), '', 'They have other contents than the files on the server.'],
        refuse: 'Keep Local Files', goAhead: 'Replace', changes: {},
      }, () => downloadAll(downloadTasks, skippedFolderCount, isMultiTarget, workspaceRoot, connection));
      return;
    }
  }
  await downloadAll(downloadTasks, skippedFolderCount, isMultiTarget, workspaceRoot, connection);
}

interface DownloadTask {
  entry: RemoteEntry;
  localPath: string;
}

/** The local files a download would change. One that cannot be read counts as well. */
async function locallyDifferent(downloadTasks: DownloadTask[], connection: RemoteOperations): Promise<string[]> {
  const different: string[] = [];
  for (const { entry, localPath } of downloadTasks) {
    const local = await fs.readFile(localPath).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : undefined));
    if (local === null) {
      continue;
    }
    const remote = await connection.downloadFile(entry.remotePath).catch(() => undefined);
    if (local === undefined || remote === undefined || !local.equals(remote)) {
      different.push(localPath);
    }
  }
  return different;
}

async function downloadAll(
  downloadTasks: DownloadTask[],
  skippedFolderCount: number,
  isMultiTarget: boolean,
  workspaceRoot: string,
  connection: RemoteOperations
): Promise<void> {
  const failures: { name: string; message: string }[] = [];
  let downloadedCount = 0;
  let stopped = false;

  const progressOptions: vscode.ProgressOptions = isMultiTarget
    ? {
        location: vscode.ProgressLocation.Notification,
        title: `Downloading ${downloadTasks.length} files...`,
      }
    : {
        location: vscode.ProgressLocation.Window,
        title: `Downloading ${downloadTasks[0].entry.name}...`,
      };

  await vscode.window.withProgress(progressOptions, async (progress) => {
    for (const downloadTask of downloadTasks) {
      if (isMultiTarget) {
        progress.report({ message: downloadTask.entry.name });
      }
      try {
        const content = await connection.downloadFile(downloadTask.entry.remotePath);
        await fs.mkdir(path.dirname(downloadTask.localPath), { recursive: true });
        await fs.writeFile(downloadTask.localPath, content);
        downloadedCount++;
      } catch (err: unknown) {
        if (err instanceof DefaultServerChangedError) {
          stopped = true;
          break;
        }
        const message = err instanceof Error ? err.message : String(err);
        failures.push({ name: downloadTask.entry.name, message });
      }
    }
  });

  if (failures.length === 1 && !isMultiTarget) {
    vscode.window.showErrorMessage(`FileFerry: Failed to download — ${failures[0].message}`);
  } else if (failures.length > 0) {
    const failureDescriptions = failures.map(failure => `${failure.name}: ${failure.message}`);
    vscode.window.showErrorMessage(
      `FileFerry: Failed to download ${failures.length} of ${downloadTasks.length} files — ${failureDescriptions.join('; ')}`
    );
  }

  if (stopped) {
    showBatchStopped(downloadTasks.length - downloadedCount - failures.length, downloadTasks.length, 'files');
  }

  if (downloadedCount === 0) {
    return;
  }

  if (!isMultiTarget) {
    const relativePath = path.relative(workspaceRoot, downloadTasks[0].localPath);
    vscode.window.showInformationMessage(`FileFerry: Downloaded to ${relativePath}`);
  } else {
    let message = `FileFerry: Downloaded ${downloadedCount} file${downloadedCount === 1 ? '' : 's'}`;
    if (skippedFolderCount > 0) {
      message += ` (${skippedFolderCount} folder${skippedFolderCount === 1 ? '' : 's'} skipped — folders can't be downloaded)`;
    }
    vscode.window.showInformationMessage(message);
  }
}
