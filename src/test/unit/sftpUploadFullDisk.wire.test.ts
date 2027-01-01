// Register NEW-1 over the wire: the real ssh2 and ssh2-sftp-client against a
// server that refuses to store more than a quota. Guards the behaviour the
// size check exists for: put() resolves although a WRITE failed.
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Server, utils } from 'ssh2';
import { SftpService } from '../../sftpService';
import { connectProviderRegistry } from '../../ssh/connectProviders';

const { STATUS_CODE } = utils.sftp;
const LIVE_PATH = '/www/config.php';

describe('SFTP upload onto a server without free space', () => {
  let remoteFiles: Map<string, Buffer>;
  let quota: number;
  let server: Server;
  let service: SftpService;
  let localPath: string;

  beforeEach(async () => {
    remoteFiles = new Map([[LIVE_PATH, Buffer.from('live content')]]);
    localPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-full-disk-')), 'config.php');
    server = new Server({ hostKeys: [utils.generateKeyPairSync('ecdsa', { bits: 256 }).private] }, client => {
      client.on('error', () => undefined);
      client.on('authentication', context => context.accept());
      client.on('session', acceptSession => acceptSession().on('sftp', acceptSftp => {
        const sftp = acceptSftp();
        const openPaths: string[] = [];
        const pathOf = (handle: Buffer) => openPaths[handle.readUInt32BE(0)];
        const stat = (requestId: number, remotePath: string) => {
          const contents = remoteFiles.get(remotePath);
          if (contents) {
            sftp.attrs(requestId, { mode: 0o100644, uid: 0, gid: 0, size: contents.length, atime: 0, mtime: 0 });
          } else {
            sftp.status(requestId, STATUS_CODE.NO_SUCH_FILE);
          }
        };
        sftp.on('STAT', stat);
        sftp.on('LSTAT', stat);
        sftp.on('OPEN', (requestId, remotePath) => {
          remoteFiles.set(remotePath, Buffer.alloc(0));
          const handle = Buffer.alloc(4);
          handle.writeUInt32BE(openPaths.push(remotePath) - 1);
          sftp.handle(requestId, handle);
        });
        sftp.on('FSETSTAT', requestId => sftp.status(requestId, STATUS_CODE.OK));
        sftp.on('WRITE', (requestId, handle, offset, data) => {
          if (offset + data.length > quota) {
            sftp.status(requestId, STATUS_CODE.FAILURE);
            return;
          }
          const contents = remoteFiles.get(pathOf(handle))!;
          remoteFiles.set(pathOf(handle), Buffer.concat([contents.subarray(0, offset), data]));
          sftp.status(requestId, STATUS_CODE.OK);
        });
        sftp.on('CLOSE', requestId => sftp.status(requestId, STATUS_CODE.OK));
        sftp.on('REMOVE', (requestId, remotePath) => {
          remoteFiles.delete(remotePath);
          sftp.status(requestId, STATUS_CODE.OK);
        });
        sftp.on('RENAME', (requestId, oldPath, newPath) => {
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

  it.each([['no space at all', 0, 500], ['space for the first part only', 65536, 200000]])(
    'reports a failure and keeps the live file with %s',
    async (_situation, availableBytes, localSize) => {
      quota = availableBytes;
      fs.writeFileSync(localPath, 'x'.repeat(localSize));

      await expect(service.uploadFile(localPath, LIVE_PATH)).rejects.toThrow(/incomplete/);

      expect([...remoteFiles.keys()]).toEqual([LIVE_PATH]);
      expect(remoteFiles.get(LIVE_PATH)!.toString()).toBe('live content');
    }
  );

  it.each([['an empty file', 0], ['a file of several write requests', 200000]])('uploads %s', async (_kind, localSize) => {
    quota = 1_000_000;
    fs.writeFileSync(localPath, 'x'.repeat(localSize));

    await service.uploadFile(localPath, LIVE_PATH);

    expect(remoteFiles.get(LIVE_PATH)!.length).toBe(localSize);
  });
});
