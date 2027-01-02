import { approvalText, shortened, visibleText } from '../../../deployment/approvalText';
import { DeploymentPlan, PlannedUpload, ServerPlan } from '../../../deployment/deploymentPlan';

const upload = (remotePath: string, overrides: Partial<PlannedUpload> = {}): PlannedUpload => ({
  localPath: `/w${remotePath}`, remotePath, sha256: 'x', size: 1, remote: { kind: 'missing' },
  newerOnServer: false, outsideRoot: false, outsideWorkspace: false, excluded: false, ...overrides,
});
const server = (overrides: Partial<ServerPlan> = {}): ServerPlan => ({
  serverId: 's', serverName: 'production', rootPath: '/var/www/site', settings: {}, deletions: [], hooks: [],
  destination: { protocol: 'sftp', host: '203.0.113.10', port: 22, username: 'deploy', jumpHosts: [] },
  uploads: [upload('/var/www/site/index.php')], ...overrides,
});
const plan = (...servers: ServerPlan[]): DeploymentPlan => ({ workspace: '/home/emo/projects/shop', createdAt: 0, fingerprint: 'f', servers });

describe('approvalText (feature 45, M2)', () => {
  it('leads with the destination and the workspace, deletions before uploads', () => {
    const text = approvalText(plan(server({
      deletions: [{ remotePath: '/var/www/site/old.php', remote: { kind: 'missing' } }],
      uploads: [upload('/var/www/site/index.php', { newerOnServer: true }), upload('/var/www/site/a.php')],
      hooks: [{ command: 'php artisan migrate', location: 'remote' }],
    })));
    expect(text.message).toBe('FileFerry: deploy to "production"?');
    expect(text.detail).toBe([
      'SFTP deploy@203.0.113.10:22',
      'Root path: /var/www/site',
      'Workspace: /home/emo/projects/shop',
      '',
      'Delete 1 file, upload 2 files',
      '(1 newer on the server)',
      'DELETE /var/www/site/old.php',
      'UPLOAD /var/www/site/index.php',
      'UPLOAD /var/www/site/a.php',
      '',
      'Also runs',
      'on the server: php artisan migrate',
    ].join('\n'));
  });

  it('counts what it has no room for, and never puts deletions behind uploads', () => {
    const files = Array.from({ length: 30 }, (_unused, index) => upload(`/u${index}`));
    const text = approvalText(plan(server({ uploads: files, deletions: [{ remotePath: '/d', remote: { kind: 'missing' } }] }))).detail;
    expect(text).toContain('DELETE /d\nUPLOAD /u0');
    expect(text).toContain('... and 21 more, see Review files');
  });

  it('stays short enough for a dialog that does not scroll, with the longest of everything', () => {
    const long = '/'.padEnd(300, 'x');
    const everything = server({
      destination: { protocol: 'ftp', host: 'h'.repeat(253), port: 21, username: 'u'.repeat(40), jumpHosts: [] },
      rootPath: long, uploads: Array.from({ length: 50 }, () => upload(long, {
        newerOnServer: true, outsideRoot: true, outsideWorkspace: true, excluded: true, remote: { kind: 'file', size: 1, modifyTimeMs: 1, isLink: true },
      })),
      hooks: Array.from({ length: 9 }, () => ({ command: 'c'.repeat(300), location: 'local' as const })),
    });
    for (const servers of [[everything], [everything, server()], Array.from({ length: 12 }, () => server())]) {
      const lines = approvalText(plan(...servers), { s: ['mappings', 'hooks'] }).detail.split('\n');
      expect(lines.length).toBeLessThanOrEqual(30);
    }
  });

  it('never leaves out a part of the host', () => {
    const host = Array.from({ length: 250 }, (_unused, index) => 'abcdefghij'[index % 10]).join('');
    const text = approvalText(plan(server({ destination: { protocol: 'sftp', host, port: 22, username: 'u', jumpHosts: [] } }))).detail;
    expect(text.replace(/\n {2}/g, '')).toContain(`u@${host}:22`);
  });

  it('says when the connection is not encrypted, and through which hosts it goes', () => {
    const at = (protocol: 'ftp' | 'sftp', jumpHosts: string[]) => approvalText(plan(server({
      destination: { protocol, host: 'h', port: 1, username: 'u', jumpHosts },
    }))).detail;
    expect(at('ftp', [])).toContain('FTP (not encrypted) u@h:1');
    expect(at('sftp', ['a@b:22', 'c@d:22'])).toContain('through a@b:22, c@d:22');
  });

  it('names settings that changed since the last deploy', () => {
    expect(approvalText(plan(server()), { s: ['mappings', 'hooks'] }).detail).toContain('Changed since the last deploy: mappings, hooks');
  });

  it('keeps the destination of each of several servers', () => {
    const second = server({ serverId: 't', serverName: 'staging', destination: { protocol: 'ftps', host: 'staging.test', port: 21, username: 'me', jumpHosts: [] } });
    const text = approvalText(plan(server({ hooks: [{ command: 'x', location: 'remote' }] }), second));
    expect(text.message).toBe('FileFerry: deploy to 2 servers?');
    expect(text.detail).toContain('production\nSFTP deploy@203.0.113.10:22\nUpload 1 file, run 1 command');
    expect(text.detail).toContain('staging\nFTPS me@staging.test:21\nUpload 1 file');
  });
});

describe('text from outside', () => {
  it.each([
    ['a line break', 'a\nUPLOAD /b', 'a[U+000A]UPLOAD /b'],
    ['a right-to-left override', 'x\u202Egnp.exe', 'x[U+202E]gnp.exe'],
    ['a zero-width space', 'a\u200Bb', 'a[U+200B]b'],
    ['a tab', 'a\tb', 'a[U+0009]b'],
    ['a no-break space', 'a\u00A0b', 'a[U+00A0]b'],
    ['a line separator', 'a\u2028b', 'a[U+2028]b'],
  ])('shows %s', (_case, text, expected) => {
    expect(visibleText(text)).toBe(expected);
  });

  it('leaves ordinary names alone, in any script', () => {
    expect(visibleText('/var/www/Işık & Söhne/café 日本.php')).toBe('/var/www/Işık & Söhne/café 日本.php');
  });

  it('shortens in the middle and keeps the file name', () => {
    const text = shortened(`/var/www/${'folder/'.repeat(40)}the-file.php`);
    expect(text).toMatch(/^\/var\/www\/folder.* \.\.\. .*\/the-file\.php$/);
    expect([...text]).toHaveLength(60);
    expect(shortened('short.php')).toBe('short.php');
  });
});
