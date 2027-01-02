import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { InMemoryServer } from '../../helpers/inMemoryServer';
import { planServer, ServerPlan } from '../../../deployment/deploymentPlan';
import { CurrentServer, RunEnvironment, runServerPlan } from '../../../deployment/deploymentRun';
import { ProjectConfig, ProjectServer } from '../../../models/ProjectConfig';

describe('runServerPlan', () => {
  let workspace: string;
  let server: InMemoryServer;
  let current: CurrentServer | null;
  let environment: RunEnvironment;

  const entry = (overrides: Partial<ProjectServer> = {}): ProjectServer => ({
    id: 'production', type: 'sftp', credentialId: 'cred', credentialName: 'c', rootPath: '/www',
    mappings: [{ localPath: '/', remotePath: '' }], excludedPaths: [], ...overrides,
  });
  const config = (overrides: Partial<ProjectConfig> = {}): ProjectConfig => ({ defaultServerId: 'production', servers: {}, ...overrides });
  const destination = { protocol: 'sftp' as const, host: 'h', port: 22, username: 'u', jumpHosts: [] };
  const local = (name: string, contents = 'local') => {
    const localPath = path.join(workspace, name);
    fs.writeFileSync(localPath, contents);
    return { localPath, remotePath: `/www/${name}` };
  };
  const plan = (names: string[], deletions: string[] = []): Promise<ServerPlan> => planServer({
    serverId: 'production', serverName: 'Production', server: current!.server, config: current!.config, destination,
    workspaceRoot: workspace, uploads: names.map(name => local(name)), deletions, hooks: [],
  }, server.connection());
  const run = (made: ServerPlan) => runServerPlan(made, environment);

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-run-'));
    server = new InMemoryServer();
    server.add('/www', '', 1, 'd');
    current = {
      server: entry(), config: config(), destination,
      target: { type: 'sftp', host: 'h', port: 22, username: 'u', authMethod: 'password', password: 'p' },
    };
    environment = {
      workspaceRoot: workspace, readServer: async () => current, connectionFor: () => server.connection(),
      isTrusted: true, shell: undefined, hookSecrets: { has: () => false, get: async () => undefined } as never,
      output: { appendLine: jest.fn(), append: jest.fn(), show: jest.fn() } as never, progress: () => undefined, checkClaim: async () => undefined,
      approve: (_target, work) => work(),
    };
  });
  afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

  it('uploads and deletes what was planned, over one connection', async () => {
    server.add('/www/old.php');
    const made = await plan(['a.php', 'b.php'], ['/www/old.php']);
    const result = await run(made);
    expect(result).toMatchObject({ state: 'ran', summary: { failed: [], deleted: ['/www/old.php'] } });
    expect(server.changes).toEqual(['upload /www/a.php', 'upload /www/b.php', 'delete /www/old.php']);
    expect(server.connects).toBe(1);
  });

  const DIFFERENCES: Array<[string, () => void, RegExp]> = [
    ['a local file changed', () => { local('a.php', 'changed'); }, /a\.php changed$/],
    ['a local file is gone', () => { fs.unlinkSync(path.join(workspace, 'a.php')); }, /a\.php can no longer be read$/],
    ['the server was removed', () => { current = null; }, /no longer in the settings/],
    ['a mapping changed', () => { current = { ...current!, server: entry({ mappings: [] }) }; }, /"mappings" changed/],
    ['a hook was added', () => { current = { ...current!, server: entry({ hooks: { postDeploy: [{ command: 'x', location: 'remote' }] } }) }; }, /"hooks" changed/],
    ['dry run was turned on', () => { current = { ...current!, config: config({ dryRun: true }) }; }, /"dry run" changed/],
    ['the host changed', () => { current = { ...current!, destination: { ...destination, host: 'other' } }; }, /connection details/],
    ['a target appeared', () => { server.add('/www/a.php'); }, /\/www\/a\.php changed on the server/],
  ];
  it.each(DIFFERENCES)('changes nothing when %s', async (_case, differ, reason) => {
    const made = await plan(['a.php', 'b.php']);
    differ();
    const result = await run(made);
    expect(result).toEqual({ state: 'void', reasons: [expect.stringMatching(reason)] });
    expect(server.changes).toEqual([]);
  });

  it('stops at a file that changes during the transfer: nothing later runs, deletions and hooks included', async () => {
    server.add('/www/old.php');
    current!.server = entry({ hooks: { postDeploy: [{ command: 'reload', location: 'remote' }] } });
    const made = await plan(['a.php', 'b.php', 'c.php'], ['/www/old.php']);
    server.beforeReading = localPath => { if (localPath.endsWith('b.php')) { fs.writeFileSync(localPath, 'changed'); } };
    const result = await run(made);
    expect(server.changes).toEqual(['upload /www/a.php']);
    expect(result).toMatchObject({ state: 'ran', summary: { stopped: expect.stringContaining('b.php changed after it was approved') } });
    expect((result as { summary: { cancelled: unknown[] } }).summary.cancelled).toHaveLength(2);
  });

  it('stops before the next change when the claim is lost', async () => {
    const made = await plan(['a.php', 'b.php']);
    let checks = 0;
    environment.checkClaim = async () => { if (++checks > 2) { throw new Error('another window took over'); } };
    await expect(run(made)).resolves.toMatchObject({ state: 'ran', summary: { stopped: 'another window took over' } });
    expect(server.changes).toEqual(['upload /www/a.php']);
  });

  it('backs up overwritten and deleted files first, over the same connection', async () => {
    current!.config = config({ backupBeforeOverwrite: true });
    server.add('/www/a.php', 'live');
    server.add('/www/old.php', 'live too');
    await run(await plan(['a.php', 'new.php'], ['/www/old.php']));
    const backups = path.join(workspace, '.vscode', 'fileferry-backups');
    const [folder] = fs.readdirSync(backups);
    expect(fs.readdirSync(path.join(backups, folder, 'www')).sort()).toEqual(['a.php', 'old.php']);
    expect(fs.readFileSync(path.join(backups, folder, 'www', 'a.php'), 'utf-8')).toBe('live');
    expect(server.connects).toBe(1);
  });

  it('runs the later hooks, but not the local ones from before the plan', async () => {
    current!.server = entry({ hooks: {
      preDeploy: [{ command: 'exit 1', location: 'local' }, { command: 'down', location: 'remote' }],
      postDeploy: [{ command: 'up', location: 'remote' }],
    } });
    await run(await plan(['a.php']));
    expect(server.changes).toEqual(['exec down', 'upload /www/a.php', 'exec up']);
  });

  it('closes the connection when the check fails', async () => {
    const made = await plan(['a.php']);
    const connection = Object.assign(server.connection(), { inspectTargets: async () => { throw new Error('lost'); } });
    environment.connectionFor = () => connection;
    await expect(run(made)).rejects.toThrow('lost');
    expect(connection.connected).toBe(false);
  });
});
