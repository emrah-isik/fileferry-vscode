// Finding R2-1, second half: known_hosts.json is a plain file in global
// storage. Whoever could write it could pre-trust another host's key, which
// removed the unknown-host prompt that stands between a redirected SFTP
// credential and its password. Trusted keys now live in SecretStorage and the
// file no longer decides anything.
import { HostKeyManager } from '../../../ssh/HostKeyManager';

jest.mock('fs/promises', () => ({
  readFile: jest.fn(),
  writeFile: jest.fn().mockResolvedValue(undefined),
  mkdir: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../storage/atomicJsonFile', () => ({
  ...jest.requireActual('../../../storage/atomicJsonFile'),
  writeFileAtomically: async (filePath: string, contents: string) => {
    const mockedFs = jest.requireMock('fs/promises');
    await mockedFs.mkdir(jest.requireActual('path').dirname(filePath), { recursive: true });
    await mockedFs.writeFile(filePath, contents, 'utf-8');
  },
}));

import * as fs from 'fs/promises';
const mockReadFile = fs.readFile as jest.Mock;
const mockWriteFile = fs.writeFile as jest.Mock;

const STORAGE_DIR = '/fake/global-storage';
const TRUSTED_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIK16L2vFd9b/S0u0S9HvIg+zpggkMbEMdHMoj7GqnExo';
const PLANTED_KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIPlantedKeyPlantedKeyPlantedKeyPlantedKeyPlant';

// The file on disk is whatever was written last, unless a test replaces it:
// that replacement is the edit made behind FileFerry's back.
let knownHostsFile: string | undefined;
let secretStore: Map<string, string>;

function makeSecrets() {
  return {
    get: jest.fn(async (key: string) => secretStore.get(key)),
    store: jest.fn(async (key: string, value: string) => { secretStore.set(key, value); }),
    delete: jest.fn(async (key: string) => { secretStore.delete(key); }),
  };
}

function tamper(change: (knownHosts: Record<string, { type: string; key: string; addedAt: string }>) => void): void {
  const knownHosts = JSON.parse(knownHostsFile as string);
  change(knownHosts);
  knownHostsFile = JSON.stringify(knownHosts);
}

describe('R2-1: trusted host keys cannot be planted in known_hosts.json', () => {
  let hostKeys: HostKeyManager;

  beforeEach(() => {
    jest.clearAllMocks();
    knownHostsFile = undefined;
    secretStore = new Map();
    mockWriteFile.mockImplementation(async (_filePath: string, contents: string) => {
      knownHostsFile = contents;
    });
    mockReadFile.mockImplementation(async () => {
      if (knownHostsFile === undefined) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return knownHostsFile;
    });
    hostKeys = new HostKeyManager(STORAGE_DIR, makeSecrets(), 'test-environment');
  });

  it('does not trust an entry that was added to known_hosts.json directly', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);
    tamper(knownHosts => {
      knownHosts['[attacker.example.net]:22'] = { type: 'ssh-ed25519', key: PLANTED_KEY, addedAt: '2026-12-24' };
    });

    expect(await hostKeys.check('attacker.example.net', 22, PLANTED_KEY)).not.toBe('trusted');
  });

  it('does not trust a key that replaced a trusted one in known_hosts.json directly', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);
    tamper(knownHosts => { knownHosts['[prod.example.com]:22'].key = PLANTED_KEY; });

    expect(await hostKeys.check('prod.example.com', 22, PLANTED_KEY)).not.toBe('trusted');
  });

  // Guard: passes today and must still pass after the fix.
  it('still trusts a key accepted through trust()', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);

    expect(await hostKeys.check('prod.example.com', 22, TRUSTED_KEY)).toBe('trusted');
  });

  it('reports a replaced key as changed, so the strong warning is shown, not the first-connect prompt', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);
    tamper(knownHosts => { knownHosts['[prod.example.com]:22'].key = PLANTED_KEY; });

    expect(await hostKeys.check('prod.example.com', 22, PLANTED_KEY)).toBe('changed');
  });

  // The documented way to be asked again about a host. The file can take
  // trust away; it can never grant it.
  it('asks again about a host whose entry was removed from known_hosts.json', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);
    knownHostsFile = '{}';

    expect(await hostKeys.check('prod.example.com', 22, TRUSTED_KEY)).toBe('unknown');
  });

  it('makes a removal final once seen: writing the entry back into the file does not restore the trust', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);
    const fileWithEntry = knownHostsFile;
    knownHostsFile = '{}';
    expect(await hostKeys.check('prod.example.com', 22, TRUSTED_KEY)).toBe('unknown');

    knownHostsFile = fileWithEntry;

    expect(await hostKeys.check('prod.example.com', 22, TRUSTED_KEY)).toBe('unknown');
  });

  it('ignores an older key written back into the file after the user accepted a new one', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);
    await hostKeys.trust('prod.example.com', 22, PLANTED_KEY); // key rotated, user accepted the new one
    tamper(knownHosts => { knownHosts['[prod.example.com]:22'].key = TRUSTED_KEY; });

    expect(await hostKeys.check('prod.example.com', 22, TRUSTED_KEY)).toBe('changed');
  });

  it('keeps the trust across sessions and windows: a new instance on the same keychain agrees', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);

    const otherWindow = new HostKeyManager(STORAGE_DIR, makeSecrets(), 'test-environment');

    expect(await otherWindow.check('prod.example.com', 22, TRUSTED_KEY)).toBe('trusted');
    expect(await otherWindow.check('prod.example.com', 22, PLANTED_KEY)).toBe('changed');
  });

  it('still writes known_hosts.json as a readable record', async () => {
    await hostKeys.trust('prod.example.com', 22, TRUSTED_KEY);

    expect(JSON.parse(knownHostsFile as string)['[prod.example.com]:22'].key).toBe(TRUSTED_KEY);
  });

  describe('upgrade from a version that trusted the file', () => {
    beforeEach(() => {
      // State left by 0.16.1: the file, and nothing in the keychain.
      knownHostsFile = JSON.stringify({
        '[prod.example.com]:22': { type: 'ssh-ed25519', key: TRUSTED_KEY, addedAt: '2026-04-04' },
        '[bastion.example.com]:2222': { type: 'ssh-unknown', key: 'AAAAoldKeyFromBefore0141', addedAt: '2026-03-01' },
      });
    });

    it('keeps every host trusted that the file trusted at upgrade, with no new prompt', async () => {
      expect(await hostKeys.check('prod.example.com', 22, TRUSTED_KEY)).toBe('trusted');
      expect(await hostKeys.check('bastion.example.com', 2222, 'AAAAoldKeyFromBefore0141')).toBe('trusted');
    });

    it('takes the file once: an entry planted after the upgrade is not trusted', async () => {
      await hostKeys.migrateKnownHosts();
      tamper(knownHosts => {
        knownHosts['[attacker.example.net]:22'] = { type: 'ssh-ed25519', key: PLANTED_KEY, addedAt: '2026-12-24' };
      });

      expect(await hostKeys.check('attacker.example.net', 22, PLANTED_KEY)).toBe('unknown');
    });

    it('does not take the file a second time in a later session', async () => {
      await hostKeys.migrateKnownHosts();
      tamper(knownHosts => {
        knownHosts['[attacker.example.net]:22'] = { type: 'ssh-ed25519', key: PLANTED_KEY, addedAt: '2026-12-24' };
      });

      const laterSession = new HostKeyManager(STORAGE_DIR, makeSecrets(), 'test-environment');
      await laterSession.migrateKnownHosts();

      expect(await laterSession.check('attacker.example.net', 22, PLANTED_KEY)).toBe('unknown');
    });

    it('does not overwrite a key the keychain already holds for a host', async () => {
      secretStore.set('fileferry.knownHost.test-environment.[prod.example.com]:22', 'AAAAkeychainWins');

      await hostKeys.migrateKnownHosts();

      expect(await hostKeys.check('prod.example.com', 22, TRUSTED_KEY)).toBe('changed');
    });

    it('does not rewrite known_hosts.json', async () => {
      await hostKeys.migrateKnownHosts();

      expect(mockWriteFile).not.toHaveBeenCalled();
    });

    it('survives a file that is not valid JSON: nothing is trusted, nothing throws', async () => {
      knownHostsFile = '{ not json';

      expect(await hostKeys.check('prod.example.com', 22, TRUSTED_KEY)).toBe('unknown');
    });
  });
});
