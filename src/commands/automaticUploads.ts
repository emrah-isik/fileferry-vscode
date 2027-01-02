import * as vscode from 'vscode';
import { visibleText } from '../deployment/approvalText';
import { ApprovedAction } from '../deployment/approvedAction';
import {
  AutomaticUploadConsents, AutomaticUploadRule, automaticUploadRule, automaticUploadText, ruleDigest,
} from '../deployment/automaticUpload';
import { ApprovalDialog } from '../deployment/deploymentApproval';
import { CurrentServer } from '../deployment/deploymentRun';
import { connectionLabel } from '../deployment/mutationGuard';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';

/** How an automatic upload may go ahead; null while it is paused. */
export type AutomaticUploadPermit = <Result>(remotePath: string, upload: () => Promise<Result>) => Promise<Result>;

export type FollowPanelChange = <Result>(change: () => Promise<Result>) => Promise<Result>;

interface Dependencies {
  configManager: Pick<ProjectConfigManager, 'getConfig' | 'getServerById'>;
  consents: AutomaticUploadConsents;
  dialog: ApprovalDialog;
  readServer(serverId: string): Promise<CurrentServer | null>;
  turnOff(): Thenable<unknown>;
}

const ALLOW = 'Allow';

/** Upload on save and watch under Agent Protection: approved as a rule, paused when the rule changes. */
export class AutomaticUploads {
  // Digests the user was told about, so that each change is mentioned once.
  private readonly mentioned = new Set<string>();

  constructor(private readonly dependencies: Dependencies) {}

  async permit(serverId: string): Promise<AutomaticUploadPermit | null> {
    const current = await this.dependencies.readServer(serverId);
    const rule = await this.rule(serverId, current);
    if (current === null || rule === null) {
      return null;
    }
    const destination = connectionLabel(current.target);
    const verdict = await this.dependencies.consents.verdict(rule);
    if (verdict.state === 'paused') {
      this.mentionOnce(rule, 'paused');
      vscode.window.setStatusBarMessage('$(debug-pause) FileFerry: automatic upload is paused', 5000);
      return null;
    }
    if (verdict.state === 'free') {
      if (verdict.changedOutside) {
        this.mentionOnce(rule, 'changed');
      }
      return (_remotePath, upload) => upload();
    }
    return (remotePath, upload) => ApprovedAction.run({ uploads: [remotePath], destination }, upload);
  }

  /** Asks in the approval dialog. What is stored is exactly what was shown. */
  async ask(serverId: string): Promise<void> {
    const rule = await this.rule(serverId);
    if (rule === null) {
      vscode.window.showErrorMessage('FileFerry: The server is no longer in the settings.');
      return;
    }
    if (await this.dependencies.dialog.ask(automaticUploadText(rule), ['Keep Paused', ALLOW]) !== ALLOW) {
      return;
    }
    await this.dependencies.consents.approve(rule);
    vscode.window.showInformationMessage('FileFerry: Automatic upload is on. Files that changed while it was paused are not uploaded by themselves.');
  }

  /** Wraps a change that only a click in a FileFerry panel can make. */
  readonly followPanelChange: FollowPanelChange = change =>
    this.dependencies.consents.followChange(() => this.currentRule(), change, { keepConsent: true });

  /**
   * Wraps a change made by a FileFerry command. It is no news to the user, so
   * there is no notice about it; but anyone can run a command, so a consent
   * ends with it.
   */
  readonly followCommandChange: FollowPanelChange = change =>
    this.dependencies.consents.followChange(() => this.currentRule(), change, { keepConsent: false });

  private async currentRule(): Promise<AutomaticUploadRule | null> {
    const config = await this.dependencies.configManager.getConfig();
    return config?.defaultServerId ? this.rule(config.defaultServerId) : null;
  }

  private async rule(serverId: string, known?: CurrentServer | null): Promise<AutomaticUploadRule | null> {
    const current = known ?? await this.dependencies.readServer(serverId);
    const match = await this.dependencies.configManager.getServerById(serverId);
    return current && match ? automaticUploadRule(current.config, match.name, current.server, current.destination) : null;
  }

  private mentionOnce(rule: AutomaticUploadRule, what: 'paused' | 'changed'): void {
    const key = `${what} ${ruleDigest(rule)}`;
    if (this.mentioned.has(key)) {
      return;
    }
    this.mentioned.add(key);
    const name = visibleText(rule.serverName);
    const [message, button] = what === 'paused'
      ? [`FileFerry: Automatic upload to "${name}" is paused until you approve it as it is set now.`, 'Show']
      : [`FileFerry: What uploads automatically to "${name}" was changed outside FileFerry. It is still uploading.`, 'Turn Off'];
    void Promise.resolve(vscode.window.showWarningMessage(message, button)).then(async choice => {
      // Only leads to the dialog: this button can be pressed by a command.
      if (choice === 'Show') {
        await this.ask(rule.serverId);
      } else if (choice === 'Turn Off') {
        await this.dependencies.turnOff();
      }
    });
  }
}
