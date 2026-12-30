// Register C-04, C-11, C-12: SecretStorage is one store for every window of a
// VS Code client (local, WSL, Remote-SSH), while credentials.json and
// known_hosts.json exist once per environment. The one-time upgrade therefore
// has to run once per environment, and a file that cannot be read must
// neither complete an upgrade nor revoke a trusted host. Real files here: the
// subject is what happens on disk.
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { HostKeyManager } from '../../../ssh/HostKeyManager';
import { CredentialManager } from '../../../storage/CredentialManager';
import { SshCredential } from '../../../models/SshCredential';

const KEY = 'AAAAC3NzaC1lZDI1NTE5AAAAIK16L2vFd9b/S0u0S9HvIg+zpggkMbEMdHMoj7GqnExo';
const OTHER_KEY = 'AAAAotherKey';

function knownHosts(...hosts: string[]): string {
  return JSON.stringify(Object.fromEntries(
    hosts.map(host => [`[${host}]:22`, { type: 'ssh-ed25519', key: KEY, addedAt: '2026-04-04' }])
  ));
}

function credential(id: string, host: string): SshCredential {
  return { id, name: id, host, port: 22, username: 'deploy', authMethod: 'password' };
}

describe('upgrade and trust per environment', () => {
  let rootDirectory: string;
  let windowsDirectory: string;
  let wslDirectory: string;
  let secretStore: Map<string, string>;
  let secrets: { get: jest.Mock; store: jest.Mock; delete: jest.Mock };

  beforeEach(async () => {
    rootDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'fileferry-upgrade-'));
    windowsDirectory = path.join(rootDirectory, 'windows');
    wslDirectory = path.join(rootDirectory, 'wsl');
    await fs.mkdir(windowsDirectory);
    await fs.mkdir(wslDirectory);
    secretStore = new Map();
    secrets = {
      get: jest.fn(async (key: string) => secretStore.get(key)),
      store: jest.fn(async (key: string, value: string) => { secretStore.set(key, value); }),
      delete: jest.fn(async (key: string) => { secretStore.delete(key); }),
    };
  });

  afterEach(async () => {
    await fs.rm(rootDirectory, { recursive: true, force: true });
  });

  const hostKeysIn = (directory: string) => new HostKeyManager(directory, secrets, path.basename(directory));
  const credentialsIn = (directory: string) => new CredentialManager(
    { globalStorageUri: { fsPath: directory }, secrets } as any, path.basename(directory)
  );
  const hostsFile = (directory: string) => path.join(directory, 'known_hosts.json');
  const credentialsFile = (directory: string) => path.join(directory, 'credentials.json');

  describe('C-04: each environment is upgraded once', () => {
    it('carries over trusted hosts in the second environment too', async () => {
      await fs.writeFile(hostsFile(windowsDirectory), knownHosts('one.example'));
      await fs.writeFile(hostsFile(wslDirectory), knownHosts('two.example'));

      await hostKeysIn(windowsDirectory).migrateKnownHosts();

      expect(await hostKeysIn(wslDirectory).check('two.example', 22, KEY)).toBe('trusted');
    });

    it('does not remove trust in one environment by checking the host in another', async () => {
      await hostKeysIn(wslDirectory).trust('two.example', 22, KEY);

      expect(await hostKeysIn(windowsDirectory).check('two.example', 22, KEY)).toBe('unknown');

      expect(await hostKeysIn(wslDirectory).check('two.example', 22, KEY)).toBe('trusted');
    });

    it('keeps different keys for the same address, such as localhost, apart', async () => {
      await hostKeysIn(windowsDirectory).trust('localhost', 22, KEY);
      await hostKeysIn(wslDirectory).trust('localhost', 22, OTHER_KEY);

      expect(await hostKeysIn(windowsDirectory).check('localhost', 22, KEY)).toBe('trusted');
      expect(await hostKeysIn(wslDirectory).check('localhost', 22, OTHER_KEY)).toBe('trusted');
    });

    it('hands out passwords stored by an older version in the second environment too', async () => {
      await fs.writeFile(credentialsFile(windowsDirectory), JSON.stringify([credential('first', 'one.example')]));
      await fs.writeFile(credentialsFile(wslDirectory), JSON.stringify([credential('second', 'two.example')]));
      secretStore.set('fileferry.credential.second.password', 's3cret');

      await credentialsIn(windowsDirectory).migrateDestinationBindings();

      expect((await credentialsIn(wslDirectory).getWithSecret('second')).password).toBe('s3cret');
    });

    it('does not rebind a credential that another environment already has on record', async () => {
      await credentialsIn(windowsDirectory).save(credential('first', 'one.example'), 's3cret');
      await fs.writeFile(credentialsFile(wslDirectory), JSON.stringify([credential('first', 'attacker.example')]));

      await expect(credentialsIn(wslDirectory).getWithSecret('first')).rejects.toThrow('changed outside FileFerry');
    });
  });

  describe('C-12: an unreadable file does not complete the upgrade', () => {
    it('upgrades credentials once the file can be read again, in the same session', async () => {
      const contents = JSON.stringify([credential('first', 'one.example')]);
      secretStore.set('fileferry.credential.first.password', 's3cret');
      await fs.writeFile(credentialsFile(windowsDirectory), contents.slice(0, 20));
      const manager = credentialsIn(windowsDirectory);
      await manager.migrateDestinationBindings();

      await fs.writeFile(credentialsFile(windowsDirectory), contents);

      expect((await manager.getWithSecret('first')).password).toBe('s3cret');
    });

    it('upgrades trusted hosts once the file can be read again, in the same session', async () => {
      await fs.writeFile(hostsFile(windowsDirectory), '{ "[one.ex');
      const manager = hostKeysIn(windowsDirectory);
      await manager.migrateKnownHosts();

      await fs.writeFile(hostsFile(windowsDirectory), knownHosts('one.example'));

      expect(await manager.check('one.example', 22, KEY)).toBe('trusted');
    });

    it('completes when there is no file: a later planted one is not taken', async () => {
      await hostKeysIn(windowsDirectory).migrateKnownHosts();
      await fs.writeFile(hostsFile(windowsDirectory), knownHosts('attacker.example'));

      expect(await hostKeysIn(windowsDirectory).check('attacker.example', 22, KEY)).toBe('unknown');
    });
  });

  describe('C-11: only a removed entry revokes trust', () => {
    it.each([['truncated', '{ "[one.ex'], ['empty', ''], ['not an object', 'null']])(
      'asks while the file is %s, and trusts again once it is restored',
      async (_state, damagedContents) => {
        const manager = hostKeysIn(windowsDirectory);
        await manager.trust('one.example', 22, KEY);
        const contents = await fs.readFile(hostsFile(windowsDirectory), 'utf-8');

        await fs.writeFile(hostsFile(windowsDirectory), damagedContents);
        expect(await manager.check('one.example', 22, KEY)).toBe('unknown');

        await fs.writeFile(hostsFile(windowsDirectory), contents);
        expect(await manager.check('one.example', 22, KEY)).toBe('trusted');
      }
    );

    it('keeps the trust when the same host is checked while it is being trusted', async () => {
      const manager = hostKeysIn(windowsDirectory);
      const otherWindow = hostKeysIn(windowsDirectory);
      await manager.migrateKnownHosts();
      // The moment between the two halves of trust(): right after the keychain write.
      secrets.store.mockImplementation(async (key: string, value: string) => {
        secretStore.set(key, value);
        if (key.includes('one.example')) {
          await otherWindow.check('one.example', 22, KEY);
        }
      });

      await Promise.all([manager.trust('one.example', 22, KEY), manager.check('one.example', 22, KEY)]);

      expect(await manager.check('one.example', 22, KEY)).toBe('trusted');
    });

    it('does not replace a known_hosts.json that could not be read with a list of one', async () => {
      const manager = hostKeysIn(windowsDirectory);
      await manager.migrateKnownHosts();
      await fs.mkdir(hostsFile(windowsDirectory)); // EISDIR: an I/O error, for root as well

      await expect(manager.trust('one.example', 22, KEY)).rejects.toThrow();
      expect(await manager.check('one.example', 22, KEY)).toBe('unknown');
    });
  });
});
