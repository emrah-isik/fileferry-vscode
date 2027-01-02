import * as vscode from 'vscode';
import { resolveDestination } from '../deployment/destination';
import { ApprovalDialog, ReviewView } from '../deployment/deploymentApproval';
import { CurrentServer } from '../deployment/deploymentRun';
import { PlanError } from '../deployment/deploymentPlan';
import {
  DeploymentClaims, DeploymentOutcome, deployWithApproval, ProtectedHost, ServerOutcome, ServerRequest,
} from '../deployment/protectedDeployment';
import { ProtectionSetting } from '../deployment/protectionSetting';
import { toConnectTarget } from '../connectTarget';
import { UploadHistoryEntry } from '../models/UploadHistoryEntry';
import { summaryToHistoryEntries } from '../services/summaryToHistoryEntries';
import { UploadHistoryService } from '../services/UploadHistoryService';
import { CredentialManager } from '../storage/CredentialManager';
import { HookSecretManager } from '../storage/HookSecretManager';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';
import { createTransferService } from '../transferServiceFactory';

export interface ProtectedDeploymentsDependencies {
  context: vscode.ExtensionContext;
  configManager: ProjectConfigManager;
  credentialManager: CredentialManager;
  output: vscode.OutputChannel;
  setting: ProtectionSetting;
  dialog: ApprovalDialog;
  review?: ReviewView;
  claims: DeploymentClaims;
}

/**
 * Deployments while Agent Protection is on, as the editor side sees them: it
 * lends the core the dialog, the settings and the credentials, and tells the
 * user how it went. Commands decide what to deploy and hand it over.
 */
export class ProtectedDeployments {
  private active = false;

  constructor(private readonly dependencies: ProtectedDeploymentsDependencies) {}

  async isOn(): Promise<boolean> {
    return (await this.dependencies.setting.status({ fresh: true })).on;
  }

  async deploy(label: string, requests: ServerRequest[], trigger: UploadHistoryEntry['trigger']): Promise<void> {
    if (this.active) {
      this.dependencies.review?.reveal();
      vscode.window.showWarningMessage('FileFerry: Another deploy is still waiting in this window. Finish or cancel it first.');
      return;
    }
    this.active = true;
    try {
      const outcome = await deployWithApproval(label, requests, this.host());
      await this.report(label, outcome, trigger);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(error instanceof PlanError ? `FileFerry: ${message}` : `FileFerry: Nothing was deployed: ${message}`);
    } finally {
      this.dependencies.review?.close();
      this.active = false;
    }
  }

  private host(): ProtectedHost {
    const { context, output, setting, dialog, review, claims } = this.dependencies;
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    return {
      workspaceRoot, dialog, review, setting, output, claims,
      readServer: serverId => this.readServer(serverId),
      connectionFor: server => createTransferService(server.type),
      isTrusted: vscode.workspace.isTrusted,
      shell: vscode.env.shell,
      hookSecrets: new HookSecretManager(context, workspaceRoot),
      withProgress: async (title, work) => vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        (progress, token) => work(message => progress.report({ message }), token)
      ),
    };
  }

  /** The server's copy of a file, for the review. */
  async download(serverId: string, remotePath: string): Promise<Buffer> {
    const current = await this.readServer(serverId);
    if (!current) {
      throw new Error('The server is no longer in the settings.');
    }
    const connection = createTransferService(current.server.type);
    await connection.connect(current.target, { password: current.target.password, passphrase: current.target.passphrase });
    try {
      return await connection.get(remotePath);
    } finally {
      await connection.disconnect();
    }
  }

  private async readServer(serverId: string): Promise<CurrentServer | null> {
    const { configManager, credentialManager } = this.dependencies;
    const config = await configManager.getConfig();
    const match = await configManager.getServerById(serverId);
    if (!config || !match) {
      return null;
    }
    const server = { ...match.server, hooks: await configManager.getServerHooks(match.name) };
    const target = toConnectTarget(await credentialManager.getWithSecret(server.credentialId), server.type);
    return { server, config, target, destination: resolveDestination(target, await credentialManager.getAll()) };
  }

  private async report(label: string, outcome: DeploymentOutcome, trigger: UploadHistoryEntry['trigger']): Promise<void> {
    switch (outcome.state) {
      case 'cancelled':
        return;
      case 'nothing-to-do':
        vscode.window.showInformationMessage(`FileFerry: Nothing to deploy to "${label}". Everything is up to date.`);
        return;
      case 'waiting-elsewhere':
        vscode.window.showWarningMessage('FileFerry: The same deploy is waiting for its approval in another window on this workspace.');
        return;
      case 'busy-elsewhere':
        vscode.window.showWarningMessage('FileFerry: Nothing was deployed: another window on this workspace is deploying. Try again when it is done.');
        return;
      case 'finished':
        await this.logHistory(outcome.servers, trigger);
        outcome.servers.forEach(server => this.reportServer(server));
    }
  }

  private reportServer({ plan, result }: ServerOutcome): void {
    const { output } = this.dependencies;
    const showLog = (show: Thenable<string | undefined>): void => {
      void Promise.resolve(show).then(choice => { if (choice === 'Show Log') { output.show(); } });
    };
    if (result.state === 'failed') {
      showLog(vscode.window.showErrorMessage(`FileFerry: The deploy to "${plan.serverName}" failed: ${result.error}`, 'Show Log'));
      return;
    }
    if (result.state === 'void') {
      output.appendLine(`FileFerry: nothing was deployed to "${plan.serverName}", because it is not what was approved:`);
      result.reasons.forEach(reason => output.appendLine(`  - ${reason}`));
      const more = result.reasons.length > 1 ? ` and ${result.reasons.length - 1} more` : '';
      showLog(vscode.window.showErrorMessage(
        `FileFerry: Nothing was deployed to "${plan.serverName}": ${result.reasons[0]}${more} after you were asked. Deploy again to approve it as it is now.`,
        'Show Log'
      ));
      return;
    }

    const { summary } = result;
    const done = [
      ...(summary.succeeded.length > 0 ? [`${summary.succeeded.length} file(s) uploaded`] : []),
      ...(summary.deleted.length > 0 ? [`${summary.deleted.length} file(s) deleted`] : []),
    ].join(', ') || 'nothing was changed';
    const failed = [...summary.failed.map(item => `${item.localPath}: ${item.error}`), ...summary.deleteFailed.map(item => `${item.remotePath}: ${item.error}`)];
    failed.forEach(line => output.appendLine(`FileFerry: "${plan.serverName}": ${line}`));
    if (summary.hookAborted) {
      showLog(vscode.window.showErrorMessage(
        `FileFerry: Nothing was deployed to "${plan.serverName}": a pre-deploy hook failed. See the FileFerry output for details.`, 'Show Log'
      ));
    } else if (summary.stopped !== undefined) {
      vscode.window.showErrorMessage(
        `FileFerry: The deploy to "${plan.serverName}" stopped: ${summary.stopped}. Until then: ${done}. The rest needs a new approval.`
      );
    } else if (summary.cancelled) {
      vscode.window.showWarningMessage(`FileFerry: Deploy to "${plan.serverName}" cancelled. Until then: ${done}.`);
    } else if (failed.length > 0) {
      showLog(vscode.window.showErrorMessage(
        `FileFerry: "${plan.serverName}": ${failed.length} file(s) failed. Done: ${done}.`, 'Show Log'
      ));
    } else {
      vscode.window.showInformationMessage(`FileFerry: "${plan.serverName}": ${done}.`);
    }
  }

  private async logHistory(servers: ServerOutcome[], trigger: UploadHistoryEntry['trigger']): Promise<void> {
    const maxEntries = (await this.dependencies.configManager.getConfig())?.historyMaxEntries ?? 10000;
    if (maxEntries <= 0) {
      return;
    }
    const timestamp = Date.now();
    const entries = servers.flatMap(({ plan, result }) => (result.state === 'ran'
      ? summaryToHistoryEntries(result.summary, plan.serverId, plan.serverName, timestamp, trigger)
      : []));
    const service = new UploadHistoryService(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', maxEntries);
    await service.log(entries);
    await service.enforceRetention();
  }
}
