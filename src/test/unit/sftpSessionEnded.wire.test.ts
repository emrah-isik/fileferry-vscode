// Over the wire: an operation that is running when FileFerry itself ends the
// session must settle. ssh2-sftp-client ignores the close once end() was
// called, which left an upload (register C-14) or the second listing after a
// server switch (AR-7) pending for good.
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Connection, Server, utils } from 'ssh2';
import { SftpService } from '../../sftpService';
import { connectProviderRegistry } from '../../ssh/connectProviders';

describe('SFTP session ended by FileFerry while an operation runs', () => {
  let server: Server;
  let service: SftpService;
  let waitForRequest: Promise<void>;
  let localFile: string;
  const connections: Connection[] = [];

  beforeEach(async () => {
    let requestArrived: () => void;
    waitForRequest = new Promise<void>(resolve => { requestArrived = resolve; });
    server = new Server({ hostKeys: [utils.generateKeyPairSync('ecdsa', { bits: 256 }).private] }, client => {
      connections.push(client);
      client.on('error', () => undefined);
      client.on('authentication', context => context.accept());
      client.on('session', acceptSession => acceptSession().on('sftp', acceptSftp => {
        const sftp = acceptSftp();
        const handle = Buffer.from('h');
        sftp.on('STAT', requestId => sftp.status(requestId, 2));
        sftp.on('OPEN', requestId => sftp.handle(requestId, handle));
        sftp.on('OPENDIR', requestId => sftp.handle(requestId, handle));
        sftp.on('FSETSTAT', requestId => sftp.status(requestId, 0));
        // Never answered: the operation is still running when the session ends.
        sftp.on('WRITE', () => requestArrived());
        sftp.on('READDIR', () => requestArrived());
      }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    connectProviderRegistry.clear();
    localFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-test-')), 'upload.txt');
    fs.writeFileSync(localFile, 'content');
    service = new SftpService();
    await service.connect(
      { type: 'sftp', host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, username: 'deploy', authMethod: 'password' },
      { password: 'secret' }
    );
  });

  afterEach(async () => {
    await service.disconnect();
    connections.splice(0).forEach(connection => connection.end());
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(path.dirname(localFile), { recursive: true, force: true });
  });

  const outcome = (operation: Promise<unknown>) => Promise.race([
    operation.then(() => 'resolved', (error: Error) => error.message),
    new Promise(resolve => setTimeout(() => resolve('still pending'), 1500)),
  ]);

  it.each([
    ['an upload', () => service.uploadFile(localFile, '/www/upload.txt')],
    ['a listing', () => service.listDirectoryDetailed('/www')],
  ])('rejects %s', async (_name, start) => {
    const operation = outcome(start());
    await waitForRequest;

    await service.disconnect();

    expect(await operation).toMatch(/connection was closed/i);
  });
});
