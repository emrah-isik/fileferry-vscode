// Over the wire: a session the server ends must not count as connected, or
// the Remote Files panel keeps using it and never reconnects.
import * as net from 'net';
import { Connection, Server, utils } from 'ssh2';
import { SftpService } from '../../sftpService';
import type { JumpHostPool } from '../../ssh/JumpHostPool';
import { connectProviderRegistry } from '../../ssh/connectProviders';

describe('SFTP session ended by the server', () => {
  let server: Server;
  let serverSideConnections: Connection[];
  let service: SftpService;

  const connect = (jumpHosts?: string[]) => service.connect(
    { type: 'sftp', host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, username: 'deploy', authMethod: 'password', jumpHosts },
    { password: 'secret' }
  );

  async function endSessionFromServer(): Promise<void> {
    serverSideConnections[0].end();
    const deadline = Date.now() + 2000;
    while (service.connected) {
      if (Date.now() > deadline) {
        throw new Error('the service still counts as connected');
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  beforeEach(async () => {
    serverSideConnections = [];
    server = new Server({ hostKeys: [utils.generateKeyPairSync('ecdsa', { bits: 256 }).private] }, client => {
      serverSideConnections.push(client);
      client.on('error', () => undefined);
      client.on('authentication', context => context.accept());
      client.on('session', acceptSession => acceptSession().on('sftp', acceptSftp => {
        const sftp = acceptSftp();
        sftp.on('REALPATH', requestId => sftp.name(requestId, [{ filename: '/www', longname: '/www', attrs: {} as never }]));
      }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    connectProviderRegistry.clear();
    service = new SftpService();
    await connect();
  });

  afterEach(async () => {
    connectProviderRegistry.clear();
    await service.disconnect();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('is no longer connected', async () => {
    expect(service.connected).toBe(true);

    await endSessionFromServer();

    expect(service.connected).toBe(false);
  });

  it('gives back the jump hosts it went through', async () => {
    await service.disconnect();
    const release = jest.fn();
    const pool = {
      acquire: async () => ({
        key: 'jump@bastion:22',
        forwardOut: async (_sourceHost: string, _sourcePort: number, host: string, port: number) => net.connect(port, host),
        release,
      }),
    };
    connectProviderRegistry.set({
      jumpHosts: {
        pool: pool as unknown as JumpHostPool,
        resolveCredential: async (id: string) => ({ id, name: 'bastion', host: 'bastion', port: 22, username: 'jump', authMethod: 'password', password: 'secret' }),
      },
    });
    serverSideConnections = [];
    await connect(['bastion-id']);
    expect(service.routeKeys).toEqual(['jump@bastion:22']);

    await endSessionFromServer();

    expect(release).toHaveBeenCalledTimes(1);
    expect(service.routeKeys).toEqual([]);
  });

  it('can be connected and used again', async () => {
    await endSessionFromServer();

    await connect();

    expect(service.connected).toBe(true);
    await expect(service.resolveRemotePath('.')).resolves.toBe('/www');
  });
});
