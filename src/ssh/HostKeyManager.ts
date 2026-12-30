import * as path from 'path';
import * as crypto from 'crypto';
import { utils as ssh2Utils } from 'ssh2';
import { JsonFileContents, readJsonFile, writeFileAtomically } from '../storage/atomicJsonFile';

export type HostKeyStatus = 'trusted' | 'unknown' | 'changed';

interface HostKeyEntry {
  /** Key algorithm (`ssh-ed25519`, `ssh-rsa`, …); informational only — never part of the match. */
  type: string;
  /** Base64 of the raw host-key blob as ssh2 hands it to `hostVerifier`. */
  key: string;
  addedAt: string;
}

type KnownHosts = Record<string, HostKeyEntry>;

/** Type recorded when the blob cannot be parsed (and by every entry written before 0.14.1). */
export const UNKNOWN_KEY_TYPE = 'ssh-unknown';

/** The part of VS Code's SecretStorage this class needs (`context.secrets`). */
export interface HostKeySecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

/**
 * Trust-on-first-use store for SSH host keys.
 *
 * R2-1: the trusted key of each host lives in SecretStorage (the OS
 * keychain), one secret per `[host]:port`, and `check()` reads nothing else.
 * Until 0.16.1 the only store was `globalStorage/known_hosts.json`, a plain
 * file: anything able to write it could pre-trust another host's key and so
 * remove the unknown-host prompt, the one thing standing between a redirected
 * SFTP credential and its password. The file is still written on every
 * `trust()`, as a readable record and so that an older version finds its
 * hosts after a downgrade. An edit to it can no longer make a host trusted;
 * the one thing it still does is revoke: a host whose entry is removed from
 * the file is asked about again, as the user guide has always described.
 *
 * Upgrade: the first use copies every entry of the existing file into
 * SecretStorage once and sets a marker; after the marker nothing in the file
 * can add trust. A file that cannot be read leaves the upgrade open.
 *
 * SecretStorage is shared by local, WSL and Remote-SSH windows, the file is
 * not (C-04). Marker and trusted keys therefore carry the environment's
 * identifier: each environment is upgraded once, its file revokes only its
 * own trust, and `localhost` may be a different server in each.
 *
 * Matching is by key material only: the stored `type` is descriptive and
 * ignored, so entries written by older versions (all typed `ssh-unknown`)
 * keep working. Checks and trusts run one at a time through an in-process
 * promise chain, so concurrent `trust()` calls cannot lose an entry to a
 * load→write race and a check never sees half of a trust. Two windows
 * trusting different hosts at the same moment can still lose one entry of
 * the file; that host is asked about again.
 */
export class HostKeyManager {
  private readonly filePath: string;
  private queue: Promise<unknown> = Promise.resolve();
  private migration: Promise<boolean> | null = null;

  constructor(
    storageDir: string,
    private readonly secrets: HostKeySecretStore,
    /** See `environmentIdentifier`. */
    private readonly environmentId: string
  ) {
    this.filePath = path.join(storageDir, 'known_hosts.json');
  }

  async check(host: string, port: number, key: string): Promise<HostKeyStatus> {
    await this.migrateKnownHosts();
    return this.enqueue(() => this.checkStoredKey(host, port, key));
  }

  private async checkStoredKey(host: string, port: number, key: string): Promise<HostKeyStatus> {
    const secretKey = this.secretKey(this.hostId(host, port));
    const trustedKey = await this.secrets.get(secretKey);
    if (trustedKey === undefined) {
      return 'unknown';
    }
    // The file can still take trust away, never grant it: removing a host's
    // entry from known_hosts.json is the documented way to be asked again.
    // Once seen, the removal is final: the keychain entry goes too, so
    // writing the old entry back into the file cannot restore the trust.
    const contents = await this.readKnownHosts();
    if (contents.hosts === null) {
      // Damaged or unreadable: whether the entry is still there cannot be
      // told, so ask, but keep the trust for when the file is readable (C-11).
      return 'unknown';
    }
    if (contents.hosts[this.hostId(host, port)] === undefined) {
      await this.secrets.delete(secretKey);
      return 'unknown';
    }
    return trustedKey === key ? 'trusted' : 'changed';
  }

  /**
   * One-time upgrade step, also run lazily before any check or trust: copies
   * the hosts trusted by an older version from known_hosts.json into
   * SecretStorage, then sets the marker that ends the file's authority. Safe
   * to call any number of times, and from several windows at once (they all
   * copy the same values).
   */
  async migrateKnownHosts(): Promise<void> {
    if (this.migration === null) {
      const migration = this.runMigration();
      // An attempt that failed (keychain unavailable) or could not read the
      // file is repeated on the next call.
      const repeatOnNextCall = (): void => {
        if (this.migration === migration) {
          this.migration = null;
        }
      };
      migration.then(completed => { if (!completed) { repeatOnNextCall(); } }, repeatOnNextCall);
      this.migration = migration;
    }
    await this.migration;
  }

  /** Resolves to whether the upgrade is complete. */
  private async runMigration(): Promise<boolean> {
    const markerKey = `fileferry.knownHosts.migrated.${this.environmentId}`;
    if (await this.secrets.get(markerKey) !== undefined) {
      return true;
    }
    const { hosts } = await this.readKnownHosts();
    if (hosts === null) {
      return false;
    }
    for (const [hostId, entry] of Object.entries(hosts)) {
      if (typeof entry?.key !== 'string') {
        continue;
      }
      const secretKey = this.secretKey(hostId);
      if (await this.secrets.get(secretKey) === undefined) {
        await this.secrets.store(secretKey, entry.key);
      }
    }
    await this.secrets.store(markerKey, '1');
    return true;
  }

  async trust(host: string, port: number, key: string): Promise<void> {
    await this.migrateKnownHosts();
    return this.enqueue(async () => {
      const contents = await this.readKnownHosts();
      if (contents.state === 'unreadable') {
        // Writing now would replace every other host's entry.
        throw contents.error;
      }
      const hosts = contents.hosts ?? {};
      hosts[this.hostId(host, port)] = {
        type: this.keyType(key),
        key,
        addedAt: new Date().toISOString().slice(0, 10),
      };
      // The file first: a keychain entry without its line in the file reads
      // as a revoked host, and another window checking in between would
      // delete it. The other way round that window only asks.
      await writeFileAtomically(this.filePath, JSON.stringify(hosts, null, 2));
      await this.secrets.store(this.secretKey(this.hostId(host, port)), key);
    });
  }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(operation);
    // Keep the chain alive even if this one fails; the caller still sees the rejection.
    this.queue = result.catch(() => undefined);
    return result;
  }

  getFingerprint(key: string): string {
    const hash = crypto
      .createHash('sha256')
      .update(Buffer.from(key, 'base64'))
      .digest('base64');
    return `SHA256:${hash}`;
  }

  private keyType(key: string): string {
    const parsed = ssh2Utils.parseKey(Buffer.from(key, 'base64'));
    return parsed instanceof Error ? UNKNOWN_KEY_TYPE : parsed.type;
  }

  private hostId(host: string, port: number): string {
    return `[${host}]:${port}`;
  }

  private secretKey(hostId: string): string {
    return `fileferry.knownHost.${this.environmentId}.${hostId}`;
  }

  /** `hosts` is null when the file exists but does not tell which hosts it lists. */
  private async readKnownHosts(): Promise<JsonFileContents & { hosts: KnownHosts | null }> {
    const contents = await readJsonFile(this.filePath);
    if (contents.state === 'missing') {
      return { ...contents, hosts: {} };
    }
    const isObject = contents.state === 'read' &&
      typeof contents.value === 'object' && contents.value !== null && !Array.isArray(contents.value);
    return { ...contents, hosts: isObject ? contents.value as KnownHosts : null };
  }
}
