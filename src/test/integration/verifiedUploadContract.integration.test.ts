import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createTransferService } from '../../transferServiceFactory';
import { canExec, TransferService } from '../../transferService';
import { ContentChangedError } from '../../verifiedSource';
import { describeIfFixtureUp, FTP_FIXTURE_START_HINT, SSH_FIXTURE_START_HINT } from './fixtureProbe';

/** Approved uploads on real servers (feature 45, M2): other bytes never replace the live file. */
const sha256 = (contents: string): string => crypto.createHash('sha256').update(contents).digest('hex');
const APPROVED = 'approved '.repeat(50_000);

describe.each([
  ['SFTP', 'sftp' as const, Number(process.env.FILEFERRY_IT_PORT ?? '2222'), '/tmp', SSH_FIXTURE_START_HINT],
  ['FTP', 'ftp' as const, Number(process.env.FILEFERRY_FTP_IT_PORT ?? '21'), '/var/www', FTP_FIXTURE_START_HINT],
])('%s', (label, type, port, parent, hint) => {
  describeIfFixtureUp(`${label} fixture`, '127.0.0.1', port, hint)('verified upload', () => {
    const base = `${parent}/.fileferry-verified-it-${process.pid}-${Date.now()}`;
    let service: TransferService;
    let localPath: string;
    const live = async (): Promise<string> => (await service.get(`${base}/a.txt`)).toString();
    const names = async (): Promise<string[]> => (await service.listDirectory(base)).map(entry => entry.name).filter(name => !/^\.+$/.test(name));

    beforeAll(async () => {
      localPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-verified-')), 'a.txt');
      service = createTransferService(type);
      await service.connect({ type, host: '127.0.0.1', port, username: 'testuser', authMethod: 'password' }, { password: 'testpass' });
    });
    beforeEach(() => fs.writeFileSync(localPath, APPROVED));
    afterAll(async () => {
      await service.deleteDirectory(base);
      await service.disconnect();
      fs.rmSync(path.dirname(localPath), { recursive: true, force: true });
    });

    it('uploads the approved bytes, also into a folder that does not exist yet', async () => {
      await service.uploadFile(localPath, `${base}/a.txt`, { expectedSha256: sha256(APPROVED) });
      await expect(live()).resolves.toBe(APPROVED);
    });

    it('keeps the live file and leaves nothing behind when the file is another one', async () => {
      fs.writeFileSync(localPath, 'not approved');
      await expect(service.uploadFile(localPath, `${base}/a.txt`, { expectedSha256: sha256(APPROVED) })).rejects.toThrow(ContentChangedError);
      await expect(live()).resolves.toBe(APPROVED);
      await expect(names()).resolves.toEqual(['a.txt']);
    });

    (type === 'sftp' ? it : it.skip)('checks first where the folder takes no new files and the live file is written directly', async () => {
      const shell = service as TransferService & { execCommand(command: string): Promise<unknown> };
      expect(canExec(service)).toBe(true);
      await shell.execCommand(`chmod 555 ${base}`);
      try {
        fs.writeFileSync(localPath, 'not approved');
        await expect(service.uploadFile(localPath, `${base}/a.txt`, { expectedSha256: sha256(APPROVED) })).rejects.toThrow(ContentChangedError);
        await expect(live()).resolves.toBe(APPROVED);
        await service.uploadFile(localPath, `${base}/a.txt`, { expectedSha256: sha256('not approved') });
        await expect(live()).resolves.toBe('not approved');
      } finally {
        await shell.execCommand(`chmod 755 ${base}`);
      }
    });
  });
});
