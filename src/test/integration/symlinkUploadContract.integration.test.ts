import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SftpService } from '../../sftpService';
import { describeIfFixtureUp, SSH_FIXTURE_START_HINT } from './fixtureProbe';

/**
 * Real OpenSSH contract for uploads onto symbolic links (register B-03): what
 * lstat, stat and realPath answer for a link, a broken link and a link to a
 * folder is the server's decision, which the unit tests only assume.
 */

const HOST = process.env.FILEFERRY_IT_HOST ?? '127.0.0.1';
const PORT = Number(process.env.FILEFERRY_IT_PORT ?? '2222');

describeIfFixtureUp('SSH fixture', HOST, PORT, SSH_FIXTURE_START_HINT)('upload onto a symbolic link', () => {
  const remoteBase = `/tmp/.fileferry-link-it-${process.pid}-${Date.now()}`;
  let service: SftpService;
  let localPath: string;

  const run = async (command: string): Promise<string> =>
    (await service.execCommand(`cd ${remoteBase} && ${command}`)).stdout.trim();

  beforeAll(async () => {
    localPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-link-it-')), 'env');
    fs.writeFileSync(localPath, 'new');
    service = new SftpService();
    await service.connect({
      type: 'sftp', host: HOST, port: PORT, authMethod: 'password',
      username: process.env.FILEFERRY_IT_USER ?? 'testuser',
    }, { password: process.env.FILEFERRY_IT_PASS ?? 'testpass' });
    await service.execCommand(`mkdir -p ${remoteBase}/shared ${remoteBase}/site`);
    await run('echo old > shared/env && chmod 640 shared/env && cd site'
      + ' && ln -s ../shared/env env && ln -s ../shared/none broken && ln -s ../shared folder');
  });

  afterAll(async () => {
    await service.execCommand(`rm -rf ${remoteBase}`);
    await service.disconnect();
    fs.rmSync(path.dirname(localPath), { recursive: true, force: true });
  });

  it('writes the real file and keeps the link and the permissions', async () => {
    await service.uploadFile(localPath, `${remoteBase}/site/env`);
    await expect(run('readlink site/env')).resolves.toBe('../shared/env');
    await expect(run('cat shared/env')).resolves.toBe('new');
    await expect(run('stat -c %a shared/env')).resolves.toBe('640');
    await expect(run('ls -A shared')).resolves.toBe('env');
  });

  it('refuses a broken link and names its target', async () => {
    await expect(service.uploadFile(localPath, `${remoteBase}/site/broken`))
      .rejects.toThrow(`it points to ${remoteBase}/shared/none`);
    await expect(run('readlink site/broken')).resolves.toBe('../shared/none');
  });

  it('refuses a link to a folder', async () => {
    await expect(service.uploadFile(localPath, `${remoteBase}/site/folder`)).rejects.toThrow('link to a folder');
    await expect(run('readlink site/folder')).resolves.toBe('../shared');
  });

  it('describes links for the deployment plan', async () => {
    const at = (name: string) => `${remoteBase}/site/${name}`;
    const targets = await service.inspectTargets([at('env'), at('broken'), at('folder')]);
    expect(targets.get(at('env'))).toMatchObject({ kind: 'file', isLink: true, realPath: `${remoteBase}/shared/env` });
    expect(targets.get(at('broken'))).toMatchObject({ kind: 'unusable', reason: expect.stringContaining('broken link') });
    expect(targets.get(at('folder'))).toMatchObject({ kind: 'unusable', reason: expect.stringContaining('link to a folder') });
  });
});
