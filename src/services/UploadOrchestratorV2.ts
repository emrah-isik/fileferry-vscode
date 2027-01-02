import type { CancellationSignal, HostOutputChannel } from '../deployment/hostInterfaces';
import { TransferService, canExec } from '../transferService';
import { ConnectTargetWithSecret } from '../connectTarget';
import { ResolvedUploadItem } from '../path/PathResolver';
import { ProjectServer } from '../models/ProjectConfig';
import { runHooks, preflightHookSecrets, HookSecretSource } from './HookRunner';
import { SecretMaskingOutputChannel } from './SecretMaskingOutputChannel';
import { ContentChangedError } from '../verifiedSource';

export interface UploadSummaryV2 {
  succeeded: ResolvedUploadItem[];
  failed: Array<{ localPath: string; error: string }>;
  deleted: string[];
  deleteFailed: Array<{ remotePath: string; error: string }>;
  cancelled?: ResolvedUploadItem[];
  // Set when a pre-deploy hook failed and aborted the deploy — nothing was
  // transferred. Callers surface this as an error rather than a success.
  hookAborted?: boolean;
  // Set when an approved deploy could not go on as approved (see
  // ApprovedRunChecks): the reason. Everything not yet done is in `cancelled`.
  stopped?: string;
}

/** What an approved deploy is held to while it runs (feature 45, M2). */
export interface ApprovedRunChecks {
  /** The approved contents of a file. */
  sha256Of(localPath: string): string;
  /** Throws when the run may no longer change anything. Called before every change. */
  beforeChange(): Promise<void>;
}

// Everything the orchestrator needs to run deploy hooks. When absent — or when
// runHooks is false — no hooks run, which is how auto-triggers (on-save/watch)
// stay hook-free per the feature 27 scope decision.
export interface HookExecutionContext {
  workspaceRoot: string;       // cwd for local commands
  dryRun: boolean;
  isTrusted: boolean;          // workspace trust — hooks never run when false
  shell: string | undefined;   // the user's own shell for local hooks; undefined = platform default
  output: HostOutputChannel;
  runHooks?: boolean;          // default true
  // Resolves ${secret:NAME} in hook commands (a HookSecretManager). Optional:
  // without it, a hook that references a secret fails instead of running.
  secrets?: HookSecretSource;
  // The caller has run the local pre-deploy hooks already, before it compared
  // local with remote files (register U-14).
  localPreDeployHooksDone?: boolean;
}

type ServerWithHooks = {
  filePermissions?: number;
  directoryPermissions?: number;
  hooks?: ProjectServer['hooks'];
};

export class UploadOrchestratorV2 {
  // Transport is REQUIRED (no SftpService default) so every deploy path injects
  // the type-correct transport for its server — see FileDateGuard for the bug
  // this prevents.
  constructor(private readonly sftp: TransferService) {}

  async upload(
    items: ResolvedUploadItem[],
    target: ConnectTargetWithSecret,
    server: ServerWithHooks | null,
    deleteRemotePaths: string[] = [],
    token?: CancellationSignal,
    hookContext?: HookExecutionContext,
    // interactive:false = background trigger (upload-on-save / watch): the
    // connect never prompts and fails fast with InteractionRequiredError.
    options?: { interactive?: boolean; approved?: ApprovedRunChecks }
  ): Promise<UploadSummaryV2> {
    const result: UploadSummaryV2 = { succeeded: [], failed: [], deleted: [], deleteFailed: [] };

    // hookContext narrowed to non-null only when hooks should actually run.
    const activeHookContext =
      hookContext && hookContext.runHooks !== false && server?.hooks ? hookContext : null;
    const preDeployHooks = (server?.hooks?.preDeploy ?? [])
      .filter(hook => !(hookContext?.localPreDeployHooksDone && hook.location === 'local'));
    const postDeployHooks = server?.hooks?.postDeploy ?? [];

    // One masking wrapper for the whole deploy: every ${secret:} value the
    // runner resolves is registered here, so it stays masked in later phases'
    // output too (a post-hook printing a pre-resolved value still shows ••••).
    const hookOutput = activeHookContext
      ? new SecretMaskingOutputChannel(activeHookContext.output)
      : null;
    const registerSecretValuesForMasking = hookOutput
      ? (values: string[]) => hookOutput.registerSecretValues(values)
      : undefined;

    // Secret preflight (#27b): a missing/malformed ${secret:NAME} reference is
    // knowable before the deploy starts, so it aborts HERE — before connecting
    // and before any file moves — rather than uploading everything and then
    // failing a post-hook (files live, migration never ran). Only hooks that
    // will actually run are checked: remote hooks are excluded on transports
    // that can't exec (FTP skips them anyway). Dry-run and untrusted
    // workspaces run no hooks, so they skip the check too.
    if (activeHookContext && !activeHookContext.dryRun && activeHookContext.isTrusted) {
      const remoteHooksWillRun = canExec(this.sftp);
      const hooksThatWillRun = (hooks: typeof preDeployHooks) =>
        hooks.filter(hook => hook.location === 'local' || remoteHooksWillRun);
      const preflight = preflightHookSecrets({
        preDeploy: hooksThatWillRun(preDeployHooks),
        postDeploy: hooksThatWillRun(postDeployHooks),
        secrets: activeHookContext.secrets,
        output: hookOutput!,
      });
      if (!preflight.ok) {
        result.hookAborted = true;
        return result;
      }
    }

    // Local pre-hooks run BEFORE opening the connection (Decision #6): a build
    // can take minutes, and holding an SSH session idle through it invites
    // timeouts and socket hangs. A failure here aborts before we even connect.
    if (activeHookContext) {
      const localPreHooks = preDeployHooks.filter(hook => hook.location === 'local');
      if (localPreHooks.length > 0) {
        const outcome = await runHooks({
          phase: 'pre',
          hooks: localPreHooks,
          workspaceRoot: activeHookContext.workspaceRoot,
          remote: null,
          dryRun: activeHookContext.dryRun,
          isTrusted: activeHookContext.isTrusted,
          shell: activeHookContext.shell,
          output: hookOutput!,
          secrets: activeHookContext.secrets,
          registerSecretValuesForMasking,
          token,
        });
        if (!outcome.ok) {
          result.hookAborted = true;
          return result;
        }
      }
    }

    await this.sftp.connect(target, {
      password: target.password,
      passphrase: target.passphrase,
    }, { interactive: options?.interactive !== false });

    // Remote hooks run over the deploy's own connection — SFTP only. On FTP/FTPS
    // the transfer can't exec, so the runner gets null and skips them with a warning.
    const remote = canExec(this.sftp) ? this.sftp : null;

    try {
      // Remote pre-hooks on the just-opened session; a failure aborts the deploy.
      if (activeHookContext) {
        const remotePreHooks = preDeployHooks.filter(hook => hook.location === 'remote');
        if (remotePreHooks.length > 0) {
          const outcome = await runHooks({
            phase: 'pre',
            hooks: remotePreHooks,
            workspaceRoot: activeHookContext.workspaceRoot,
            remote,
            dryRun: activeHookContext.dryRun,
            isTrusted: activeHookContext.isTrusted,
            shell: activeHookContext.shell,
            output: hookOutput!,
            secrets: activeHookContext.secrets,
            registerSecretValuesForMasking,
            token,
          });
          if (!outcome.ok) {
            result.hookAborted = true;
            return result;
          }
        }
      }

      for (let i = 0; i < items.length; i++) {
        if (token?.isCancellationRequested) {
          result.cancelled = items.slice(i);
          break;
        }
        if (!(await this.mayGoOn(options?.approved, result))) {
          result.cancelled = items.slice(i);
          break;
        }
        try {
          if (options?.approved) {
            const expectedSha256 = options.approved.sha256Of(items[i].localPath);
            await this.sftp.uploadFile(items[i].localPath, items[i].remotePath, { expectedSha256 });
          } else {
            await this.sftp.uploadFile(items[i].localPath, items[i].remotePath);
          }
          if (server?.filePermissions !== undefined) {
            try {
              await this.sftp.chmod(items[i].remotePath, server.filePermissions);
            } catch {
              // chmod is best-effort — don't fail the upload
            }
          }
          result.succeeded.push(items[i]);
        } catch (err: unknown) {
          if (err instanceof ContentChangedError) {
            result.stopped = err.message;
            result.cancelled = items.slice(i);
            break;
          }
          result.failed.push({
            localPath: items[i].localPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (!token?.isCancellationRequested && result.stopped === undefined) {
        for (const remotePath of deleteRemotePaths) {
          if (!(await this.mayGoOn(options?.approved, result))) {
            break;
          }
          try {
            await this.sftp.deleteFile(remotePath);
            result.deleted.push(remotePath);
          } catch (err: unknown) {
            result.deleteFailed.push({
              remotePath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } else {
        result.cancelled = result.cancelled ?? [];
      }

      // Post-hooks (remote + local, in config order) run on the same connection,
      // before teardown. A failed post-hook is reported by the runner but does
      // NOT roll back the already-uploaded files, so the summary is unchanged.
      // Only run them when the deploy actually transferred something: post-hooks
      // mean "after a successful deploy" (per the schema), so a deploy where
      // every upload failed must not fire `migrate`/`reload` against a server
      // that received nothing. A successful delete (e.g. a deletes-only sync)
      // still counts as a transfer.
      const transferredSomething = result.succeeded.length > 0 || result.deleted.length > 0;
      if (
        activeHookContext &&
        postDeployHooks.length > 0 &&
        transferredSomething &&
        result.stopped === undefined &&
        !token?.isCancellationRequested
      ) {
        await runHooks({
          phase: 'post',
          hooks: postDeployHooks,
          workspaceRoot: activeHookContext.workspaceRoot,
          remote,
          dryRun: activeHookContext.dryRun,
          isTrusted: activeHookContext.isTrusted,
          shell: activeHookContext.shell,
          output: hookOutput!,
          secrets: activeHookContext.secrets,
          registerSecretValuesForMasking,
          token,
        });
      }
    } finally {
      await this.sftp.disconnect();
    }

    return result;
  }

  private async mayGoOn(approved: ApprovedRunChecks | undefined, result: UploadSummaryV2): Promise<boolean> {
    try {
      await approved?.beforeChange();
      return true;
    } catch (error: unknown) {
      result.stopped = error instanceof Error ? error.message : String(error);
      return false;
    }
  }
}
