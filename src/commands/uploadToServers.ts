import * as vscode from 'vscode';
import * as path from 'path';
import { ScmResourceResolver } from '../scm/ScmResourceResolver';
import { PathResolver, ResolvedUploadItem } from '../path/PathResolver';
import { UploadOrchestratorV2, UploadSummaryV2 } from '../services/UploadOrchestratorV2';
import { createTransferService } from '../transferServiceFactory';
import { FileDateGuard } from '../services/FileDateGuard';
import { findLinkedItems, uploadReplacesLinks } from '../services/remoteLinks';
import { BackupService } from '../services/BackupService';
import { CredentialManager } from '../storage/CredentialManager';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';
import { ProjectServer } from '../models/ProjectConfig';
import { DryRunReporter } from '../services/DryRunReporter';
import { UploadHistoryService } from '../services/UploadHistoryService';
import { summaryToHistoryEntries } from '../services/summaryToHistoryEntries';
import { UploadConfirmation } from '../uploadConfirmation';
import { HookSecretManager } from '../storage/HookSecretManager';
import { toConnectTarget } from '../connectTarget';
import type { ProtectedDeployments } from './protectedDeployments';

interface Dependencies {
  credentialManager: CredentialManager;
  configManager: ProjectConfigManager;
  context: vscode.ExtensionContext;
  output: vscode.OutputChannel;
  protection?: ProtectedDeployments;
}

interface ServerQuickPickItem extends vscode.QuickPickItem {
  serverId: string;
}

interface ServerUploadResult {
  serverName: string;
  summary?: UploadSummaryV2;
  error?: string;
}

export async function uploadToServers(
  primaryResource: vscode.SourceControlResourceState | undefined,
  allResources: vscode.SourceControlResourceState[] | undefined,
  dependencies: Dependencies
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

  const serverEntries = Object.entries(config.servers);
  if (serverEntries.length === 0) {
    vscode.window.showErrorMessage(
      'FileFerry: No servers configured. Open Deployment Settings to add servers.'
    );
    return;
  }

  // Show multi-select QuickPick
  const items: ServerQuickPickItem[] = serverEntries.map(([name, server]) => ({
    label: name,
    serverId: server.id,
    description: server.id === config.defaultServerId ? '(default)' : undefined,
  }));

  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    placeHolder: 'Select target servers for upload',
  });

  if (!selected || selected.length === 0) {
    return;
  }

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  const fileDateGuardEnabled = config.fileDateGuard !== false;
  const backupEnabled = !!config.backupBeforeOverwrite;

  // Build per-server upload plans (path resolution only — no SFTP yet)
  type ServerPlan = {
    serverName: string;
    server: ProjectServer;
    uploadItems: ResolvedUploadItem[];
    deleteRemotePaths: string[];
  };

  const plans: ServerPlan[] = [];

  for (const pick of selected) {
    const entry = serverEntries.find(([, s]) => s.id === pick.serverId);
    if (!entry) { continue; }
    const [serverName, server] = entry;

    if (server.mappings.length === 0) {
      continue;
    }

    // Committed hooks for the confirmation listing and for execution by this
    // server's orchestrator pass.
    server.hooks = await dependencies.configManager.getServerHooks(serverName);

    const pathResolver = new PathResolver();
    const serverConfig = {
      rootPath: server.rootPath,
      mappings: server.mappings,
      excludedPaths: server.excludedPaths,
    };

    try {
      const uploads = pathResolver.resolveDeployable(toUpload, workspaceRoot, serverConfig);
      const deletions = pathResolver.resolveDeployable(toDelete, workspaceRoot, serverConfig);
      const excludedPaths = [...uploads.excludedPaths, ...deletions.excludedPaths];
      if (excludedPaths.length > 0) {
        dependencies.output.appendLine(
          `FileFerry: ${serverName}: skipped ${excludedPaths.length} file(s) that match an excluded path:`
        );
        for (const excludedPath of excludedPaths) {
          dependencies.output.appendLine(`  - ${excludedPath}`);
        }
        if (uploads.items.length === 0 && deletions.items.length === 0) {
          vscode.window.showErrorMessage(
            `FileFerry: ${serverName}: nothing to upload, the selection matches an excluded path.`
          );
          continue;
        }
      }

      plans.push({
        serverName,
        server,
        uploadItems: uploads.items,
        deleteRemotePaths: deletions.items.map(item => item.remotePath),
      });
    } catch (err: unknown) {
      const message = (err as Error).message;
      vscode.window.showErrorMessage(`FileFerry: ${serverName}: ${message}`);
    }
  }

  if (plans.length === 0) {
    return;
  }

  // Dry run intercept — report all server plans and skip all transfers
  if (config.dryRun) {
    const reporter = new DryRunReporter(dependencies.output);
    reporter.report(plans.map(p => ({
      serverName: p.serverName,
      uploadItems: p.uploadItems,
      deleteRemotePaths: p.deleteRemotePaths,
      workspaceRoot,
      hooks: p.server.hooks,
    })));
    const totalUploads = plans.reduce((sum, p) => sum + p.uploadItems.length, 0);
    const totalDeletes = plans.reduce((sum, p) => sum + p.deleteRemotePaths.length, 0);
    vscode.window.showInformationMessage(
      `FileFerry (dry run): ${totalUploads} file(s) to upload, ${totalDeletes} to delete across ${plans.length} server(s).`,
      'Show Log'
    ).then(choice => { if (choice === 'Show Log') { dependencies.output.show(); } });
    return;
  }

  if (await dependencies.protection?.isOn()) {
    await dependencies.protection!.deploy(
      plans.length === 1 ? plans[0].serverName : `${plans.length} servers`,
      plans.map(plan => ({
        serverId: plan.server.id,
        serverName: plan.serverName,
        gather: async () => ({ uploads: plan.uploadItems, deletions: plan.deleteRemotePaths }),
      })),
      'multi-server'
    );
    return;
  }

  // Multi-server has no per-file confirmation, so hooks would otherwise run
  // unseen. When any selected server has hooks, list them before deploying.
  const confirmation = new UploadConfirmation(dependencies.context.globalState, dependencies.output);
  for (const plan of plans) {
    if (await dependencies.protection?.hooksChanged(plan.server.id, plan.server.hooks)) {
      confirmation.markHooksAsChanged();
    }
  }
  const hooksConfirmed = await confirmation.confirmHooks(
    plans.map(plan => ({ serverName: plan.serverName, hooks: plan.server.hooks }))
  );
  if (!hooksConfirmed) {
    return;
  }
  for (const plan of plans) {
    await dependencies.protection?.rememberHooks(plan.server.id, plan.server.hooks);
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `FileFerry: Deploying to ${plans.length} server(s)`,
      cancellable: true,
    },
    async (progress, token) => {
      // File date guard per server
      if (fileDateGuardEnabled) {
        progress.report({ message: 'Checking remote files...' });
        const approvedPlans: ServerPlan[] = [];
        for (const plan of plans) {
          if (plan.uploadItems.length > 0) {
            const target = toConnectTarget(await dependencies.credentialManager.getWithSecret(plan.server.credentialId), plan.server.type);
            const newerOnRemote = await new FileDateGuard(createTransferService(plan.server.type)).check(plan.uploadItems, target, plan.server.timeOffsetMs);
            if (newerOnRemote.length > 0) {
              const fileNames = newerOnRemote.map(f => path.basename(f.localPath));
              if (!(await confirmation.confirmOverwriteNewer(plan.serverName, fileNames))) {
                continue; // Skip this server
              }
            }
          }
          approvedPlans.push(plan);
        }
        plans.length = 0;
        plans.push(...approvedPlans);
      }

      // A link at the target, per server that cannot write through it
      for (const plan of [...plans]) {
        if (!uploadReplacesLinks(plan.server.type)) {
          continue;
        }
        const target = toConnectTarget(await dependencies.credentialManager.getWithSecret(plan.server.credentialId), plan.server.type);
        const linkedItems = await findLinkedItems(createTransferService(plan.server.type), plan.uploadItems, target);
        if (linkedItems.length > 0) {
          const fileNames = linkedItems.map(item => path.basename(item.localPath));
          if (!(await confirmation.confirmReplaceLinks(plan.serverName, fileNames))) {
            plans.splice(plans.indexOf(plan), 1); // Skip this server
          }
        }
      }

      if (plans.length === 0) {
        return;
      }

      // Backup before overwrite: cleanup once (local-only), then back up each
      // server over its OWN protocol transport (servers may differ in type).
      if (backupEnabled) {
        progress.report({ message: 'Backing up remote files...' });
        const retentionDays = config.backupRetentionDays ?? 7;
        const maxSizeMB = config.backupMaxSizeMB ?? 100;
        // cleanup() is local and ignores the transport; any type serves here.
        await new BackupService(createTransferService(plans[0].server.type))
          .cleanup(workspaceRoot, retentionDays, maxSizeMB);
        for (const plan of plans) {
          if (plan.uploadItems.length > 0) {
            const backupTarget = toConnectTarget(await dependencies.credentialManager.getWithSecret(plan.server.credentialId), plan.server.type);
            await new BackupService(createTransferService(plan.server.type))
              .backup(plan.uploadItems, backupTarget, plan.serverName, workspaceRoot);
          }
        }
      }

      progress.report({ message: 'Uploading...' });
      const results: ServerUploadResult[] = await Promise.all(
        plans.map(async (plan): Promise<ServerUploadResult> => {
          try {
            const target = toConnectTarget(await dependencies.credentialManager.getWithSecret(plan.server.credentialId), plan.server.type);
            const orchestrator = new UploadOrchestratorV2(createTransferService(plan.server.type));
            const summary = await orchestrator.upload(
              plan.uploadItems, target, plan.server, plan.deleteRemotePaths, token, {
                workspaceRoot,
                dryRun: !!config.dryRun,
                isTrusted: vscode.workspace.isTrusted,
                shell: vscode.env.shell,
                output: dependencies.output,
                secrets: new HookSecretManager(dependencies.context, workspaceRoot),
              }
            );
            return { serverName: plan.serverName, summary };
          } catch (err: unknown) {
            return {
              serverName: plan.serverName,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        })
      );

      // Log upload history
      const historyMaxEntries = config.historyMaxEntries ?? 10000;
      if (historyMaxEntries > 0) {
        const historyService = new UploadHistoryService(workspaceRoot, historyMaxEntries);
        const timestamp = Date.now();
        const allHistoryEntries = results.flatMap(r => {
          if (!r.summary) { return []; }
          const plan = plans.find(p => p.serverName === r.serverName);
          if (!plan) { return []; }
          return summaryToHistoryEntries(r.summary, plan.server.id, r.serverName, timestamp, 'multi-server');
        });
        await historyService.log(allHistoryEntries);
        await historyService.enforceRetention();
      }

      // Aggregate results
      const succeeded: ServerUploadResult[] = [];
      const failed: ServerUploadResult[] = [];
      let anyCancelled = false;

      for (const result of results) {
        if (result.error) {
          failed.push(result);
        } else if (result.summary) {
          const totalFailed = result.summary.failed.length + result.summary.deleteFailed.length;
          // A pre-deploy hook abort transferred nothing — count it as a failure
          // for this server rather than a silent "0 files succeeded".
          if (result.summary.hookAborted || totalFailed > 0) {
            failed.push(result);
          } else {
            succeeded.push(result);
          }
          if (result.summary.cancelled && result.summary.cancelled.length > 0) {
            anyCancelled = true;
          }
        }
      }

      if (anyCancelled) {
        const totalDone = results.reduce((sum, r) =>
          sum + (r.summary?.succeeded.length ?? 0) + (r.summary?.deleted.length ?? 0), 0);
        const totalCancelled = results.reduce((sum, r) =>
          sum + (r.summary?.cancelled?.length ?? 0), 0);
        vscode.window.showWarningMessage(
          `FileFerry: Transfer cancelled. ${totalDone} file(s) completed, ${totalCancelled} cancelled.`
        );
      } else if (failed.length === 0) {
        const totalFiles = results.reduce((sum, r) =>
          sum + (r.summary?.succeeded.length ?? 0) + (r.summary?.deleted.length ?? 0), 0);
        vscode.window.showInformationMessage(
          `FileFerry: ${totalFiles} file(s) deployed to ${succeeded.length} server(s) successfully.`,
          'Show History'
        ).then(choice => { if (choice === 'Show History') { vscode.commands.executeCommand('fileferry.showUploadHistory'); } });
      } else if (succeeded.length === 0) {
        const failNames = failed.map(f => f.serverName).join(', ');
        vscode.window.showErrorMessage(
          `FileFerry: All servers failed: ${failNames}`,
          'Show Log',
          'Show History'
        ).then(choice => {
          if (choice === 'Show Log') { dependencies.output.show(); }
          if (choice === 'Show History') { vscode.commands.executeCommand('fileferry.showUploadHistory'); }
        });
      } else {
        const succNames = succeeded.map(s => s.serverName).join(', ');
        const failNames = failed.map(f => f.serverName).join(', ');
        vscode.window.showErrorMessage(
          `FileFerry: Succeeded: ${succNames}. Failed: ${failNames}`,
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
