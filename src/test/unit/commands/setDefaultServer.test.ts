import * as vscode from 'vscode';
import { makeSetDefaultServerHandler } from '../../../commands/setDefaultServer';
import { ServerItem } from '../../../remoteBrowser/ServerItem';
import type { ProjectServer } from '../../../models/ProjectConfig';

const server = {
  id: 'server-1',
  type: 'sftp',
  credentialId: 'credential-1',
  credentialName: 'Deploy',
  rootPath: '/var/www',
  mappings: [],
  excludedPaths: [],
} as ProjectServer;

describe('set default server command', () => {
  const configManager = {
    getServerById: jest.fn(async (id: string) => (id === server.id ? { name: 'Production', server } : undefined)),
    setDefaultServer: jest.fn(async () => undefined),
  };
  const onDefaultChanged = jest.fn();
  const handler = makeSetDefaultServerHandler({ configManager, onDefaultChanged });

  beforeEach(() => jest.clearAllMocks());

  it('stores the id a click on the server row passes', async () => {
    await handler('server-1');

    expect(configManager.setDefaultServer).toHaveBeenCalledWith('server-1');
    expect(onDefaultChanged).toHaveBeenCalledTimes(1);
  });

  it('stores only the id when the context menu passes the tree item', async () => {
    await handler(new ServerItem({ serverName: 'Production', server, credential: undefined, isDefault: false }));

    expect(configManager.setDefaultServer).toHaveBeenCalledWith('server-1');
    expect(onDefaultChanged).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no argument', undefined],
    ['null', null],
    ['an object without an id', { label: 'Production' }],
    ['an id that is not a string', { serverId: { id: 'server-1' } }],
    ['the id of an unknown server', 'server-2'],
  ])('writes nothing and reports an error for %s', async (_kind, argument) => {
    await handler(argument);

    expect(configManager.setDefaultServer).not.toHaveBeenCalled();
    expect(onDefaultChanged).not.toHaveBeenCalled();
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('FileFerry: Server not found.');
  });
});
