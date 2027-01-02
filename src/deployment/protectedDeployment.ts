import { connectionLabel } from './mutationGuard';
import { ApprovedAction } from './approvedAction';
import { ApprovalDialog, askForApproval, ReviewView } from './deploymentApproval';
import { DeploymentPlan, makeDeploymentPlan, planServer, ServerPlan, settingChanges } from './deploymentPlan';
import { CurrentServer, RunEnvironment, RunResult, runServerPlan } from './deploymentRun';
import { CancellationSignal } from './hostInterfaces';
import { ProtectionSetting } from './protectionSetting';
import { HookCommand, ProjectServer } from '../models/ProjectConfig';
import { ResolvedUploadItem } from '../path/PathResolver';
import { canExec, TransferService } from '../transferService';

/** What a command wants to do on one server, found out once the connection is open. */
export interface GatheredChanges {
  uploads: ResolvedUploadItem[];
  deletions: string[];
  /** Local paths the user chose although they match an excluded path. */
  excludedLocalPaths?: string[];
}

export interface ServerRequest {
  serverId: string;
  serverName: string;
  /** Null: the user cancelled while it was being worked out. */
  gather(connection: TransferService, current: CurrentServer, token?: CancellationSignal): Promise<GatheredChanges | null>;
}

/** Keeps windows on the same workspace out of each other's way. */
export interface DeploymentClaims {
  /** Announces a deployment that waits for its approval. False: the same one waits in another window. */
  announce(fingerprint: string): Promise<boolean>;
  withdraw(): Promise<void>;
  /** Null: another window deploys right now. */
  claim(): Promise<Claim | null>;
  /** When a run in any window ended last; 0 when none is known. */
  lastFinishedAt(): Promise<number>;
}

export interface Claim {
  /** Throws when the claim is no longer held. */
  check(): Promise<void>;
  /** `ran`: a deployment was carried out, so older plans of other windows are out of date. */
  release(ran: boolean): Promise<void>;
}

/** For one window alone: nothing is shared, everything is granted. */
export const unsharedClaims: DeploymentClaims = {
  announce: async () => true,
  withdraw: async () => undefined,
  claim: async () => ({ check: async () => undefined, release: async () => undefined }),
  lastFinishedAt: async () => 0,
};

export interface ProtectedHost extends Omit<RunEnvironment, 'progress' | 'token' | 'checkClaim' | 'approve'> {
  dialog: ApprovalDialog;
  review?: ReviewView;
  claims: DeploymentClaims;
  setting: Pick<ProtectionSetting, 'record' | 'update'>;
  withProgress<Result>(
    title: string, work: (progress: (message: string) => void, token: CancellationSignal) => Promise<Result>
  ): Promise<Result>;
  now?: () => number;
}

export interface ServerOutcome {
  plan: ServerPlan;
  result: RunResult | { state: 'failed'; error: string };
}

export type DeploymentOutcome =
  | { state: 'nothing-to-do' }
  | { state: 'cancelled' }
  | { state: 'waiting-elsewhere' }
  | { state: 'busy-elsewhere' }
  | { state: 'finished'; servers: ServerOutcome[] };

/** The hooks that run during the deploy itself. Local pre-deploy hooks have run before the plan. */
export function hooksStillToRun(server: ProjectServer, connection: TransferService, isTrusted: boolean): HookCommand[] {
  if (!isTrusted) {
    return [];
  }
  return [
    ...(server.hooks?.preDeploy ?? []).filter(hook => hook.location === 'remote'),
    ...(server.hooks?.postDeploy ?? []),
  ].filter(hook => hook.location === 'local' || canExec(connection));
}

/**
 * A deployment with Agent Protection on: work out what would happen, ask in
 * the approval dialog, then do exactly that or nothing (feature 45, M2).
 */
export async function deployWithApproval(
  label: string, requests: ServerRequest[], host: ProtectedHost
): Promise<DeploymentOutcome> {
  const { claims, now = Date.now } = host;
  const makePlan = (): Promise<DeploymentPlan | null | 'cancelled'> => host.withProgress(
    `FileFerry: Preparing the deploy to "${label}"`,
    async (_progress, token) => {
      const plans: ServerPlan[] = [];
      const startedAt = now();
      for (const request of requests) {
        const plan = await planFor(request, host, token);
        if (plan === 'cancelled' || token.isCancellationRequested) {
          return 'cancelled';
        }
        if (plan.uploads.length + plan.deletions.length > 0) {
          plans.push(plan);
        }
      }
      return plans.length === 0 ? null : makeDeploymentPlan(host.workspaceRoot, plans, startedAt);
    }
  );
  const planAgain = async (): Promise<DeploymentPlan | null> => {
    const plan = await makePlan();
    return plan === 'cancelled' ? null : plan;
  };

  let plan = await makePlan();
  for (;;) {
    if (plan === 'cancelled') {
      return { state: 'cancelled' };
    }
    if (plan === null) {
      return { state: 'nothing-to-do' };
    }
    if (!(await claims.announce(plan.fingerprint))) {
      return { state: 'waiting-elsewhere' };
    }
    let approved: DeploymentPlan;
    try {
      const answer = await askForApproval({
        plan, planAgain, changedSettings: await changedSettings(plan, host), dialog: host.dialog, review: host.review, now,
      });
      if (!answer.approved) {
        return { state: 'cancelled' };
      }
      approved = answer.plan;
    } finally {
      await claims.withdraw();
    }

    const claim = await claims.claim();
    if (claim === null) {
      return { state: 'busy-elsewhere' };
    }
    let ran = false;
    try {
      if (await claims.lastFinishedAt() <= approved.createdAt) {
        ran = true;
        return { state: 'finished', servers: await runAll(label, approved, host, claim) };
      }
    } finally {
      await claim.release(ran);
    }
    // Another window deployed after this plan was made: look and ask again.
    plan = await makePlan();
  }
}

async function planFor(
  request: ServerRequest, host: ProtectedHost, token: CancellationSignal
): Promise<ServerPlan | 'cancelled'> {
  const current = await host.readServer(request.serverId);
  if (current === null) {
    throw new Error(`"${request.serverName}" is no longer in the settings.`);
  }
  const connection = host.connectionFor(current.server);
  await connection.connect(current.target, { password: current.target.password, passphrase: current.target.passphrase });
  try {
    const gathered = await request.gather(connection, current, token);
    if (gathered === null) {
      return 'cancelled';
    }
    return await planServer({
      serverId: request.serverId,
      serverName: request.serverName,
      server: current.server,
      config: current.config,
      destination: current.destination,
      workspaceRoot: host.workspaceRoot,
      uploads: gathered.uploads,
      deletions: gathered.deletions,
      excludedLocalPaths: gathered.excludedLocalPaths,
      hooks: hooksStillToRun(current.server, connection, host.isTrusted),
    }, connection);
  } finally {
    await connection.disconnect().catch(() => undefined);
  }
}

async function changedSettings(plan: DeploymentPlan, host: ProtectedHost): Promise<Record<string, string[]>> {
  const { lastDeploys = {} } = await host.setting.record().catch(() => ({ lastDeploys: {} as Record<string, Record<string, string>> }));
  return Object.fromEntries(plan.servers.map(server => {
    const last = lastDeploys[server.serverId];
    // Only what was recorded: without protection that is the hooks alone.
    return [server.serverId, last ? settingChanges(last, server.settings).filter(name => name in last) : []];
  }));
}

function runAll(label: string, plan: DeploymentPlan, host: ProtectedHost, claim: Claim): Promise<ServerOutcome[]> {
  return host.withProgress(`FileFerry: Deploying to "${label}"`, async (progress, token) => {
    const outcomes = await Promise.all(plan.servers.map(async (server): Promise<ServerOutcome> => {
      try {
        const result = await runServerPlan(server, {
          ...host, progress, token, checkClaim: () => claim.check(),
          approve: (target, run) => ApprovedAction.run({
            destination: connectionLabel(target),
            uploads: server.uploads.map(upload => upload.remotePath),
            permissions: server.uploads.map(upload => upload.remotePath),
            deletions: server.deletions.map(deletion => deletion.remotePath),
            commands: server.hooks.filter(hook => hook.location === 'remote').map(hook => hook.command),
          }, run),
        });
        return { plan: server, result };
      } catch (error: unknown) {
        return { plan: server, result: { state: 'failed', error: error instanceof Error ? error.message : String(error) } };
      }
    }));
    const deployed = outcomes.filter(outcome => outcome.result.state === 'ran').map(outcome => outcome.plan);
    if (deployed.length > 0) {
      await host.setting.update(record => {
        record.lastDeploys = { ...record.lastDeploys, ...Object.fromEntries(deployed.map(server => [server.serverId, server.settings])) };
      }).catch(() => undefined); // only for the "changed since" line of the next dialog
    }
    return outcomes;
  });
}
