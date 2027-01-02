import * as vscode from 'vscode';
import { RemoteFileItem } from '../remoteBrowser/RemoteFileItem';
import { DefaultServerChangedError, RemoteOperations, showBatchStopped } from '../remoteBrowser/serverBoundOperations';
import { dropDescendantTargets, describeRemotePaths } from './remoteTargets';
import { ActionApprovals, activeApprovals } from './actionApprovals';
import { pathLines } from '../deployment/approvalText';

export async function deleteRemoteItem(
  targets: RemoteFileItem[],
  connection: RemoteOperations,
  refresh: () => void,
  protection?: ActionApprovals
): Promise<void> {
  // Deleting a selected folder deletes its selected children with it — drop
  // them up front so the confirmed count is honest and no delete can fail on
  // an already-removed path.
  const dedupedTargets = dropDescendantTargets(targets);
  if (dedupedTargets.length === 0) {
    return;
  }

  // The confirmation names the full remote path of everything it deletes
  // (R2-2): a bare file name does not say which "index.php" is about to go.
  let confirmationMessage = `Delete ${dedupedTargets.length} items from the server?`;
  let confirmationDetail: string | undefined = describeRemotePaths(
    dedupedTargets.map(target => target.entry.remotePath)
  );
  let progressTitle = `Deleting ${dedupedTargets.length} items...`;

  if (dedupedTargets.length === 1) {
    const { entry } = dedupedTargets[0];
    const label = entry.type === 'd' ? `folder "${entry.remotePath}"` : `file "${entry.remotePath}"`;
    progressTitle = `Deleting "${entry.name}"...`;
    confirmationMessage = `Are you sure you want to delete ${label} from the server?`;
    confirmationDetail = undefined;
  }

  const approvals = await activeApprovals(protection);
  if (approvals) {
    const remotePaths = dedupedTargets.map(target => target.entry.remotePath);
    const hasFolder = dedupedTargets.some(target => target.entry.type === 'd');
    await approvals.runApproved(connection.getCurrentServerId(), {
      title: `delete ${dedupedTargets.length === 1 ? 'this from the server' : `${dedupedTargets.length} items from the server`}?`,
      lines: [...pathLines(remotePaths), ...(hasFolder ? ['', 'A folder is deleted with everything in it.'] : [])],
      refuse: 'Keep', goAhead: 'Delete', changes: { deletions: remotePaths },
    }, () => deleteTargets(dedupedTargets, progressTitle, connection, refresh));
    return;
  }

  const confirmed = await vscode.window.showWarningMessage(
    confirmationMessage,
    { modal: true, ...(confirmationDetail !== undefined ? { detail: confirmationDetail } : {}) },
    'Delete'
  );

  if (confirmed !== 'Delete') {
    return;
  }
  await deleteTargets(dedupedTargets, progressTitle, connection, refresh);
}

async function deleteTargets(
  dedupedTargets: RemoteFileItem[],
  progressTitle: string,
  connection: RemoteOperations,
  refresh: () => void
): Promise<void> {
  const failures: { name: string; message: string }[] = [];
  let deletedCount = 0;
  let stopped = false;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: progressTitle,
    },
    async (progress) => {
      for (const target of dedupedTargets) {
        const { entry } = target;
        try {
          progress.report({ message: entry.name });
          if (entry.type === 'd') {
            await connection.deleteRemoteDirectory(entry.remotePath);
          } else {
            await connection.deleteRemoteFile(entry.remotePath);
          }
          deletedCount++;
        } catch (err: unknown) {
          if (err instanceof DefaultServerChangedError) {
            stopped = true;
            break;
          }
          const message = err instanceof Error ? err.message : String(err);
          failures.push({ name: entry.name, message });
        }
      }
    }
  );

  if (failures.length === 1 && dedupedTargets.length === 1) {
    vscode.window.showErrorMessage(`FileFerry: Failed to delete — ${failures[0].message}`);
  } else if (failures.length > 0) {
    const failureDescriptions = failures.map(failure => `${failure.name}: ${failure.message}`);
    vscode.window.showErrorMessage(
      `FileFerry: Failed to delete ${failures.length} of ${dedupedTargets.length} items — ${failureDescriptions.join('; ')}`
    );
  }

  if (stopped) {
    showBatchStopped(dedupedTargets.length - deletedCount - failures.length, dedupedTargets.length, 'items');
  }

  if (deletedCount > 0) {
    refresh();
  }
}
