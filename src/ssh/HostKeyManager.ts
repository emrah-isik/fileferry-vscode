import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import { utils as ssh2Utils } from 'ssh2';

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

const KNOWN_HOSTS_MIGRATED_KEY = 'fileferry.knownHosts.migrated';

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
 * can add trust. One secret per host (not one list) keeps two
 * windows from overwriting each other's additions.
 *
 * Matching is by key material only: the stored `type` is descriptive and
 * ignored, so entries written by older versions (all typed `ssh-unknown`)
 * keep working. File writes are serialised through an in-process promise
 * chain so concurrent `trust()` calls cannot lose an entry to a load→write
 * race.
 */
export class HostKeyManager {
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private migration: Promise<void> | null = null;

  constructor(storageDir: string, private readonly secrets: HostKeySecretStore) {
    this.filePath = path.join(storageDir, 'known_hosts.json');
  }

  async check(host: string, port: number, key: string): Promise<HostKeyStatus> {
    await this.migrateKnownHosts();
    const trustedKey = await this.secrets.get(this.secretKey(host, port));

    if (trustedKey === undefined) {
      return 'unknown';
    }
    // The file can still take trust away, never grant it: removing a host's
    // entry from known_hosts.json is the documented way to be asked again.
    // Once seen, the removal is final: the keychain entry goes too, so
    // writing the old entry back into the file cannot restore the trust.
    const mirroredHosts = await this.load();
    if (mirroredHosts[this.hostId(host, port)] === undefined) {
      await this.secrets.delete(this.secretKey(host, port));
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
  migrateKnownHosts(): Promise<void> {
    if (this.migration === null) {
      const migration = this.runMigration();
      // A failed attempt (keychain unavailable) is retried on the next call.
      migration.catch(() => {
        if (this.migration === migration) {
          this.migration = null;
        }
      });
      this.migration = migration;
    }
    return this.migration;
  }

  private async runMigration(): Promise<void> {
    if (await this.secrets.get(KNOWN_HOSTS_MIGRATED_KEY) !== undefined) {
      return;
    }
    const hosts = await this.load();
    for (const [hostId, entry] of Object.entries(hosts)) {
      if (typeof entry?.key !== 'string') {
        continue;
      }
      const secretKey = `fileferry.knownHost.${hostId}`;
      if (await this.secrets.get(secretKey) === undefined) {
        await this.secrets.store(secretKey, entry.key);
      }
    }
    await this.secrets.store(KNOWN_HOSTS_MIGRATED_KEY, '1');
  }

  async trust(host: string, port: number, key: string): Promise<void> {
    await this.migrateKnownHosts();
    // The verdict-bearing record first; the file below is only its mirror.
    await this.secrets.store(this.secretKey(host, port), key);

    const write = this.writeQueue.then(async () => {
      const hosts = await this.load();
      hosts[this.hostId(host, port)] = {
        type: this.keyType(key),
        key,
        addedAt: new Date().toISOString().slice(0, 10),
      };
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(this.filePath, JSON.stringify(hosts, null, 2), 'utf-8');
    });
    // Keep the chain alive even if this write fails; the caller still sees the rejection.
    this.writeQueue = write.catch(() => undefined);
    return write;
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

  private secretKey(host: string, port: number): string {
    return `fileferry.knownHost.${this.hostId(host, port)}`;
  }

  private async load(): Promise<KnownHosts> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      return JSON.parse(raw) as KnownHosts;
    } catch {
      return {};
    }
  }
}
