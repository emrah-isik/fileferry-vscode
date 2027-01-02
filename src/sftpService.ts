import SftpClient from 'ssh2-sftp-client';
import * as fs from 'fs';
import { stat as statLocalFile } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { atomicUploadTempPath } from './atomicUploadTempPath';
import { UploadPair, UploadResult } from './types';
import type { ConnectTarget } from './connectTarget';
import { ContentChangedError, sendVerified, withVerifiedCopy } from './verifiedSource';
import { resolveAgentSocket } from './ssh/agentResolver';
import { getRawClient } from './ssh/rawClient';
import { settleOnEnd } from './ssh/settleOnEnd';
import {
  connectProviderRegistry,
  createKeyboardInteractiveListener,
  KeyboardInteractiveProvider,
  PrePromptTimer,
  PromptContext,
  PRE_PROMPT_TIMEOUT_MS,
} from './ssh/connectProviders';
import { ConnectionCancelledError, HopConnectError, HostNotTrustedError, InteractionRequiredError, VerificationRequiredError } from './ssh/connectErrors';
import { DEFAULT_ALGORITHMS } from './ssh/defaultAlgorithms';
import { chainConnect, ChainConnectResult } from './ssh/chainConnect';
import { reportRouteNotices, resolveRoute } from './ssh/routeResolution';
import type { ResolverDeps } from './ssh/SshConfigResolver';
import { TransferService, RemoteCommandResult, RemoteCommandRunner, RemoteTarget, FileEntry, UploadFileOptions } from './transferService';

// Mode of a file an upload creates when the caller names none: readable by
// all, writable by its owner only.
const DEFAULT_NEW_FILE_MODE = 0o644;
// Permission, setuid, setgid and sticky bits of a stat mode, without the
// file-type bits.
const PERMISSION_BITS = 0o7777;

function isPermissionDenied(err: { code?: string | number; message?: string }): boolean {
  if (err.code === 'EACCES' || err.code === 3) {
    return true;
  }
  return /permission denied/i.test(err.message ?? '');
}

async function localFileSize(localPath: string): Promise<number | undefined> {
  try {
    return (await statLocalFile(localPath)).size;
  } catch {
    return undefined; // the upload itself reports a missing or unreadable file
  }
}

// ssh2-sftp-client has lstat(), its type package does not.
type SftpClientWithLstat = SftpClient & { lstat(remotePath: string): Promise<SftpClient.FileStats> };

// Where an upload writes: the path itself, or the real file behind a link.
interface UploadTarget {
  path: string;
  mode: number;
  /** The path is a link the server does not resolve: only writing into it keeps it. */
  overwriteInPlace: boolean;
}

export class SftpService implements TransferService, RemoteCommandRunner {
  private client: SftpClient | null = null;
  // Pool leases held by the current session's jump-host chain (18a-2a).
  // Released on disconnect and on a failed connect attempt.
  private chain: ChainConnectResult | null = null;

  // The client whose connection closed without disconnect() being called. It
  // stays in `client`, so an operation still running on it fails with the
  // library's own error, but it no longer counts as connected.
  private lostClient: SftpClient | null = null;

  get connected(): boolean {
    return this.client !== null && this.client !== this.lostClient;
  }

  /** Pool keys of the current session's hops (Q34) — empty when direct or disconnected. */
  get routeKeys(): readonly string[] {
    return this.chain?.hopKeys ?? [];
  }

  /**
   * Opens the SFTP session.
   *
   * Prompt providers come from `options` when given (explicit wins) and from
   * the `connectProviderRegistry` otherwise, so every SSH connect in the
   * extension verifies host keys and answers keyboard-interactive challenges
   * without each call site wiring UI.
   *
   * `options.interactive` (default `true`) decides whether this connect may
   * raise UI at all. Interactive: when a keyboard-interactive provider is
   * present `tryKeyboard` is on for every auth method (a
   * `publickey,keyboard-interactive` server can't authenticate otherwise),
   * and ssh2's `readyTimeout` — which would time out a prompt the user takes
   * longer than 20 s to answer — is replaced by a 20 s timer that only guards
   * the stretch before the first prompt opens. Non-interactive (background
   * triggers): NEVER prompts, but still verifies — the host key is checked
   * against the trust store only ('unknown'/'changed' fail closed with
   * `HostNotTrustedError`), a keyboard-interactive credential fails fast with
   * `VerificationRequiredError`, `tryKeyboard` is off, and ssh2 keeps its
   * default `readyTimeout`.
   */
  async connect(
    server: ConnectTarget,
    credentials: { password?: string; passphrase?: string },
    options?: {
      /**
       * ssh2 callback form ONLY. Must return `undefined` and deliver the verdict
       * through `verify(permitted)`; ssh2 treats any non-undefined return value
       * (including a Promise from an `async` function) as an immediate verdict.
       * An explicit verifier bypasses the registry's `HostKeyProvider`.
       */
      hostVerifier?: (key: Buffer, verify: (permitted: boolean) => void) => void;
      /** Answers keyboard-interactive challenges; bypasses the registry's provider. */
      keyboardInteractive?: KeyboardInteractiveProvider;
      /**
       * `false` = background connect: never prompt (the explicit prompt
       * options above are ignored too), fail fast with a typed
       * `InteractionRequiredError` when verification would need the user.
       * Default `true`.
       */
      interactive?: boolean;
      /**
       * Aborting cancels the connect from outside (18a-2b §I wedge fix):
       * the promise rejects with `ConnectionCancelledError`, the client is
       * torn down, chain leases are released, and an open prompt raised via
       * the registered providers is dismissed.
       */
      signal?: AbortSignal;
      /** `~/.ssh/config` access (18b) — unset in production; tests inject a reader/path. */
      sshConfig?: ResolverDeps;
    }
  ): Promise<void> {
    const firstAttempt = { keychainAnswerUsed: false, userPrompted: false };
    try {
      await this.connectAttempt(server, credentials, options, true, firstAttempt);
    } catch (err: unknown) {
      // ssh2's default authHandler offers keyboard-interactive exactly once per
      // connection, so a keychain auto-answer with a stale password consumes
      // the only attempt before the user ever sees a prompt. Reconnect once
      // with the auto-answer disabled — R5's "then asks the user".
      const authFailed = /authentication methods failed/i.test((err as Error).message ?? '');
      if (!authFailed || !firstAttempt.keychainAnswerUsed || firstAttempt.userPrompted || options?.signal?.aborted) {
        throw err;
      }
      connectProviderRegistry.get().log(
        `keychain answer for ${server.username}@${server.host}:${server.port} was rejected — reconnecting to ask interactively`
      );
      await this.connectAttempt(server, credentials, options, false, { keychainAnswerUsed: false, userPrompted: false });
    }
  }

  private async connectAttempt(
    server: ConnectTarget,
    credentials: { password?: string; passphrase?: string },
    options: Parameters<TransferService['connect']>[2],
    allowKeychainAutoAnswer: boolean,
    attempt: { keychainAnswerUsed: boolean; userPrompted: boolean }
  ): Promise<void> {
    const providers = connectProviderRegistry.get();

    // Route (18b): an ~/.ssh/config alias resolves HostName/Port/User/
    // IdentityFile for the target and, unless the credential has explicit
    // jump hosts (which win — Q5-1), its ProxyJump chain. Notices (ignored
    // ProxyJump, unsupported ProxyCommand) are emitted once per session.
    const route = resolveRoute(server, options?.sshConfig);
    server = route.target;
    reportRouteNotices(route, providers);

    const target = { username: server.username, host: server.host, port: server.port };
    const interactiveAllowed = options?.interactive !== false;
    const signal = options?.signal;

    if (signal?.aborted) {
      throw new ConnectionCancelledError('the connection request was superseded');
    }

    if (!interactiveAllowed && server.authMethod === 'keyboard-interactive') {
      // The credential's whole auth method is answering prompts — there is
      // nothing a background connect could even attempt. Fail before dialing
      // (and before this.client is set, so `connected` stays false).
      throw new VerificationRequiredError(target.host, target.port);
    }

    // Jump-host chain (18a-2a): lease every hop from the pool and open the
    // forward to the target BEFORE creating the SFTP client — a hop failure
    // must leave `connected` false. The chain honours the same interactive
    // flag per hop (R8-18).
    let chain: ChainConnectResult | null = null;
    if (route.hops.length > 0) {
      const jumpHostSupport = providers.jumpHosts;
      if (!jumpHostSupport) {
        throw new Error('This connection uses jump hosts, but jump-host support is not initialised in this context');
      }
      try {
        chain = await chainConnect(
          target,
          route.hops,
          { interactive: interactiveAllowed, signal },
          {
            pool: jumpHostSupport.pool,
            resolveHopCredential: (id) => jumpHostSupport.resolveCredential(id),
            providers,
            coordinator: connectProviderRegistry.coordinator,
            sshConfig: options?.sshConfig,
          }
        );
      } catch (error: unknown) {
        // Background callers detect `instanceof InteractionRequiredError` for
        // their fail-fast warning (18a-1b) — surface the typed cause (which
        // names the hop's host:port) instead of hiding it inside the wrapper.
        if (error instanceof HopConnectError && error.cause instanceof InteractionRequiredError) {
          throw error.cause;
        }
        throw error;
      }
    }
    this.chain = chain;

    const client = settleOnEnd(new SftpClient());
    this.client = client;

    const configuredProvider = interactiveAllowed
      ? options?.keyboardInteractive ?? providers.keyboardInteractive
      : undefined;
    // Tracked so a failed auth can tell "the keychain silently consumed the
    // one keyboard-interactive attempt" from "the user already typed".
    const keyboardInteractive: KeyboardInteractiveProvider | undefined = configuredProvider && {
      prompt: (request, context) => {
        attempt.userPrompted = true;
        return configuredProvider.prompt(request, context);
      },
    };

    let timer: PrePromptTimer | undefined;
    const context: PromptContext = { promptOpened: () => timer?.promptOpened(), signal };

    // Set when the store-only check refuses the host; thrown in place of
    // ssh2's generic handshake error so callers get a recognisable type.
    let hostKeyRefusal: HostNotTrustedError | undefined;

    const hostVerifier = interactiveAllowed
      ? options?.hostVerifier
        ?? (providers.hostKey
          ? (key: Buffer, verify: (permitted: boolean) => void): void => {
            providers.hostKey!.verify({ host: target.host, port: target.port }, key, context, verify);
          }
          : undefined)
      : (providers.hostKey
        ? (key: Buffer, verify: (permitted: boolean) => void): void => {
          providers.hostKey!.checkStored({ host: target.host, port: target.port }, key).then(
            (status) => {
              if (status === 'trusted') {
                verify(true);
                return;
              }
              hostKeyRefusal = new HostNotTrustedError(target.host, target.port, status);
              verify(false);
            },
            (error: unknown) => {
              // Fail closed: an unreadable store is never a "yes".
              const message = error instanceof Error ? error.message : String(error);
              providers.log(`host key store check for ${target.host}:${target.port} failed: ${message}`);
              hostKeyRefusal = new HostNotTrustedError(target.host, target.port, 'unknown');
              verify(false);
            }
          );
        }
        : undefined);

    const interactive = interactiveAllowed
      && (keyboardInteractive !== undefined || hostVerifier !== undefined);

    // Build the connection config based on auth method. ssh2-sftp-client's
    // ConnectOptions has optional fields that vary by auth method, so we
    // assemble it incrementally below.
    const connectConfig: SftpClient.ConnectOptions = {
      host: server.host,
      port: server.port,
      username: server.username,
      // ssh2 types `algorithms` with string-literal unions per category; our
      // values are plain string arrays validated at runtime, so narrow to the
      // library's expected shape here.
      algorithms: (server.algorithms ?? DEFAULT_ALGORITHMS) as SftpClient.ConnectOptions['algorithms'],
      tryKeyboard: keyboardInteractive !== undefined,
      ...(hostVerifier ? { hostVerifier } : {}),
      ...(interactive ? { readyTimeout: 0 } : {}),
      // Through a chain, ssh2 dials over the last hop's forward instead of a
      // TCP socket (pass-through verified — review §1).
      ...(chain ? { sock: chain.sock } : {}),
    };

    if (server.authMethod === 'password') {
      // On the retry after a rejected keychain answer the password is
      // known-wrong; offering it again is pointless — and stock Ubuntu sshd
      // (UsePAM) kills the connection post-auth when a successful
      // keyboard-interactive follows a failed password auth. Retry KI-only.
      if (allowKeychainAutoAnswer) {
        connectConfig.password = credentials.password;
      }
    } else if (server.authMethod === 'key') {
      // Expand ONLY a leading ~ — a ~ elsewhere is part of the path
      // (Windows 8.3 short names like C:\Users\RUNNER~1 contain one).
      const keyPath = server.privateKeyPath!.replace(/^~(?=[/\\]|$)/, os.homedir());
      try {
        connectConfig.privateKey = fs.readFileSync(keyPath);
      } catch {
        throw new Error(`Could not read private key file "${keyPath}". Check the file exists and is readable.`);
      }
      if (credentials.passphrase) {
        connectConfig.passphrase = credentials.passphrase;
      }
    } else if (server.authMethod === 'agent') {
      connectConfig.agent = resolveAgentSocket(server.agentSocketPath);
    }

    // A cancelled prompt, an expired pre-prompt timer, or an outside abort
    // (options.signal) must fail the connect even though ssh2 is still
    // waiting on the wire: race the connect against an abort promise and
    // tear the client down.
    let rejectAbort!: (error: Error) => void;
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    const abort = (reason: string | Error): void => {
      rejectAbort(typeof reason === 'string' ? new Error(reason) : reason);
      void client.end().catch(() => undefined);
      if (this.client === client) {
        this.client = null;
      }
      if (this.chain === chain) {
        chain?.release();
        this.chain = null;
      }
    };
    const onSignalAbort = (): void => {
      abort(new ConnectionCancelledError('the connection request was superseded'));
    };
    signal?.addEventListener('abort', onSignalAbort, { once: true });

    if (keyboardInteractive) {
      // Register before connect, so the listener is ready for the first challenge.
      getRawClient(client).on('keyboard-interactive', createKeyboardInteractiveListener(connectProviderRegistry.coordinator, {
        target,
        authMethod: server.authMethod,
        password: credentials.password,
        provider: keyboardInteractive,
        allowKeychainAutoAnswer,
        onKeychainAutoAnswer: () => { attempt.keychainAnswerUsed = true; },
        context,
        log: providers.log,
        abort,
      }));
    }

    if (interactive) {
      timer = new PrePromptTimer(PRE_PROMPT_TIMEOUT_MS, () => {
        providers.log(`connect to ${target.username}@${target.host}:${target.port}: no prompt opened within 20 s — giving up`);
        abort('Timed out waiting for the SSH handshake (20 s) before any prompt opened');
      });
    }

    try {
      await Promise.race([client.connect(connectConfig), aborted]);
    } catch (err: unknown) {
      if (this.client === client) {
        this.client = null;
      }
      if (this.chain === chain) {
        chain?.release();
        this.chain = null;
      }
      if (hostKeyRefusal) {
        throw hostKeyRefusal;
      }
      const msg = (err as Error).message ?? '';
      if (msg.includes('parse') && msg.toLowerCase().includes('privatekey')) {
        throw new Error('Could not parse private key file. Supported formats: OpenSSH, PEM, PPK');
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onSignalAbort);
      timer?.dispose();
    }

    // ssh2-sftp-client gives no sign that its connection closed; without this
    // a long-lived session (the Remote Files panel) is never replaced.
    getRawClient(client).on('close', () => {
      if (this.client !== client) {
        return;
      }
      this.lostClient = client;
      this.chain?.release();
      this.chain = null;
    });
  }

  async uploadFile(localPath: string, remotePath: string, options?: UploadFileOptions): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before uploading.');
    }

    // One client for the whole upload: a disconnect() in between clears the
    // field, and the remaining steps must fail on the closed session.
    const client = this.client;

    const target = await this.resolveUploadTarget(client, remotePath, options?.newFileMode);

    // Always name the mode (register R2-8): ssh2's write stream sets its mode
    // with an explicit chmod and defaults to 0o666, which the server's umask
    // does not narrow, so an upload without one ends world-writable.
    const putOptions = { writeStreamOptions: { mode: target.mode } };

    await this.writeUpload(client, localPath, target, putOptions, options?.expectedSha256);

    if (target.path !== remotePath) {
      connectProviderRegistry.get().log(`${remotePath} is a link, wrote ${target.path}`);
    }
  }

  private async writeUpload(
    client: SftpClient,
    localPath: string,
    target: UploadTarget,
    putOptions: { writeStreamOptions: { mode: number } },
    expectedSha256?: string
  ): Promise<void> {
    const sizeBefore = await localFileSize(localPath);
    const putDirectly = async (sourcePath: string): Promise<void> => {
      await client.put(sourcePath, target.path, putOptions);
      await this.assertStoredCompletely(sourcePath, sizeBefore, target.path);
    };
    const overwriteInPlace = (): Promise<void> => (expectedSha256 === undefined
      ? putDirectly(localPath)
      : withVerifiedCopy(localPath, expectedSha256, putDirectly));
    if (target.overwriteInPlace) {
      return overwriteInPlace();
    }

    // Atomic upload: write to a temp file, then rename in one operation.
    // If the transfer is interrupted, the original file remains intact.
    // Unique per upload: see atomicUploadTempPath.
    const tempPath = atomicUploadTempPath(target.path);
    const putTemporary = async (): Promise<void> => {
      if (expectedSha256 === undefined) {
        await client.put(localPath, tempPath, putOptions);
        return;
      }
      try {
        await sendVerified(localPath, expectedSha256, source => client.put(source, tempPath, putOptions));
      } catch (error: unknown) {
        if (error instanceof ContentChangedError) {
          await client.delete(tempPath).catch(() => undefined);
        }
        throw error;
      }
    };

    try {
      await putTemporary();
    } catch (err: unknown) {
      const error = err as { code?: string | number; message?: string };
      // Remote directory doesn't exist — create it recursively and retry
      if (error.code === 'ERR_BAD_PATH' || error.message?.includes('No such file')) {
        const remoteDir = path.posix.dirname(target.path);
        await client.mkdir(remoteDir, true);
        await putTemporary();
      } else if (isPermissionDenied(error)) {
        // Target file is writable but the directory isn't (common on shared
        // hosting), so creating the sidecar temp file fails. Fall back to a
        // direct overwrite — non-atomic, but lets the upload succeed.
        return overwriteInPlace();
      } else {
        throw err;
      }
    }

    try {
      await this.assertStoredCompletely(localPath, sizeBefore, tempPath);
      // posixRename uses OpenSSH's POSIX rename extension — atomic overwrite.
      // Falls back to regular rename (works when the target doesn't exist yet).
      try {
        await client.posixRename(tempPath, target.path);
      } catch {
        await client.rename(tempPath, target.path);
      }
    } catch (err: unknown) {
      // Clean up the orphaned temp file
      try {
        await client.delete(tempPath);
      } catch {
        // Best effort — ignore cleanup failure
      }
      throw err;
    }
  }

  // A put() that resolved does not prove the data was stored (register NEW-1):
  // when the server refuses a write, for example with its disk or quota full,
  // ssh2 closes the stream without an error. Renaming the result would replace
  // the live file with an empty or cut-off one. A size the server does not
  // report proves nothing either way and is accepted.
  private async assertStoredCompletely(
    localPath: string, sizeBefore: number | undefined, storedPath: string
  ): Promise<void> {
    if (sizeBefore === undefined) {
      return;
    }
    const storedSize = await this.client!.stat(storedPath).then(
      stats => stats.size as number | undefined,
      () => undefined
    );
    if (storedSize === undefined || storedSize === sizeBefore) {
      return;
    }
    // The local file may have changed between measuring and reading it.
    const sizeNow = await localFileSize(localPath);
    if (storedSize !== sizeNow) {
      throw new Error(
        `Upload incomplete: the server stored ${storedSize} of ${sizeNow ?? sizeBefore} bytes. Its disk or quota may be full.`
      );
    }
  }

  // What an upload to `remotePath` must write, and with which mode: the mode of
  // the file it replaces, so a deploy never changes permissions, or the mode for
  // a new file. A path that cannot be inspected is treated as new.
  //
  // A link is followed to its real file (register B-03): the rename at the end
  // of an upload would replace the link and leave the real file as it was. An
  // ordinary file costs one request, as before.
  private async resolveUploadTarget(
    client: SftpClient, remotePath: string, newFileMode: number = DEFAULT_NEW_FILE_MODE
  ): Promise<UploadTarget> {
    let isLink: boolean;
    let mode: number;
    try {
      const entry = await (client as SftpClientWithLstat).lstat(remotePath);
      isLink = entry.isSymbolicLink;
      mode = entry.mode & PERMISSION_BITS;
    } catch {
      return { path: remotePath, mode: newFileMode, overwriteInPlace: false };
    }
    if (!isLink) {
      return { path: remotePath, mode, overwriteInPlace: false };
    }

    // '' stands for a path the server cannot resolve.
    const realPath = await client.realPath(remotePath).catch(() => '');
    const resolved = realPath !== '' && realPath !== remotePath;
    const realFile = await client.stat(remotePath).catch((err: unknown) => {
      if ((err as { code?: string | number }).code !== 'ENOENT') {
        throw err;
      }
      const pointsTo = resolved ? ` (it points to ${realPath})` : '';
      throw new Error(`${remotePath} is a broken link on the server${pointsTo}. Nothing was uploaded.`);
    });
    if (realFile.isDirectory) {
      throw new Error(`${remotePath} is a link to a folder on the server. Nothing was uploaded.`);
    }
    return {
      path: resolved ? realPath : remotePath,
      mode: realFile.mode & PERMISSION_BITS,
      overwriteInPlace: !resolved,
    };
  }

  // Downloads a remote file and returns its content as a Buffer.
  // Used by DiffService to fetch the remote version for side-by-side comparison.
  async get(remotePath: string): Promise<Buffer> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before downloading.');
    }
    const result = await this.client.get(remotePath);
    if (Buffer.isBuffer(result)) {
      return result;
    }
    // ssh2-sftp-client may return a string depending on options
    return Buffer.from(result as string);
  }

  async uploadFiles(
    pairs: UploadPair[],
    onProgress: (current: number, total: number, filename: string) => void
  ): Promise<UploadResult> {
    const result: UploadResult = { succeeded: [], failed: [] };

    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i];
      onProgress(i + 1, pairs.length, path.basename(pair.localPath));

      try {
        await this.uploadFile(pair.localPath, pair.remotePath);
        result.succeeded.push(pair);
      } catch (err: unknown) {
        const error = err as { message?: string };
        result.failed.push({ pair, error: error.message ?? String(err) });
      }
    }

    return result;
  }

  async listDirectory(remotePath: string): Promise<Array<{ name: string; type: string }>> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before listing directories.');
    }
    const items = await this.client.list(remotePath);
    return items.map(item => ({ name: item.name, type: item.type }));
  }

  async listDirectoryDetailed(remotePath: string): Promise<FileEntry[]> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before listing directories.');
    }
    const items = await this.client.list(remotePath);
    return items.map(item => {
      const mode = rightsToOctalMode((item as { rights?: { user: string; group: string; other: string } }).rights);
      return {
        name: item.name,
        type: item.type as 'd' | '-' | 'l',
        size: item.size,
        modifyTime: item.modifyTime,
        ...(mode !== undefined ? { mode } : {}),
      };
    });
  }

  async resolveRemotePath(remotePath: string): Promise<string> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before resolving paths.');
    }
    return await this.client.realPath(remotePath);
  }

  async statType(remotePath: string): Promise<'d' | '-' | null> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before stat.');
    }
    try {
      const stats = await this.client.stat(remotePath);
      return stats.isDirectory ? 'd' : '-';
    } catch {
      return null;
    }
  }

  async stat(remotePath: string): Promise<{ mtime: Date } | null> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before stat.');
    }
    try {
      // Typed (no `as any`) so the compiler enforces the field name: FileStats exposes
      // `modifyTime` (already in milliseconds — the library multiplies raw ssh2 seconds
      // by 1000), and has no `mtime`. Reading `stats.mtime` used to compile via the cast
      // and silently yield NaN, disabling every mtime comparison.
      const stats = await this.client.stat(remotePath);
      return { mtime: new Date(stats.modifyTime) };
    } catch (err: unknown) {
      // ssh2-sftp-client normalizes SFTP "no such file" to code === 'ENOENT'
      // (see node_modules/ssh2-sftp-client/src/constants.js). Returning null
      // here lets FileDateGuard treat a missing remote file as "new file, no conflict".
      const error = err as { code?: string | number };
      if (error.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async inspectTargets(remotePaths: string[]): Promise<Map<string, RemoteTarget>> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before inspecting files.');
    }
    const client = this.client;
    const targets = new Map<string, RemoteTarget>();
    for (const remotePath of remotePaths) {
      targets.set(remotePath, await this.inspectTarget(client as SftpClientWithLstat, remotePath));
    }
    return targets;
  }

  private async inspectTarget(client: SftpClientWithLstat, remotePath: string): Promise<RemoteTarget> {
    const orMissing = (error: unknown): null => {
      if ((error as { code?: string | number }).code === 'ENOENT') {
        return null;
      }
      throw error;
    };
    const entry = await client.lstat(remotePath).catch(orMissing);
    if (entry === null) {
      return { kind: 'missing' };
    }
    const file = entry.isSymbolicLink ? await client.stat(remotePath).catch(orMissing) : entry;
    if (file === null) {
      return { kind: 'unusable', reason: 'is a broken link on the server' };
    }
    if (file.isDirectory) {
      return entry.isSymbolicLink ? { kind: 'unusable', reason: 'is a link to a folder on the server' } : { kind: 'folder' };
    }
    const realPath = entry.isSymbolicLink ? await client.realPath(remotePath) : '';
    return {
      kind: 'file',
      size: file.size,
      modifyTimeMs: file.modifyTime,
      isLink: entry.isSymbolicLink,
      ...(realPath !== '' && realPath !== remotePath ? { realPath } : {}),
    };
  }

  async mkdir(remotePath: string, recursive: boolean = false): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before mkdir.');
    }
    await this.client.mkdir(remotePath, recursive);
  }

  async exists(remotePath: string): Promise<boolean> {
    return (await this.statType(remotePath)) !== null;
  }

  async deleteFile(remotePath: string): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before deleting files.');
    }
    await this.client.delete(remotePath);
  }

  async deleteDirectory(remotePath: string): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before deleting directories.');
    }
    await this.client.rmdir(remotePath, true);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before renaming.');
    }
    // posixRename uses OpenSSH's POSIX rename extension — atomic overwrite.
    // Falls back to regular rename (works when the target doesn't exist yet).
    const client = this.client;
    try {
      await client.posixRename(oldPath, newPath);
    } catch {
      await client.rename(oldPath, newPath);
    }
  }

  async chmod(remotePath: string, mode: number): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before chmod.');
    }
    await this.client.chmod(remotePath, mode);
  }

  // Runs a shell command on the remote host over the same ssh2 connection the
  // SFTP session already holds — no second auth, the deploy's own context.
  // Returns stdout, stderr, and the raw exit code WITHOUT judging success:
  // many servers write benign chatter to stderr on a 0-exit command (MOTD,
  // login banners, shell-init/locale warnings), so judging on stderr would
  // abort deploys on noise. The caller decides on exitCode alone. A `null`
  // exitCode (channel closed via signal, or destroyed on timeout) is the real
  // failure case, distinct from a 0 exit with non-empty stderr.
  async execCommand(command: string, options?: { timeoutMs?: number }): Promise<RemoteCommandResult> {
    if (!this.client) {
      throw new Error('Not connected. Call connect() before running remote commands.');
    }

    const underlyingClient = getRawClient(this.client);

    return new Promise<RemoteCommandResult>((resolve, reject) => {
      // Deliberately pty:false — a PTY merges stdout+stderr and invites
      // login-shell banner noise; a plain exec channel keeps the streams
      // separate and quieter.
      underlyingClient.exec(command, { pty: false }, (error, channel) => {
        if (error) {
          reject(error);
          return;
        }

        let stdout = '';
        let stderr = '';
        let exitCode: number | null = null;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          if (timer) {
            clearTimeout(timer);
          }
          resolve({ stdout, stderr, exitCode });
        };

        if (options?.timeoutMs && options.timeoutMs > 0) {
          timer = setTimeout(() => {
            // A hung command can't be allowed to wedge the deploy: tear the
            // channel down and resolve with whatever was captured. exitCode
            // stays null, so the caller treats the timeout as a failure.
            channel.destroy();
            finish();
          }, options.timeoutMs);
        }

        channel.on('data', (data: Buffer) => { stdout += data.toString(); });
        channel.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
        // 'exit' carries the real exit code (or null on a signal); 'close'
        // fires once the streams are fully drained, so we resolve there.
        channel.on('exit', (code: number | null) => { exitCode = code; });
        channel.on('close', () => { finish(); });
      });
    });
  }

  async disconnect(): Promise<void> {
    await this.client?.end();
    this.client = null;
    // Release the jump-host leases AFTER the target session closed — the
    // close travels over the hop's forward.
    this.chain?.release();
    this.chain = null;
  }
}

// ssh2-sftp-client reports permissions as rights triads ('rw', 'rwx', 'rws');
// fold them into the octal mode FileEntry carries. Lowercase s/t mean the
// special bit PLUS execute; uppercase S/T mean the special bit without it.
function rightsToOctalMode(
  rights?: { user?: string; group?: string; other?: string }
): string | undefined {
  // All three triads must be present (empty string is a valid triad: no
  // permissions). A partial rights object from an odd server yields no mode
  // rather than a wrong one.
  if (!rights || typeof rights.user !== 'string' || typeof rights.group !== 'string' || typeof rights.other !== 'string') {
    return undefined;
  }
  const { user, group, other } = rights;
  const triadDigit = (triad: string): number =>
    (triad.includes('r') ? 4 : 0) + (triad.includes('w') ? 2 : 0) + (/[xst]/.test(triad) ? 1 : 0);
  const specialDigit =
    (/[sS]/.test(user) ? 4 : 0) + (/[sS]/.test(group) ? 2 : 0) + (/[tT]/.test(other) ? 1 : 0);
  const base = `${triadDigit(user)}${triadDigit(group)}${triadDigit(other)}`;
  return specialDigit > 0 ? `${specialDigit}${base}` : base;
}
