import { FtpService } from '../../ftpService';
import { TransferService } from '../../transferService';
import { connectProviderRegistry } from '../../ssh/connectProviders';

// Rider on feature 36: the atomic-upload sidecar carries a random suffix
// (<file>.fileferry-<8 hex>.tmp) so two concurrent uploads of one remote path,
// e.g. two configured servers on the same host, never share a temp file.
const tempFor = (remotePath: string) =>
  expect.stringMatching(new RegExp('^' + remotePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.fileferry-[0-9a-f]{8}\\.tmp$'));


// Mock basic-ftp Client
const mockClient = {
  access: jest.fn(),
  uploadFrom: jest.fn(),
  downloadTo: jest.fn(),
  list: jest.fn(),
  lastMod: jest.fn(),
  rename: jest.fn(),
  remove: jest.fn(),
  removeDir: jest.fn(),
  ensureDir: jest.fn(),
  pwd: jest.fn(),
  cd: jest.fn(),
  send: jest.fn(),
  close: jest.fn(),
  ftp: { socket: { remoteAddress: '1.2.3.4' } },
  closed: false,
};

jest.mock('basic-ftp', () => ({
  Client: jest.fn().mockImplementation(() => mockClient),
}));

jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  createReadStream: jest.fn().mockReturnValue('mock-read-stream'),
}));

describe('FtpService', () => {
  let service: FtpService;

  beforeEach(() => {
    service = new FtpService();
    jest.clearAllMocks();
    mockClient.closed = false;
  });

  // basic-ftp 6 refuses a passive-mode reply naming another host unless told
  // otherwise; 5.x accepted it. The upgrade must not change which servers
  // FileFerry can talk to.
  it('keeps accepting a separate transfer host, as with basic-ftp 5', async () => {
    const { Client } = jest.requireMock('basic-ftp') as { Client: jest.Mock };
    Client.mockClear();
    const service = new FtpService();

    await service.connect(
      { type: 'ftp', host: 'ftp.example.com', port: 21, username: 'deploy', authMethod: 'password' } as any,
      { password: 'secret' }
    );

    expect(Client).toHaveBeenCalledWith(30000, { allowSeparateTransferHost: true });
  });

  describe('interface conformance', () => {
    it('satisfies TransferService', () => {
      const svc: TransferService = service;
      expect(svc).toBeDefined();
      expect(typeof svc.connect).toBe('function');
      expect(typeof svc.uploadFile).toBe('function');
      expect(typeof svc.get).toBe('function');
      expect(typeof svc.listDirectory).toBe('function');
      expect(typeof svc.listDirectoryDetailed).toBe('function');
      expect(typeof svc.resolveRemotePath).toBe('function');
      expect(typeof svc.statType).toBe('function');
      expect(typeof svc.stat).toBe('function');
      expect(typeof svc.mkdir).toBe('function');
      expect(typeof svc.exists).toBe('function');
      expect(typeof svc.deleteFile).toBe('function');
      expect(typeof svc.deleteDirectory).toBe('function');
      expect(typeof svc.rename).toBe('function');
      expect(typeof svc.disconnect).toBe('function');
    });
  });

  describe('connected', () => {
    it('returns false before connect', () => {
      expect(service.connected).toBe(false);
    });

    it('returns true after connect', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
      expect(service.connected).toBe(true);
    });
  });

  describe('connect', () => {
    it('connects with plain FTP (no TLS)', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
      expect(mockClient.access).toHaveBeenCalledWith({
        host: 'ftp.example.com',
        port: 21,
        user: 'user',
        password: 'pass',
        secure: false,
      });
    });

    it('connects with explicit FTPS', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftps' },
        { password: 'pass' }
      );
      expect(mockClient.access).toHaveBeenCalledWith({
        host: 'ftp.example.com',
        port: 21,
        user: 'user',
        password: 'pass',
        secure: true,
      });
    });

    it('connects with implicit FTPS (port 990)', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 990, username: 'user', authMethod: 'password', type: 'ftps-implicit' },
        { password: 'pass' }
      );
      expect(mockClient.access).toHaveBeenCalledWith({
        host: 'ftp.example.com',
        port: 990,
        user: 'user',
        password: 'pass',
        secure: 'implicit',
      });
    });

    it('ignores hostVerifier and keyboardInteractiveHandler options', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' },
        {
          hostVerifier: () => true,
          keyboardInteractiveHandler: async () => [],
        }
      );
      expect(mockClient.access).toHaveBeenCalled();
    });

    it('throws on connection failure', async () => {
      mockClient.access.mockRejectedValueOnce(new Error('Connection refused'));
      await expect(
        service.connect(
          { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
          { password: 'pass' }
        )
      ).rejects.toThrow('Connection refused');
    });

    // 18a-2b, Q9: the three FTP guards should prevent this config, but a
    // hand-edited credentials.json can still reach here — warn (never
    // silently ignore), then connect directly without the chain.
    it('warns through the registry and connects directly when the credential carries jumpHosts', async () => {
      const warn = jest.fn();
      connectProviderRegistry.set({ warn, log: () => undefined });
      try {
        await service.connect(
          { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp', jumpHosts: ['cred-bastion'] },
          { password: 'pass' }
        );
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/jump host/i));
        expect(mockClient.access).toHaveBeenCalled();
      } finally {
        connectProviderRegistry.clear();
      }
    });

    it('does not warn when the credential has no jumpHosts', async () => {
      const warn = jest.fn();
      connectProviderRegistry.set({ warn, log: () => undefined });
      try {
        await service.connect(
          { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
          { password: 'pass' }
        );
        expect(warn).not.toHaveBeenCalled();
      } finally {
        connectProviderRegistry.clear();
      }
    });
  });

  describe('uploadFile', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('throws if not connected', async () => {
      const svc = new FtpService();
      await expect(svc.uploadFile('/local/file.txt', '/remote/file.txt'))
        .rejects.toThrow('Not connected');
    });

    it('uploads to temp file then renames (atomic)', async () => {
      await service.uploadFile('/local/file.txt', '/remote/file.txt');
      expect(mockClient.uploadFrom).toHaveBeenCalledWith(
        'mock-read-stream',
        tempFor('/remote/file.txt')
      );
      expect(mockClient.rename).toHaveBeenCalledWith(
        tempFor('/remote/file.txt'),
        '/remote/file.txt'
      );
    });

    it('gives every upload its own temp name (same collision rule as SFTP)', async () => {
      await service.uploadFile('/local/file.txt', '/remote/file.txt');
      await service.uploadFile('/local/file.txt', '/remote/file.txt');
      const [firstTemp, secondTemp] = mockClient.uploadFrom.mock.calls.map((call: unknown[]) => call[1]);
      expect(firstTemp).toEqual(tempFor('/remote/file.txt'));
      expect(firstTemp).not.toBe(secondTemp);
      expect(mockClient.rename).toHaveBeenNthCalledWith(2, secondTemp, '/remote/file.txt');
    });

    it('creates parent directory and retries on upload failure', async () => {
      mockClient.uploadFrom
        .mockRejectedValueOnce(new Error('550 No such file or directory'))
        .mockResolvedValueOnce(undefined);
      await service.uploadFile('/local/file.txt', '/remote/deep/file.txt');
      expect(mockClient.ensureDir).toHaveBeenCalledWith('/remote/deep');
      expect(mockClient.uploadFrom).toHaveBeenCalledTimes(2);
    });

    it('cleans up temp file if rename fails', async () => {
      mockClient.rename.mockRejectedValueOnce(new Error('rename failed'));
      await expect(service.uploadFile('/local/f.txt', '/remote/f.txt'))
        .rejects.toThrow('rename failed');
      expect(mockClient.remove).toHaveBeenCalledWith(tempFor('/remote/f.txt'));
    });

    // Servers that allow overwriting a file but not creating new files in the
    // directory reject the .fileferry.tmp sidecar. Fall back to direct
    // overwrite — loses atomicity for this file, but the upload still works.
    it('falls back to direct overwrite when temp upload is denied (553)', async () => {
      mockClient.uploadFrom
        .mockRejectedValueOnce(new Error('553 File name not allowed'))
        .mockResolvedValueOnce(undefined);
      await service.uploadFile('/local/f.txt', '/remote/f.txt');
      expect(mockClient.uploadFrom).toHaveBeenNthCalledWith(
        1, 'mock-read-stream', tempFor('/remote/f.txt')
      );
      expect(mockClient.uploadFrom).toHaveBeenNthCalledWith(
        2, 'mock-read-stream', '/remote/f.txt'
      );
      expect(mockClient.rename).not.toHaveBeenCalled();
    });

    // Register AR-3: vsftpd answers 553 for a missing folder too.
    it('creates a missing folder when the server answers 553 for it', async () => {
      mockClient.uploadFrom
        .mockRejectedValueOnce(new Error('553 Could not create file.'))
        .mockResolvedValueOnce(undefined);
      mockClient.cd.mockRejectedValueOnce(new Error('550 Failed to change directory.'));
      await service.uploadFile('/local/f.txt', '/remote/new/f.txt');
      expect(mockClient.ensureDir).toHaveBeenCalledWith('/remote/new');
      expect(mockClient.uploadFrom).toHaveBeenNthCalledWith(2, 'mock-read-stream', tempFor('/remote/new/f.txt'));
      expect(mockClient.rename).toHaveBeenCalledWith(tempFor('/remote/new/f.txt'), '/remote/new/f.txt');
    });

    it('falls back to direct overwrite on "Permission denied" message', async () => {
      mockClient.uploadFrom
        .mockRejectedValueOnce(new Error('Permission denied'))
        .mockResolvedValueOnce(undefined);
      await service.uploadFile('/local/f.txt', '/remote/f.txt');
      expect(mockClient.uploadFrom).toHaveBeenCalledTimes(2);
      expect(mockClient.uploadFrom).toHaveBeenNthCalledWith(
        2, 'mock-read-stream', '/remote/f.txt'
      );
      expect(mockClient.rename).not.toHaveBeenCalled();
    });

    it('propagates error when fallback direct upload also fails', async () => {
      mockClient.uploadFrom
        .mockRejectedValueOnce(new Error('553 File name not allowed'))
        .mockRejectedValueOnce(new Error('550 Permission denied on target'));
      await expect(
        service.uploadFile('/local/f.txt', '/remote/f.txt')
      ).rejects.toThrow('550 Permission denied on target');
      expect(mockClient.uploadFrom).toHaveBeenCalledTimes(2);
      expect(mockClient.rename).not.toHaveBeenCalled();
    });
  });

  describe('get', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('throws if not connected', async () => {
      const svc = new FtpService();
      await expect(svc.get('/remote/file.txt')).rejects.toThrow('Not connected');
    });

    it('downloads file to buffer', async () => {
      // downloadTo with a writable stream that captures data
      mockClient.downloadTo.mockImplementation(async (writable: any) => {
        writable.write(Buffer.from('hello'));
        writable.end();
      });
      const buf = await service.get('/remote/file.txt');
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.toString()).toBe('hello');
    });
  });

  describe('listDirectory', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('throws if not connected', async () => {
      const svc = new FtpService();
      await expect(svc.listDirectory('/remote')).rejects.toThrow('Not connected');
    });

    it('returns name and type for each entry', async () => {
      mockClient.list.mockResolvedValueOnce([
        { name: 'docs', type: 2, size: 4096, modifiedAt: new Date('2026-01-01'), isDirectory: true, isFile: false, isSymbolicLink: false },
        { name: 'readme.md', type: 1, size: 100, modifiedAt: new Date('2026-01-02'), isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      const result = await service.listDirectory('/remote');
      expect(result).toEqual([
        { name: 'docs', type: 'd' },
        { name: 'readme.md', type: '-' },
      ]);
    });

    it('maps symbolic links to type l', async () => {
      mockClient.list.mockResolvedValueOnce([
        { name: 'link', type: 3, size: 0, modifiedAt: new Date(), isDirectory: false, isFile: false, isSymbolicLink: true },
      ]);
      const result = await service.listDirectory('/remote');
      expect(result).toEqual([{ name: 'link', type: 'l' }]);
    });
  });

  describe('listDirectoryDetailed', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('returns FileEntry objects', async () => {
      const modDate = new Date('2026-03-15T10:00:00Z');
      mockClient.list.mockResolvedValueOnce([
        { name: 'file.txt', type: 1, size: 500, modifiedAt: modDate, isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      const result = await service.listDirectoryDetailed('/remote');
      expect(result).toEqual([
        { name: 'file.txt', type: '-', size: 500, modifyTime: modDate.getTime() },
      ]);
    });

    it('derives the octal mode from unix-style permissions when the server reports them', async () => {
      mockClient.list.mockResolvedValueOnce([
        {
          name: 'file.txt', type: 1, size: 500, modifiedAt: new Date(),
          isDirectory: false, isFile: true, isSymbolicLink: false,
          permissions: { user: 6, group: 4, world: 4 },
        },
      ]);
      const result = await service.listDirectoryDetailed('/remote');
      expect(result[0].mode).toBe('644');
    });

    it('leaves mode undefined when the listing carries no permissions (non-unix server)', async () => {
      mockClient.list.mockResolvedValueOnce([
        { name: 'file.txt', type: 1, size: 500, modifiedAt: new Date(), isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      const result = await service.listDirectoryDetailed('/remote');
      expect(result[0].mode).toBeUndefined();
    });

    // Some servers (vsftpd among them) answer LIST on a permission-denied
    // directory with an EMPTY success instead of an error — indistinguishable
    // from a genuinely empty directory, which let a recursive copy silently
    // skip an unreadable subtree (feature-33 manual pass, finding G6-FTP).
    // A cd probe tells them apart: traversal into an unreadable dir is denied.
    it('an empty listing is verified with a cd probe — genuinely empty returns []', async () => {
      mockClient.list.mockResolvedValueOnce([]);
      mockClient.cd.mockResolvedValueOnce(undefined);
      await expect(service.listDirectoryDetailed('/remote/empty')).resolves.toEqual([]);
      expect(mockClient.cd).toHaveBeenCalledWith('/remote/empty');
    });

    it('an empty listing whose cd probe is denied THROWS — never a fake empty dir', async () => {
      mockClient.list.mockResolvedValueOnce([]);
      mockClient.cd.mockRejectedValueOnce(new Error('550 Failed to change directory.'));
      await expect(service.listDirectoryDetailed('/remote/secret')).rejects.toThrow(/unreadable|550/i);
    });

    it('a non-empty listing skips the cd probe — no extra round-trip', async () => {
      mockClient.list.mockResolvedValueOnce([
        { name: 'file.txt', type: 1, size: 500, modifiedAt: new Date(), isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      await service.listDirectoryDetailed('/remote');
      expect(mockClient.cd).not.toHaveBeenCalled();
    });
  });

  describe('resolveRemotePath', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('uses pwd for "." path', async () => {
      mockClient.pwd.mockResolvedValueOnce('/home/user');
      const result = await service.resolveRemotePath('.');
      expect(result).toBe('/home/user');
    });

    it('returns absolute paths as-is', async () => {
      const result = await service.resolveRemotePath('/var/www');
      expect(result).toBe('/var/www');
    });
  });

  describe('statType', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('returns d for directories', async () => {
      mockClient.cd.mockResolvedValueOnce(undefined);
      const result = await service.statType('/remote/dir');
      expect(result).toBe('d');
    });

    it('returns - for files (cd fails)', async () => {
      mockClient.cd.mockRejectedValueOnce(new Error('not a directory'));
      mockClient.list.mockResolvedValueOnce([
        { name: 'file.txt', type: 1, size: 100, modifiedAt: new Date(), isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      const result = await service.statType('/remote/dir/file.txt');
      expect(result).toBe('-');
    });

    it('returns null if path does not exist', async () => {
      mockClient.cd.mockRejectedValueOnce(new Error('not a directory'));
      mockClient.list.mockResolvedValueOnce([]);
      const result = await service.statType('/remote/nonexistent');
      expect(result).toBe(null);
    });
  });

  describe('mkdir', () => {
    it('throws when not connected', async () => {
      await expect(service.mkdir('/remote/newdir')).rejects.toThrow('Not connected');
      expect(mockClient.ensureDir).not.toHaveBeenCalled();
    });

    it('creates the directory via ensureDir', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
      await service.mkdir('/remote/newdir');
      expect(mockClient.ensureDir).toHaveBeenCalledWith('/remote/newdir');
    });

    it('propagates the underlying error', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
      mockClient.ensureDir.mockRejectedValueOnce(new Error('550 Permission denied'));
      await expect(service.mkdir('/remote/newdir')).rejects.toThrow('550 Permission denied');
    });
  });

  describe('exists', () => {
    it('throws when not connected', async () => {
      await expect(service.exists('/remote/thing')).rejects.toThrow('Not connected');
    });

    it('returns true for an existing directory (cd succeeds)', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
      mockClient.cd.mockResolvedValueOnce(undefined);
      await expect(service.exists('/remote/dir')).resolves.toBe(true);
    });

    it('returns true for an existing file (found in the parent listing)', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
      mockClient.cd.mockRejectedValueOnce(new Error('not a directory'));
      mockClient.list.mockResolvedValueOnce([
        { name: 'file.txt', type: 1, size: 100, modifiedAt: new Date(), isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      await expect(service.exists('/remote/dir/file.txt')).resolves.toBe(true);
    });

    it('returns false when the path does not exist', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
      mockClient.cd.mockRejectedValueOnce(new Error('not a directory'));
      mockClient.list.mockResolvedValueOnce([]);
      await expect(service.exists('/remote/missing')).resolves.toBe(false);
    });
  });

  describe('stat', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('returns mtime for existing file', async () => {
      const modDate = new Date('2026-03-15T10:00:00Z');
      mockClient.list.mockResolvedValueOnce([
        { name: 'file.txt', type: 1, size: 100, modifiedAt: modDate, isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      const result = await service.stat('/remote/dir/file.txt');
      expect(result).toEqual({ mtime: modDate });
    });

    it('returns null for non-existent file', async () => {
      mockClient.list.mockResolvedValueOnce([]);
      const result = await service.stat('/remote/dir/missing.txt');
      expect(result).toBe(null);
    });

    it('returns null when list throws', async () => {
      mockClient.list.mockRejectedValueOnce(new Error('550'));
      const result = await service.stat('/remote/dir/file.txt');
      expect(result).toBe(null);
    });

    // Many servers' LIST output omits the year/seconds for recent files, so
    // basic-ftp can't parse modifiedAt. stat() must fall back to MDTM rather than
    // report a bogus epoch-0 date (which would silently disable the file-date
    // guard / only-if-newer / sync age checks for FTP deploys).
    it('falls back to MDTM (lastMod) when the LIST entry has no parsed modifiedAt', async () => {
      const mdtmDate = new Date('2026-07-03T10:57:48Z');
      mockClient.list.mockResolvedValueOnce([
        { name: 'file.txt', type: 1, size: 100, modifiedAt: undefined, isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      mockClient.lastMod.mockResolvedValueOnce(mdtmDate);
      const result = await service.stat('/remote/dir/file.txt');
      expect(mockClient.lastMod).toHaveBeenCalledWith('/remote/dir/file.txt');
      expect(result).toEqual({ mtime: mdtmDate });
    });

    it('returns epoch 0 only when neither LIST nor MDTM yields an mtime', async () => {
      mockClient.list.mockResolvedValueOnce([
        { name: 'file.txt', type: 1, size: 100, modifiedAt: undefined, isDirectory: false, isFile: true, isSymbolicLink: false },
      ]);
      mockClient.lastMod.mockRejectedValueOnce(new Error('MDTM not supported'));
      const result = await service.stat('/remote/dir/file.txt');
      expect(result).toEqual({ mtime: new Date(0) });
    });
  });

  describe('deleteFile', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('throws if not connected', async () => {
      const svc = new FtpService();
      await expect(svc.deleteFile('/remote/file.txt')).rejects.toThrow('Not connected');
    });

    it('deletes a remote file', async () => {
      await service.deleteFile('/remote/file.txt');
      expect(mockClient.remove).toHaveBeenCalledWith('/remote/file.txt');
    });
  });

  describe('rename', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('throws if not connected', async () => {
      const svc = new FtpService();
      await expect(svc.rename('/remote/old.txt', '/remote/new.txt')).rejects.toThrow('Not connected');
      expect(mockClient.rename).not.toHaveBeenCalled();
    });

    it('renames with absolute paths on both sides', async () => {
      await service.rename('/remote/old.txt', '/remote/new.txt');
      expect(mockClient.rename).toHaveBeenCalledWith('/remote/old.txt', '/remote/new.txt');
    });

    it('renames across directories with absolute paths', async () => {
      await service.rename('/remote/a/file.txt', '/remote/b/file.txt');
      expect(mockClient.rename).toHaveBeenCalledWith('/remote/a/file.txt', '/remote/b/file.txt');
    });

    it('propagates the underlying error', async () => {
      mockClient.rename.mockRejectedValueOnce(new Error('550 Permission denied'));
      await expect(service.rename('/remote/old.txt', '/remote/new.txt')).rejects.toThrow('550 Permission denied');
    });
  });

  describe('deleteDirectory', () => {
    beforeEach(async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('removes a remote directory', async () => {
      await service.deleteDirectory('/remote/dir');
      expect(mockClient.removeDir).toHaveBeenCalledWith('/remote/dir');
    });
  });

  describe('disconnect', () => {
    it('closes the client', async () => {
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
      await service.disconnect();
      expect(mockClient.close).toHaveBeenCalled();
      expect(service.connected).toBe(false);
    });

    it('is safe to call when not connected', async () => {
      await service.disconnect();
      expect(service.connected).toBe(false);
    });
  });

  describe('chmod', () => {
    beforeEach(async () => {
      mockClient.access.mockResolvedValue(undefined);
      await service.connect(
        { host: 'ftp.example.com', port: 21, username: 'user', authMethod: 'password', type: 'ftp' },
        { password: 'pass' }
      );
    });

    it('sends SITE CHMOD command with octal mode and path', async () => {
      mockClient.send.mockResolvedValue(undefined);
      await service.chmod('/var/www/index.php', 0o644);
      expect(mockClient.send).toHaveBeenCalledWith('SITE CHMOD 644 /var/www/index.php');
    });

    it('sends SITE CHMOD with leading zero for modes below octal 100', async () => {
      mockClient.send.mockResolvedValue(undefined);
      await service.chmod('/var/www/index.php', 0o755);
      expect(mockClient.send).toHaveBeenCalledWith('SITE CHMOD 755 /var/www/index.php');
    });

    it('propagates SITE CHMOD failures (33e L2 — a panel chmod must not fake success)', async () => {
      mockClient.send.mockRejectedValue(new Error('502 Command not implemented'));
      await expect(service.chmod('/var/www/index.php', 0o644)).rejects.toThrow('502 Command not implemented');
    });

    it('throws when not connected', async () => {
      const svc = new FtpService();
      await expect(svc.chmod('/var/www/index.php', 0o644)).rejects.toThrow('Not connected');
    });

    it('throws if not connected', async () => {
      const fresh = new FtpService();
      await expect(fresh.chmod('/var/www/index.php', 0o644)).rejects.toThrow('Not connected');
    });
  });

  describe('inspectTargets (feature 45, M2)', () => {
    const entry = (name: string, kind: '-' | 'd' | 'l', size = 3) => ({
      name, size, modifiedAt: new Date(5000), isDirectory: kind === 'd', isSymbolicLink: kind === 'l', isFile: kind === '-',
      type: kind === 'd' ? 2 : kind === 'l' ? 3 : 1,
    });
    const folders: Record<string, unknown[]> = {
      '/': [entry('www', 'd')], '/www': [entry('a.php', '-'), entry('env', 'l'), entry('sub', 'd'), entry('locked', 'd')],
    };

    beforeEach(async () => {
      mockClient.access.mockResolvedValue(undefined);
      mockClient.list.mockImplementation(async (directory: string) => {
        if (!folders[directory]) {
          throw new Error('550 Failed to change directory.');
        }
        return folders[directory];
      });
      await service.connect({ type: 'ftp', host: 'h', port: 21, username: 'u', authMethod: 'password' }, { password: 'p' });
    });

    it('lists each folder once', async () => {
      const targets = await service.inspectTargets(['/www/a.php', '/www/env', '/www/sub', '/www/none']);
      expect([...targets.values()]).toEqual([
        { kind: 'file', size: 3, modifyTimeMs: 5000, isLink: false }, { kind: 'file', size: 3, modifyTimeMs: 5000, isLink: true },
        { kind: 'folder' }, { kind: 'missing' },
      ]);
      expect(mockClient.list).toHaveBeenCalledTimes(1);
    });

    it('takes a folder its parent does not list for missing, and one it does list for unreadable', async () => {
      await expect(service.inspectTargets(['/www/no/such/a.php'])).resolves.toEqual(new Map([['/www/no/such/a.php', { kind: 'missing' }]]));
      await expect(service.inspectTargets(['/www/locked/a.php'])).rejects.toThrow('550');
    });
  });
});
