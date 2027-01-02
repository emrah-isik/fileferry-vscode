import { ConnectTargetWithSecret } from '../connectTarget';
import { ProjectConfig, ProjectServer } from '../models/ProjectConfig';
import { BackupService } from '../services/BackupService';
import { HookSecretSource } from '../services/HookRunner';
import { UploadOrchestratorV2, UploadSummaryV2 } from '../services/UploadOrchestratorV2';
import { TransferService } from '../transferService';
import { digestOf, fingerprintFile } from './canonical';
import { ServerPlan, settingChanges, settingsDigests, targetChanges } from './deploymentPlan';
import { Destination } from './destination';
import { CancellationSignal, HostOutputChannel } from './hostInterfaces';

/** What the editor side answers for one server, read at the moment it is asked. */
export interface CurrentServer {
  server: ProjectServer;
  config: ProjectConfig;
  destination: Destination;
  target: ConnectTargetWithSecret;
}

export interface RunEnvironment {
  workspaceRoot: string;
  /** Null when the server is no longer in the settings. */
  readServer(serverId: string): Promise<CurrentServer | null>;
  connectionFor(server: ProjectServer): TransferService;
  isTrusted: boolean;
  shell: string | undefined;
  output: HostOutputChannel;
  hookSecrets: HookSecretSource;
  progress(message: string): void;
  token?: CancellationSignal;
  /** Throws when this window may no longer deploy. */
  checkClaim(): Promise<void>;
  /** Runs the changes as the approved action they are. */
  approve<Result>(target: ConnectTargetWithSecret, run: () => Promise<Result>): Promise<Result>;
}

export type RunResult =
  /** Something is not as it was approved. Nothing was changed on the server. */
  | { state: 'void'; reasons: string[] }
  /** It ran. The summary says how far. */
  | { state: 'ran'; summary: UploadSummaryV2 };

/**
 * Carries out an approved plan for one server. Everything the approval covers
 * is checked again first; any difference stops it before the first change.
 * One connection serves the check, the backup, the hooks and the transfer.
 *
 * What the server does after the check is not seen, and remote hooks can
 * change whatever they have access to.
 */
export async function runServerPlan(plan: ServerPlan, environment: RunEnvironment): Promise<RunResult> {
  const { workspaceRoot, progress } = environment;
  progress('Checking files...');
  const current = await environment.readServer(plan.serverId);
  if (current === null) {
    return { state: 'void', reasons: ['the server is no longer in the settings'] };
  }
  const reasons = settingChanges(plan.settings, settingsDigests(current.server, current.config))
    .map(name => `the setting "${name}" changed`);
  if (digestOf(plan.destination) !== digestOf(current.destination)) {
    reasons.push('the connection details of the server changed');
  }
  reasons.push(...await localChanges(plan));
  if (reasons.length > 0) {
    return { state: 'void', reasons };
  }

  const connection = environment.connectionFor(current.server);
  await connection.connect(current.target, { password: current.target.password, passphrase: current.target.passphrase });
  try {
    progress('Checking the server...');
    const remotePaths = [...plan.uploads, ...plan.deletions].map(item => item.remotePath);
    const changedTargets = targetChanges(plan, await connection.inspectTargets(remotePaths));
    if (changedTargets.length > 0) {
      return { state: 'void', reasons: changedTargets };
    }
    await environment.checkClaim();

    const shared = keepOpen(connection);
    await backUp(plan, current, shared, environment);

    progress('Uploading...');
    const sha256ByPath = new Map(plan.uploads.map(upload => [upload.localPath, upload.sha256]));
    const summary = await environment.approve(current.target, () => new UploadOrchestratorV2(shared).upload(
      plan.uploads.map(({ localPath, remotePath }) => ({ localPath, remotePath })),
      current.target,
      current.server,
      plan.deletions.map(deletion => deletion.remotePath),
      environment.token,
      {
        workspaceRoot,
        dryRun: false,
        isTrusted: environment.isTrusted,
        shell: environment.shell,
        output: environment.output,
        secrets: environment.hookSecrets,
        localPreDeployHooksDone: true,
      },
      { approved: { sha256Of: localPath => sha256ByPath.get(localPath)!, beforeChange: () => environment.checkClaim() } }
    ));
    return { state: 'ran', summary };
  } finally {
    await connection.disconnect();
  }
}

async function localChanges(plan: ServerPlan): Promise<string[]> {
  const changes: string[] = [];
  for (const upload of plan.uploads) {
    const now = await fingerprintFile(upload.localPath).catch(() => null);
    if (now === null) {
      changes.push(`${upload.localPath} can no longer be read`);
    } else if (now.sha256 !== upload.sha256) {
      changes.push(`${upload.localPath} changed`);
    }
  }
  return changes;
}

async function backUp(
  plan: ServerPlan, { config, target }: CurrentServer, connection: TransferService, environment: RunEnvironment
): Promise<void> {
  const overwrites = config.backupBeforeOverwrite ? plan.uploads.filter(upload => upload.remote.kind === 'file') : [];
  const deletions = config.syncBackupBeforeDelete !== false ? plan.deletions : [];
  const items = [
    ...overwrites.map(({ localPath, remotePath }) => ({ localPath, remotePath })),
    ...deletions.map(({ remotePath }) => ({ localPath: '', remotePath })),
  ];
  if (items.length === 0) {
    return;
  }
  environment.progress('Backing up remote files...');
  const backupService = new BackupService(connection);
  await backupService.cleanup(environment.workspaceRoot, config.backupRetentionDays ?? 7, config.backupMaxSizeMB ?? 100);
  await backupService.backup(items, target, plan.serverName, environment.workspaceRoot);
}

/** The same connection for code that opens and closes its own. */
function keepOpen(connection: TransferService): TransferService {
  return new Proxy(connection, {
    get(target, property) {
      if (property === 'connect' || property === 'disconnect') {
        return async (): Promise<void> => undefined;
      }
      const member: unknown = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}
