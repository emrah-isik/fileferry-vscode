import * as vscode from 'vscode';
import { resolveDestination } from '../deployment/destination';
import { ApprovalDialog, ReviewView } from '../deployment/deploymentApproval';
import { CurrentServer } from '../deployment/deploymentRun';
import { PlanError } from '../deployment/deploymentPlan';
import {
  DeploymentClaims, DeploymentOutcome, deployWithApproval, ProtectedHost, ServerOutcome, ServerRequest,
} from '../deployment/protectedDeployment';
import { destinationText, localCommandsText, shortened, visibleText } from '../deployment/approvalText';
import { ApprovedAction } from '../deployment/approvedAction';
import { connectionLabel } from '../deployment/mutationGuard';
import { digestOf } from '../deployment/canonical';
import type { ActionApprovals, ActionQuestion, Consent } from './actionApprovals';
import { ProtectionSetting } from '../deployment/protectionSetting';
import { toConnectTarget } from '../connectTarget';
import { UploadHistoryEntry } from '../models/UploadHistoryEntry';
import { summaryToHistoryEntries } from '../services/summaryToHistoryEntries';
import { UploadHistoryService } from '../services/UploadHistoryService';
import { CredentialManager } from '../storage/CredentialManager';
import { HookSecretManager } from '../storage/HookSecretManager';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';
import { createTransferService } from '../transferServiceFactory';
import { canExec } from '../transferService';
import { HookCommand, ProjectServer } from '../models/ProjectConfig';
import { localPreDeployHooks, runLocalHooksFirst, showCancelledAfterLocalHooks } from './localHooksFirst';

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
export class ProtectedDeployments implements ActionApprovals {
  private active = false;
  // How often protection was switched in this window: a consent from before does not count after.
  private switches = 0;

  constructor(private readonly dependencies: ProtectedDeploymentsDependencies) {
    dependencies.setting.onDidChange(() => { this.switches += 1; });
  }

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
      if (await this.needsLocalCommands(requests)) {
        await this.deployOneAfterAnother(requests, trigger, requests.length === 1 ? label : undefined);
      } else {
        await this.report(label, await deployWithApproval(label, requests, this.host()), trigger);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(error instanceof PlanError ? `FileFerry: ${message}` : `FileFerry: Nothing was deployed: ${message}`);
    } finally {
      this.dependencies.review?.close();
      this.active = false;
    }
  }

  private async needsLocalCommands(requests: ServerRequest[]): Promise<boolean> {
    if (!vscode.workspace.isTrusted) {
      return false;
    }
    const servers = await Promise.all(requests.map(request => this.dependencies.configManager.getServerHooks(request.serverName)));
    return servers.some(hooks => localPreDeployHooks(hooks).length > 0);
  }

  /**
   * With a local pre-deploy hook every server gets its own commands, plan and
   * approval: the next server's build may overwrite this one's.
   */
  private async deployOneAfterAnother(
    requests: ServerRequest[], trigger: UploadHistoryEntry['trigger'], label?: string
  ): Promise<void> {
    for (const [index, request] of requests.entries()) {
      const goneAhead = await this.deployAfterLocalCommands(label ?? request.serverName, request, trigger);
      const remaining = requests.slice(index + 1).map(other => other.serverName);
      if (!goneAhead && remaining.length > 0) {
        const answer = await vscode.window.showWarningMessage(
          `FileFerry: Nothing was deployed to "${visibleText(request.serverName)}". Go on with the other servers?`,
          { modal: true, detail: `${remaining.map(visibleText).join(', ')}. You are asked about each one.` },
          'Go On'
        );
        if (answer !== 'Go On') {
          return;
        }
      }
    }
  }

  /** False when nothing was deployed. */
  private async deployAfterLocalCommands(
    label: string, request: ServerRequest, trigger: UploadHistoryEntry['trigger']
  ): Promise<boolean> {
    const host = this.host();
    const current = await this.readServer(request.serverId);
    if (current === null) {
      throw new Error(`"${request.serverName}" is no longer in the settings.`);
    }
    const localHooks = await runLocalHooksFirst({
      hooks: current.server.hooks,
      remoteHooksCanRun: canExec(createTransferService(current.server.type)),
      workspaceRoot: host.workspaceRoot,
      dryRun: false,
      isTrusted: host.isTrusted,
      label,
      confirmation: { confirmLocalHooks: hooks => this.askAboutLocalCommands(request.serverName, host.workspaceRoot, hooks) },
      output: this.dependencies.output,
      secrets: host.hookSecrets,
    });
    if (!localHooks.proceed) {
      return false;
    }
    const outcome = await deployWithApproval(label, [request], { ...host, output: localHooks.output });
    if (outcome.state === 'cancelled') {
      showCancelledAfterLocalHooks(localHooks.ranCount);
    }
    await this.report(label, outcome, trigger);
    return outcome.state === 'finished' || outcome.state === 'nothing-to-do';
  }

  private async askAboutLocalCommands(serverName: string, workspaceRoot: string, hooks: HookCommand[]): Promise<boolean> {
    const { output, dialog } = this.dependencies;
    output.appendLine(`FileFerry: commands that run on this computer before the deploy to "${visibleText(serverName)}":`);
    hooks.forEach(hook => output.appendLine(`  ${visibleText(hook.command)}`));
    return await dialog.ask(localCommandsText(serverName, workspaceRoot, hooks), ['Do Not Run', 'Run']) === 'Run';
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

  /**
   * With protection off: whether the hooks differ from those of the last deploy
   * to this server. False when none is known, and when the keychain fails.
   */
  async hooksChanged(serverId: string, hooks: ProjectServer['hooks']): Promise<boolean> {
    try {
      const last = (await this.dependencies.setting.record()).lastDeploys?.[serverId]?.hooks;
      return last !== undefined && last !== digestOf(hooks ?? null);
    } catch {
      return false;
    }
  }

  async rememberHooks(serverId: string, hooks: ProjectServer['hooks']): Promise<void> {
    const digest = digestOf(hooks ?? null);
    try {
      if ((await this.dependencies.setting.record()).lastDeploys?.[serverId]?.hooks !== digest) {
        await this.dependencies.setting.update(record => {
          record.lastDeploys = { ...record.lastDeploys, [serverId]: { ...record.lastDeploys?.[serverId], hooks: digest } };
        });
      }
    } catch {
      // Only the mark in the next confirmation depends on it.
    }
  }

  async runApproved<Result>(
    serverId: string | null, question: ActionQuestion, action: () => Promise<Result>
  ): Promise<Result | undefined> {
    const consent = await this.askForConsent(serverId, question);
    return consent?.run(action);
  }

  async askForConsent(serverId: string | null, question: ActionQuestion): Promise<Consent | undefined> {
    let current: CurrentServer | null;
    try {
      const id = serverId ?? (await this.dependencies.configManager.getConfig())?.defaultServerId;
      current = id ? await this.readServer(id) : null;
    } catch (error: unknown) {
      vscode.window.showErrorMessage(`FileFerry: Nothing was done: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
    if (current === null) {
      vscode.window.showErrorMessage('FileFerry: Nothing was done: the server is no longer in the settings.');
      return undefined;
    }
    const { destination, target, server } = current;
    const answer = await this.dependencies.dialog.ask({
      message: `FileFerry: ${question.title}`,
      detail: [
        destinationText(destination),
        `Workspace: ${shortened(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', 49)}`,
        '',
        ...question.lines,
      ].join('\n'),
    }, [question.refuse, question.goAhead]);
    if (answer !== question.goAhead) {
      return undefined;
    }
    const { switches } = this;
    return {
      isValid: async () => {
        const now = await this.readServer(server.id).catch(() => null);
        return switches === this.switches && now !== null && digestOf(now.destination) === digestOf(destination);
      },
      run: action => ApprovedAction.run({ ...question.changes, destination: connectionLabel(target) }, action),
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

  async readServer(serverId: string): Promise<CurrentServer | null> {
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
