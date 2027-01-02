// Register B-03 over the wire: the real ssh2 and ssh2-sftp-client against a
// server with a symbolic link, as in a Capistrano or Deployer layout.
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Server, utils } from 'ssh2';
import { SftpService } from '../../sftpService';
import { connectProviderRegistry } from '../../ssh/connectProviders';

const { STATUS_CODE } = utils.sftp;
const LINK = '/www/site/.env';
const REAL = '/www/shared/.env';

describe('SFTP upload onto a symbolic link', () => {
  let remoteFiles: Map<string, { contents: Buffer; mode: number }>;
  let links: Map<string, string>;
  let server: Server;
  let service: SftpService;
  let localPath: string;

  beforeEach(async () => {
    remoteFiles = new Map([[REAL, { contents: Buffer.from('old'), mode: 0o640 }]]);
    links = new Map([[LINK, REAL]]);
    localPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-link-')), '.env');
    fs.writeFileSync(localPath, 'new content');
    server = new Server({ hostKeys: [utils.generateKeyPairSync('ecdsa', { bits: 256 }).private] }, client => {
      client.on('error', () => undefined);
      client.on('authentication', context => context.accept());
      client.on('session', acceptSession => acceptSession().on('sftp', acceptSftp => {
        const sftp = acceptSftp();
        const openPaths: string[] = [];
        const follow = (remotePath: string) => links.get(remotePath) ?? remotePath;
        const attributes = (requestId: number, mode: number, size: number) =>
          sftp.attrs(requestId, { mode, uid: 0, gid: 0, size, atime: 0, mtime: 0 });
        const stat = (requestId: number, remotePath: string) => {
          const file = remoteFiles.get(follow(remotePath));
          if (file) {
            attributes(requestId, 0o100000 | file.mode, file.contents.length);
          } else {
            sftp.status(requestId, STATUS_CODE.NO_SUCH_FILE);
          }
        };
        sftp.on('STAT', stat);
        sftp.on('LSTAT', (requestId, remotePath) => (links.has(remotePath)
          ? attributes(requestId, 0o120777, 3)
          : stat(requestId, remotePath)));
        sftp.on('REALPATH', (requestId, remotePath) =>
          sftp.name(requestId, [{ filename: follow(remotePath), longname: '', attrs: {} as never }]));
        sftp.on('OPEN', (requestId, remotePath, _flags, attrs) => {
          const mode = (attrs.mode ?? 0o666) & 0o777;
          remoteFiles.set(follow(remotePath), { contents: Buffer.alloc(0), mode });
          const handle = Buffer.alloc(4);
          handle.writeUInt32BE(openPaths.push(follow(remotePath)) - 1);
          sftp.handle(requestId, handle);
        });
        sftp.on('FSETSTAT', requestId => sftp.status(requestId, STATUS_CODE.OK));
        sftp.on('WRITE', (requestId, handle, _offset, data) => {
          const file = remoteFiles.get(openPaths[handle.readUInt32BE(0)])!;
          file.contents = Buffer.concat([file.contents, data]);
          sftp.status(requestId, STATUS_CODE.OK);
        });
        sftp.on('CLOSE', requestId => sftp.status(requestId, STATUS_CODE.OK));
        sftp.on('RENAME', (requestId, oldPath, newPath) => {
          links.delete(newPath); // rename(2) replaces a link, it does not follow it
          remoteFiles.set(newPath, remoteFiles.get(oldPath)!);
          remoteFiles.delete(oldPath);
          sftp.status(requestId, STATUS_CODE.OK);
        });
      }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    connectProviderRegistry.clear();
    service = new SftpService();
    await service.connect(
      { type: 'sftp', host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, username: 'deploy', authMethod: 'password' },
      { password: 'secret' }
    );
  });

  afterEach(async () => {
    await service.disconnect();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(path.dirname(localPath), { recursive: true, force: true });
  });

  it('keeps the link and replaces the real file, with its permissions', async () => {
    await service.uploadFile(localPath, LINK);

    expect(links.get(LINK)).toBe(REAL);
    expect([...remoteFiles.keys()]).toEqual([REAL]);
    expect(remoteFiles.get(REAL)!.contents.toString()).toBe('new content');
    expect(remoteFiles.get(REAL)!.mode).toBe(0o640);
  });

  it('leaves a broken link alone', async () => {
    remoteFiles.clear();
    await expect(service.uploadFile(localPath, LINK)).rejects.toThrow('is a broken link on the server');
    expect(links.get(LINK)).toBe(REAL);
    expect(remoteFiles.size).toBe(0);
  });
});
