// Finding R2-1: a stored secret was not bound to its destination.
// credentials.json is a plain file in global storage; whoever can write it
// could point a stored password at another host. The destination a secret was
// saved for now lives next to the secret in SecretStorage, and the secret is
// withheld when the file no longer matches it. (Trusted host keys, the other
// half of R2-1: trustedHostKeyIntegrity.test.ts.)
import * as path from 'path';
import { CredentialManager, CredentialDestinationChangedError } from '../../../storage/CredentialManager';
import { SshCredential } from '../../../models/SshCredential';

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

const secretStore = new Map<string, string>();
const mockContext = {
  globalStorageUri: { fsPath: STORAGE_DIR },
  secrets: {
    store: jest.fn(async (key: string, value: string) => { secretStore.set(key, value); }),
    get: jest.fn(async (key: string) => secretStore.get(key)),
    delete: jest.fn(async (key: string) => { secretStore.delete(key); }),
  },
} as any;

const credentialFixture: SshCredential = {
  id: 'cred-1',
  name: 'Production',
  host: 'prod.example.com',
  port: 22,
  username: 'deploy',
  authMethod: 'password',
};

// The file on disk is whatever was written last, unless a test replaces it:
// that replacement is the edit made behind FileFerry's back.
let fileContents: Map<string, string>;

function lastWrittenJson(fileName: string): string {
  const contents = fileContents.get(fileName);
  if (contents === undefined) {
    throw new Error(`${fileName} does not exist`);
  }
  return contents;
}

// Edits one entry of credentials.json behind FileFerry's back.
function tamper(change: (credential: SshCredential) => void, index = 0): void {
  const credentials = JSON.parse(lastWrittenJson('credentials.json')) as SshCredential[];
  change(credentials[index]);
  fileContents.set('credentials.json', JSON.stringify(credentials));
}

async function passwordHandedOut(manager: CredentialManager, id: string): Promise<string | undefined> {
  try {
    return (await manager.getWithSecret(id)).password;
  } catch {
    return undefined;
  }
}

describe('R2-1: stored secrets are bound to their destination', () => {
  let manager: CredentialManager;

  beforeEach(() => {
    jest.clearAllMocks();
    secretStore.clear();
    fileContents = new Map();
    mockWriteFile.mockImplementation(async (filePath: string, contents: string) => {
      fileContents.set(path.basename(String(filePath)), contents);
    });
    mockReadFile.mockImplementation(async (filePath: string) => {
      const contents = fileContents.get(path.basename(String(filePath)));
      if (contents === undefined) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return contents;
    });
    manager = new CredentialManager(mockContext, 'test-environment');
  });

  describe('credential destination', () => {
    it.each([
      ['host', { host: 'attacker.example.net' }],
      ['port', { port: 2222 }],
      ['username', { username: 'root' }],
    ])('withholds the password when the %s was changed in credentials.json directly', async (_field, change) => {
      await manager.save(credentialFixture, 's3cret');

      const tampered = JSON.parse(lastWrittenJson('credentials.json')) as SshCredential[];
      Object.assign(tampered[0], change);
      fileContents.set('credentials.json', JSON.stringify(tampered));

      expect(await passwordHandedOut(manager, 'cred-1')).toBeUndefined();
    });

    it('withholds the key passphrase when the host was changed in credentials.json directly', async () => {
      await manager.save({ ...credentialFixture, authMethod: 'key', privateKeyPath: '/home/u/.ssh/id' }, undefined, 'phrase');

      const tampered = JSON.parse(lastWrittenJson('credentials.json')) as SshCredential[];
      tampered[0].host = 'attacker.example.net';
      fileContents.set('credentials.json', JSON.stringify(tampered));

      const passphrase = await manager.getWithSecret('cred-1').then(
        credential => credential.passphrase,
        () => undefined
      );
      expect(passphrase).toBeUndefined();
    });

    // Guards for the points of attention: these pass today and must still
    // pass after the fix.
    it('keeps handing out the password after the destination is changed through save()', async () => {
      await manager.save(credentialFixture, 's3cret');
      await manager.save({ ...credentialFixture, host: 'new-prod.example.com', port: 2200 });

      const credential = await manager.getWithSecret('cred-1');
      expect(credential.host).toBe('new-prod.example.com');
      expect(credential.password).toBe('s3cret');
    });

    it('keeps handing out a password stored by an earlier version, with no re-entry', async () => {
      // State left by 0.16.1: the file and the secret, nothing else.
      fileContents.set('credentials.json', JSON.stringify([credentialFixture]));
      secretStore.set('fileferry.credential.cred-1.password', 's3cret');

      expect(await passwordHandedOut(manager, 'cred-1')).toBe('s3cret');
    });

    it('withholds the password when a literal host was turned into an ssh config alias directly', async () => {
      await manager.save(credentialFixture, 's3cret');
      tamper(credential => { credential.useSshConfig = true; });

      expect(await passwordHandedOut(manager, 'cred-1')).toBeUndefined();
    });

    it('explains the refusal: names the credential and both destinations, never the secret', async () => {
      await manager.save(credentialFixture, 's3cret');
      tamper(credential => { credential.host = 'attacker.example.net'; });

      const error = await manager.getWithSecret('cred-1').catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CredentialDestinationChangedError);
      const refusal = error as CredentialDestinationChangedError;
      expect(refusal.credentialId).toBe('cred-1');
      expect(refusal.message).toContain('Production');
      expect(refusal.message).toContain('deploy@prod.example.com:22');
      expect(refusal.message).toContain('deploy@attacker.example.net:22');
      expect(refusal.message).toContain('SSH Credentials');
      expect(refusal.message).not.toContain('s3cret');
    });

    it('announces a refusal to subscribers, so it is visible even where the caller swallows the error', async () => {
      await manager.save(credentialFixture, 's3cret');
      tamper(credential => { credential.host = 'attacker.example.net'; });
      const listener = jest.fn();
      manager.onDidWithholdSecret(listener);

      await manager.getWithSecret('cred-1').catch(() => undefined);

      expect(listener).toHaveBeenCalledWith(expect.objectContaining({
        id: 'cred-1',
        message: expect.stringContaining('attacker.example.net'),
      }));
    });

    it.each([
      ['name', { name: 'Renamed' }],
      ['authMethod', { authMethod: 'keyboard-interactive' }],
      ['privateKeyPath', { privateKeyPath: '/home/u/.ssh/other' }],
      ['jumpHosts', { jumpHosts: ['hop-1'] }],
    ])('still hands out the password when only the %s was changed directly', async (_field, change) => {
      await manager.save(credentialFixture, 's3cret');
      tamper(credential => { Object.assign(credential, change); });

      expect(await passwordHandedOut(manager, 'cred-1')).toBe('s3cret');
    });

    it('does not refuse a credential that has no stored secret (agent or unencrypted key)', async () => {
      await manager.save({ ...credentialFixture, authMethod: 'agent' });
      tamper(credential => { credential.host = 'other.example.com'; });

      const credential = await manager.getWithSecret('cred-1');

      expect(credential.host).toBe('other.example.com');
      expect(credential.password).toBeUndefined();
    });

    it('accepts the file again after the changed destination is saved through save()', async () => {
      await manager.save(credentialFixture, 's3cret');
      tamper(credential => { credential.host = 'moved.example.com'; });
      expect(await passwordHandedOut(manager, 'cred-1')).toBeUndefined();

      // The user checks the credential screen and presses Save, password left blank.
      await manager.save({ ...credentialFixture, host: 'moved.example.com' });

      expect(await passwordHandedOut(manager, 'cred-1')).toBe('s3cret');
    });

    it('forgets the destination when the credential is deleted', async () => {
      await manager.save(credentialFixture, 's3cret');
      await manager.delete('cred-1');

      expect([...secretStore.keys()].filter(key => key.includes('cred-1'))).toEqual([]);
    });
  });

  describe('upgrade from a version without destinations', () => {
    const otherCredential: SshCredential = { ...credentialFixture, id: 'cred-2', name: 'Staging', host: 'staging.example.com' };

    beforeEach(() => {
      // State left by 0.16.1: the file and the secrets, nothing else.
      fileContents.set('credentials.json', JSON.stringify([credentialFixture, otherCredential]));
      secretStore.set('fileferry.credential.cred-1.password', 's3cret');
      secretStore.set('fileferry.credential.cred-2.password', 'other-secret');
    });

    it('records the destination of every stored credential once, from the file as it is at upgrade', async () => {
      await manager.migrateDestinationBindings();
      tamper(credential => { credential.host = 'attacker.example.net'; }, 1);

      expect(await passwordHandedOut(manager, 'cred-1')).toBe('s3cret');
      expect(await passwordHandedOut(manager, 'cred-2')).toBeUndefined();
    });

    it('migrates on first use as well, without an explicit call', async () => {
      expect(await passwordHandedOut(manager, 'cred-1')).toBe('s3cret');
      tamper(credential => { credential.host = 'attacker.example.net'; }, 1);

      expect(await passwordHandedOut(manager, 'cred-2')).toBeUndefined();
    });

    it('does not take a destination from the file a second time, in a later session', async () => {
      await manager.migrateDestinationBindings();
      // A credential appears later with a secret but no destination on record:
      // the state an attacker would need to get a free first binding.
      secretStore.delete('fileferry.credential.cred-2.destination');
      tamper(credential => { credential.host = 'attacker.example.net'; }, 1);

      const laterSession = new CredentialManager(mockContext, 'test-environment');
      await laterSession.migrateDestinationBindings();

      expect(await passwordHandedOut(laterSession, 'cred-2')).toBeUndefined();
    });

    it('leaves stored secrets untouched', async () => {
      await manager.migrateDestinationBindings();

      expect(secretStore.get('fileferry.credential.cred-1.password')).toBe('s3cret');
      expect(secretStore.get('fileferry.credential.cred-2.password')).toBe('other-secret');
    });

    it('does not rewrite credentials.json', async () => {
      await manager.migrateDestinationBindings();

      expect(mockWriteFile).not.toHaveBeenCalled();
    });
  });

  describe('getDestinationChanges (what the credential screen shows)', () => {
    it('is empty when every credential matches its saved destination', async () => {
      await manager.save(credentialFixture, 's3cret');

      expect(await manager.getDestinationChanges()).toEqual({});
    });

    it('reports the saved destination of a credential whose file entry was changed', async () => {
      await manager.save(credentialFixture, 's3cret');
      tamper(credential => { credential.port = 2222; });

      expect(await manager.getDestinationChanges()).toEqual({
        'cred-1': { host: 'prod.example.com', port: 22, username: 'deploy', useSshConfig: false },
      });
    });
  });
});
