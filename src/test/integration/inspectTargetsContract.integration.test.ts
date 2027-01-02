import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createTransferService } from '../../transferServiceFactory';
import { TransferService } from '../../transferService';
import { describeIfFixtureUp, FTP_FIXTURE_START_HINT, SSH_FIXTURE_START_HINT } from './fixtureProbe';

/** What real servers answer for the plan of a protected deployment (feature 45, M2). */
const HOST = '127.0.0.1';

describe.each([
  ['SFTP', 'sftp' as const, Number(process.env.FILEFERRY_IT_PORT ?? '2222'), '/tmp', SSH_FIXTURE_START_HINT],
  ['FTP', 'ftp' as const, Number(process.env.FILEFERRY_FTP_IT_PORT ?? '21'), '/var/www', FTP_FIXTURE_START_HINT],
])('%s', (label, type, port, parent, hint) => {
  describeIfFixtureUp(`${label} fixture`, HOST, port, hint)('inspectTargets', () => {
    const base = `${parent}/.fileferry-inspect-it-${process.pid}-${Date.now()}`;
    let service: TransferService;
    let localPath: string;

    beforeAll(async () => {
      localPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-inspect-')), 'a.txt');
      fs.writeFileSync(localPath, 'twelve bytes');
      service = createTransferService(type);
      await service.connect({ type, host: HOST, port, username: 'testuser', authMethod: 'password' }, { password: 'testpass' });
      await service.uploadFile(localPath, `${base}/a.txt`);
      await service.mkdir(`${base}/folder`);
    });
    afterAll(async () => {
      await service.deleteDirectory(base);
      await service.disconnect();
      fs.rmSync(path.dirname(localPath), { recursive: true, force: true });
    });

    it('tells files, folders and missing paths apart', async () => {
      const targets = await service.inspectTargets([`${base}/a.txt`, `${base}/folder`, `${base}/none.txt`, `${base}/no/such/folder/b.txt`]);
      const file = targets.get(`${base}/a.txt`)!;
      expect(file).toMatchObject({ kind: 'file', size: 12, isLink: false });
      expect(Math.abs((file as { modifyTimeMs: number }).modifyTimeMs - Date.now())).toBeLessThan(24 * 3600_000);
      expect([...targets.values()].slice(1)).toEqual([{ kind: 'folder' }, { kind: 'missing' }, { kind: 'missing' }]);
    });

    it('gives the same answer twice, and another one after an upload', async () => {
      const inspect = async () => (await service.inspectTargets([`${base}/a.txt`])).get(`${base}/a.txt`);
      const before = await inspect();
      await expect(inspect()).resolves.toEqual(before);
      fs.writeFileSync(localPath, 'other length');
      fs.appendFileSync(localPath, '!');
      await service.uploadFile(localPath, `${base}/a.txt`);
      await expect(inspect()).resolves.not.toEqual(before);
    });

    (type === 'sftp' ? it : it.skip)('refuses to guess about a folder it may not read', async () => {
      await expect(service.inspectTargets(['/root/x/a.txt'])).rejects.toThrow(/permission/i);
    });
  });
});
