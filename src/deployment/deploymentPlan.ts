import * as fs from 'fs/promises';
import * as path from 'path';
import { HookCommand, ProjectConfig, ProjectServer } from '../models/ProjectConfig';
import { RemoteTarget, TransferService } from '../transferService';
import { ResolvedUploadItem } from '../path/PathResolver';
import { digestOf, FileFingerprint, fingerprintFile } from './canonical';
import { Destination } from './destination';

export interface PlannedUpload extends ResolvedUploadItem, FileFingerprint {
  remote: RemoteTarget;
  /** The server's copy has a later date than the local file. */
  newerOnServer: boolean;
  /** The file behind a link lies outside the server's root path. */
  outsideRoot: boolean;
  /** The local file is really somewhere outside the workspace. */
  outsideWorkspace: boolean;
  /** The user chose it although it matches an excluded path. */
  excluded: boolean;
}

export interface PlannedDeletion {
  remotePath: string;
  remote: RemoteTarget;
}

/** What one approval covers for one server. */
export interface ServerPlan {
  serverId: string;
  serverName: string;
  destination: Destination;
  rootPath: string;
  /** Digests of the settings a deploy depends on, by name. */
  settings: Record<string, string>;
  uploads: PlannedUpload[];
  deletions: PlannedDeletion[];
  /** Hooks that are still to run, as written in the settings. */
  hooks: HookCommand[];
}

export interface DeploymentPlan {
  /** Real path of the workspace folder. */
  workspace: string;
  createdAt: number;
  servers: ServerPlan[];
  /** The same for two plans that would do the same thing. */
  fingerprint: string;
}

export interface ServerPlanRequest {
  serverId: string;
  serverName: string;
  server: ProjectServer;
  config: ProjectConfig;
  destination: Destination;
  workspaceRoot: string;
  uploads: ResolvedUploadItem[];
  deletions: string[];
  hooks: HookCommand[];
  /** Local paths the user chose although they are excluded. */
  excludedLocalPaths?: string[];
}

/** A plan that cannot be made, with a text for the user. */
export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

/** The settings a deploy depends on. A change to one of them voids an approval. */
export function settingsDigests(server: ProjectServer, config: ProjectConfig): Record<string, string> {
  const settings = {
    'root path': server.rootPath,
    mappings: server.mappings,
    'excluded paths': server.excludedPaths,
    credential: server.credentialId,
    protocol: server.type,
    permissions: [server.filePermissions, server.directoryPermissions],
    hooks: server.hooks ?? null,
    'clock offset': server.timeOffsetMs ?? 0,
    'dry run': config.dryRun === true,
    backups: [
      config.backupBeforeOverwrite === true, config.syncBackupBeforeDelete !== false,
      config.backupRetentionDays ?? null, config.backupMaxSizeMB ?? null,
    ],
  };
  return Object.fromEntries(Object.entries(settings).map(([name, value]) => [name, digestOf(value)]));
}

/** Describes what would happen on one server. Reads only; `connection` must be open. */
export async function planServer(request: ServerPlanRequest, connection: TransferService): Promise<ServerPlan> {
  const { server, uploads, deletions } = request;
  const targets = await connection.inspectTargets([...uploads.map(item => item.remotePath), ...deletions]);
  const anyLink = [...targets.values()].some(target => target.kind === 'file' && target.realPath !== undefined);
  const realRoot = anyLink ? await connection.resolveRemotePath(server.rootPath) : server.rootPath;
  const realWorkspace = await fs.realpath(request.workspaceRoot);
  const excluded = new Set(request.excludedLocalPaths ?? []);

  const planned: PlannedUpload[] = [];
  const problems: string[] = [];
  for (const item of uploads) {
    const remote = targets.get(item.remotePath)!;
    if (remote.kind === 'unusable' || remote.kind === 'folder') {
      problems.push(`${item.remotePath} ${remote.kind === 'folder' ? 'is a folder on the server' : remote.reason}.`);
      continue;
    }
    const { mtimeMs } = await fs.stat(item.localPath);
    planned.push({
      localPath: item.localPath,
      remotePath: item.remotePath,
      ...await fingerprintFile(item.localPath),
      remote,
      newerOnServer: remote.kind === 'file' && remote.modifyTimeMs - (server.timeOffsetMs ?? 0) > mtimeMs,
      outsideRoot: remote.kind === 'file' && remote.realPath !== undefined && !isInside(path.posix, realRoot, remote.realPath),
      outsideWorkspace: !isInside(path, realWorkspace, await fs.realpath(item.localPath)),
      excluded: excluded.has(item.localPath),
    });
  }
  problems.push(...filesWithTwoSources(planned));
  if (problems.length > 0) {
    throw new PlanError(`Nothing was deployed to "${request.serverName}": ${problems.join(' ')}`);
  }

  return {
    serverId: request.serverId,
    serverName: request.serverName,
    destination: request.destination,
    rootPath: server.rootPath,
    settings: settingsDigests(server, request.config),
    uploads: planned,
    deletions: deletions.map(remotePath => ({ remotePath, remote: targets.get(remotePath)! })),
    hooks: request.hooks,
  };
}

export async function makeDeploymentPlan(
  workspaceRoot: string, servers: ServerPlan[], now: number = Date.now()
): Promise<DeploymentPlan> {
  const workspace = await fs.realpath(workspaceRoot);
  const fingerprint = digestOf({
    workspace,
    servers: servers.map(server => ({
      destination: server.destination,
      uploads: server.uploads.map(upload => [upload.remotePath, upload.sha256]),
      deletions: server.deletions.map(deletion => deletion.remotePath),
      hooks: server.hooks,
    })),
  });
  return { workspace, createdAt: now, servers, fingerprint };
}

/** What is different now from when the plan was made, in words; empty when nothing is. */
export function targetChanges(
  plan: ServerPlan, targets: Map<string, RemoteTarget>
): string[] {
  return [...plan.uploads, ...plan.deletions]
    .filter(item => digestOf(item.remote) !== digestOf(targets.get(item.remotePath)))
    .map(item => `${item.remotePath} changed on the server`);
}

export function settingChanges(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name]);
}

function isInside(flavour: typeof path.posix, root: string, candidate: string): boolean {
  const relative = flavour.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${flavour.sep}`) && !flavour.isAbsolute(relative);
}

// Two local files for one file on the server: which one wins would be chance.
function filesWithTwoSources(uploads: PlannedUpload[]): string[] {
  const seen = new Map<string, string>();
  const problems: string[] = [];
  for (const { remote, remotePath } of uploads) {
    const written = remote.kind === 'file' && remote.realPath !== undefined ? remote.realPath : remotePath;
    const other = seen.get(written);
    if (other !== undefined) {
      problems.push(`${other} and ${remotePath} are the same file on the server.`);
    }
    seen.set(written, remotePath);
  }
  return problems;
}
