import * as vscode from 'vscode';
import { ApprovalDialog } from '../deployment/deploymentApproval';
import { shortened } from '../deployment/approvalText';
import { ProtectionSetting } from '../deployment/protectionSetting';

const KEEP_ON = 'Keep It On';
const TURN_OFF = 'Turn Off';
const SUGGESTED_KEY = 'fileferry.agentProtection.suggested';

// Extensions that bring an AI agent. Only for a suggestion, so a missing one does no harm.
const AGENT_EXTENSIONS = [
  'github.copilot-chat', 'anthropic.claude-code', 'openai.chatgpt', 'google.geminicodeassist',
  'saoudrizwan.claude-dev', 'rooveterinaryinc.roo-cline', 'continue.continue', 'xai.grok-build',
];

/**
 * "FileFerry: Agent Protection". Anyone may turn it on, a command included.
 * Turning it off needs the approval dialog.
 */
export async function switchAgentProtection(setting: ProtectionSetting | undefined, dialog: ApprovalDialog): Promise<void> {
  if (!setting) {
    vscode.window.showErrorMessage('FileFerry: Open a folder first. Agent Protection belongs to a workspace.');
    return;
  }
  const { on, damaged } = await setting.status({ fresh: true });
  if (!on) {
    await setting.turnOn();
    vscode.window.showInformationMessage(
      'FileFerry: Agent Protection is on for this workspace. FileFerry now asks in a dialog before it changes anything on a server. ' +
      'Upload on save and Watch are paused until you approve them.'
    );
    return;
  }
  const answer = await dialog.ask({
    message: damaged ? 'FileFerry: repair Agent Protection or turn it off?' : 'FileFerry: turn Agent Protection off?',
    detail: [
      `Workspace: ${shortened(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', 49)}`,
      '',
      ...(damaged ? ['Its stored state is missing or damaged, so it counts as on.', `${KEEP_ON} repairs it.`, ''] : []),
      'When it is off, an AI agent that can run editor commands or edit',
      'files in this workspace can deploy without this kind of question.',
    ].join('\n'),
  }, [KEEP_ON, TURN_OFF]);
  if (answer === TURN_OFF) {
    await setting.turnOff();
    vscode.window.showInformationMessage('FileFerry: Agent Protection is off for this workspace.');
  } else if (answer === KEEP_ON && damaged) {
    await setting.turnOn();
    vscode.window.showInformationMessage('FileFerry: Agent Protection is repaired and on. Upload on save and Watch need your approval again.');
  }
}

/** A shield in the status bar while protection is on. Nothing while it is off. */
export class ProtectionStatusItem implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subscriptions: vscode.Disposable[];
  private toldAboutDamage = false;

  constructor(private readonly setting: ProtectionSetting) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    this.item.command = 'fileferry.agentProtection';
    this.subscriptions = [
      setting.onDidChange(() => { void this.refresh(); }),
      // Another window may have switched it.
      vscode.window.onDidChangeWindowState(state => { if (state.focused) { void this.refresh(); } }),
    ];
    void this.refresh();
  }

  async refresh(): Promise<void> {
    const { on, damaged } = await this.setting.status({ fresh: true });
    if (!on) {
      this.item.hide();
      return;
    }
    this.item.text = damaged ? '$(shield) Protection needs repair' : '$(shield) Protected';
    this.item.tooltip = damaged
      ? 'FileFerry: the stored state of Agent Protection is missing or damaged. It counts as on. Click to repair it.'
      : 'FileFerry: Agent Protection is on. FileFerry asks in a dialog before it changes anything on a server.';
    this.item.show();
    if (damaged && !this.toldAboutDamage) {
      this.toldAboutDamage = true;
      const choice = await vscode.window.showWarningMessage(
        'FileFerry: The stored state of Agent Protection is missing or damaged. It counts as on, and no earlier consent counts.', 'Repair'
      );
      if (choice === 'Repair') {
        await vscode.commands.executeCommand('fileferry.agentProtection');
      }
    }
  }

  dispose(): void {
    this.item.dispose();
    this.subscriptions.forEach(subscription => subscription.dispose());
  }
}

/** Mentions Agent Protection once per machine where an AI agent is installed. */
export async function suggestAgentProtection(
  globalState: vscode.Memento, setting: ProtectionSetting, hasServers: () => Promise<boolean>
): Promise<void> {
  if (globalState.get<boolean>(SUGGESTED_KEY)) {
    return;
  }
  const isAgentEditor = /cursor|windsurf|grok/i.test(vscode.env.appName);
  const hasAgent = isAgentEditor || AGENT_EXTENSIONS.some(id => {
    const extension = vscode.extensions.getExtension(id);
    return extension !== undefined && (extension.packageJSON as { isBuiltin?: boolean }).isBuiltin !== true;
  });
  if (!hasAgent || (await setting.status()).on || !(await hasServers())) {
    return;
  }
  await globalState.update(SUGGESTED_KEY, true);
  const choice = await vscode.window.showInformationMessage(
    'FileFerry: An AI agent is installed in this editor and can run its commands. With Agent Protection, FileFerry asks in a dialog before it changes anything on a server.',
    'Turn On', 'Not Now'
  );
  if (choice === 'Turn On') {
    await vscode.commands.executeCommand('fileferry.agentProtection');
  }
}
