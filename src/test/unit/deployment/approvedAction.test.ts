import { InMemoryServer } from '../../helpers/inMemoryServer';
import { ApprovalRequiredError, ApprovedAction, protectionGuard } from '../../../deployment/approvedAction';
import { guardMutations } from '../../../deployment/mutationGuard';

describe('approved actions', () => {
  let server: InMemoryServer;
  let on: boolean;
  const setting = { status: async () => ({ on, damaged: false }) };
  const connect = async (host = 'h') => {
    const connection = guardMutations(server.connection(), protectionGuard(setting));
    await connection.connect({ type: 'sftp', host, port: 22, username: 'u', authMethod: 'password' }, {});
    return connection;
  };

  beforeEach(() => {
    server = new InMemoryServer();
    ['/a', '/b', '/c'].forEach(name => server.add(name));
    on = true;
  });

  it('with protection on, nothing happens without an approval; with it off, everything does', async () => {
    const connection = await connect();
    await expect(connection.deleteFile('/a')).rejects.toThrow(ApprovalRequiredError);
    expect(server.changes).toEqual([]);
    on = false;
    await connection.deleteFile('/a');
    expect(server.changes).toEqual(['delete /a']);
  });

  it('allows exactly what was approved', async () => {
    const connection = await connect();
    await ApprovedAction.run({ deletions: ['/a'], renames: [['/b', '/d']], folders: ['/n'], permissions: ['/c'] }, async () => {
      await connection.deleteFile('/a');
      await connection.rename('/b', '/d');
      await connection.mkdir('/n');
      await connection.chmod('/c', 0o600);
      await expect(connection.deleteFile('/c')).rejects.toThrow(ApprovalRequiredError);
      await expect(connection.rename('/d', '/b')).rejects.toThrow(ApprovalRequiredError);
      await expect(connection.chmod('/d', 0o600)).rejects.toThrow(ApprovalRequiredError);
      await expect(connection.execCommand('reboot')).rejects.toThrow(ApprovalRequiredError);
    });
    expect(server.changes).toHaveLength(4);
  });

  it('is not inherited by another action on the same connection at the same time', async () => {
    const connection = await connect();
    let finish: () => void = () => undefined;
    const approved = ApprovedAction.run({ deletions: ['/a', '/b'] }, async () => {
      await connection.deleteFile('/a');
      await new Promise<void>(resolve => { finish = resolve; });
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    await expect(connection.deleteFile('/b')).rejects.toThrow(ApprovalRequiredError);
    finish();
    await approved;
  });

  it('ends with the action, also for work it left running', async () => {
    const connection = await connect();
    let later: Promise<void> = Promise.resolve();
    await ApprovedAction.run({ deletions: ['/a'] }, async () => {
      later = new Promise(resolve => setTimeout(resolve, 10)).then(() => connection.deleteFile('/a'));
    });
    await expect(later).rejects.toThrow(ApprovalRequiredError);
  });

  it('belongs to one destination', async () => {
    const other = await connect('elsewhere');
    await ApprovedAction.run({ destination: 'sftp u@h:22', deletions: ['/a'] }, async () => {
      await expect(other.deleteFile('/a')).rejects.toThrow(ApprovalRequiredError);
      await (await connect()).deleteFile('/a');
    });
  });

  it('allows an approved command with its secrets filled in, and no other', async () => {
    const connection = await connect();
    await ApprovedAction.run({ commands: ['curl ${secret:TOKEN}'] }, async () => {
      ApprovedAction.running!.commandResolved('curl ${secret:TOKEN}', 'curl abc');
      ApprovedAction.running!.commandResolved('rm ${secret:TOKEN}', 'rm abc');
      await connection.execCommand('curl abc');
      await expect(connection.execCommand('rm abc')).rejects.toThrow(ApprovalRequiredError);
    });
  });
});
