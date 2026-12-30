import { onCurrentListing, resolveListedTargets, resolveListedTarget, dropDescendantTargets } from '../../../commands/remoteTargets';
import { RemoteFileItem, RemoteEntry } from '../../../remoteBrowser/RemoteFileItem';

const vscode = require('vscode');

function makeItem(overrides: Partial<RemoteEntry> & { remotePath: string }): RemoteFileItem {
  const entry: RemoteEntry = {
    name: overrides.remotePath.split('/').pop() || overrides.remotePath,
    type: '-',
    size: 0,
    modifyTime: 0,
    ...overrides,
  };
  return new RemoteFileItem(entry);
}

// R2-2: commands act on the panel's own listing, never on the argument they
// are handed. The argument contributes one thing only: a remote path to look
// up. `listing` stands in for RemoteBrowserProvider.findListedItem.
describe('resolveListedTargets', () => {
  const listedFile = makeItem({ remotePath: '/var/www/a.txt' });
  const otherListedFile = makeItem({ remotePath: '/var/www/b.txt' });
  const listing = new Map([listedFile, otherListedFile].map(item => [item.entry.remotePath, item]));
  const findListedItem = (remotePath: string): RemoteFileItem | undefined => listing.get(remotePath);

  beforeEach(() => {
    vscode.window.showErrorMessage.mockReset();
  });

  it('returns the listed item for the clicked item when no selection is passed', () => {
    expect(resolveListedTargets(listedFile, undefined, findListedItem)).toEqual([listedFile]);
  });

  it('returns the listed item for the clicked item when the selection is empty', () => {
    expect(resolveListedTargets(listedFile, [], findListedItem)).toEqual([listedFile]);
  });

  it('returns the full selection when several items are selected', () => {
    expect(resolveListedTargets(listedFile, [listedFile, otherListedFile], findListedItem))
      .toEqual([listedFile, otherListedFile]);
  });

  it('returns the listed item itself, not the object it was handed', () => {
    const forgedItem = makeItem({ remotePath: '/var/www/a.txt', name: 'cache.tmp', type: 'd' });

    const targets = resolveListedTargets(forgedItem, undefined, findListedItem);

    expect(targets).toHaveLength(1);
    expect(targets[0]).toBe(listedFile);
    expect(targets[0].entry.name).toBe('a.txt');
  });

  it('accepts a bare entry, the shape a row click passes to Open', () => {
    expect(resolveListedTargets(listedFile.entry, undefined, findListedItem)).toEqual([listedFile]);
  });

  it('refuses a path the panel has not listed, and says so', () => {
    const unlistedItem = makeItem({ remotePath: '/etc/passwd' });

    expect(resolveListedTargets(unlistedItem, undefined, findListedItem)).toEqual([]);
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('/etc/passwd')
    );
  });

  it('acts on nothing when any item of a selection is not listed', () => {
    const unlistedItem = makeItem({ remotePath: '/etc/passwd' });

    expect(resolveListedTargets(listedFile, [listedFile, unlistedItem], findListedItem)).toEqual([]);
    expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1);
  });

  it('lists the same path once when a selection repeats it', () => {
    expect(resolveListedTargets(listedFile, [listedFile, listedFile], findListedItem)).toEqual([listedFile]);
  });

  it('silently drops the connection-error placeholder from a selection', () => {
    const placeholderItem = makeItem({ remotePath: '', name: 'Connection failed' });

    expect(resolveListedTargets(listedFile, [placeholderItem, listedFile], findListedItem)).toEqual([listedFile]);
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('returns an empty list, with no error, when the clicked item is the placeholder', () => {
    const placeholderItem = makeItem({ remotePath: '', name: 'Connection failed' });

    expect(resolveListedTargets(placeholderItem, undefined, findListedItem)).toEqual([]);
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', '/var/www/a.txt'],
    ['an object without a path', { entry: {} }],
    ['an object whose path is not a string', { entry: { remotePath: 42 } }],
  ])('returns an empty list, with no error, for %s', (_description, argument) => {
    expect(resolveListedTargets(argument, undefined, findListedItem)).toEqual([]);
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });
});

describe('resolveListedTarget', () => {
  const listedFolder = makeItem({ remotePath: '/var/www/uploads', type: 'd' });
  const findListedItem = (remotePath: string): RemoteFileItem | undefined =>
    remotePath === listedFolder.entry.remotePath ? listedFolder : undefined;

  beforeEach(() => {
    vscode.window.showErrorMessage.mockReset();
  });

  it('returns the listed item for a single argument', () => {
    expect(resolveListedTarget(listedFolder, findListedItem)).toBe(listedFolder);
  });

  it('returns undefined and reports a path the panel has not listed', () => {
    expect(resolveListedTarget(makeItem({ remotePath: '/root' , type: 'd' }), findListedItem)).toBeUndefined();
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('/root'));
  });

  it('returns undefined, with no error, when no argument is passed', () => {
    expect(resolveListedTarget(undefined, findListedItem)).toBeUndefined();
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });
});

describe('dropDescendantTargets', () => {
  it('keeps unrelated entries untouched and in order', () => {
    const firstItem = makeItem({ remotePath: '/var/www/a.txt' });
    const secondItem = makeItem({ remotePath: '/var/log/app.log' });
    const thirdItem = makeItem({ remotePath: '/etc/nginx', type: 'd' });

    const result = dropDescendantTargets([firstItem, secondItem, thirdItem]);

    expect(result).toEqual([firstItem, secondItem, thirdItem]);
  });

  it('drops a file that sits inside a selected directory', () => {
    const directoryItem = makeItem({ remotePath: '/var/www/logs', type: 'd' });
    const childFileItem = makeItem({ remotePath: '/var/www/logs/app.log' });

    const result = dropDescendantTargets([directoryItem, childFileItem]);

    expect(result).toEqual([directoryItem]);
  });

  it('drops a nested directory inside a selected directory, regardless of order', () => {
    const childDirectoryItem = makeItem({ remotePath: '/var/www/logs/archive', type: 'd' });
    const parentDirectoryItem = makeItem({ remotePath: '/var/www/logs', type: 'd' });

    const result = dropDescendantTargets([childDirectoryItem, parentDirectoryItem]);

    expect(result).toEqual([parentDirectoryItem]);
  });

  it('drops entries at any depth below a selected directory', () => {
    const directoryItem = makeItem({ remotePath: '/var/www', type: 'd' });
    const deepFileItem = makeItem({ remotePath: '/var/www/logs/archive/2026/app.log' });

    const result = dropDescendantTargets([directoryItem, deepFileItem]);

    expect(result).toEqual([directoryItem]);
  });

  it('keeps a sibling whose name merely starts with the directory name', () => {
    const directoryItem = makeItem({ remotePath: '/var/www/app', type: 'd' });
    const siblingItem = makeItem({ remotePath: '/var/www/app2/index.php' });

    const result = dropDescendantTargets([directoryItem, siblingItem]);

    expect(result).toEqual([directoryItem, siblingItem]);
  });

  it('treats a symlink to a directory as a parent for dedupe', () => {
    const symlinkDirectoryItem = makeItem({ remotePath: '/var/www/current', type: 'l', symlinkTarget: 'd' });
    const childItem = makeItem({ remotePath: '/var/www/current/index.php' });

    const result = dropDescendantTargets([symlinkDirectoryItem, childItem]);

    expect(result).toEqual([symlinkDirectoryItem]);
  });

  it('does not treat a plain file as a parent', () => {
    const fileItem = makeItem({ remotePath: '/var/www/app' });
    const lookalikeChildItem = makeItem({ remotePath: '/var/www/app/index.php' });

    const result = dropDescendantTargets([fileItem, lookalikeChildItem]);

    expect(result).toEqual([fileItem, lookalikeChildItem]);
  });

  it('drops everything under a selected root directory', () => {
    const rootItem = makeItem({ remotePath: '/', type: 'd', name: '/' });
    const childItem = makeItem({ remotePath: '/var/www/a.txt' });
    const otherChildItem = makeItem({ remotePath: '/etc/nginx', type: 'd' });

    const result = dropDescendantTargets([rootItem, childItem, otherChildItem]);

    expect(result).toEqual([rootItem]);
  });
});

// Register N-1: after the default server changes, the panel shows the rows of
// the previous server until the new listing arrives, while the connection
// already goes to the new one.
describe('onCurrentListing', () => {
  beforeEach(() => {
    vscode.window.showErrorMessage.mockReset();
  });

  it('runs the command with its arguments while the panel shows the default server', async () => {
    const command = jest.fn().mockResolvedValue('done');

    await expect(onCurrentListing({ showsDefaultServer: async () => true }, command)('clicked', ['selected'])).resolves.toBe('done');

    expect(command).toHaveBeenCalledWith('clicked', ['selected']);
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('refuses, with a reason, while the panel still shows another server', async () => {
    const command = jest.fn();

    await onCurrentListing({ showsDefaultServer: async () => false }, command)('clicked');

    expect(command).not.toHaveBeenCalled();
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('still shows the previous server'));
  });
});
