import * as vscode from 'vscode';
import { HookCommand, ProjectServer } from '../models/ProjectConfig';
import { HookSecretSource, preflightHookSecrets, runHooks } from '../services/HookRunner';
import { SecretMaskingOutputChannel } from '../services/SecretMaskingOutputChannel';
import { UploadConfirmation } from '../uploadConfirmation';

type ServerHooks = ProjectServer['hooks'];

export interface LocalHooksFirstOptions {
  hooks: ServerHooks;
  /** False for FTP, which skips remote hooks. */
  remoteHooksCanRun: boolean;
  workspaceRoot: string;
  dryRun: boolean;
  isTrusted: boolean;
  /** What is deployed to, for the progress and error texts. */
  label: string;
  confirmation: Pick<UploadConfirmation, 'confirmLocalHooks'>;
  output: vscode.OutputChannel;
  secrets: HookSecretSource;
}

export interface LocalHooksFirstResult {
  /** False: declined or failed, and the user has been told. */
  proceed: boolean;
  ranCount: number;
  /** What the deploy itself still has to run, for its confirmation. */
  remainingHooks: ServerHooks;
  /** For the rest of the deploy: keeps masking the secrets these hooks used. */
  output: vscode.OutputChannel;
}

export function localPreDeployHooks(hooks: ServerHooks): HookCommand[] {
  return (hooks?.preDeploy ?? []).filter(hook => hook.location === 'local');
}

/**
 * Runs the local pre-deploy hooks before a command compares local with remote
 * files (register U-14). A build changes what there is to deploy: comparing
 * first left its output out, and Sync could delete the copy on the server.
 *
 * Nothing runs in a dry run or an untrusted workspace, as everywhere else.
 */
export async function runLocalHooksFirst(options: LocalHooksFirstOptions): Promise<LocalHooksFirstResult> {
  const { hooks, output, secrets } = options;
  const localHooks = localPreDeployHooks(hooks);
  if (localHooks.length === 0 || options.dryRun || !options.isTrusted) {
    return { proceed: true, ranCount: 0, remainingHooks: hooks, output };
  }

  const maskedOutput = new SecretMaskingOutputChannel(output);
  const result = {
    remainingHooks: { ...hooks, preDeploy: (hooks?.preDeploy ?? []).filter(hook => hook.location !== 'local') },
    output: maskedOutput,
  };
  const stopped = { ...result, proceed: false, ranCount: 0 };

  if (!(await options.confirmation.confirmLocalHooks(localHooks))) {
    return stopped;
  }

  // The secrets of the later hooks too: a missing one is knowable now, and
  // would otherwise stop the deploy only after the build.
  const willRun = (candidates: HookCommand[] = []): HookCommand[] =>
    candidates.filter(hook => hook.location === 'local' || options.remoteHooksCanRun);
  const preflight = preflightHookSecrets({
    preDeploy: willRun(hooks?.preDeploy), postDeploy: willRun(hooks?.postDeploy), secrets, output: maskedOutput,
  });

  const ok = preflight.ok && await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `FileFerry: Running local commands for "${options.label}"`,
      cancellable: true,
    },
    async (_progress, token) => (await runHooks({
      phase: 'pre',
      hooks: localHooks,
      workspaceRoot: options.workspaceRoot,
      remote: null,
      dryRun: false,
      isTrusted: true,
      shell: vscode.env.shell,
      output: maskedOutput,
      secrets,
      registerSecretValuesForMasking: values => maskedOutput.registerSecretValues(values),
      token,
    })).ok && !token.isCancellationRequested
  );
  if (!ok) {
    vscode.window.showErrorMessage(
      `FileFerry: Nothing was deployed to "${options.label}": a pre-deploy hook failed. See the FileFerry output for details.`,
      'Show Log'
    ).then(choice => { if (choice === 'Show Log') { output.show(); } });
    return stopped;
  }
  return { ...result, proceed: true, ranCount: localHooks.length };
}

/** "The local command has run" for the messages of a deploy that stops after it. Empty when none ran. */
export function localHooksHaveRun(ranCount: number): string {
  if (ranCount === 0) {
    return '';
  }
  return ranCount === 1 ? 'The local command has run' : 'The local commands have run';
}

export function showCancelledAfterLocalHooks(ranCount: number): void {
  if (ranCount > 0) {
    vscode.window.showInformationMessage(
      `FileFerry: Cancelled. ${localHooksHaveRun(ranCount)}, nothing was deployed.`
    );
  }
}

/** For a dry run that would have started with local hooks; empty when there are none. */
export function dryRunLocalHooksNote(hooks: ServerHooks): string {
  return localPreDeployHooks(hooks).length > 0
    ? ' The local pre-deploy command was not run, so the real list may differ.'
    : '';
}
