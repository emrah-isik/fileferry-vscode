import { environmentIdentifier } from '../../../storage/environmentIdentifier';

const STORAGE = '/home/user/.vscode-server/data/User/globalStorage/esidevlabs.fileferry';

describe('environmentIdentifier', () => {
  it('is stable for the same environment', () => {
    expect(environmentIdentifier('wsl', STORAGE, () => 'machine-1')).toBe(environmentIdentifier('wsl', STORAGE, () => 'machine-1'));
  });

  it('separates remote machines that use the same path', () => {
    expect(environmentIdentifier('ssh-remote', STORAGE, () => 'machine-1'))
      .not.toBe(environmentIdentifier('ssh-remote', STORAGE, () => 'machine-2'));
  });

  it('separates a local window from a remote one, and different storage folders', () => {
    const local = environmentIdentifier(undefined, STORAGE, () => 'machine-1');
    expect(local).not.toBe(environmentIdentifier('wsl', STORAGE, () => 'machine-1'));
    expect(local).not.toBe(environmentIdentifier(undefined, '/other', () => 'machine-1'));
  });

  it('does not depend on the machine id in a local window, so the upgrade cannot be reopened by changing it', () => {
    expect(environmentIdentifier(undefined, STORAGE, () => 'machine-1')).toBe(environmentIdentifier(undefined, STORAGE, () => 'machine-2'));
  });

  it('works where there is no machine id', () => {
    const unavailable = () => { throw new Error('ENOENT'); };
    expect(environmentIdentifier('ssh-remote', STORAGE, unavailable)).toBe(environmentIdentifier('ssh-remote', STORAGE, unavailable));
  });
});
