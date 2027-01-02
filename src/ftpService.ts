import { Client as FtpClient } from 'basic-ftp';
import * as fs from 'fs';
import * as path from 'path';
import { ContentChangedError, sendVerified, withVerifiedCopy } from './verifiedSource';
import { atomicUploadTempPath } from './atomicUploadTempPath';
import { Writable } from 'stream';
import { TransferService, RemoteTarget, FileEntry, UploadFileOptions } from './transferService';
import type { ConnectTarget } from './connectTarget';
import { connectProviderRegistry } from './ssh/connectProviders';

// basic-ftp's own default; passed explicitly only because the options object
// is the constructor's second argument.
const FTP_TIMEOUT_MILLISECONDS = 30000;

// 553 = file name not allowed; some servers use it for write-denied temp
// files. 550 is also reused here when its body says "permission denied".
function isFtpPermissionDenied(msg: string): boolean {
  if (/permission denied/i.test(msg)) {
    return true;
  }
  return /^553\b/.test(msg) || /\b553\b.*not allowed/i.test(msg);
}

export class FtpService implements TransferService {
  private client: FtpClient | null = null;

  get connected(): boolean {
    return this.client !== null && !this.client.closed;
  }

  async connect(
    server: ConnectTarget,
    credentials: { password?: string; passphrase?: string },
    _options?: unknown
  ): Promise<void> {
    // 18a-2b, Q9: the save-time/test/webview guards should make this
    // unreachable, but a hand-edited config can still get here — warn (never
    // silently ignore) and connect directly, since FTP cannot ride an SSH
    // tunnel chain.
    if (server.jumpHosts && server.jumpHosts.length > 0) {
      connectProviderRegistry.get().warn(
        `FileFerry: "${server.host}" is an FTP/FTPS server but its credential has jump hosts — jump hosts only work over SFTP and are being ignored for this connection.`
      );
    }

    // basic-ftp 6 refuses, by default, a passive-mode reply that names a host
    // other than the one connected to (protection against FTP bounce). 5.x
    // accepted it, and servers behind NAT that announce an internal address,
    // or that hand transfers to a second host, depend on that. The 6.x
    // upgrade was taken for its parser and crash fixes; this option keeps the
    // connection behaviour exactly as it was. Tightening it is a separate
    // product decision (it needs a per-server setting and a clear error).
    this.client = new FtpClient(FTP_TIMEOUT_MILLISECONDS, { allowSeparateTransferHost: true });

    let secure: boolean | 'implicit' = false;
    if (server.type === 'ftps') {
      secure = true;
    } else if (server.type === 'ftps-implicit') {
      secure = 'implicit';
    }

    await this.client.access({
      host: server.host,
      port: server.port,
      user: server.username,
      password: credentials.password ?? '',
      secure,
    });
  }

  async uploadFile(localPath: string, remotePath: string, options?: UploadFileOptions): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before uploading.');
    }

    // Unique per upload: see atomicUploadTempPath.
    const tempPath = atomicUploadTempPath(remotePath);
    const client = this.client;
    const expectedSha256 = options?.expectedSha256;
    const putTemporary = async (): Promise<void> => {
      if (expectedSha256 === undefined) {
        await client.uploadFrom(fs.createReadStream(localPath), tempPath);
        return;
      }
      try {
        await sendVerified(localPath, expectedSha256, source => client.uploadFrom(source, tempPath));
      } catch (error: unknown) {
        if (error instanceof ContentChangedError) {
          await client.remove(tempPath).catch(() => undefined);
        }
        throw error;
      }
    };
    const overwriteInPlace = async (sourcePath: string): Promise<void> => {
      await client.uploadFrom(fs.createReadStream(sourcePath), remotePath);
    };

    try {
      await putTemporary();
    } catch (err: unknown) {
      const msg = (err as Error).message ?? '';
      // 553 can mean either: vsftpd answers it for a missing folder as well as
      // for a folder that refuses new files (register AR-3).
      if (msg.includes('No such file') || msg.includes('550')
        || (/^553\b/.test(msg) && !(await this.canEnterDirectory(path.posix.dirname(remotePath))))) {
        const remoteDir = path.posix.dirname(remotePath);
        await this.client.ensureDir(remoteDir);
        await putTemporary();
      } else if (isFtpPermissionDenied(msg)) {
        // Directory denies new files (sidecar temp rejected) but the target
        // file itself may be writable. Fall back to a direct overwrite —
        // non-atomic, but lets the upload succeed on restrictive servers.
        await (expectedSha256 === undefined
          ? overwriteInPlace(localPath)
          : withVerifiedCopy(localPath, expectedSha256, overwriteInPlace));
        return;
      } else {
        throw err;
      }
    }

    try {
      await this.client.rename(tempPath, remotePath);
    } catch (err: unknown) {
      try {
        await this.client.remove(tempPath);
      } catch {
        // Best effort cleanup
      }
      throw err;
    }
  }

  private async canEnterDirectory(remotePath: string): Promise<boolean> {
    try {
      await this.client!.cd(remotePath);
      return true;
    } catch {
      return false;
    }
  }

  async get(remotePath: string): Promise<Buffer> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before downloading.');
    }

    const chunks: Buffer[] = [];
    const writable = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        callback();
      },
    });

    await this.client.downloadTo(writable, remotePath);
    return Buffer.concat(chunks);
  }

  async listDirectory(remotePath: string): Promise<Array<{ name: string; type: string }>> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before listing directories.');
    }
    const items = await this.client.list(remotePath);
    return items.map(item => ({
      name: item.name,
      type: this.mapType(item),
    }));
  }

  async listDirectoryDetailed(remotePath: string): Promise<FileEntry[]> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before listing directories.');
    }
    const items = await this.client.list(remotePath);

    // Some servers (vsftpd among them) answer LIST on a permission-denied
    // directory with an EMPTY success — indistinguishable from a genuinely
    // empty directory, which would let a recursive copy silently skip an
    // unreadable subtree (feature-33 manual pass, finding G6-FTP). Traversal
    // is denied where reading is, so a cd probe tells the two apart. Only
    // empty listings pay the extra round-trip. The cwd change is harmless:
    // every FileFerry remote path is absolute (FtpService.mkdir caveat).
    if (items.length === 0) {
      try {
        await this.client.cd(remotePath);
      } catch {
        throw new Error(`Unreadable directory (listing denied): ${remotePath}`);
      }
    }

    return items.map(item => ({
      name: item.name,
      type: this.mapType(item) as 'd' | '-' | 'l',
      size: item.size,
      modifyTime: item.modifiedAt ? item.modifiedAt.getTime() : 0,
      // basic-ftp parses unix-style LIST output into per-triad digits; servers
      // with other listing formats leave permissions unset — so must mode.
      ...(item.permissions !== undefined
        ? { mode: `${item.permissions.user}${item.permissions.group}${item.permissions.world}` }
        : {}),
    }));
  }

  async resolveRemotePath(remotePath: string): Promise<string> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before resolving paths.');
    }
    if (remotePath === '.') {
      return this.client.pwd();
    }
    return remotePath;
  }

  async statType(remotePath: string): Promise<'d' | '-' | null> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before stat.');
    }
    // Try cd — if it works, it's a directory
    try {
      await this.client.cd(remotePath);
      return 'd';
    } catch {
      // Not a directory — check if file exists via parent listing
    }

    const dirName = path.posix.dirname(remotePath);
    const baseName = path.posix.basename(remotePath);
    try {
      const items = await this.client.list(dirName);
      const match = items.find(i => i.name === baseName);
      return match ? '-' : null;
    } catch {
      return null;
    }
  }

  async stat(remotePath: string): Promise<{ mtime: Date } | null> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before stat.');
    }

    const dirName = path.posix.dirname(remotePath);
    const baseName = path.posix.basename(remotePath);
    try {
      const items = await this.client.list(dirName);
      const match = items.find(i => i.name === baseName);
      if (!match) {
        return null;
      }
      if (match.modifiedAt) {
        return { mtime: match.modifiedAt };
      }
      // Many servers' LIST output omits the year/seconds for recent files, so
      // basic-ftp leaves modifiedAt unparsed. Fall back to MDTM (lastMod), a
      // precise UTC timestamp — otherwise stat() reports epoch 0 and silently
      // disables the file-date guard, only-if-newer, and sync age comparisons on
      // FTP deploys (the FTP analogue of the old SFTP NaN-mtime bug).
      try {
        return { mtime: await this.client.lastMod(remotePath) };
      } catch {
        return { mtime: new Date(0) };
      }
    } catch {
      return null;
    }
  }

  async inspectTargets(remotePaths: string[]): Promise<Map<string, RemoteTarget>> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before inspecting files.');
    }
    // One listing per folder. Null stands for a folder that does not exist.
    const listings = new Map<string, FileEntry[] | null>();
    const listing = async (directory: string): Promise<FileEntry[] | null> => {
      const known = listings.get(directory);
      if (known !== undefined) {
        return known;
      }
      let entries: FileEntry[] | null;
      try {
        entries = await this.listDirectoryDetailed(directory);
      } catch (error: unknown) {
        // FTP answers the same for "not there" and "not allowed". Only the
        // parent's listing can tell them apart.
        if (directory === '/' || (await entryAt(directory)) !== undefined) {
          throw error;
        }
        entries = null;
      }
      listings.set(directory, entries);
      return entries;
    };
    const entryAt = async (remotePath: string): Promise<FileEntry | undefined> =>
      (await listing(path.posix.dirname(remotePath)))?.find(entry => entry.name === path.posix.basename(remotePath));

    const targets = new Map<string, RemoteTarget>();
    for (const remotePath of remotePaths) {
      const entry = await entryAt(remotePath);
      if (entry === undefined) {
        targets.set(remotePath, { kind: 'missing' });
      } else if (entry.type === 'd') {
        targets.set(remotePath, { kind: 'folder' });
      } else {
        const modifyTimeMs = entry.modifyTime || ((await this.stat(remotePath))?.mtime.getTime() ?? 0);
        targets.set(remotePath, { kind: 'file', size: entry.size, modifyTimeMs, isLink: entry.type === 'l' });
      }
    }
    return targets;
  }

  async mkdir(remotePath: string, _recursive?: boolean): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before mkdir.');
    }
    // basic-ftp has no plain MKD wrapper; ensureDir ALWAYS creates missing
    // parents (so `recursive` cannot be honoured as "fail on missing parent")
    // AND leaves the client's working directory changed to the created
    // directory. Both are acceptable only because every FileFerry remote path
    // is absolute and callers pre-check collisions with exists(); pinned by
    // the createEntriesContract integration tests.
    await this.client.ensureDir(remotePath);
  }

  async exists(remotePath: string): Promise<boolean> {
    return (await this.statType(remotePath)) !== null;
  }

  async deleteFile(remotePath: string): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before deleting files.');
    }
    await this.client.remove(remotePath);
  }

  async deleteDirectory(remotePath: string): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before deleting directories.');
    }
    await this.client.removeDir(remotePath);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before renaming.');
    }
    // RNFR/RNTO with absolute paths on both sides — statType/ensureDir drift
    // the client's working directory, so relative paths must never be trusted.
    await this.client.rename(oldPath, newPath);
  }

  async chmod(remotePath: string, mode: number): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before chmod.');
    }
    const octal = mode.toString(8);
    // SITE CHMOD is server-dependent, and failures PROPAGATE (33e L2): a
    // panel chmod must not report success on a server that rejected it. The
    // deploy path is unaffected — UploadOrchestratorV2's call site wraps its
    // chmod in a best-effort try/catch of its own.
    await this.client.send(`SITE CHMOD ${octal} ${remotePath}`);
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      this.client.close();
      this.client = null;
    }
  }

  private mapType(item: { isDirectory: boolean; isSymbolicLink: boolean }): string {
    if (item.isSymbolicLink) { return 'l'; }
    if (item.isDirectory) { return 'd'; }
    return '-';
  }
}
