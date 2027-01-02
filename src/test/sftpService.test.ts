import { SftpService } from '../sftpService';
import { ServerConfig } from '../types';
import * as fs from 'fs';
import { stat as statLocalFile } from 'fs/promises';
import { EventEmitter } from 'events';
import * as agentResolverModule from '../ssh/agentResolver';
import {
  connectProviderRegistry,
  HostKeyProvider,
  KeyboardInteractiveProvider,
  PRE_PROMPT_TIMEOUT_MS,
} from '../ssh/connectProviders';
import { HopConnectError, HostNotTrustedError, VerificationRequiredError } from '../ssh/connectErrors';
import { chainConnect } from '../ssh/chainConnect';
import { driveSsh2HostVerifier } from './helpers/driveSsh2HostVerifier';

// Rider on feature 36: the atomic-upload sidecar carries a random suffix
// (<file>.fileferry-<8 hex>.tmp) so two concurrent uploads of one remote path,
// e.g. two configured servers on the same host, never share a temp file.
const tempFor = (remotePath: string) =>
  expect.stringMatching(new RegExp('^' + remotePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.fileferry-[0-9a-f]{8}\\.tmp$'));


const mockChainConnect = chainConnect as jest.Mock;

// Mock for the underlying ssh2 Client that ssh2-sftp-client wraps
const mockSsh2Client = {
  on: jest.fn(),
  removeAllListeners: jest.fn(),
  exec: jest.fn(),
};

// Shared mock methods — defined outside the factory so tests can configure them.
// jest.mock is hoisted but jest.fn() calls inside the factory capture these refs.
const mockMethods = {
  connect: jest.fn(),
  put: jest.fn(),
  mkdir: jest.fn(),
  end: jest.fn(),
  get: jest.fn(),
  list: jest.fn(),
  realPath: jest.fn(),
  delete: jest.fn(),
  rmdir: jest.fn(),
  rename: jest.fn(),
  posixRename: jest.fn(),
  stat: jest.fn(),
  lstat: jest.fn(),
  chmod: jest.fn(),
  client: mockSsh2Client,
};

jest.mock('ssh2-sftp-client', () => {
  return jest.fn().mockImplementation(() => mockMethods);
});

jest.mock('fs');
jest.mock('fs/promises');
jest.mock('../ssh/agentResolver');
jest.mock('../ssh/chainConnect');

const serverConfig: ServerConfig = {
  id: 'prod',
  name: 'Production',
  type: 'sftp',
  host: 'example.com',
  port: 22,
  username: 'deploy',
  authMethod: 'password',
  mappings: [{ localPath: '/', remotePath: '/var/www' }],
  excludedPaths: []
};

describe('SftpService', () => {
  let service: SftpService;

  beforeEach(() => {
    jest.clearAllMocks();
    connectProviderRegistry.clear();
    service = new SftpService();
  });

  describe('connect', () => {
    it('connects with password auth', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
      expect(mockMethods.connect).toHaveBeenCalledWith(expect.objectContaining({
        host: 'example.com',
        port: 22,
        username: 'deploy',
        password: 'secret'
      }));
    });

    it('connects with agent auth using resolved socket', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      (agentResolverModule.resolveAgentSocket as jest.Mock).mockReturnValue('/tmp/ssh-agent.sock');
      const agentConfig: ServerConfig = { ...serverConfig, authMethod: 'agent' };
      await service.connect(agentConfig, {});
      expect(agentResolverModule.resolveAgentSocket).toHaveBeenCalledWith(undefined);
      expect(mockMethods.connect).toHaveBeenCalledWith(expect.objectContaining({
        agent: '/tmp/ssh-agent.sock'
      }));
    });

    it('passes custom agentSocketPath to resolver', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      (agentResolverModule.resolveAgentSocket as jest.Mock).mockReturnValue('/custom/agent.sock');
      const agentConfig: ServerConfig = {
        ...serverConfig, authMethod: 'agent', agentSocketPath: '/custom/agent.sock'
      };
      await service.connect(agentConfig, {});
      expect(agentResolverModule.resolveAgentSocket).toHaveBeenCalledWith('/custom/agent.sock');
    });

    it('throws on connection failure', async () => {
      mockMethods.connect.mockRejectedValue(new Error('Connection refused'));
      await expect(service.connect(serverConfig, { password: 'x' }))
        .rejects.toThrow('Connection refused');
    });

    it('passes default algorithms including rsa-sha2-256 and rsa-sha2-512', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
      const config = mockMethods.connect.mock.calls[0][0];
      expect(config.algorithms).toBeDefined();
      expect(config.algorithms.serverHostKey).toContain('rsa-sha2-256');
      expect(config.algorithms.serverHostKey).toContain('rsa-sha2-512');
    });

    it('includes modern kex algorithms in defaults', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
      const config = mockMethods.connect.mock.calls[0][0];
      expect(config.algorithms.kex).toContain('curve25519-sha256');
      expect(config.algorithms.kex).toContain('ecdh-sha2-nistp256');
    });

    it('passes custom algorithms when provided in server config', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      const customAlgorithms = {
        serverHostKey: ['ssh-ed25519'],
        kex: ['curve25519-sha256'],
      };
      const customConfig: ServerConfig = { ...serverConfig, algorithms: customAlgorithms };
      await service.connect(customConfig, { password: 'secret' });
      const config = mockMethods.connect.mock.calls[0][0];
      expect(config.algorithms.serverHostKey).toEqual(['ssh-ed25519']);
      expect(config.algorithms.kex).toEqual(['curve25519-sha256']);
    });

    it('connects with key auth reading a .pem file', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      const pemContent = Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----');
      (fs.readFileSync as jest.Mock).mockReturnValue(pemContent);
      const keyConfig: ServerConfig = {
        ...serverConfig,
        authMethod: 'key',
        privateKeyPath: '/home/user/.ssh/ec2-key.pem',
      };
      await service.connect(keyConfig, {});
      expect(fs.readFileSync).toHaveBeenCalledWith('/home/user/.ssh/ec2-key.pem');
      expect(mockMethods.connect).toHaveBeenCalledWith(expect.objectContaining({
        privateKey: pemContent,
      }));
    });

    it('wraps key file read error with helpful message', async () => {
      const readError = new Error('ENOENT: no such file or directory');
      (fs.readFileSync as jest.Mock).mockImplementation(() => { throw readError; });
      const keyConfig: ServerConfig = {
        ...serverConfig,
        authMethod: 'key',
        privateKeyPath: '/home/user/.ssh/missing.pem',
      };
      await expect(service.connect(keyConfig, {}))
        .rejects.toThrow('Could not read private key file "/home/user/.ssh/missing.pem"');
    });

    it('wraps key parse error from ssh2 with helpful message', async () => {
      (fs.readFileSync as jest.Mock).mockReturnValue(Buffer.from('not-a-valid-key'));
      mockMethods.connect.mockRejectedValue(new Error('Cannot parse privateKey'));
      const keyConfig: ServerConfig = {
        ...serverConfig,
        authMethod: 'key',
        privateKeyPath: '/home/user/.ssh/bad.pem',
      };
      await expect(service.connect(keyConfig, {}))
        .rejects.toThrow('Could not parse private key file. Supported formats: OpenSSH, PEM, PPK');
    });

    it('resolves host/port/username from ~/.ssh/config when useSshConfig is set', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      (fs.readFileSync as jest.Mock).mockReturnValue(
        'Host prod\n  HostName 203.0.113.10\n  Port 2222\n  User deploy\n'
      );
      const aliasConfig: ServerConfig = {
        ...serverConfig,
        host: 'prod',
        useSshConfig: true,
      };
      await service.connect(aliasConfig, { password: 'secret' });
      expect(mockMethods.connect).toHaveBeenCalledWith(expect.objectContaining({
        host: '203.0.113.10',
        port: 2222,
        username: 'deploy',
        password: 'secret',
      }));
    });

    it('leaves connect config untouched when useSshConfig is not set', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      (fs.readFileSync as jest.Mock).mockReturnValue(
        'Host example.com\n  HostName 10.0.0.9\n  Port 2200\n'
      );
      await service.connect(serverConfig, { password: 'secret' });
      expect(mockMethods.connect).toHaveBeenCalledWith(expect.objectContaining({
        host: 'example.com',
        port: 22,
        username: 'deploy',
      }));
    });

    it('passes hostVerifier callback to ssh2 connect config', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      const hostVerifier = jest.fn((_key: Buffer, verify: (permitted: boolean) => void) => { verify(true); });
      await service.connect(serverConfig, { password: 'secret' }, { hostVerifier });
      const config = mockMethods.connect.mock.calls[0][0];
      expect(config.hostVerifier).toBe(hostVerifier);
    });

    it('rejects connection when the hostVerifier calls verify(false)', async () => {
      mockMethods.connect.mockImplementation((config: any) => new Promise<void>((resolve, reject) => {
        // Simulate ssh2 (lib/client.js:281-286): callback form, verdict via verify()
        const verify = (permitted: unknown) => {
          if (permitted === false) { reject(new Error('Handshake failed')); } else { resolve(); }
        };
        const ret = config.hostVerifier(Buffer.from('deadbeef'), verify);
        if (ret !== undefined) { verify(ret); }
      }));
      const hostVerifier = jest.fn((_key: Buffer, verify: (permitted: boolean) => void) => { verify(false); });
      await expect(service.connect(serverConfig, { password: 'secret' }, { hostVerifier }))
        .rejects.toThrow('Handshake failed');
      expect(hostVerifier).toHaveBeenCalledWith(expect.any(Buffer), expect.any(Function));
    });

    it('connects without hostVerifier when not provided', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
      const config = mockMethods.connect.mock.calls[0][0];
      expect(config.hostVerifier).toBeUndefined();
    });
  });

  describe('connect providers (18a-1a)', () => {
    const otpPrompts = [{ prompt: 'Verification code: ', echo: false }];

    function kiProvider(answers: string[] | null = ['123456']): KeyboardInteractiveProvider {
      return { prompt: jest.fn().mockResolvedValue(answers) };
    }

    function registeredKiListener() {
      const call = mockSsh2Client.on.mock.calls.find((c: any[]) => c[0] === 'keyboard-interactive');
      return call?.[1] as ((...args: any[]) => Promise<void>) | undefined;
    }

    beforeEach(() => {
      mockMethods.connect.mockResolvedValue(undefined);
    });

    describe('defaults from the registry', () => {
      it('registers the registry KI provider when the options carry none', async () => {
        const provider = kiProvider();
        connectProviderRegistry.set({ keyboardInteractive: provider });
        await service.connect(serverConfig, { password: 'secret' });

        const finish = jest.fn();
        await registeredKiListener()!('', '', '', otpPrompts, finish);
        expect(provider.prompt).toHaveBeenCalledWith(
          expect.objectContaining({ target: { username: 'deploy', host: 'example.com', port: 22 }, round: 1 }),
          expect.objectContaining({ promptOpened: expect.any(Function) })
        );
        expect(finish).toHaveBeenCalledWith(['123456']);
      });

      it('an explicit keyboardInteractive option wins over the registry', async () => {
        const fromRegistry = kiProvider(['registry']);
        const explicit = kiProvider(['explicit']);
        connectProviderRegistry.set({ keyboardInteractive: fromRegistry });
        await service.connect(serverConfig, { password: 'secret' }, { keyboardInteractive: explicit });

        const finish = jest.fn();
        await registeredKiListener()!('', '', '', otpPrompts, finish);
        expect(finish).toHaveBeenCalledWith(['explicit']);
        expect(fromRegistry.prompt).not.toHaveBeenCalled();
      });

      it('uses the registry HostKeyProvider when the options carry no hostVerifier', async () => {
        const hostKey: HostKeyProvider = {
          verify: jest.fn((_target, _key, _context, verdict: (permitted: boolean) => void) => { verdict(true); }),
          checkStored: jest.fn().mockResolvedValue('trusted'),
        };
        connectProviderRegistry.set({ hostKey });
        await service.connect(serverConfig, { password: 'secret' });

        const config = mockMethods.connect.mock.calls[0][0];
        expect(await driveSsh2HostVerifier(config.hostVerifier, Buffer.from('k'))).toBe(true);
        expect(hostKey.verify).toHaveBeenCalledWith(
          { host: 'example.com', port: 22 }, Buffer.from('k'),
          expect.objectContaining({ promptOpened: expect.any(Function) }), expect.any(Function)
        );
      });

      it('an explicit hostVerifier wins over the registry HostKeyProvider', async () => {
        const hostKey: HostKeyProvider = { verify: jest.fn(), checkStored: jest.fn().mockResolvedValue('trusted') };
        connectProviderRegistry.set({ hostKey });
        const hostVerifier = jest.fn((_key: Buffer, verify: (permitted: boolean) => void) => { verify(false); });
        await service.connect(serverConfig, { password: 'secret' }, { hostVerifier });

        const config = mockMethods.connect.mock.calls[0][0];
        expect(await driveSsh2HostVerifier(config.hostVerifier, Buffer.from('k'))).toBe(false);
        expect(hostVerifier).toHaveBeenCalled();
        expect(hostKey.verify).not.toHaveBeenCalled();
      });

      it('connects with neither when the registry is empty and no options are given', async () => {
        await service.connect(serverConfig, { password: 'secret' });
        const config = mockMethods.connect.mock.calls[0][0];
        expect(config.hostVerifier).toBeUndefined();
        expect(registeredKiListener()).toBeUndefined();
      });
    });

    describe('tryKeyboard matrix (R5 / C3)', () => {
      const methods: Array<ServerConfig['authMethod']> = ['password', 'key', 'agent', 'keyboard-interactive'];

      beforeEach(() => {
        (fs.readFileSync as jest.Mock).mockReturnValue(Buffer.from('key-data'));
        (agentResolverModule.resolveAgentSocket as jest.Mock).mockReturnValue('/tmp/agent.sock');
      });

      it.each(methods)('%s + KI provider present → tryKeyboard true', async (authMethod) => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        await service.connect({ ...serverConfig, authMethod, privateKeyPath: '/k' }, { password: 'x' });
        expect(mockMethods.connect.mock.calls[0][0].tryKeyboard).toBe(true);
      });

      it.each(methods)('%s + no KI provider → tryKeyboard false', async (authMethod) => {
        await service.connect({ ...serverConfig, authMethod, privateKeyPath: '/k' }, { password: 'x' });
        expect(mockMethods.connect.mock.calls[0][0].tryKeyboard).toBe(false);
      });
    });

    describe('readyTimeout matrix (R4 / C2)', () => {
      it('interactive (KI provider present) → readyTimeout 0, provider timer instead', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        await service.connect(serverConfig, { password: 'secret' });
        expect(mockMethods.connect.mock.calls[0][0].readyTimeout).toBe(0);
      });

      it('interactive (host-key provider present) → readyTimeout 0', async () => {
        connectProviderRegistry.set({ hostKey: { verify: jest.fn(), checkStored: jest.fn().mockResolvedValue('trusted') } });
        await service.connect(serverConfig, { password: 'secret' });
        expect(mockMethods.connect.mock.calls[0][0].readyTimeout).toBe(0);
      });

      it('non-interactive (no providers) → ssh2 default (readyTimeout unset)', async () => {
        await service.connect(serverConfig, { password: 'secret' });
        expect(mockMethods.connect.mock.calls[0][0].readyTimeout).toBeUndefined();
      });
    });

    describe('pre-prompt timer', () => {
      beforeEach(() => { jest.useFakeTimers(); });
      afterEach(() => { jest.useRealTimers(); });

      it('rejects and ends the client when nothing prompted within 20 s', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        mockMethods.connect.mockReturnValue(new Promise(() => undefined));
        mockMethods.end.mockResolvedValue(undefined);

        const pending = service.connect(serverConfig, { password: 'secret' });
        const outcome = expect(pending).rejects.toThrow(/timed out.*20 s/i);
        jest.advanceTimersByTime(PRE_PROMPT_TIMEOUT_MS);
        await outcome;
        expect(mockMethods.end).toHaveBeenCalled();
        expect(service.connected).toBe(false);
      });

      it('does not fire once a host-key prompt has opened', async () => {
        let resolveConnect!: () => void;
        mockMethods.connect.mockReturnValue(new Promise<void>((resolve) => { resolveConnect = resolve; }));
        connectProviderRegistry.set({
          hostKey: {
            verify: (_t, _k, context, verdict) => { context.promptOpened(); setTimeout(() => verdict(true), 30_000); },
            checkStored: jest.fn().mockResolvedValue('trusted'),
          },
        });

        const pending = service.connect(serverConfig, { password: 'secret' });
        const config = mockMethods.connect.mock.calls[0][0];
        const verdict = jest.fn();
        config.hostVerifier(Buffer.from('k'), verdict);
        jest.advanceTimersByTime(PRE_PROMPT_TIMEOUT_MS * 2);
        expect(mockMethods.end).not.toHaveBeenCalled();
        expect(verdict).toHaveBeenCalledWith(true);
        resolveConnect();
        await pending;
        expect(service.connected).toBe(true);
      });

      it('is cancelled when connect settles', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        await service.connect(serverConfig, { password: 'secret' });
        jest.advanceTimersByTime(PRE_PROMPT_TIMEOUT_MS * 2);
        expect(mockMethods.end).not.toHaveBeenCalled();
      });
    });

    describe('retry after a rejected keychain auto-answer (F8)', () => {
      // ssh2's default authHandler offers keyboard-interactive exactly ONCE per
      // connection (makeSimpleAuthHandler walks the method list once), so a
      // keychain auto-answer with a wrong password consumes the only attempt.
      // connect() must then reconnect once with the auto-answer disabled so the
      // user gets a prompt.
      const authFailure = () => Object.assign(new Error('getConnection: All configured authentication methods failed'), { level: 'client-authentication' });

      function latestKiListener() {
        const calls = mockSsh2Client.on.mock.calls.filter((c: any[]) => c[0] === 'keyboard-interactive');
        return calls[calls.length - 1]?.[1] as (...args: any[]) => Promise<void>;
      }

      it('reconnects once without the auto-answer: the user gets exactly one prompt and the connect succeeds', async () => {
        const provider = kiProvider(['right-password']);
        connectProviderRegistry.set({ keyboardInteractive: provider });
        const finishes: string[][] = [];
        mockMethods.connect
          .mockImplementationOnce(async () => {
            await latestKiListener()('', '', '', [{ prompt: 'Password: ', echo: false }], (r: string[]) => finishes.push(r));
            throw authFailure();
          })
          .mockImplementationOnce(async () => {
            await latestKiListener()('', '', '', [{ prompt: 'Password: ', echo: false }], (r: string[]) => finishes.push(r));
          });

        await service.connect(serverConfig, { password: 'wrong-keychain' });

        expect(mockMethods.connect).toHaveBeenCalledTimes(2);
        expect(finishes).toEqual([['wrong-keychain'], ['right-password']]);
        expect(provider.prompt).toHaveBeenCalledTimes(1);
        expect(service.connected).toBe(true);
      });

      it('the retry attempt drops password auth — keyboard-interactive only', async () => {
        // Stock Ubuntu 24.04 sshd (UsePAM) closes the connection after a
        // successful keyboard-interactive auth that follows a FAILED password
        // auth on the same connection (reproduced with the OpenSSH CLI, not
        // just ssh2). The password is known-rejected when we retry, so the
        // retry must not offer it.
        connectProviderRegistry.set({ keyboardInteractive: kiProvider(['right']) });
        mockMethods.connect
          .mockImplementationOnce(async () => {
            await latestKiListener()('', '', '', [{ prompt: 'Password: ', echo: false }], jest.fn());
            throw authFailure();
          })
          .mockImplementationOnce(async () => undefined);

        await service.connect(serverConfig, { password: 'wrong-keychain' });

        expect(mockMethods.connect.mock.calls[0][0].password).toBe('wrong-keychain');
        const retryConfig = mockMethods.connect.mock.calls[1][0];
        expect(retryConfig.password).toBeUndefined();
        expect(retryConfig.tryKeyboard).toBe(true);
      });

      it('does NOT retry when no keychain answer was consumed (plain wrong password, no KI challenge)', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        mockMethods.connect.mockRejectedValueOnce(authFailure());

        await expect(service.connect(serverConfig, { password: 'wrong' }))
          .rejects.toThrow(/authentication methods failed/i);
        expect(mockMethods.connect).toHaveBeenCalledTimes(1);
      });

      it('does NOT retry when the user was already prompted in the first attempt', async () => {
        const provider = kiProvider(['typed-wrong']);
        connectProviderRegistry.set({ keyboardInteractive: provider });
        mockMethods.connect.mockImplementation(async () => {
          await latestKiListener()('', '', '', otpPrompts, jest.fn());
          throw authFailure();
        });

        await expect(service.connect(serverConfig, { password: 'secret' }))
          .rejects.toThrow(/authentication methods failed/i);
        expect(mockMethods.connect).toHaveBeenCalledTimes(1);
      });

      it('retries at most once — a second auth failure propagates', async () => {
        const provider = kiProvider(['still-wrong']);
        connectProviderRegistry.set({ keyboardInteractive: provider });
        mockMethods.connect.mockImplementation(async () => {
          await latestKiListener()('', '', '', [{ prompt: 'Password: ', echo: false }], jest.fn());
          throw authFailure();
        });

        await expect(service.connect(serverConfig, { password: 'wrong' }))
          .rejects.toThrow(/authentication methods failed/i);
        expect(mockMethods.connect).toHaveBeenCalledTimes(2);
        expect(provider.prompt).toHaveBeenCalledTimes(1);
      });

      it('does NOT retry on non-auth failures even after an auto-answer', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        mockMethods.connect.mockImplementation(async () => {
          await latestKiListener()('', '', '', [{ prompt: 'Password: ', echo: false }], jest.fn());
          throw new Error('read ECONNRESET');
        });

        await expect(service.connect(serverConfig, { password: 'secret' }))
          .rejects.toThrow('read ECONNRESET');
        expect(mockMethods.connect).toHaveBeenCalledTimes(1);
      });

      it('logs the retry without the password', async () => {
        const log = jest.fn();
        connectProviderRegistry.set({ keyboardInteractive: kiProvider(['pw']), log });
        mockMethods.connect
          .mockImplementationOnce(async () => {
            await latestKiListener()('', '', '', [{ prompt: 'Password: ', echo: false }], jest.fn());
            throw authFailure();
          })
          .mockImplementationOnce(async () => undefined);

        await service.connect(serverConfig, { password: 'wrong-keychain' });

        expect(log).toHaveBeenCalledWith(expect.stringMatching(/keychain.*rejected|asking interactively/i));
        for (const call of log.mock.calls) { expect(String(call[0])).not.toContain('wrong-keychain'); }
      });
    });

    describe('cancel and keychain auto-answer through the listener', () => {
      it('a cancelled KI prompt rejects connect with a "cancelled" error and ends the client', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider(null) });
        mockMethods.connect.mockReturnValue(new Promise(() => undefined));
        mockMethods.end.mockResolvedValue(undefined);

        const pending = service.connect(serverConfig, { password: 'secret' });
        const finish = jest.fn();
        await registeredKiListener()!('', '', '', otpPrompts, finish);

        await expect(pending).rejects.toThrow(/cancelled/i);
        expect(finish).not.toHaveBeenCalled();
        expect(mockMethods.end).toHaveBeenCalled();
      });

      it('password credentials answer a Password: challenge from the keychain without prompting', async () => {
        const provider = kiProvider();
        connectProviderRegistry.set({ keyboardInteractive: provider });
        await service.connect(serverConfig, { password: 'secret' });

        const finish = jest.fn();
        await registeredKiListener()!('', '', '', [{ prompt: 'Password: ', echo: false }], finish);
        expect(finish).toHaveBeenCalledWith(['secret']);
        expect(provider.prompt).not.toHaveBeenCalled();
      });

      it('logs the route through the registry log without the password', async () => {
        const log = jest.fn();
        connectProviderRegistry.set({ keyboardInteractive: kiProvider(), log });
        await service.connect(serverConfig, { password: 'secret' });
        await registeredKiListener()!('', '', '', [{ prompt: 'Password: ', echo: false }], jest.fn());
        expect(log).toHaveBeenCalledWith(expect.stringContaining('deploy@example.com:22'));
        for (const call of log.mock.calls) { expect(String(call[0])).not.toContain('secret'); }
      });
    });
  });

  describe('interactive flag (18a-1b)', () => {
    // interactive:false = background connect: NEVER prompt, still verify.
    // The explicit flag replaces 18a-1a's "a provider is present" derivation.
    const kiOnlyServer: ServerConfig = { ...serverConfig, authMethod: 'keyboard-interactive' };

    function kiProvider(answers: string[] | null = ['123456']): KeyboardInteractiveProvider {
      return { prompt: jest.fn().mockResolvedValue(answers) };
    }

    function storeOnlyHostKey(status: 'trusted' | 'unknown' | 'changed'): HostKeyProvider {
      return {
        verify: jest.fn(),
        checkStored: jest.fn().mockResolvedValue(status),
      };
    }

    function registeredKiListener() {
      const call = mockSsh2Client.on.mock.calls.find((c: any[]) => c[0] === 'keyboard-interactive');
      return call?.[1] as ((...args: any[]) => Promise<void>) | undefined;
    }

    // Drives the hostVerifier the way ssh2 does: verify(false) fails the handshake.
    function connectEnforcingHostVerifier() {
      mockMethods.connect.mockImplementation(async (config: any) => {
        if (config.hostVerifier) {
          const permitted = await driveSsh2HostVerifier(config.hostVerifier, Buffer.from('host-key'));
          if (!permitted) {
            throw new Error('Host denied (verification failed)');
          }
        }
      });
    }

    beforeEach(() => {
      mockMethods.connect.mockResolvedValue(undefined);
    });

    describe('never prompts', () => {
      it('suppresses keyboard-interactive despite a registered provider: no listener, tryKeyboard false', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        await service.connect(serverConfig, { password: 'secret' }, { interactive: false });

        expect(mockMethods.connect.mock.calls[0][0].tryKeyboard).toBe(false);
        expect(registeredKiListener()).toBeUndefined();
      });

      it('ignores an explicit keyboardInteractive option too — the flag wins', async () => {
        const explicit = kiProvider();
        await service.connect(serverConfig, { password: 'secret' }, { interactive: false, keyboardInteractive: explicit });

        expect(mockMethods.connect.mock.calls[0][0].tryKeyboard).toBe(false);
        expect(registeredKiListener()).toBeUndefined();
        expect(explicit.prompt).not.toHaveBeenCalled();
      });

      it('keeps ssh2\'s default readyTimeout (no pre-prompt timer) even with both providers registered', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider(), hostKey: storeOnlyHostKey('trusted') });
        connectEnforcingHostVerifier();
        await service.connect(serverConfig, { password: 'secret' }, { interactive: false });

        expect(mockMethods.connect.mock.calls[0][0].readyTimeout).toBeUndefined();
      });

      it('a keyboard-interactive credential fails fast with VerificationRequiredError — without dialing', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });

        await expect(service.connect(kiOnlyServer, {}, { interactive: false }))
          .rejects.toThrow(VerificationRequiredError);
        expect(mockMethods.connect).not.toHaveBeenCalled();
        expect(service.connected).toBe(false);
      });
    });

    describe('still verifies host keys — against the store only', () => {
      it('a trusted stored key connects silently; the prompting verify() is never called', async () => {
        const hostKey = storeOnlyHostKey('trusted');
        connectProviderRegistry.set({ hostKey });
        connectEnforcingHostVerifier();

        await service.connect(serverConfig, { password: 'secret' }, { interactive: false });

        expect(hostKey.checkStored).toHaveBeenCalledWith(
          { host: 'example.com', port: 22 }, Buffer.from('host-key')
        );
        expect(hostKey.verify).not.toHaveBeenCalled();
        expect(service.connected).toBe(true);
      });

      it('an unknown host fails closed with HostNotTrustedError (status "unknown"), no prompt', async () => {
        const hostKey = storeOnlyHostKey('unknown');
        connectProviderRegistry.set({ hostKey });
        connectEnforcingHostVerifier();

        const pending = service.connect(serverConfig, { password: 'secret' }, { interactive: false });
        await expect(pending).rejects.toThrow(HostNotTrustedError);
        await pending.catch((error: HostNotTrustedError) => {
          expect(error.status).toBe('unknown');
          expect(error.host).toBe('example.com');
        });
        expect(hostKey.verify).not.toHaveBeenCalled();
      });

      it('a changed key fails closed with HostNotTrustedError (status "changed")', async () => {
        connectProviderRegistry.set({ hostKey: storeOnlyHostKey('changed') });
        connectEnforcingHostVerifier();

        const pending = service.connect(serverConfig, { password: 'secret' }, { interactive: false });
        await expect(pending).rejects.toThrow(HostNotTrustedError);
        await pending.catch((error: HostNotTrustedError) => {
          expect(error.status).toBe('changed');
        });
      });

      it('a failing store check fails closed too — an error is never a "yes"', async () => {
        const hostKey: HostKeyProvider = {
          verify: jest.fn(),
          checkStored: jest.fn().mockRejectedValue(new Error('storage unreadable')),
        };
        connectProviderRegistry.set({ hostKey });
        connectEnforcingHostVerifier();

        await expect(service.connect(serverConfig, { password: 'secret' }, { interactive: false }))
          .rejects.toThrow(HostNotTrustedError);
      });

      it('with no host-key provider registered there is nothing to check against — no verifier is set', async () => {
        await service.connect(serverConfig, { password: 'secret' }, { interactive: false });
        expect(mockMethods.connect.mock.calls[0][0].hostVerifier).toBeUndefined();
      });
    });

    describe('the explicit flag beats provider presence', () => {
      it('interactive:true keeps today\'s provider-derived behaviour (tryKeyboard, readyTimeout 0)', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        await service.connect(serverConfig, { password: 'secret' }, { interactive: true });

        const config = mockMethods.connect.mock.calls[0][0];
        expect(config.tryKeyboard).toBe(true);
        expect(config.readyTimeout).toBe(0);
      });

      it('omitting the flag defaults to interactive (backwards compatible)', async () => {
        connectProviderRegistry.set({ keyboardInteractive: kiProvider() });
        await service.connect(serverConfig, { password: 'secret' }, {});

        expect(mockMethods.connect.mock.calls[0][0].tryKeyboard).toBe(true);
      });
    });
  });

  // 18a-2b (§I wedge fix): a caller superseding an in-flight connect (server
  // switch, disconnect) aborts it via options.signal — the connect must
  // reject promptly and tear the client down instead of staying parked on an
  // open prompt forever.
  describe('abort signal (18a-2b)', () => {
    it('aborting the signal rejects a parked connect and ends the client', async () => {
      mockMethods.connect.mockReturnValue(new Promise(() => undefined)); // parked
      mockMethods.end.mockResolvedValue(undefined);
      const controller = new AbortController();

      const pending = service.connect(serverConfig, { password: 'secret' }, { signal: controller.signal });
      await new Promise(resolve => setImmediate(resolve)); // let the dial start
      controller.abort();

      await expect(pending).rejects.toThrow(/cancelled/i);
      expect(mockMethods.end).toHaveBeenCalled();
      expect(service.connected).toBe(false);
    });

    it('a signal aborted before the connect starts rejects without dialing', async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        service.connect(serverConfig, { password: 'secret' }, { signal: controller.signal })
      ).rejects.toThrow(/cancelled/i);
      expect(mockMethods.connect).not.toHaveBeenCalled();
    });
  });

  describe('jump hosts (18a-2a)', () => {
    const chainedServer: ServerConfig = { ...serverConfig, jumpHosts: ['cred-bastion'] };
    const fakeSock = { fake: 'channel' };
    let releaseChain: jest.Mock;
    let resolveCredential: jest.Mock;
    let fakePool: { acquire: jest.Mock };

    beforeEach(() => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.end.mockResolvedValue(undefined);
      releaseChain = jest.fn();
      resolveCredential = jest.fn();
      fakePool = { acquire: jest.fn() };
      mockChainConnect.mockResolvedValue({ sock: fakeSock, release: releaseChain });
      connectProviderRegistry.set({
        log: jest.fn(),
        jumpHosts: { pool: fakePool as any, resolveCredential },
      });
    });

    it('routes through chainConnect and hands the final channel to ssh2-sftp-client as sock', async () => {
      await service.connect(chainedServer, { password: 'secret' });
      expect(mockChainConnect).toHaveBeenCalledWith(
        { host: 'example.com', port: 22, username: 'deploy' },
        ['cred-bastion'],
        { interactive: true },
        expect.objectContaining({
          pool: fakePool,
          resolveHopCredential: expect.any(Function),
          coordinator: connectProviderRegistry.coordinator,
        })
      );
      // The passed resolver delegates to the registered one.
      const passedDependencies = mockChainConnect.mock.calls[0][3];
      await passedDependencies.resolveHopCredential('cred-bastion');
      expect(resolveCredential).toHaveBeenCalledWith('cred-bastion');
      expect(mockMethods.connect).toHaveBeenCalledWith(expect.objectContaining({ sock: fakeSock }));
    });

    it('threads interactive:false into the chain', async () => {
      await service.connect(chainedServer, { password: 'secret' }, { interactive: false });
      expect(mockChainConnect).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), { interactive: false }, expect.anything()
      );
    });

    it('threads the abort signal into the chain (18a-2b)', async () => {
      const controller = new AbortController();
      await service.connect(chainedServer, { password: 'secret' }, { signal: controller.signal });
      expect(mockChainConnect).toHaveBeenCalledWith(
        expect.anything(), expect.anything(),
        { interactive: true, signal: controller.signal },
        expect.anything()
      );
    });

    it('a server without jumpHosts never touches the chain', async () => {
      await service.connect(serverConfig, { password: 'secret' });
      expect(mockChainConnect).not.toHaveBeenCalled();
      expect(mockMethods.connect.mock.calls[0][0].sock).toBeUndefined();
    });

    it('unwraps an InteractionRequiredError cause so 18a-1b background handling keeps working', async () => {
      const cause = new VerificationRequiredError('bastion.example.com', 2222);
      mockChainConnect.mockRejectedValue(new HopConnectError(0, 'bastion.example.com', cause));
      await expect(service.connect(chainedServer, { password: 'secret' }, { interactive: false }))
        .rejects.toBe(cause);
      expect(service.connected).toBe(false);
    });

    it('other hop failures surface as HopConnectError', async () => {
      mockChainConnect.mockRejectedValue(
        new HopConnectError(0, 'bastion.example.com', new Error('connect ECONNREFUSED'))
      );
      await expect(service.connect(chainedServer, { password: 'secret' }))
        .rejects.toMatchObject({ name: 'HopConnectError', hopHost: 'bastion.example.com' });
      expect(service.connected).toBe(false);
    });

    it('releases the chain when the target connect fails', async () => {
      mockMethods.connect.mockRejectedValue(new Error('target auth failed'));
      await expect(service.connect(chainedServer, { password: 'secret' })).rejects.toThrow('target auth failed');
      expect(releaseChain).toHaveBeenCalled();
    });

    it('disconnect releases the pool leases', async () => {
      await service.connect(chainedServer, { password: 'secret' });
      expect(releaseChain).not.toHaveBeenCalled();
      await service.disconnect();
      expect(releaseChain).toHaveBeenCalledTimes(1);
    });

    it('fails with a clear error when no jump-host support is registered', async () => {
      connectProviderRegistry.clear();
      connectProviderRegistry.set({ log: jest.fn() });
      await expect(service.connect(chainedServer, { password: 'secret' }))
        .rejects.toThrow(/jump.host/i);
      expect(mockChainConnect).not.toHaveBeenCalled();
    });
  });

  describe('uploadFile', () => {
    // The third argument names the file mode; its value has its own tests below.
    const anyPutOptions = expect.any(Object);

    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.put.mockResolvedValue(undefined);
      mockMethods.mkdir.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('calls sftp.put with local path and temp remote path', async () => {
      mockMethods.posixRename.mockResolvedValue(undefined);
      await service.uploadFile('/local/src/index.php', '/var/www/src/index.php');
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/src/index.php',
        tempFor('/var/www/src/index.php'),
        anyPutOptions
      );
    });

    it('gives every upload its own temp name, so two uploads of one path never collide', async () => {
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      const [firstTemp, secondTemp] = mockMethods.put.mock.calls.map(call => call[1]);
      expect(firstTemp).toEqual(tempFor('/var/www/a.php'));
      expect(secondTemp).toEqual(tempFor('/var/www/a.php'));
      expect(firstTemp).not.toBe(secondTemp);
      // Each upload renames its own temp file.
      expect(mockMethods.posixRename).toHaveBeenNthCalledWith(1, firstTemp, '/var/www/a.php');
      expect(mockMethods.posixRename).toHaveBeenNthCalledWith(2, secondTemp, '/var/www/a.php');
    });

    it('creates remote directory and retries when path does not exist', async () => {
      mockMethods.put
        .mockRejectedValueOnce({ code: 'ERR_BAD_PATH' })
        .mockResolvedValueOnce(undefined);
      mockMethods.posixRename.mockResolvedValue(undefined);
      await service.uploadFile('/local/src/new/index.php', '/var/www/src/new/index.php');
      expect(mockMethods.mkdir).toHaveBeenCalledWith('/var/www/src/new', true);
      expect(mockMethods.put).toHaveBeenCalledTimes(2);
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      mockMethods.connect.mockResolvedValue(undefined);
      await expect(fresh.uploadFile('/a', '/b')).rejects.toThrow('Not connected');
    });

    it('uploads to a temp file then posixRenames for atomic write', async () => {
      mockMethods.posixRename.mockResolvedValue(undefined);
      await service.uploadFile('/local/src/index.php', '/var/www/src/index.php');
      // Step 1: put to temp path
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/src/index.php',
        tempFor('/var/www/src/index.php'),
        anyPutOptions
      );
      // Step 2: posixRename temp → final (atomic overwrite)
      expect(mockMethods.posixRename).toHaveBeenCalledWith(
        tempFor('/var/www/src/index.php'),
        '/var/www/src/index.php'
      );
    });

    it('falls back to rename when posixRename is not supported', async () => {
      mockMethods.posixRename.mockRejectedValue(new Error('Not supported'));
      mockMethods.rename.mockResolvedValue(undefined);
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      expect(mockMethods.posixRename).toHaveBeenCalledWith(
        tempFor('/var/www/a.php'),
        '/var/www/a.php'
      );
      expect(mockMethods.rename).toHaveBeenCalledWith(
        tempFor('/var/www/a.php'),
        '/var/www/a.php'
      );
    });

    it('does not rename when put to temp file fails', async () => {
      mockMethods.put.mockRejectedValue(new Error('Connection lost'));
      await expect(
        service.uploadFile('/local/a.php', '/var/www/a.php')
      ).rejects.toThrow('Connection lost');
      expect(mockMethods.posixRename).not.toHaveBeenCalled();
      expect(mockMethods.rename).not.toHaveBeenCalled();
    });

    it('cleans up temp file when both rename methods fail', async () => {
      mockMethods.posixRename.mockRejectedValue(new Error('Not supported'));
      mockMethods.rename.mockRejectedValue(new Error('Permission denied'));
      mockMethods.delete.mockResolvedValue(undefined);
      await expect(
        service.uploadFile('/local/a.php', '/var/www/a.php')
      ).rejects.toThrow('Permission denied');
      // Should try to delete the orphaned temp file
      expect(mockMethods.delete).toHaveBeenCalledWith(
        tempFor('/var/www/a.php')
      );
    });

    it('creates directory and retries with temp file on ERR_BAD_PATH', async () => {
      mockMethods.put
        .mockRejectedValueOnce({ code: 'ERR_BAD_PATH' })
        .mockResolvedValueOnce(undefined);
      mockMethods.posixRename.mockResolvedValue(undefined);
      await service.uploadFile('/local/src/new/index.php', '/var/www/src/new/index.php');
      // mkdir for the real directory
      expect(mockMethods.mkdir).toHaveBeenCalledWith('/var/www/src/new', true);
      // Both put calls should target the temp path
      expect(mockMethods.put).toHaveBeenNthCalledWith(
        1,
        '/local/src/new/index.php',
        tempFor('/var/www/src/new/index.php'),
        anyPutOptions
      );
      expect(mockMethods.put).toHaveBeenNthCalledWith(
        2,
        '/local/src/new/index.php',
        tempFor('/var/www/src/new/index.php'),
        anyPutOptions
      );
      // posixRename after successful retry
      expect(mockMethods.posixRename).toHaveBeenCalledWith(
        tempFor('/var/www/src/new/index.php'),
        '/var/www/src/new/index.php'
      );
    });

    // Directories where the target file is writable but the directory is not
    // (common on shared hosting): creating the .fileferry.tmp sidecar fails
    // with "Permission denied". Fall back to a direct overwrite — non-atomic
    // but matches what plain SFTP clients do, so the upload still succeeds.
    it('falls back to direct overwrite when temp put fails with Permission denied', async () => {
      mockMethods.put
        .mockRejectedValueOnce(new Error('_put: Write stream error: Permission denied /var/www/a.php.fileferry.tmp'))
        .mockResolvedValueOnce(undefined);
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      // First put targets the temp path (attempted atomic upload)
      expect(mockMethods.put).toHaveBeenNthCalledWith(
        1,
        '/local/a.php',
        tempFor('/var/www/a.php'),
        anyPutOptions
      );
      // Second put targets the final path directly (fallback)
      expect(mockMethods.put).toHaveBeenNthCalledWith(
        2,
        '/local/a.php',
        '/var/www/a.php',
        anyPutOptions
      );
      // No rename since we wrote directly
      expect(mockMethods.posixRename).not.toHaveBeenCalled();
      expect(mockMethods.rename).not.toHaveBeenCalled();
    });

    it('fallback also matches EACCES error code', async () => {
      mockMethods.put
        .mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
        .mockResolvedValueOnce(undefined);
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      expect(mockMethods.put).toHaveBeenCalledTimes(2);
      expect(mockMethods.put).toHaveBeenNthCalledWith(2, '/local/a.php', '/var/www/a.php', anyPutOptions);
    });

    it('propagates error when fallback direct put also fails', async () => {
      mockMethods.put
        .mockRejectedValueOnce(new Error('Permission denied /var/www/a.php.fileferry.tmp'))
        .mockRejectedValueOnce(new Error('Permission denied /var/www/a.php'));
      await expect(
        service.uploadFile('/local/a.php', '/var/www/a.php')
      ).rejects.toThrow('Permission denied /var/www/a.php');
      expect(mockMethods.put).toHaveBeenCalledTimes(2);
      expect(mockMethods.posixRename).not.toHaveBeenCalled();
    });

    it('does not fall back on non-permission errors', async () => {
      mockMethods.put.mockRejectedValue(new Error('Connection lost'));
      await expect(
        service.uploadFile('/local/a.php', '/var/www/a.php')
      ).rejects.toThrow('Connection lost');
      // Only one put attempt — no fallback
      expect(mockMethods.put).toHaveBeenCalledTimes(1);
    });
  });

  // Register R2-8: ssh2's SFTP write stream sets the mode it is given with an
  // explicit chmod and defaults to 0o666, so without a mode every uploaded file
  // ended world-writable whatever the server's umask was.
  describe('uploadFile: mode of the remote file', () => {
    const enoent = () => Object.assign(new Error('No such file'), { code: 'ENOENT' });
    const writtenWithMode = (mode: number) => ({ writeStreamOptions: { mode } });

    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.put.mockResolvedValue(undefined);
      mockMethods.mkdir.mockResolvedValue(undefined);
      mockMethods.posixRename.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('keeps the mode of the file it replaces', async () => {
      mockMethods.lstat.mockResolvedValue({ mode: 0o100640, modifyTime: 0 });
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      expect(mockMethods.lstat).toHaveBeenCalledWith('/var/www/a.php');
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/a.php', tempFor('/var/www/a.php'), writtenWithMode(0o640)
      );
    });

    it('keeps an execute bit and the special bits of the file it replaces', async () => {
      mockMethods.lstat.mockResolvedValue({ mode: 0o102755, modifyTime: 0 });
      await service.uploadFile('/local/run.sh', '/var/www/run.sh');
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/run.sh', tempFor('/var/www/run.sh'), writtenWithMode(0o2755)
      );
    });

    it('creates a new file as 644, never world-writable', async () => {
      mockMethods.lstat.mockRejectedValue(enoent());
      await service.uploadFile('/local/new.php', '/var/www/new.php');
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/new.php', tempFor('/var/www/new.php'), writtenWithMode(0o644)
      );
    });

    it('creates a new file with the mode the caller asks for', async () => {
      mockMethods.lstat.mockRejectedValue(enoent());
      await service.uploadFile('/local/copy.key', '/var/www/copy.key', { newFileMode: 0o600 });
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/copy.key', tempFor('/var/www/copy.key'), writtenWithMode(0o600)
      );
    });

    it('prefers the mode of an existing file over the mode the caller asks for', async () => {
      mockMethods.lstat.mockResolvedValue({ mode: 0o100600, modifyTime: 0 });
      await service.uploadFile('/local/a.php', '/var/www/a.php', { newFileMode: 0o644 });
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/a.php', tempFor('/var/www/a.php'), writtenWithMode(0o600)
      );
    });

    it('falls back to 644 when the existing file cannot be inspected', async () => {
      mockMethods.lstat.mockRejectedValue(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/a.php', tempFor('/var/www/a.php'), writtenWithMode(0o644)
      );
    });

    it('keeps the mode on the retry after creating a missing folder', async () => {
      mockMethods.lstat.mockRejectedValue(enoent());
      mockMethods.put.mockRejectedValueOnce({ code: 'ERR_BAD_PATH' }).mockResolvedValueOnce(undefined);
      await service.uploadFile('/local/new/a.php', '/var/www/new/a.php');
      expect(mockMethods.put).toHaveBeenNthCalledWith(
        2, '/local/new/a.php', tempFor('/var/www/new/a.php'), writtenWithMode(0o644)
      );
    });

    it('keeps the mode on the direct overwrite used when the folder refuses new files', async () => {
      mockMethods.lstat.mockResolvedValue({ mode: 0o100664, modifyTime: 0 });
      mockMethods.put
        .mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code: 'EACCES' }))
        .mockResolvedValueOnce(undefined);
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      expect(mockMethods.put).toHaveBeenNthCalledWith(
        2, '/local/a.php', '/var/www/a.php', writtenWithMode(0o664)
      );
    });
  });

  // Register B-03: the rename at the end of an upload replaced a link by a
  // regular file and left the file it pointed to unchanged.
  describe('uploadFile: target is a symbolic link', () => {
    const LINK = '/var/www/site/.env';
    const REAL = '/var/www/shared/.env';
    const log = jest.fn();

    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.put.mockReset().mockResolvedValue(undefined);
      mockMethods.posixRename.mockReset().mockResolvedValue(undefined);
      (statLocalFile as jest.Mock).mockReset();
      mockMethods.lstat.mockReset().mockImplementation(async (remotePath: string) => (
        remotePath === LINK ? { mode: 0o120777, isSymbolicLink: true } : { mode: 0o100640, isSymbolicLink: false }
      ));
      mockMethods.stat.mockReset().mockResolvedValue({ mode: 0o100640, isDirectory: false });
      mockMethods.realPath.mockReset().mockResolvedValue(REAL);
      connectProviderRegistry.set({ log });
      await service.connect(serverConfig, { password: 'secret' });
      log.mockClear();
    });

    afterEach(() => connectProviderRegistry.clear());

    it('replaces the real file, with its mode, and says which one', async () => {
      await service.uploadFile('/local/.env', LINK);
      expect(mockMethods.put).toHaveBeenCalledWith(
        '/local/.env', tempFor(REAL), { writeStreamOptions: { mode: 0o640 } }
      );
      expect(mockMethods.posixRename).toHaveBeenCalledWith(tempFor(REAL), REAL);
      expect(log).toHaveBeenCalledWith(`${LINK} is a link, wrote ${REAL}`);
    });

    it('overwrites the real file directly when its folder refuses new files', async () => {
      mockMethods.put.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));
      await service.uploadFile('/local/.env', LINK);
      expect(mockMethods.put).toHaveBeenLastCalledWith('/local/.env', REAL, expect.anything());
      expect(mockMethods.posixRename).not.toHaveBeenCalled();
    });

    it('writes through the link directly when the server does not resolve it', async () => {
      mockMethods.realPath.mockResolvedValue(LINK);
      await service.uploadFile('/local/.env', LINK);
      expect(mockMethods.put).toHaveBeenCalledTimes(1);
      expect(mockMethods.put).toHaveBeenCalledWith('/local/.env', LINK, expect.anything());
      expect(mockMethods.posixRename).not.toHaveBeenCalled();
    });

    it('refuses a link to a folder', async () => {
      mockMethods.stat.mockResolvedValue({ mode: 0o040755, isDirectory: true });
      await expect(service.uploadFile('/local/.env', LINK)).rejects.toThrow(
        `${LINK} is a link to a folder on the server. Nothing was uploaded.`
      );
      expect(mockMethods.put).not.toHaveBeenCalled();
    });

    it('refuses a broken link and names its target', async () => {
      mockMethods.stat.mockRejectedValue(Object.assign(new Error('No such file'), { code: 'ENOENT' }));
      await expect(service.uploadFile('/local/.env', LINK)).rejects.toThrow(
        `${LINK} is a broken link on the server (it points to ${REAL}). Nothing was uploaded.`
      );
      expect(mockMethods.put).not.toHaveBeenCalled();
    });

    it('uploads nothing when the file behind the link cannot be inspected', async () => {
      mockMethods.stat.mockRejectedValue(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));
      await expect(service.uploadFile('/local/.env', LINK)).rejects.toThrow('Permission denied');
      expect(mockMethods.put).not.toHaveBeenCalled();
    });

    it('asks the server nothing more for an ordinary file', async () => {
      await service.uploadFile('/local/a.php', '/var/www/site/a.php');
      expect(mockMethods.lstat).toHaveBeenCalledTimes(1);
      expect(mockMethods.stat).not.toHaveBeenCalled();
      expect(mockMethods.realPath).not.toHaveBeenCalled();
    });
  });

  // Register NEW-1: when the server cannot store the data (disk or quota
  // full), ssh2 closes the write stream without an error and put() resolves.
  describe('uploadFile: incomplete transfers', () => {
    const localSizes = (...sizes: number[]) => {
      (statLocalFile as jest.Mock).mockReset();
      sizes.forEach(size => (statLocalFile as jest.Mock).mockResolvedValueOnce({ size }));
    };
    // The size the server reports for whatever the upload wrote.
    const remoteSize = (size: number | undefined) => mockMethods.stat.mockResolvedValue({ mode: 0o100644, size });

    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.put.mockReset().mockResolvedValue(undefined);
      mockMethods.posixRename.mockReset().mockResolvedValue(undefined);
      mockMethods.delete.mockReset().mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('fails, leaves the live file alone and removes the temporary file when fewer bytes arrived', async () => {
      localSizes(200000, 200000);
      remoteSize(65536);
      await expect(service.uploadFile('/local/a.php', '/var/www/a.php')).rejects.toThrow(/65536 of 200000 bytes/);
      expect(mockMethods.posixRename).not.toHaveBeenCalled();
      expect(mockMethods.rename).not.toHaveBeenCalled();
      expect(mockMethods.delete).toHaveBeenCalledWith(tempFor('/var/www/a.php'));
    });

    it('replaces the live file when all bytes arrived', async () => {
      localSizes(200000);
      remoteSize(200000);
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      expect(mockMethods.posixRename).toHaveBeenCalledWith(tempFor('/var/www/a.php'), '/var/www/a.php');
    });

    it('accepts a local file that grew just before it was read', async () => {
      localSizes(100, 150);
      remoteSize(150);
      await service.uploadFile('/local/a.log', '/var/www/a.log');
      expect(mockMethods.posixRename).toHaveBeenCalled();
    });

    it('reports an incomplete direct overwrite', async () => {
      localSizes(200000, 200000);
      remoteSize(0);
      mockMethods.put.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));
      await expect(service.uploadFile('/local/a.php', '/var/www/a.php')).rejects.toThrow(/0 of 200000 bytes/);
      expect(mockMethods.delete).not.toHaveBeenCalled();
    });

    it('uploads as before when the server does not report a size', async () => {
      localSizes(200000);
      remoteSize(undefined);
      await service.uploadFile('/local/a.php', '/var/www/a.php');
      expect(mockMethods.posixRename).toHaveBeenCalled();
    });
  });

  describe('uploadFiles', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.put.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('uploads multiple files and returns succeeded list', async () => {
      const results = await service.uploadFiles([
        { localPath: '/local/a.php', remotePath: '/remote/a.php' },
        { localPath: '/local/b.php', remotePath: '/remote/b.php' },
      ], jest.fn());
      expect(results.succeeded).toHaveLength(2);
      expect(results.failed).toHaveLength(0);
    });

    it('continues uploading after individual file failure', async () => {
      mockMethods.put
        .mockRejectedValueOnce(new Error('Connection lost'))
        .mockResolvedValueOnce(undefined);
      const results = await service.uploadFiles([
        { localPath: '/local/a.php', remotePath: '/remote/a.php' },
        { localPath: '/local/b.php', remotePath: '/remote/b.php' },
      ], jest.fn());
      expect(results.failed).toHaveLength(1);
      expect(results.succeeded).toHaveLength(1);
      expect(results.failed[0].error).toBe('Connection lost');
    });

    it('calls progress callback for each file', async () => {
      const onProgress = jest.fn();
      await service.uploadFiles([
        { localPath: '/local/a.php', remotePath: '/remote/a.php' },
        { localPath: '/local/b.php', remotePath: '/remote/b.php' },
      ], onProgress);
      expect(onProgress).toHaveBeenCalledTimes(2);
      expect(onProgress).toHaveBeenNthCalledWith(1, 1, 2, 'a.php');
      expect(onProgress).toHaveBeenNthCalledWith(2, 2, 2, 'b.php');
    });
  });

  describe('get', () => {
    it('downloads remote file and returns a Buffer', async () => {
      const fakeContent = Buffer.from('<?php echo "hello"; ?>');
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.get = jest.fn().mockResolvedValue(fakeContent);
      await service.connect(serverConfig, { password: 'secret' });
      const result = await service.get('/var/www/index.php');
      expect(mockMethods.get).toHaveBeenCalledWith('/var/www/index.php');
      expect(Buffer.isBuffer(result)).toBe(true);
      expect(result.toString()).toBe('<?php echo "hello"; ?>');
    });

    it('converts string result to Buffer', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.get = jest.fn().mockResolvedValue('string content');
      await service.connect(serverConfig, { password: 'secret' });
      const result = await service.get('/var/www/index.php');
      expect(Buffer.isBuffer(result)).toBe(true);
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.get('/var/www/index.php')).rejects.toThrow('Not connected');
    });
  });

  describe('listDirectory', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('returns directories and files from the remote path', async () => {
      mockMethods.list.mockResolvedValue([
        { name: 'html', type: 'd' },
        { name: 'logs', type: 'd' },
        { name: '.htaccess', type: '-' },
      ]);
      const result = await service.listDirectory('/var/www');
      expect(mockMethods.list).toHaveBeenCalledWith('/var/www');
      expect(result).toEqual([
        { name: 'html', type: 'd' },
        { name: 'logs', type: 'd' },
        { name: '.htaccess', type: '-' },
      ]);
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.listDirectory('/var/www')).rejects.toThrow('Not connected');
    });
  });

  describe('resolveRemotePath', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('returns the resolved absolute path from the server', async () => {
      mockMethods.realPath.mockResolvedValue('/home/deploy');
      const result = await service.resolveRemotePath('.');
      expect(mockMethods.realPath).toHaveBeenCalledWith('.');
      expect(result).toBe('/home/deploy');
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.resolveRemotePath('.')).rejects.toThrow('Not connected');
    });
  });

  describe('deleteFile', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('calls sftp.delete with the remote path', async () => {
      mockMethods.delete.mockResolvedValue(undefined);
      await service.deleteFile('/var/www/src/old.php');
      expect(mockMethods.delete).toHaveBeenCalledWith('/var/www/src/old.php');
    });

    it('propagates deletion errors', async () => {
      mockMethods.delete.mockRejectedValue(new Error('No such file'));
      await expect(service.deleteFile('/var/www/src/gone.php')).rejects.toThrow('No such file');
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.deleteFile('/var/www/src/old.php')).rejects.toThrow('Not connected');
    });
  });

  describe('listDirectoryDetailed', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('returns full FileInfo objects from the remote path', async () => {
      mockMethods.list.mockResolvedValue([
        { name: 'logs', type: 'd', size: 4096, modifyTime: 1710000000000, accessTime: 1710000000000, rights: { user: 'rwx' }, owner: 1000, group: 1000 },
        { name: 'app.log', type: '-', size: 52428, modifyTime: 1710100000000, accessTime: 1710100000000, rights: { user: 'rw-' }, owner: 1000, group: 1000 },
      ]);
      const result = await service.listDirectoryDetailed('/var/log');
      expect(mockMethods.list).toHaveBeenCalledWith('/var/log');
      expect(result).toHaveLength(2);
      expect(result[0]).toHaveProperty('size', 4096);
      expect(result[0]).toHaveProperty('modifyTime', 1710000000000);
      expect(result[1]).toHaveProperty('name', 'app.log');
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.listDirectoryDetailed('/var/log')).rejects.toThrow('Not connected');
    });
  });

  describe('connected', () => {
    it('returns false before connecting', () => {
      const fresh = new SftpService();
      expect(fresh.connected).toBe(false);
    });

    it('returns true after connecting', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
      expect(service.connected).toBe(true);
    });

    it('returns false after disconnecting', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.end.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
      await service.disconnect();
      expect(service.connected).toBe(false);
    });
  });

  describe('deleteDirectory', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('calls rmdir with recursive true', async () => {
      mockMethods.rmdir.mockResolvedValue(undefined);
      await service.deleteDirectory('/var/www/old-folder');
      expect(mockMethods.rmdir).toHaveBeenCalledWith('/var/www/old-folder', true);
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.deleteDirectory('/var/www/old-folder')).rejects.toThrow('Not connected');
    });
  });

  describe('statType', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('returns d when remote path is a directory', async () => {
      mockMethods.stat.mockResolvedValue({ isDirectory: true });
      const result = await service.statType('/var/www/uploads');
      expect(mockMethods.stat).toHaveBeenCalledWith('/var/www/uploads');
      expect(result).toBe('d');
    });

    it('returns - when remote path is a regular file', async () => {
      mockMethods.stat.mockResolvedValue({ isDirectory: false });
      const result = await service.statType('/var/www/index.php');
      expect(result).toBe('-');
    });

    it('returns null when file does not exist (ENOENT)', async () => {
      const err = Object.assign(new Error('No such file'), { code: 'ENOENT' });
      mockMethods.stat.mockRejectedValue(err);
      const result = await service.statType('/var/www/missing');
      expect(result).toBeNull();
    });

    it('returns null on permission denied', async () => {
      mockMethods.stat.mockRejectedValue(new Error('Permission denied'));
      const result = await service.statType('/var/www/secret');
      expect(result).toBeNull();
    });

    it('returns null on ELOOP (circular symlink)', async () => {
      mockMethods.stat.mockRejectedValue({ code: 'ELOOP', message: 'Too many levels of symbolic links' });
      const result = await service.statType('/var/www/circular');
      expect(result).toBeNull();
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.statType('/var/www')).rejects.toThrow('Not connected');
    });
  });

  describe('stat', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('returns mtime for an existing remote file', async () => {
      // ssh2-sftp-client's stat() returns modifyTime in MILLISECONDS (it already
      // multiplies the raw ssh2 seconds by 1000 — see node_modules/ssh2-sftp-client/
      // src/index.js: `modifyTime: stats.mtime * 1000`). There is no `mtime` field.
      const mtime = new Date('2026-04-01T12:00:00Z');
      mockMethods.stat.mockResolvedValue({ modifyTime: mtime.getTime(), accessTime: mtime.getTime() });
      const result = await service.stat('/var/www/index.php');
      expect(mockMethods.stat).toHaveBeenCalledWith('/var/www/index.php');
      expect(result).toEqual({ mtime });
    });

    it('returns null when remote file does not exist (ssh2-sftp-client emits code "ENOENT")', async () => {
      // ssh2-sftp-client wraps the underlying SFTP_STATUS_NO_SUCH_FILE (numeric 2)
      // as a JS Error with code === 'ENOENT' via fmtError(...). See
      // node_modules/ssh2-sftp-client/src/constants.js → errorCode.notexist = 'ENOENT'.
      // Empirical: uploading a fresh file produced "_xstat: No such file: ..." with code 'ENOENT'.
      const err = Object.assign(new Error('_xstat: No such file: /var/www/missing.php'), {
        code: 'ENOENT',
      });
      mockMethods.stat.mockRejectedValue(err);
      const result = await service.stat('/var/www/missing.php');
      expect(result).toBeNull();
    });

    it('returns null for an ENOENT error even when message format varies', async () => {
      const err = Object.assign(new Error('something else entirely'), { code: 'ENOENT' });
      mockMethods.stat.mockRejectedValue(err);
      const result = await service.stat('/var/www/missing.php');
      expect(result).toBeNull();
    });

    it('propagates non-ENOENT errors unchanged', async () => {
      mockMethods.stat.mockRejectedValue(new Error('Permission denied'));
      await expect(service.stat('/var/www/secret.php')).rejects.toThrow('Permission denied');
    });

    it('propagates EACCES errors instead of treating them as missing', async () => {
      const err = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      mockMethods.stat.mockRejectedValue(err);
      await expect(service.stat('/var/www/secret.php')).rejects.toThrow('Permission denied');
    });

    it('propagates generic ssh2-sftp-client errors (ERR_GENERIC_CLIENT)', async () => {
      const err = Object.assign(new Error('Generic client error'), { code: 'ERR_GENERIC_CLIENT' });
      mockMethods.stat.mockRejectedValue(err);
      await expect(service.stat('/var/www/file.php')).rejects.toThrow('Generic client error');
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.stat('/var/www/index.php')).rejects.toThrow('Not connected');
    });
  });

  describe('disconnect', () => {
    it('calls end on the client', async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      mockMethods.end.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
      await service.disconnect();
      expect(mockMethods.end).toHaveBeenCalled();
    });
  });

  describe('chmod', () => {
    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('calls chmod on the underlying client with the given mode', async () => {
      mockMethods.chmod.mockResolvedValue(undefined);
      await service.chmod('/var/www/index.php', 0o644);
      expect(mockMethods.chmod).toHaveBeenCalledWith('/var/www/index.php', 0o644);
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.chmod('/var/www/index.php', 0o644)).rejects.toThrow('Not connected');
    });
  });

  describe('execCommand', () => {
    // Build a fake ssh2 exec channel: an EventEmitter that also carries a
    // separate `stderr` EventEmitter and a `destroy` spy, matching the shape
    // execCommand listens on ('data'/'exit'/'close' + channel.stderr 'data').
    type FakeChannel = EventEmitter & { stderr: EventEmitter; destroy: jest.Mock };
    type ExecCallback = (error: Error | undefined, channel: FakeChannel | undefined) => void;

    function makeChannel(): FakeChannel {
      const channel = new EventEmitter() as FakeChannel;
      channel.stderr = new EventEmitter();
      channel.destroy = jest.fn();
      return channel;
    }

    beforeEach(async () => {
      mockMethods.connect.mockResolvedValue(undefined);
      await service.connect(serverConfig, { password: 'secret' });
    });

    it('runs the command with pty:false and returns stdout, stderr, and exitCode', async () => {
      const channel = makeChannel();
      mockSsh2Client.exec.mockImplementation((_command: string, _options: unknown, callback: ExecCallback) => {
        callback(undefined, channel);
        process.nextTick(() => {
          channel.emit('data', Buffer.from('hello\n'));
          channel.stderr.emit('data', Buffer.from('a warning\n'));
          channel.emit('exit', 0);
          channel.emit('close');
        });
      });

      const result = await service.execCommand('echo hello');

      expect(mockSsh2Client.exec).toHaveBeenCalledWith('echo hello', { pty: false }, expect.any(Function));
      expect(result).toEqual({ stdout: 'hello\n', stderr: 'a warning\n', exitCode: 0 });
    });

    // The defining invariant: exit 0 with noisy stderr (MOTD, login banners,
    // shell-init/locale warnings) is a SUCCESS. execCommand makes no pass/fail
    // judgment — it returns exitCode 0 unmodified and the caller decides.
    it('returns exitCode 0 even when stderr is non-empty (MOTD/banner is not a failure)', async () => {
      const channel = makeChannel();
      mockSsh2Client.exec.mockImplementation((_command: string, _options: unknown, callback: ExecCallback) => {
        callback(undefined, channel);
        process.nextTick(() => {
          channel.stderr.emit('data', Buffer.from('Welcome to Ubuntu\nstty: standard input: Inaccessible\n'));
          channel.emit('exit', 0);
          channel.emit('close');
        });
      });

      const result = await service.execCommand('systemctl reload nginx');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('Welcome to Ubuntu');
    });

    it('reports a non-zero exit code without throwing', async () => {
      const channel = makeChannel();
      mockSsh2Client.exec.mockImplementation((_command: string, _options: unknown, callback: ExecCallback) => {
        callback(undefined, channel);
        process.nextTick(() => {
          channel.stderr.emit('data', Buffer.from('command not found\n'));
          channel.emit('exit', 127);
          channel.emit('close');
        });
      });

      const result = await service.execCommand('does-not-exist');

      expect(result).toEqual({ stdout: '', stderr: 'command not found\n', exitCode: 127 });
    });

    // A channel closed by a signal (or with no exit reported) yields a null
    // exitCode — distinct from 0, and the caller's failure trigger.
    it('returns null exitCode when the channel closes without an exit event', async () => {
      const channel = makeChannel();
      mockSsh2Client.exec.mockImplementation((_command: string, _options: unknown, callback: ExecCallback) => {
        callback(undefined, channel);
        process.nextTick(() => {
          channel.emit('data', Buffer.from('partial\n'));
          channel.emit('close');
        });
      });

      const result = await service.execCommand('killed-by-signal');

      expect(result.exitCode).toBeNull();
      expect(result.stdout).toBe('partial\n');
    });

    it('destroys the channel on timeout and resolves with a null exitCode', async () => {
      jest.useFakeTimers();
      const channel = makeChannel();
      mockSsh2Client.exec.mockImplementation((_command: string, _options: unknown, callback: ExecCallback) => {
        callback(undefined, channel);
        // never emits exit/close — simulates a hung command
      });

      const promise = service.execCommand('sleep 100', { timeoutMs: 5000 });
      jest.advanceTimersByTime(5000);
      const result = await promise;

      expect(channel.destroy).toHaveBeenCalled();
      expect(result.exitCode).toBeNull();
      jest.useRealTimers();
    });

    it('rejects when the exec callback returns an error', async () => {
      mockSsh2Client.exec.mockImplementation((_command: string, _options: unknown, callback: ExecCallback) => {
        callback(new Error('Channel open failure'), undefined);
      });

      await expect(service.execCommand('whoami')).rejects.toThrow('Channel open failure');
    });

    it('throws if not connected', async () => {
      const fresh = new SftpService();
      await expect(fresh.execCommand('whoami')).rejects.toThrow('Not connected');
    });
  });
});
