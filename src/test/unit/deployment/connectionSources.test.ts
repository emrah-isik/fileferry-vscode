import * as fs from 'fs';
import * as path from 'path';
import { importsOf } from '../../helpers/moduleImports';

// The mutation guard only sees connections that createTransferService makes.
// This lists every file that could make one without it.
const sourceRoot = path.resolve(__dirname, '../../..');

function sourceFilesUnder(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return fullPath === path.join(sourceRoot, 'test') ? [] : sourceFilesUnder(fullPath);
    }
    return entry.name.endsWith('.ts') ? [fullPath] : [];
  });
}

const files = sourceFilesUnder(sourceRoot).map(file => ({
  name: path.relative(sourceRoot, file).replace(/\\/g, '/'), text: fs.readFileSync(file, 'utf-8'),
}));

describe('where connections come from', () => {
  it('only the factory makes a transfer connection', () => {
    expect(files.filter(file => /new\s+(SftpService|FtpService)\b/.test(file.text)).map(file => file.name))
      .toEqual(['transferServiceFactory.ts']);
  });

  it('only the two transports use the transfer libraries', () => {
    const users = files.filter(file => importsOf(file.text, file.name).some(name => ['ssh2-sftp-client', 'basic-ftp'].includes(name)));
    // The other two name the client's type only: they wrap a client SftpService made.
    expect(users.map(file => file.name).sort()).toEqual(['ftpService.ts', 'sftpService.ts', 'ssh/rawClient.ts', 'ssh/settleOnEnd.ts']);
  });

  it('a raw SSH client is made only for jump hosts and the SSH terminal', () => {
    // The terminal gets its own check (slice B-10); jump hosts carry no changes.
    expect(files.filter(file => /new\s+(Ssh2Client|Client)\(/.test(file.text)).map(file => file.name)).toEqual(['extension.ts']);
  });
});
