import { RemoteBrowserProvider } from '../../../remoteBrowser/RemoteBrowserProvider';
import { RemoteFileItem, RemoteEntry } from '../../../remoteBrowser/RemoteFileItem';
import { HostNotTrustedError } from '../../../ssh/connectErrors';

const mockConnection = {
  ensureConnected: jest.fn(),
  listDirectory: jest.fn(),
  resolveSymlinkTargets: jest.fn().mockResolvedValue(new Map()),
  downloadFile: jest.fn(),
  disconnect: jest.fn(),
  getRootPath: jest.fn().mockReturnValue('/var/www'),
  getCurrentServerId: jest.fn().mockReturnValue('server-a'),
  getDefaultServerId: jest.fn().mockResolvedValue('server-a'),
  onDidDisconnect: jest.fn(),
  onDidLoseRoute: jest.fn(),
};

describe('RemoteBrowserProvider', () => {
  let provider: RemoteBrowserProvider;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConnection.getRootPath.mockReturnValue('/var/www');
    provider = new RemoteBrowserProvider(mockConnection as any);
  });

  describe('getTreeItem', () => {
    it('returns the element directly', () => {
      const entry: RemoteEntry = {
        name: 'test.log',
        type: '-',
        size: 1024,
        modifyTime: 1710000000000,
        remotePath: '/var/www/test.log',
      };
      const item = new RemoteFileItem(entry);
      expect(provider.getTreeItem(item)).toBe(item);
    });
  });

  // Register N-1.
  describe('showsDefaultServer', () => {
    beforeEach(async () => {
      mockConnection.getDefaultServerId.mockResolvedValue('server-a');
      mockConnection.getCurrentServerId.mockReturnValue('server-a');
      mockConnection.listDirectory.mockResolvedValue([]);
    });
    afterEach(() => { mockConnection.getCurrentServerId.mockReturnValue('server-a'); });

    it('is true after listing the default server, an empty folder included', async () => {
      await provider.getChildren();
      expect(await provider.showsDefaultServer()).toBe(true);
    });

    it('is false from the moment the default changes until the new server is listed', async () => {
      await provider.getChildren();
      mockConnection.getDefaultServerId.mockResolvedValue('server-b');
      expect(await provider.showsDefaultServer()).toBe(false);

      // Connected to the new server, its listing still on the way.
      mockConnection.getCurrentServerId.mockReturnValue('server-b');
      expect(await provider.showsDefaultServer()).toBe(false);

      await provider.getChildren();
      expect(await provider.showsDefaultServer()).toBe(true);
    });

    it('leaves the answer to the command when nothing is listed', async () => {
      expect(await provider.showsDefaultServer()).toBe(true);
    });
  });

  // R2-2: the provider remembers what it listed, so commands can take their
  // targets from the panel instead of trusting the argument they are handed.
  describe('listed items (findListedItem)', () => {
    const fileEntry = (name: string) => ({ name, type: '-', size: 10, modifyTime: 0 });
    const folderEntry = (name: string) => ({ name, type: 'd', size: 0, modifyTime: 0 });

    it('returns the very item it rendered for a listed path', async () => {
      mockConnection.listDirectory.mockResolvedValue([fileEntry('index.php')]);

      const [renderedItem] = await provider.getChildren();

      expect(provider.findListedItem('/var/www/index.php')).toBe(renderedItem);
    });

    it('knows nothing before the first listing', () => {
      expect(provider.findListedItem('/var/www/index.php')).toBeUndefined();
    });

    it('returns undefined for a path it never listed', async () => {
      mockConnection.listDirectory.mockResolvedValue([fileEntry('index.php')]);
      await provider.getChildren();

      expect(provider.findListedItem('/etc/passwd')).toBeUndefined();
    });

    it('includes the items of an expanded folder', async () => {
      mockConnection.listDirectory.mockResolvedValueOnce([folderEntry('uploads')]);
      const [folderItem] = await provider.getChildren();
      mockConnection.listDirectory.mockResolvedValueOnce([fileEntry('photo.jpg')]);
      const [childItem] = await provider.getChildren(folderItem);

      expect(provider.findListedItem('/var/www/uploads/photo.jpg')).toBe(childItem);
      expect(provider.findListedItem('/var/www/uploads')).toBe(folderItem);
    });

    it('forgets an item that is gone when its folder is listed again', async () => {
      mockConnection.listDirectory.mockResolvedValueOnce([fileEntry('old.txt'), fileEntry('kept.txt')]);
      await provider.getChildren();
      mockConnection.listDirectory.mockResolvedValueOnce([fileEntry('kept.txt')]);
      await provider.getChildren();

      expect(provider.findListedItem('/var/www/old.txt')).toBeUndefined();
      expect(provider.findListedItem('/var/www/kept.txt')).toBeDefined();
    });

    it('keeps an expanded folder\'s items when only the root is listed again', async () => {
      mockConnection.listDirectory.mockResolvedValueOnce([folderEntry('uploads')]);
      const [folderItem] = await provider.getChildren();
      mockConnection.listDirectory.mockResolvedValueOnce([fileEntry('photo.jpg')]);
      await provider.getChildren(folderItem);
      mockConnection.listDirectory.mockResolvedValueOnce([folderEntry('uploads')]);
      await provider.getChildren();

      expect(provider.findListedItem('/var/www/uploads/photo.jpg')).toBeDefined();
    });

    it('never lists a placeholder row', async () => {
      mockConnection.ensureConnected.mockRejectedValueOnce(new Error('Connection refused'));

      await provider.getChildren();

      expect(provider.findListedItem('')).toBeUndefined();
    });

    it('forgets everything when the panel moves to another server', async () => {
      mockConnection.listDirectory.mockResolvedValue([fileEntry('index.php')]);
      await provider.getChildren();

      mockConnection.getCurrentServerId.mockReturnValue('server-b');
      mockConnection.listDirectory.mockResolvedValue([fileEntry('other.php')]);
      await provider.getChildren();

      expect(provider.findListedItem('/var/www/index.php')).toBeUndefined();
      expect(provider.findListedItem('/var/www/other.php')).toBeDefined();
      mockConnection.getCurrentServerId.mockReturnValue('server-a');
    });

    it('forgets everything on an explicit disconnect', async () => {
      mockConnection.listDirectory.mockResolvedValue([fileEntry('index.php')]);
      await provider.getChildren();

      await provider.suspend();

      expect(provider.findListedItem('/var/www/index.php')).toBeUndefined();
    });

    it('forgets everything when the root listing fails', async () => {
      mockConnection.listDirectory.mockResolvedValueOnce([fileEntry('index.php')]);
      await provider.getChildren();
      mockConnection.ensureConnected.mockRejectedValueOnce(new Error('Connection refused'));
      await provider.getChildren();

      expect(provider.findListedItem('/var/www/index.php')).toBeUndefined();
    });
  });

  describe('render interactivity (18a-1b)', () => {
    // A root render with no preceding gesture is a background connect: it
    // must never prompt. resume() (refresh command, placeholder click, set
    // default server) and navigateTo() mark the NEXT root render as a
    // gesture; the mark is consumed by that one render.
    it('a background root render connects with interactive:false', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);

      await provider.getChildren();

      expect(mockConnection.ensureConnected).toHaveBeenCalledWith({ interactive: false });
    });

    it('resume() makes the next root render interactive — once', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);

      provider.resume();
      await provider.getChildren();
      expect(mockConnection.ensureConnected).toHaveBeenCalledWith({ interactive: true });

      mockConnection.ensureConnected.mockClear();
      await provider.getChildren();
      expect(mockConnection.ensureConnected).toHaveBeenCalledWith({ interactive: false });
    });

    it('navigateTo() counts as a gesture too', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);

      provider.navigateTo('/var/www/html');
      await provider.getChildren();

      expect(mockConnection.ensureConnected).toHaveBeenCalledWith({ interactive: true });
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/www/html');
    });

    it('renders the "Host not verified — click to connect" placeholder when the background connect is refused', async () => {
      mockConnection.ensureConnected.mockRejectedValueOnce(new HostNotTrustedError('example.com', 22, 'unknown'));

      const children = await provider.getChildren();

      expect(children).toHaveLength(1);
      const row = children![0];
      expect(row.entry.name).toBe('Host not verified');
      expect(row.description).toBe('Click to connect');
      expect(row.contextValue).toBe('remotePlaceholder');
      expect(row.command?.command).toBe('fileferry.remoteBrowser.refresh');
      expect(row.entry.remotePath).toBe(''); // not a real entry — multi-target commands filter it
    });

    it('keeps the generic error row for other connect failures', async () => {
      mockConnection.ensureConnected.mockRejectedValueOnce(new Error('read ECONNRESET'));

      const children = await provider.getChildren();

      expect(children![0].entry.name).toBe('Connection failed');
    });
  });

  describe('getChildren', () => {
    it('lists rootPath when called with no element', async () => {
      mockConnection.listDirectory.mockResolvedValue([
        { name: 'index.html', type: '-', size: 1024, modifyTime: 1710000000000 },
      ]);

      const children = await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/www');
      expect(children).toHaveLength(1);
      expect(children![0]).toBeInstanceOf(RemoteFileItem);
      expect(children![0].entry.name).toBe('index.html');
    });

    it('passes the listing mode through to the entry, absent when the server did not report one', async () => {
      mockConnection.listDirectory.mockResolvedValue([
        { name: 'index.html', type: '-', size: 1024, modifyTime: 1710000000000, mode: '644' },
        { name: 'unknown.bin', type: '-', size: 10, modifyTime: 1710000000000 },
      ]);

      const children = await provider.getChildren();
      expect(children![0].entry.mode).toBe('644');
      expect(children![1].entry.mode).toBeUndefined();
    });

    it('lists directory contents when called with a directory item', async () => {
      const dirEntry: RemoteEntry = {
        name: 'logs',
        type: 'd',
        size: 4096,
        modifyTime: 1710000000000,
        remotePath: '/var/www/logs',
      };
      const dirItem = new RemoteFileItem(dirEntry);

      mockConnection.listDirectory.mockResolvedValue([
        { name: 'error.log', type: '-', size: 2048, modifyTime: 1710100000000 },
      ]);

      const children = await provider.getChildren(dirItem);
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/www/logs');
      expect(children).toHaveLength(1);
      expect(children![0].entry.name).toBe('error.log');
    });

    it('resolves symlink targets and sets symlinkTarget on entries', async () => {
      mockConnection.listDirectory.mockResolvedValue([
        { name: 'current', type: 'l', size: 11, modifyTime: 1710000000000 },
        { name: 'index.php', type: '-', size: 1024, modifyTime: 1710000000000 },
      ]);
      mockConnection.resolveSymlinkTargets.mockResolvedValue(new Map([['current', 'd']]));

      const children = await provider.getChildren();
      expect(mockConnection.resolveSymlinkTargets).toHaveBeenCalled();
      const symlinkItem = children!.find(c => c.entry.name === 'current')!;
      expect(symlinkItem.entry.symlinkTarget).toBe('d');
    });

    it('expands symlinked directories (lists children)', async () => {
      const symlinkDirEntry: RemoteEntry = {
        name: 'current',
        type: 'l',
        size: 11,
        modifyTime: 1710000000000,
        remotePath: '/var/www/current',
        symlinkTarget: 'd',
      };
      const dirItem = new RemoteFileItem(symlinkDirEntry);

      mockConnection.listDirectory.mockResolvedValue([
        { name: 'app.php', type: '-', size: 2048, modifyTime: 1710100000000 },
      ]);

      const children = await provider.getChildren(dirItem);
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/www/current');
      expect(children).toHaveLength(1);
      expect(children![0].entry.name).toBe('app.php');
    });

    it('returns empty array for symlink-to-file items', async () => {
      const symlinkFileEntry: RemoteEntry = {
        name: 'config.ini',
        type: 'l',
        size: 1024,
        modifyTime: 1710000000000,
        remotePath: '/var/www/config.ini',
        symlinkTarget: '-',
      };
      const fileItem = new RemoteFileItem(symlinkFileEntry);

      const children = await provider.getChildren(fileItem);
      expect(children).toEqual([]);
    });

    it('sorts symlinked directories with real directories', async () => {
      mockConnection.listDirectory.mockResolvedValue([
        { name: 'zebra.txt', type: '-', size: 100, modifyTime: 1710000000000 },
        { name: 'current', type: 'l', size: 11, modifyTime: 1710000000000 },
        { name: 'beta', type: 'd', size: 4096, modifyTime: 1710000000000 },
        { name: 'alpha.txt', type: '-', size: 200, modifyTime: 1710000000000 },
      ]);
      mockConnection.resolveSymlinkTargets.mockResolvedValue(new Map([['current', 'd']]));

      const children = await provider.getChildren();
      const names = children!.map(c => c.entry.name);
      // symlinked dir 'current' should sort with directories
      expect(names).toEqual(['beta', 'current', 'alpha.txt', 'zebra.txt']);
    });

    it('returns empty array for file items', async () => {
      const fileEntry: RemoteEntry = {
        name: 'test.log',
        type: '-',
        size: 1024,
        modifyTime: 1710000000000,
        remotePath: '/var/www/test.log',
      };
      const fileItem = new RemoteFileItem(fileEntry);

      const children = await provider.getChildren(fileItem);
      expect(children).toEqual([]);
    });

    it('sorts directories first, then alphabetically', async () => {
      mockConnection.listDirectory.mockResolvedValue([
        { name: 'zebra.txt', type: '-', size: 100, modifyTime: 1710000000000 },
        { name: 'beta', type: 'd', size: 4096, modifyTime: 1710000000000 },
        { name: 'alpha.txt', type: '-', size: 200, modifyTime: 1710000000000 },
        { name: 'alpha', type: 'd', size: 4096, modifyTime: 1710000000000 },
      ]);

      const children = await provider.getChildren();
      const names = children!.map(c => c.entry.name);
      expect(names).toEqual(['alpha', 'beta', 'alpha.txt', 'zebra.txt']);
    });

    it('returns placeholder when no server is configured', async () => {
      mockConnection.listDirectory.mockRejectedValue(new Error('No server configured'));

      const children = await provider.getChildren();
      expect(children).toHaveLength(1);
      expect(children![0].label).toMatch(/no server configured/i);
    });

    it('returns error placeholder on connection error', async () => {
      mockConnection.listDirectory.mockRejectedValue(new Error('Connection refused'));

      const children = await provider.getChildren();
      expect(children).toHaveLength(1);
      expect(children![0].label).toMatch(/connection failed/i);
    });

    it('returns permission denied placeholder', async () => {
      mockConnection.listDirectory.mockRejectedValue(new Error('Permission denied'));

      const children = await provider.getChildren();
      expect(children).toHaveLength(1);
      expect(children![0].label).toMatch(/permission denied/i);
    });

    it('connection error placeholder has reconnect command', async () => {
      mockConnection.listDirectory.mockRejectedValue(new Error('Connection refused'));

      const children = await provider.getChildren();
      expect(children![0].command).toEqual({
        command: 'fileferry.remoteBrowser.refresh',
        title: 'Retry connection',
      });
    });

    it('the error placeholder is NOT a remoteFile — no file context menu on it', async () => {
      mockConnection.listDirectory.mockRejectedValue(new Error('Connection refused'));

      const children = await provider.getChildren();
      // 'remoteFile' would match every file-scoped view/item/context clause
      // (Rename…, Duplicate…, Compare with Local, …) on a row that is not a
      // file. A distinct value matches none of them.
      expect(children![0].contextValue).toBe('remotePlaceholder');
    });

    it('permission denied placeholder has reconnect command', async () => {
      mockConnection.listDirectory.mockRejectedValue(new Error('Permission denied'));

      const children = await provider.getChildren();
      expect(children![0].command).toEqual({
        command: 'fileferry.remoteBrowser.refresh',
        title: 'Retry connection',
      });
    });

    it('no server configured placeholder has open settings command', async () => {
      mockConnection.listDirectory.mockRejectedValue(new Error('No server configured'));

      const children = await provider.getChildren();
      expect(children![0].command).toEqual({
        command: 'fileferry.openSettings',
        title: 'Open settings',
      });
    });
  });

  describe('refresh', () => {
    it('fires onDidChangeTreeData event', () => {
      const listener = jest.fn();
      provider.onDidChangeTreeData(listener);

      provider.refresh();
      expect(listener).toHaveBeenCalled();
    });
  });

  describe('navigateTo', () => {
    it('updates rootPath and fires refresh', async () => {
      const listener = jest.fn();
      provider.onDidChangeTreeData(listener);

      provider.navigateTo('/var/log');

      expect(listener).toHaveBeenCalled();
      // Verify next getChildren uses the new path
      mockConnection.listDirectory.mockResolvedValue([]);
      await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/log');
    });

    // Manual §K K7 (2026-09-03): a navigated path that cannot be listed used
    // to stick forever — every later render of every server retried it and
    // the panel stayed on "Connection failed" until Reload Window.
    it('drops a navigated path whose listing fails, so the next render is back at the root', async () => {
      provider.navigateTo('/var/www/k7 dir');
      mockConnection.listDirectory.mockRejectedValueOnce(new Error('list: No such file /var/www/k7 dir'));

      const rows = await provider.getChildren();
      expect(rows[0].label).toBe('Connection failed');

      mockConnection.listDirectory.mockResolvedValue([]);
      await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenLastCalledWith('/var/www');
    });

    it('keeps the navigated path when the connect itself failed (the path was never tried)', async () => {
      provider.navigateTo('/var/log');
      mockConnection.ensureConnected.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

      await provider.getChildren();

      mockConnection.listDirectory.mockResolvedValue([]);
      await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenLastCalledWith('/var/log');
    });

    it('forgets the navigated path when the panel moves to another server', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      provider.navigateTo('/var/log');
      await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenLastCalledWith('/var/log');

      mockConnection.getCurrentServerId.mockReturnValue('server-b');
      await provider.getChildren();

      expect(mockConnection.listDirectory).toHaveBeenLastCalledWith('/var/www');
    });

    it('keeps the navigated path across a reconnect to the same server (idle timeout)', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      provider.navigateTo('/var/log');
      await provider.getChildren();

      await mockConnection.disconnect();
      await provider.getChildren();

      expect(mockConnection.listDirectory).toHaveBeenLastCalledWith('/var/log');
    });
  });

  describe('onDidChangePath', () => {
    it('fires with the browsed path after root getChildren', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      const pathListener = jest.fn();
      provider.onDidChangePath(pathListener);

      await provider.getChildren();
      expect(pathListener).toHaveBeenCalledWith('/var/www');
    });

    it('fires with navigated path after navigateTo', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      const pathListener = jest.fn();
      provider.onDidChangePath(pathListener);

      provider.navigateTo('/var/log');
      await provider.getChildren();
      expect(pathListener).toHaveBeenCalledWith('/var/log');
    });

    it('does not fire for child directory expansion', async () => {
      const dirEntry: RemoteEntry = {
        name: 'logs',
        type: 'd',
        size: 4096,
        modifyTime: 1710000000000,
        remotePath: '/var/www/logs',
      };
      const dirItem = new RemoteFileItem(dirEntry);
      mockConnection.listDirectory.mockResolvedValue([]);
      const pathListener = jest.fn();
      provider.onDidChangePath(pathListener);

      await provider.getChildren(dirItem);
      expect(pathListener).not.toHaveBeenCalled();
    });

    it('fires empty string on error', async () => {
      mockConnection.listDirectory.mockRejectedValue(new Error('Connection refused'));
      const pathListener = jest.fn();
      provider.onDidChangePath(pathListener);

      await provider.getChildren();
      expect(pathListener).toHaveBeenCalledWith('');
    });
  });

  describe('getCurrentPath (feature 32b — view-title create commands)', () => {
    it('returns null before anything has been listed', () => {
      expect(provider.getCurrentPath()).toBeNull();
    });

    it('returns the browsed path after a root listing', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);

      await provider.getChildren();
      expect(provider.getCurrentPath()).toBe('/var/www');
    });

    it('returns the navigated path after navigateTo + listing', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);

      provider.navigateTo('/var/log');
      await provider.getChildren();
      expect(provider.getCurrentPath()).toBe('/var/log');
    });

    it('is not changed by child directory expansion', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      await provider.getChildren();

      const dirEntry: RemoteEntry = {
        name: 'logs',
        type: 'd',
        size: 4096,
        modifyTime: 1710000000000,
        remotePath: '/var/www/logs',
      };
      await provider.getChildren(new RemoteFileItem(dirEntry));
      expect(provider.getCurrentPath()).toBe('/var/www');
    });

    it('returns null again after a failed root listing', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      await provider.getChildren();

      mockConnection.listDirectory.mockRejectedValue(new Error('Connection refused'));
      await provider.getChildren();
      expect(provider.getCurrentPath()).toBeNull();
    });
  });

  describe('route eviction (18a-2b, Q34)', () => {
    it('a lost route drops the panel to the Disconnected/click-to-reconnect state', async () => {
      const registration = (mockConnection.onDidLoseRoute as jest.Mock).mock.calls[0];
      expect(registration).toBeDefined();
      const listener = registration[0] as (key: string) => void;

      listener('jump@bastion.example.com:2222');
      await Promise.resolve(); // let the async suspend settle

      expect(mockConnection.disconnect).toHaveBeenCalled();
      const children = await provider.getChildren();
      expect(children).toHaveLength(1);
      expect(children![0].label).toBe('Disconnected');
    });
  });

  describe('disconnect suspension (feature 33a)', () => {
    it('suspend disconnects the connection and fires a tree refresh', async () => {
      const listener = jest.fn();
      provider.onDidChangeTreeData(listener);

      await provider.suspend();

      expect(mockConnection.disconnect).toHaveBeenCalled();
      expect(listener).toHaveBeenCalled();
    });

    it('while suspended, a root listing shows the Disconnected placeholder and never touches the connection', async () => {
      await provider.suspend();

      const children = await provider.getChildren();

      expect(children).toHaveLength(1);
      expect(children![0].label).toBe('Disconnected');
      expect(children![0].entry.remotePath).toBe('');
      expect(mockConnection.ensureConnected).not.toHaveBeenCalled();
      expect(mockConnection.listDirectory).not.toHaveBeenCalled();
    });

    it('the Disconnected placeholder is wired to the refresh command', async () => {
      await provider.suspend();

      const children = await provider.getChildren();

      expect(children![0].command).toEqual({
        command: 'fileferry.remoteBrowser.refresh',
        title: 'Reconnect',
      });
    });

    it('the Disconnected placeholder is NOT a remoteFile — no file context menu on it', async () => {
      await provider.suspend();

      const children = await provider.getChildren();

      expect(children![0].contextValue).toBe('remotePlaceholder');
    });

    it('suspend clears the current path and announces it', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      await provider.getChildren();
      expect(provider.getCurrentPath()).toBe('/var/www');

      const pathListener = jest.fn();
      provider.onDidChangePath(pathListener);
      await provider.suspend();
      await provider.getChildren();

      expect(provider.getCurrentPath()).toBeNull();
      expect(pathListener).toHaveBeenCalledWith('');
    });

    it('internal refresh while suspended stays disconnected', async () => {
      await provider.suspend();

      provider.refresh();
      const children = await provider.getChildren();

      expect(children![0].label).toBe('Disconnected');
      expect(mockConnection.ensureConnected).not.toHaveBeenCalled();
    });

    it('resume reconnects on the next listing', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      await provider.suspend();

      provider.resume();
      await provider.getChildren();

      expect(mockConnection.ensureConnected).toHaveBeenCalled();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/www');
    });

    it('navigateTo clears suspension and lists the navigated path', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);
      await provider.suspend();

      provider.navigateTo('/var/log');
      await provider.getChildren();

      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/log');
    });

    it('a connection-side disconnect (idle timeout) does not suspend the provider', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);

      // The idle timer lives in the connection and never touches the
      // provider — a later listing must transparently reconnect.
      await mockConnection.disconnect();

      await provider.getChildren();

      expect(mockConnection.ensureConnected).toHaveBeenCalled();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/www');
    });
  });

  describe('dynamic root path', () => {
    it('resolves root path after connecting on initial load', async () => {
      // Simulate: getRootPath returns '/' before ensureConnected, '/var/www' after
      mockConnection.getRootPath.mockReturnValue('/');
      mockConnection.ensureConnected.mockImplementation(async () => {
        mockConnection.getRootPath.mockReturnValue('/var/www');
      });
      mockConnection.listDirectory.mockResolvedValue([]);

      const freshProvider = new RemoteBrowserProvider(mockConnection as any);
      await freshProvider.getChildren();
      // Should use the post-connection root path, not '/'
      expect(mockConnection.ensureConnected).toHaveBeenCalled();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/www');
    });

    it('picks up updated rootPath from connection on refresh', async () => {
      mockConnection.ensureConnected.mockReset();
      mockConnection.getRootPath.mockReturnValue('/var/www');
      mockConnection.listDirectory.mockResolvedValue([]);

      // Initially uses /var/www
      await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/www');

      // Server changes, connection now returns different root
      mockConnection.getRootPath.mockReturnValue('/home/deploy/myapp');
      provider.refresh();

      await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/home/deploy/myapp');
    });

    it('does not override user navigateTo path on refresh', async () => {
      mockConnection.listDirectory.mockResolvedValue([]);

      // User explicitly navigates
      provider.navigateTo('/var/log');
      await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/log');

      // Refresh should keep user's path, not reset to connection root
      mockConnection.getRootPath.mockReturnValue('/var/www');
      provider.refresh();
      await provider.getChildren();
      expect(mockConnection.listDirectory).toHaveBeenCalledWith('/var/log');
    });
  });
});
