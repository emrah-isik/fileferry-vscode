import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ScmResourceResolver } from '../scm/ScmResourceResolver';
import { PathResolver, ResolvedUploadItem } from '../path/PathResolver';
import { UploadOrchestratorV2 } from '../services/UploadOrchestratorV2';
import { createTransferService } from '../transferServiceFactory';
import { canExec, TransferService } from '../transferService';
import { FileDateGuard, SkippedItem } from '../services/FileDateGuard';
import { findLinkedItems, uploadReplacesLinks } from '../services/remoteLinks';
import { BackupService } from '../services/BackupService';
import { UploadConfirmation } from '../uploadConfirmation';
import { CredentialManager } from '../storage/CredentialManager';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';
import { DryRunReporter } from '../services/DryRunReporter';
import { UploadHistoryService } from '../services/UploadHistoryService';
import { summaryToHistoryEntries } from '../services/summaryToHistoryEntries';
import { HookSecretManager } from '../storage/HookSecretManager';
import { toConnectTarget } from '../connectTarget';
import {
  dryRunLocalHooksNote, localHooksHaveRun, LocalHooksFirstResult, runLocalHooksFirst, showCancelledAfterLocalHooks,
} from './localHooksFirst';
import type { ProtectedDeployments } from './protectedDeployments';

interface Dependencies {
  credentialManager: CredentialManager;
  configManager: ProjectConfigManager;
  context: vscode.ExtensionContext;
  output: vscode.OutputChannel;
  protection?: ProtectedDeployments;
}

export async function uploadSelected(
  primaryResource: vscode.SourceControlResourceState | undefined,
  allResources: vscode.SourceControlResourceState[] | undefined,
  dependencies: Dependencies,
  options?: { onlyNewer?: boolean }
): Promise<void> {
  // Fall back to active editor when invoked via keybinding with no SCM selection
  if (!primaryResource && !allResources) {
    const editorUri = vscode.window.activeTextEditor?.document.uri;
    if (editorUri) {
      primaryResource = { resourceUri: editorUri } as vscode.SourceControlResourceState;
    }
  }

  const resolver = new ScmResourceResolver();
  const { toUpload, toDelete } = resolver.resolve(primaryResource, allResources);

  if (toUpload.length === 0 && toDelete.length === 0) {
    vscode.window.showWarningMessage('FileFerry: No files selected.');
    return;
  }

  const config = await dependencies.configManager.getConfig();
  if (!config) {
    vscode.window.showErrorMessage(
      'FileFerry: No project configuration found. Run "FileFerry: Deployment Settings" to configure.'
    );
    return;
  }

  const match = await dependencies.configManager.getServerById(config.defaultServerId);
  if (!match) {
    vscode.window.showErrorMessage(
      'FileFerry: Default server not found. Open Deployment Settings to fix.'
    );
    return;
  }

  const { name: serverName, server } = match;

  if (server.mappings.length === 0) {
    vscode.window.showErrorMessage(
      `FileFerry: No mappings configured for server "${serverName}".`
    );
    return;
  }

  // Committed hooks for both the confirmation listing and execution.
  server.hooks = await dependencies.configManager.getServerHooks(serverName);

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  const pathResolver = new PathResolver();
  const serverConfig = {
    rootPath: server.rootPath,
    mappings: server.mappings,
    excludedPaths: server.excludedPaths,
  };

  let uploadItems: ResolvedUploadItem[];
  let deleteRemotePaths: string[];
  const confirmation = new UploadConfirmation(dependencies.context.globalState, dependencies.output);
  if (await dependencies.protection?.hooksChanged(server.id, server.hooks)) {
    confirmation.markHooksAsChanged();
  }
  let excludedPaths: string[] = [];
  // With Agent Protection on, every question is part of the one approval
  // dialog. A dry run changes nothing and is the same for everyone.
  const protection = !config.dryRun && await dependencies.protection?.isOn() ? dependencies.protection : undefined;
  let excludedButChosen = false;
  try {
    if (toUpload.length + toDelete.length > 1) {
      const uploads = pathResolver.resolveDeployable(toUpload, workspaceRoot, serverConfig);
      const deletions = pathResolver.resolveDeployable(toDelete, workspaceRoot, serverConfig);
      uploadItems = uploads.items;
      deleteRemotePaths = deletions.items.map(item => item.remotePath);
      excludedPaths = [...uploads.excludedPaths, ...deletions.excludedPaths];
    } else {
      // A single file is a deliberate choice: an excluded one is asked about below.
      uploadItems = pathResolver.resolveAll(toUpload, workspaceRoot, serverConfig);
      deleteRemotePaths = toDelete.length > 0
        ? pathResolver.resolveAll(toDelete, workspaceRoot, serverConfig).map(item => item.remotePath)
        : [];
    }
  } catch (err: unknown) {
    const message = (err as Error).message;
    // Offer force-upload when a file is excluded by ignore patterns
    if (message.startsWith('File is excluded:')) {
      const excludedPath = message.slice('File is excluded:'.length).trim();
      if (protection || await confirmation.confirmUploadExcluded(excludedPath)) {
        excludedButChosen = true;
        const forceConfig = { ...serverConfig, ignoreExclusions: true };
        uploadItems = pathResolver.resolveAll(toUpload, workspaceRoot, forceConfig);
        deleteRemotePaths = toDelete.length > 0
          ? pathResolver.resolveAll(toDelete, workspaceRoot, forceConfig).map(item => item.remotePath)
          : [];
      } else {
        return;
      }
    } else {
      vscode.window.showErrorMessage(`FileFerry: ${message}`);
      return;
    }
  }

  if (excludedPaths.length > 0) {
    dependencies.output.appendLine(`FileFerry: skipped ${excludedPaths.length} file(s) that match an excluded path:`);
    for (const excludedPath of excludedPaths) {
      dependencies.output.appendLine(`  - ${excludedPath}`);
    }
    if (uploadItems.length === 0 && deleteRemotePaths.length === 0) {
      vscode.window.showWarningMessage(
        `FileFerry: Nothing to upload. All ${excludedPaths.length} selected files match an excluded path.`
      );
      return;
    }
  }

  if (protection) {
    const chosenUploads = uploadItems;
    await protection.deploy(serverName, [{
      serverId: server.id,
      serverName,
      gather: async (connection, current) => ({
        uploads: options?.onlyNewer
          ? await newerLocally(chosenUploads, connection, current.server.timeOffsetMs)
          : chosenUploads,
        deletions: deleteRemotePaths,
        excludedLocalPaths: excludedButChosen ? chosenUploads.map(item => item.localPath) : [],
      }),
    }], 'manual');
    return;
  }

  // Upload-only-newer (feature 21b): filter out files the remote already holds at the
  // same age or newer, before any preview/confirm/upload happens. Runs even under dry run
  // so the preview reflects what would actually move.
  let skippedNewer: SkippedItem[] = [];
  const hookSecrets = new HookSecretManager(dependencies.context, workspaceRoot);
  let localHooks: LocalHooksFirstResult = {
    proceed: true, ranCount: 0, remainingHooks: server.hooks, output: dependencies.output,
  };
  // Only the comparison below needs the hooks first; see runLocalHooksFirst.
  const dryRunNote = options?.onlyNewer && config.dryRun ? dryRunLocalHooksNote(server.hooks) : '';
  if (options?.onlyNewer) {
    localHooks = await runLocalHooksFirst({
      hooks: server.hooks,
      remoteHooksCanRun: canExec(createTransferService(server.type)),
      workspaceRoot,
      dryRun: !!config.dryRun,
      isTrusted: vscode.workspace.isTrusted,
      label: serverName,
      confirmation,
      output: dependencies.output,
      secrets: hookSecrets,
    });
    if (!localHooks.proceed) {
      return;
    }

    const onlyNewerTarget = toConnectTarget(await dependencies.credentialManager.getWithSecret(server.credentialId), server.type);
    const partition = await new FileDateGuard(createTransferService(server.type)).partitionByNewerLocal(
      uploadItems,
      onlyNewerTarget,
      server.timeOffsetMs
    );
    uploadItems = partition.toUpload;
    skippedNewer = partition.skipped;

    if (skippedNewer.length > 0) {
      dependencies.output.appendLine(
        `FileFerry (only-newer): skipped ${skippedNewer.length} file(s) — remote same age or newer:`
      );
      for (const skip of skippedNewer) {
        dependencies.output.appendLine(`  - ${skip.item.remotePath} (${skip.reason})`);
      }
    }

    if (uploadItems.length === 0 && deleteRemotePaths.length === 0) {
      vscode.window.showInformationMessage(
        `FileFerry: Everything is up to date — ${skippedNewer.length} file(s) skipped (remote same age or newer).`
          + (localHooks.ranCount > 0 ? ` ${localHooksHaveRun(localHooks.ranCount)}.` : '') + dryRunNote
      );
      return;
    }
  }

  // Dry run intercept — report plan and skip all transfers
  if (config.dryRun) {
    const reporter = new DryRunReporter(dependencies.output);
    reporter.report([{ serverName, uploadItems, deleteRemotePaths, workspaceRoot, hooks: server.hooks }]);
    vscode.window.showInformationMessage(
      `FileFerry (dry run): ${uploadItems.length} file(s) to upload, ${deleteRemotePaths.length} to delete on "${serverName}".${dryRunNote}`,
      'Show Log'
    ).then(choice => { if (choice === 'Show Log') { dependencies.output.show(); } });
    return;
  }

  // Confirmation pick
  let confirmed: boolean;
  if (deleteRemotePaths.length > 0) {
    confirmed = await confirmation.confirmWithDeletions(serverName, uploadItems.length, deleteRemotePaths.length, localHooks.remainingHooks, excludedPaths.length);
  } else {
    confirmed = await confirmation.confirm(server.id, uploadItems.length, serverName, localHooks.remainingHooks, excludedPaths.length);
  }
  if (!confirmed) {
    showCancelledAfterLocalHooks(localHooks.ranCount);
    return;
  }
  await dependencies.protection?.rememberHooks(server.id, server.hooks);

  const target = toConnectTarget(await dependencies.credentialManager.getWithSecret(server.credentialId), server.type);
  const fileDateGuardEnabled = config.fileDateGuard !== false;

  // Deploy over the transport that matches the server's protocol (SFTP vs
  // FTP/FTPS) — not always SFTP. This also lets canExec() correctly gate remote
  // hooks off on FTP, which can't run shell commands.
  const orchestrator = new UploadOrchestratorV2(createTransferService(server.type));

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `FileFerry: Deploying to "${serverName}"`,
      cancellable: true,
    },
    async (progress, token) => {
      // File date guard: warn if remote files are newer than local. Skipped in
      // only-newer mode — the partition above already removed every such file.
      if (fileDateGuardEnabled && !options?.onlyNewer) {
        progress.report({ message: 'Checking remote files...' });
        const newerOnRemote = await new FileDateGuard(createTransferService(server.type)).check(uploadItems, target, server.timeOffsetMs);
        if (newerOnRemote.length > 0) {
          const fileNames = newerOnRemote.map(f => path.basename(f.localPath));
          if (!(await confirmation.confirmOverwriteNewer(serverName, fileNames))) {
            return;
          }
        }
      }

      if (uploadReplacesLinks(server.type)) {
        progress.report({ message: 'Checking for links...' });
        const linkedItems = await findLinkedItems(createTransferService(server.type), uploadItems, target);
        if (linkedItems.length > 0) {
          const fileNames = linkedItems.map(item => path.basename(item.localPath));
          if (!(await confirmation.confirmReplaceLinks(serverName, fileNames))) {
            return;
          }
        }
      }

      // Backup before overwrite: download remote files to local backup
      if (config.backupBeforeOverwrite) {
        progress.report({ message: 'Backing up remote files...' });
        const retentionDays = config.backupRetentionDays ?? 7;
        const maxSizeMB = config.backupMaxSizeMB ?? 100;
        const backupService = new BackupService(createTransferService(server.type));
        await backupService.cleanup(workspaceRoot, retentionDays, maxSizeMB);
        await backupService.backup(uploadItems, target, serverName, workspaceRoot);
      }

      progress.report({ message: 'Uploading...' });
      const result = await orchestrator.upload(uploadItems, target, server, deleteRemotePaths, token, {
        workspaceRoot,
        dryRun: !!config.dryRun,
        isTrusted: vscode.workspace.isTrusted,
        shell: vscode.env.shell,
        output: localHooks.output,
        secrets: hookSecrets,
        localPreDeployHooksDone: localHooks.ranCount > 0,
      });

      // A failed pre-deploy hook aborts the deploy before anything is transferred.
      if (result.hookAborted) {
        vscode.window.showErrorMessage(
          'FileFerry: Deploy aborted — a pre-deploy hook failed. See the FileFerry output for details.',
          'Show Log'
        ).then(choice => { if (choice === 'Show Log') { dependencies.output.show(); } });
        return;
      }

      // Log upload history
      const historyMaxEntries = config.historyMaxEntries ?? 10000;
      if (historyMaxEntries > 0) {
        const historyService = new UploadHistoryService(workspaceRoot, historyMaxEntries);
        const historyEntries = summaryToHistoryEntries(result, server.id, serverName, Date.now(), 'manual');
        await historyService.log(historyEntries);
        await historyService.enforceRetention();
      }

      const totalFailed = result.failed.length + result.deleteFailed.length;
      const totalSucceeded = result.succeeded.length + result.deleted.length;

      if (result.cancelled) {
        const cancelledCount = result.cancelled.length;
        const doneCount = totalSucceeded;
        vscode.window.showWarningMessage(
          `FileFerry: Transfer cancelled. ${doneCount} file(s) completed, ${cancelledCount} cancelled.`
        );
      } else if (totalFailed === 0) {
        const parts: string[] = [];
        if (result.succeeded.length > 0) {
          parts.push(`${result.succeeded.length} file(s) uploaded`);
        }
        if (result.deleted.length > 0) {
          parts.push(`${result.deleted.length} file(s) deleted`);
        }
        const skippedSuffix = options?.onlyNewer && skippedNewer.length > 0
          ? ` ${skippedNewer.length} skipped (already up to date).`
          : '';
        const excludedSuffix = excludedPaths.length > 0 ? ` ${excludedPaths.length} excluded file(s) skipped.` : '';
        vscode.window.showInformationMessage(
          `FileFerry: ${parts.join(', ')} successfully.${skippedSuffix}${excludedSuffix}`,
          'Show History'
        ).then(choice => { if (choice === 'Show History') { vscode.commands.executeCommand('fileferry.showUploadHistory'); } });
      } else {
        vscode.window.showErrorMessage(
          `FileFerry: ${totalFailed} file(s) failed, ${totalSucceeded} succeeded.`,
          'Show Log',
          'Show History'
        ).then(choice => {
          if (choice === 'Show Log') { dependencies.output.show(); }
          if (choice === 'Show History') { vscode.commands.executeCommand('fileferry.showUploadHistory'); }
        });
      }
    }
  );
}

// Upload only newer with Agent Protection on, over the plan's own connection:
// missing on the server, or strictly newer here.
async function newerLocally(
  items: ResolvedUploadItem[], connection: TransferService, timeOffsetMs = 0
): Promise<ResolvedUploadItem[]> {
  const targets = await connection.inspectTargets(items.map(item => item.remotePath));
  return items.filter(item => {
    const target = targets.get(item.remotePath);
    return target?.kind !== 'file' || fs.statSync(item.localPath).mtimeMs > target.modifyTimeMs - timeOffsetMs;
  });
}
