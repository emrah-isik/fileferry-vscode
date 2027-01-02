import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { InMemoryServer } from '../../helpers/inMemoryServer';
import {
  makeDeploymentPlan, planServer, PlanError, settingChanges, settingsDigests, ServerPlanRequest, targetChanges,
} from '../../../deployment/deploymentPlan';
import { canonicalJson, digestOf } from '../../../deployment/canonical';
import { resolveDestination } from '../../../deployment/destination';
import { ProjectConfig, ProjectServer } from '../../../models/ProjectConfig';
import { RemoteTarget } from '../../../transferService';

const serverEntry: ProjectServer = {
  id: 'production', type: 'sftp', credentialId: 'cred', credentialName: 'c', rootPath: '/www',
  mappings: [{ localPath: '/', remotePath: '' }], excludedPaths: [],
};
const config = { defaultServerId: 'production', servers: {} } as ProjectConfig;
const destination = { protocol: 'sftp' as const, host: 'h', port: 22, username: 'u', jumpHosts: [] };

describe('deployment plan', () => {
  let workspace: string;
  let server: InMemoryServer;

  const local = (name: string, contents = 'local', modifyTimeMs?: number): { localPath: string; remotePath: string } => {
    const localPath = path.join(workspace, name);
    fs.writeFileSync(localPath, contents);
    if (modifyTimeMs !== undefined) {
      fs.utimesSync(localPath, modifyTimeMs / 1000, modifyTimeMs / 1000);
    }
    return { localPath, remotePath: `/www/${name}` };
  };
  const request = (overrides: Partial<ServerPlanRequest>): ServerPlanRequest => ({
    serverId: 'production', serverName: 'Production', server: serverEntry, config, destination,
    workspaceRoot: workspace, uploads: [], deletions: [], hooks: [], ...overrides,
  });
  const plan = (overrides: Partial<ServerPlanRequest>) => planServer(request(overrides), server.connection());
  // A server that reports these targets, whatever it holds.
  const reporting = (targets: Record<string, RemoteTarget>, realRoot = '/www') => Object.assign(server.connection(), {
    inspectTargets: async () => new Map(Object.entries(targets)), resolveRemotePath: async () => realRoot,
  });

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-plan-'));
    server = new InMemoryServer();
    server.add('/www', '', 1, 'd');
  });
  afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

  it('records the exact contents and what stands on the server', async () => {
    server.add('/www/old.php', 'remote', 5000);
    const result = await plan({ uploads: [local('new.php', 'hello')], deletions: ['/www/old.php'] });
    expect(result.uploads[0]).toMatchObject({
      sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', size: 5,
      remote: { kind: 'missing' }, newerOnServer: false, outsideRoot: false, outsideWorkspace: false, excluded: false,
    });
    expect(result.deletions).toEqual([{ remotePath: '/www/old.php', remote: { kind: 'file', size: 6, modifyTimeMs: 5000, isLink: false } }]);
    expect(server.changes).toEqual([]);
  });

  it('marks a file that is newer on the server, with its clock offset taken into account', async () => {
    const item = local('a.php', 'x', 100_000);
    server.add('/www/a.php', 'y', 160_000);
    expect((await plan({ uploads: [item] })).uploads[0].newerOnServer).toBe(true);
    const offset = { ...serverEntry, timeOffsetMs: 90_000 };
    expect((await plan({ uploads: [item], server: offset })).uploads[0].newerOnServer).toBe(false);
  });

  it('marks excluded files and files behind a link outside the root path', async () => {
    const inside = local('inside.php');
    const outside = local('outside.php');
    const linked = (realPath: string): RemoteTarget => ({ kind: 'file', size: 1, modifyTimeMs: 1, isLink: true, realPath });
    const result = await planServer(request({ uploads: [inside, outside], excludedLocalPaths: [outside.localPath] }), reporting({
      '/www/inside.php': linked('/srv/releases/1/shared/inside.php'), '/www/outside.php': linked('/srv/other/outside.php'),
    }, '/srv/releases/1'));
    expect(result.uploads.map(upload => [upload.outsideRoot, upload.excluded])).toEqual([[false, false], [true, true]]);
  });

  (process.platform === 'win32' ? it.skip : it)('marks a local link that leads out of the workspace', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-elsewhere-'));
    fs.writeFileSync(path.join(elsewhere, 'secret'), 's');
    fs.symlinkSync(path.join(elsewhere, 'secret'), path.join(workspace, 'link.php'));
    const result = await plan({ uploads: [{ localPath: path.join(workspace, 'link.php'), remotePath: '/www/link.php' }] });
    expect(result.uploads[0].outsideWorkspace).toBe(true);
    fs.rmSync(elsewhere, { recursive: true });
  });

  it('is refused, naming every reason, when something cannot be uploaded to', async () => {
    const attempt = planServer(request({ uploads: [local('a'), local('b'), local('c'), local('d')] }), reporting({
      '/www/a': { kind: 'unusable', reason: 'is a broken link on the server' }, '/www/b': { kind: 'folder' },
      '/www/c': { kind: 'file', size: 1, modifyTimeMs: 1, isLink: true, realPath: '/www/d' }, '/www/d': { kind: 'missing' },
    }));
    await expect(attempt).rejects.toThrow(PlanError);
    await expect(attempt).rejects.toThrow(
      'Nothing was deployed to "Production": /www/a is a broken link on the server. /www/b is a folder on the server. '
      + '/www/c and /www/d are the same file on the server.'
    );
  });

  it('is not made when the server cannot be inspected', async () => {
    const broken = Object.assign(server.connection(), { inspectTargets: async () => { throw new Error('Permission denied'); } });
    await expect(planServer(request({ uploads: [local('a.php')] }), broken)).rejects.toThrow('Permission denied');
  });

  it('has the same fingerprint for the same deployment, whenever it is made', async () => {
    const item = local('a.php');
    const make = async (now: number, overrides: Partial<ServerPlanRequest> = {}) =>
      (await makeDeploymentPlan(workspace, [await plan({ uploads: [item], ...overrides })], now)).fingerprint;
    const first = await make(1);
    await expect(make(2)).resolves.toBe(first);
    await expect(make(3, { deletions: ['/www/x'] })).resolves.not.toBe(first);
    await expect(make(3, { hooks: [{ command: 'up', location: 'remote' }] })).resolves.not.toBe(first);
    await expect(make(3, { destination: { ...destination, host: 'other' } })).resolves.not.toBe(first);
    fs.writeFileSync(item.localPath, 'changed');
    await expect(make(3)).resolves.not.toBe(first);
  });

  it('names what changed on the server since', async () => {
    server.add('/www/a.php', 'one', 1000);
    server.add('/www/gone.php', 'one', 1000);
    const made = await plan({ uploads: [local('a.php'), local('b.php')], deletions: ['/www/gone.php'] });
    const look = () => server.connection().inspectTargets(['/www/a.php', '/www/b.php', '/www/gone.php']);
    expect(targetChanges(made, await look())).toEqual([]);
    server.add('/www/a.php', 'two', 1000);
    expect(targetChanges(made, await look())).toEqual([]); // same size and date: cannot be told
    server.add('/www/a.php', 'three', 2000);
    server.add('/www/b.php');
    server.nodes.delete('/www/gone.php');
    expect(targetChanges(made, await look())).toEqual([
      '/www/a.php changed on the server', '/www/b.php changed on the server', '/www/gone.php changed on the server',
    ]);
  });

  it('names the settings that changed', () => {
    const before = settingsDigests(serverEntry, config);
    expect(settingChanges(before, settingsDigests({ ...serverEntry }, { ...config }))).toEqual([]);
    expect(settingChanges(before, settingsDigests(
      { ...serverEntry, rootPath: '/other', hooks: { preDeploy: [] } }, { ...config, backupBeforeOverwrite: true }
    ))).toEqual(['root path', 'hooks', 'backups']);
  });
});

describe('canonicalJson', () => {
  it('does not depend on the order of keys, but on that of lists', () => {
    expect(canonicalJson({ b: [{ d: 1, c: 2 }], a: undefined, e: null })).toBe('{"b":[{"c":2,"d":1}],"e":null}');
    expect(digestOf({ a: 1, b: 2 })).toBe(digestOf({ b: 2, a: 1 }));
    expect(digestOf([1, 2])).not.toBe(digestOf([2, 1]));
  });
});

describe('resolveDestination', () => {
  const target = { type: 'sftp' as const, host: 'web', port: 22, username: 'me', authMethod: 'agent' as const };
  const sshConfig = (text: string) => ({ readFile: () => text, homeDir: '/home/me', localUser: 'me' });

  it('follows an alias of ~/.ssh/config, its jump hosts included', () => {
    expect(resolveDestination({ ...target, useSshConfig: true }, [], sshConfig(
      'Host web\n HostName 203.0.113.10\n Port 2200\n User deploy\n ProxyJump admin@bastion:2222\n'
    ))).toEqual({ protocol: 'sftp', host: '203.0.113.10', port: 2200, username: 'deploy', jumpHosts: ['admin@bastion:2222'] });
  });

  it('names stored jump hosts by where they go, and fails when one is gone', () => {
    const hop = { id: 'hop', host: 'gate', port: 22, username: 'jump', useSshConfig: true };
    expect(resolveDestination({ ...target, jumpHosts: ['hop'] }, [hop], sshConfig('Host gate\n HostName 198.51.100.1\n')).jumpHosts)
      .toEqual(['jump@198.51.100.1:22']);
    expect(() => resolveDestination({ ...target, jumpHosts: ['hop'] }, [])).toThrow('no longer exists');
  });

  it('takes FTP as it is', () => {
    expect(resolveDestination({ ...target, type: 'ftp', port: 21, useSshConfig: true }, [])).toEqual(
      { protocol: 'ftp', host: 'web', port: 21, username: 'me', jumpHosts: [] }
    );
  });
});
