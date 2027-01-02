import { findLinkedItems, findLinks, uploadReplacesLinks } from '../../../services/remoteLinks';

const target = { type: 'ftp', host: 'h', port: 21, username: 'u', authMethod: 'password', password: 'p' } as any;
const item = (name: string) => ({ localPath: `/workspace/${name}`, remotePath: `/www/${name}` });

describe('remote links (register B-03)', () => {
  it('concerns every protocol but SFTP', () => {
    expect(uploadReplacesLinks('sftp')).toBe(false);
    expect((['ftp', 'ftps', 'ftps-implicit'] as const).map(uploadReplacesLinks)).toEqual([true, true, true]);
  });

  it('finds links with one listing per folder', async () => {
    const list = jest.fn(async (directory: string) => (directory === '/www'
      ? [{ name: '.env', type: 'l' }, { name: 'a.php', type: '-' }]
      : [{ name: '.env', type: '-' }]));
    const links = await findLinks(list, ['/www/.env', '/www/a.php', '/www/new.php', '/www/sub/.env']);
    expect([...links]).toEqual(['/www/.env']);
    expect(list.mock.calls.map(call => call[0])).toEqual(['/www', '/www/sub']);
  });

  it('finds none in a folder that cannot be listed', async () => {
    await expect(findLinks(async () => { throw new Error('550'); }, ['/www/a.php'])).resolves.toEqual(new Set());
  });

  it('looks over its own connection, closes it, and passes on whether it may prompt', async () => {
    const transfer = {
      connect: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      listDirectoryDetailed: jest.fn().mockResolvedValue([{ name: 'b', type: 'l' }]),
    };
    await expect(findLinkedItems(transfer as any, [item('a'), item('b')], target, { interactive: false }))
      .resolves.toEqual([item('b')]);
    expect(transfer.connect).toHaveBeenCalledWith(target, expect.objectContaining({ password: 'p' }), { interactive: false });
    expect(transfer.disconnect).toHaveBeenCalledTimes(1);
  });

  it('does not connect without items', async () => {
    const transfer = { connect: jest.fn() };
    await expect(findLinkedItems(transfer as any, [], target)).resolves.toEqual([]);
    expect(transfer.connect).not.toHaveBeenCalled();
  });
});
