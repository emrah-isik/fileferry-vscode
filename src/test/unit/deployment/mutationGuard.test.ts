import { InMemoryServer } from '../../helpers/inMemoryServer';
import { guardMutations, Mutation, MutationGuard, mutationGuardRegistry } from '../../../deployment/mutationGuard';
import { createTransferService } from '../../../transferServiceFactory';
import { canExec } from '../../../transferService';

jest.mock('fs', () => ({ ...jest.requireActual('fs'), readFileSync: jest.fn(() => 'local') }));

const refuse: MutationGuard = () => { throw new Error('refused'); };

describe('mutation guard (feature 45, M2)', () => {
  let server: InMemoryServer;

  beforeEach(() => {
    server = new InMemoryServer();
    server.add('/www/a.php');
  });
  afterEach(() => mutationGuardRegistry.clear());

  type Connection = ReturnType<InMemoryServer['connection']>;
  const MUTATIONS: Array<[string, (connection: Connection) => Promise<unknown>, Mutation]> = [
    ['uploadFile', connection => connection.uploadFile('/local/b.php', '/www/b.php'), { operation: 'upload', remotePaths: ['/www/b.php'] }],
    ['deleteFile', connection => connection.deleteFile('/www/a.php'), { operation: 'delete', remotePaths: ['/www/a.php'] }],
    ['deleteDirectory', connection => connection.deleteDirectory('/www'), { operation: 'delete', remotePaths: ['/www'] }],
    ['rename', connection => connection.rename('/www/a.php', '/www/c.php'), { operation: 'rename', remotePaths: ['/www/a.php', '/www/c.php'] }],
    ['chmod', connection => connection.chmod('/www/a.php', 0o600), { operation: 'chmod', remotePaths: ['/www/a.php'] }],
    ['mkdir', connection => connection.mkdir('/www/new'), { operation: 'mkdir', remotePaths: ['/www/new'] }],
    ['execCommand', connection => connection.execCommand('reload'), { operation: 'exec', remotePaths: [], command: 'reload' }],
  ];

  describe.each(MUTATIONS)('%s', (_method, call, mutation) => {
    it('asks the guard, which sees what is about to happen, and then runs', async () => {
      const seen: Mutation[] = [];
      await call(guardMutations(server.connection(), candidate => { seen.push(candidate); }));
      expect(seen).toEqual([mutation]);
      expect(server.changes).toHaveLength(1);
    });

    it('rejects and changes nothing when the guard refuses', async () => {
      await expect(call(guardMutations(server.connection(), refuse))).rejects.toThrow('refused');
      expect(server.changes).toEqual([]);
    });
  });

  it('never asks about reading, connecting or disconnecting', async () => {
    const connection = guardMutations(server.connection(), refuse);
    await connection.connect({} as never, {});
    expect(connection.connected).toBe(true);
    await connection.get('/www/a.php');
    await connection.listDirectory('/www');
    await connection.listDirectoryDetailed('/www');
    await connection.resolveRemotePath('.');
    await connection.statType('/www');
    await connection.stat('/www/a.php');
    await connection.inspectTargets(['/www/a.php']);
    await connection.exists('/www/a.php');
    await connection.disconnect();
    expect(connection.connected).toBe(false);
  });

  it('asks about a method it does not know, so that a new one is not forgotten', () => {
    const connection = guardMutations(Object.assign(server.connection(), { truncateFile: () => 'done' }), refuse);
    expect(() => connection.truncateFile()).toThrow('refused');
  });

  it('keeps what the connection can do: remote commands only where it has them', () => {
    expect(canExec(guardMutations(server.connection(), refuse))).toBe(true);
    const { execCommand: _execCommand, ...withoutExec } = server.connection();
    expect(canExec(guardMutations(withoutExec as Connection, refuse))).toBe(false);
  });

  describe('createTransferService', () => {
    const attempts = async (type: 'sftp' | 'ftp'): Promise<string> =>
      createTransferService(type).deleteFile('/x').then(() => 'done', (error: Error) => error.message);

    it.each(['sftp', 'ftp'] as const)('guards every %s connection, also one made before the guard was set', async type => {
      const earlier = createTransferService(type);
      mutationGuardRegistry.set(refuse);
      await expect(attempts(type)).resolves.toBe('refused');
      await expect(earlier.deleteFile('/x')).rejects.toThrow('refused');
    });

    it('lets everything through while no guard is set', async () => {
      await expect(attempts('sftp')).resolves.toMatch(/Not connected/);
    });
  });
});
