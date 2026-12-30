import * as vscode from 'vscode';
import * as path from 'path';
import { SshCredential, SshCredentialWithSecret } from '../models/SshCredential';
import { readJsonFile, writeFileAtomically } from './atomicJsonFile';

export interface CredentialChangeEvent {
  id: string;
  kind: 'save' | 'delete';
}

// Where a credential's secret may be sent (R2-1). `useSshConfig` belongs to
// it: the same `host` string means a literal host name without it and an
// alias resolved through ~/.ssh/config with it.
export interface CredentialDestination {
  host: string;
  port: number;
  username: string;
  useSshConfig: boolean;
}

export interface WithheldSecretEvent {
  id: string;
  name: string;
  message: string;
}

function destinationOf(credential: SshCredential): CredentialDestination {
  return {
    host: credential.host,
    port: Number(credential.port),
    username: credential.username,
    useSshConfig: credential.useSshConfig === true,
  };
}

function sameDestination(first: CredentialDestination, second: CredentialDestination): boolean {
  return (
    first.host === second.host &&
    first.port === second.port &&
    first.username === second.username &&
    first.useSshConfig === second.useSshConfig
  );
}

export function describeDestination(destination: CredentialDestination): string {
  const address = `${destination.username}@${destination.host}:${destination.port}`;
  return destination.useSshConfig ? `${address} (ssh config alias)` : address;
}

/**
 * Thrown by `getWithSecret` instead of handing out a stored password or
 * passphrase, when credentials.json no longer names the destination the
 * secret was saved for. The message is written for the user and never
 * contains a secret.
 */
export class CredentialDestinationChangedError extends Error {
  constructor(
    readonly credentialId: string,
    readonly credentialName: string,
    /** The destination the secret was saved for; null when none is on record. */
    readonly savedDestination: CredentialDestination | null,
    readonly currentDestination: CredentialDestination
  ) {
    super(
      savedDestination
        ? `Credential "${credentialName}" was changed outside FileFerry: its password was saved for ` +
          `${describeDestination(savedDestination)}, but it now points to ${describeDestination(currentDestination)}. ` +
          'The stored secret was not used. Open SSH Credentials, check the connection details and save the credential to confirm them.'
        : `Credential "${credentialName}" has a stored secret, but FileFerry has no record of the destination it was saved for ` +
          `(it now points to ${describeDestination(currentDestination)}). ` +
          'The stored secret was not used. Open SSH Credentials, check the connection details and save the credential to confirm them.'
    );
    this.name = 'CredentialDestinationChangedError';
  }
}

/**
 * Credential metadata lives in `globalStorage/credentials.json`, a plain file;
 * passwords and passphrases live in SecretStorage (the OS keychain).
 *
 * R2-1: a secret is bound to its destination. Anything that can write the
 * plain file could otherwise change `host` and have the stored password sent
 * there on the next connect. So `save()`, the only writer FileFerry itself
 * uses (credential screen, clone, vscode-sftp import), also records the
 * destination in SecretStorage, which a file-writing process cannot reach,
 * and `getWithSecret()` refuses to hand out a secret when the file no longer
 * matches that record. The user confirms a changed destination by saving the
 * credential in the credential screen, which goes through `save()` again.
 *
 * Upgrade: credentials stored before this existed have no record. The first
 * use after the upgrade records every credential's destination once, from the
 * file as it is then, and sets a marker. After the marker, a stored secret
 * with no record is refused, so deleting or omitting a record never earns a
 * fresh one. The marker is per environment (C-04): SecretStorage is shared by
 * local, WSL and Remote-SSH windows, credentials.json is not. A file that
 * cannot be read leaves the upgrade open (C-12).
 */
export class CredentialManager {
  private readonly filePath: string;
  private destinationMigration: Promise<boolean> | null = null;

  // 18a-2b, H3/Q14: the manager is the single source of change events — any
  // save/delete (panel, clone, a future importer) notifies subscribers: the
  // jump-host pool evicts the hop dialed with the old data, the Remote Files
  // session drops so the next operation reconnects, and the UI refreshes.
  // Fired AFTER the write, so listeners reading getAll() see the new state.
  private readonly changeEmitter = new vscode.EventEmitter<CredentialChangeEvent>();
  readonly onDidChange = this.changeEmitter.event;

  // Fired whenever a secret is withheld, in addition to the thrown error:
  // some callers turn a failed credential lookup into their own message, and
  // a refusal must reach the user with the way to resolve it.
  private readonly withheldEmitter = new vscode.EventEmitter<WithheldSecretEvent>();
  readonly onDidWithholdSecret = this.withheldEmitter.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    /** See `environmentIdentifier`. */
    private readonly environmentId: string
  ) {
    this.filePath = path.join(context.globalStorageUri.fsPath, 'credentials.json');
  }

  async getAll(): Promise<SshCredential[]> {
    return (await this.readCredentials()) ?? [];
  }

  /** Null when the file exists but does not tell which credentials it holds. */
  private async readCredentials(): Promise<SshCredential[] | null> {
    const contents = await readJsonFile(this.filePath);
    if (contents.state === 'missing') {
      return [];
    }
    return contents.state === 'read' && Array.isArray(contents.value)
      ? contents.value as SshCredential[]
      : null;
  }

  async save(
    credential: SshCredential,
    password?: string,
    passphrase?: string
  ): Promise<void> {
    // Before the write: credentials from an older version get their
    // destination recorded from the file as it was, not as this save leaves it.
    await this.migrateDestinationBindings();

    const all = await this.getAll();
    const idx = all.findIndex(c => c.id === credential.id);
    if (idx >= 0) {
      all[idx] = credential;
    } else {
      all.push(credential);
    }
    await this.writeFile(all);

    // A save is the user's (or an import's) statement of where this
    // credential's secret belongs: record it with the secret.
    await this.context.secrets.store(
      this.destinationKey(credential.id), JSON.stringify(destinationOf(credential))
    );

    if (password !== undefined) {
      await this.context.secrets.store(
        `fileferry.credential.${credential.id}.password`, password
      );
    }
    if (passphrase !== undefined) {
      await this.context.secrets.store(
        `fileferry.credential.${credential.id}.passphrase`, passphrase
      );
    }
    this.changeEmitter.fire({ id: credential.id, kind: 'save' });
  }

  async delete(id: string): Promise<void> {
    const all = await this.getAll();
    await this.writeFile(all.filter(c => c.id !== id));
    await this.context.secrets.delete(`fileferry.credential.${id}.password`);
    await this.context.secrets.delete(`fileferry.credential.${id}.passphrase`);
    await this.context.secrets.delete(this.destinationKey(id));
    this.changeEmitter.fire({ id, kind: 'delete' });
  }

  async getWithSecret(id: string): Promise<SshCredentialWithSecret> {
    await this.migrateDestinationBindings();
    const all = await this.getAll();
    const credential = all.find(c => c.id === id);
    if (!credential) {
      throw new Error(`Credential not found: ${id}`);
    }
    const password = await this.context.secrets.get(
      `fileferry.credential.${id}.password`
    );
    const passphrase = await this.context.secrets.get(
      `fileferry.credential.${id}.passphrase`
    );
    // Nothing stored, nothing to protect: agent and unencrypted-key
    // credentials connect whatever the file says, as before.
    if (password === undefined && passphrase === undefined) {
      return { ...credential, password, passphrase };
    }

    const savedDestination = await this.readSavedDestination(id);
    const currentDestination = destinationOf(credential);
    if (savedDestination === null || !sameDestination(savedDestination, currentDestination)) {
      const refusal = new CredentialDestinationChangedError(
        id, credential.name, savedDestination, currentDestination
      );
      this.withheldEmitter.fire({ id, name: credential.name, message: refusal.message });
      throw refusal;
    }

    return { ...credential, password, passphrase };
  }

  /**
   * One-time upgrade step, also run lazily before any save or secret lookup:
   * records the destination of every credential that has none yet, then sets
   * the marker that ends the grace period. Safe to call any number of times.
   */
  async migrateDestinationBindings(): Promise<void> {
    if (this.destinationMigration === null) {
      const migration = this.runDestinationMigration();
      // An attempt that failed (keychain unavailable) or could not read the
      // file is repeated on the next call.
      const repeatOnNextCall = (): void => {
        if (this.destinationMigration === migration) {
          this.destinationMigration = null;
        }
      };
      migration.then(completed => { if (!completed) { repeatOnNextCall(); } }, repeatOnNextCall);
      this.destinationMigration = migration;
    }
    await this.destinationMigration;
  }

  /** Resolves to whether the upgrade is complete. */
  private async runDestinationMigration(): Promise<boolean> {
    const markerKey = `fileferry.credentialDestinations.migrated.${this.environmentId}`;
    if (await this.context.secrets.get(markerKey) !== undefined) {
      return true;
    }
    const credentials = await this.readCredentials();
    if (credentials === null) {
      return false;
    }
    for (const credential of credentials) {
      if (await this.context.secrets.get(this.destinationKey(credential.id)) === undefined) {
        await this.context.secrets.store(
          this.destinationKey(credential.id), JSON.stringify(destinationOf(credential))
        );
      }
    }
    await this.context.secrets.store(markerKey, '1');
    return true;
  }

  /**
   * For the credential screen: the saved destination of every credential
   * whose file entry no longer matches it, by credential id. Empty when
   * nothing was changed outside FileFerry.
   */
  async getDestinationChanges(): Promise<Record<string, CredentialDestination>> {
    await this.migrateDestinationBindings();
    const changes: Record<string, CredentialDestination> = {};
    for (const credential of await this.getAll()) {
      const savedDestination = await this.readSavedDestination(credential.id);
      if (savedDestination !== null && !sameDestination(savedDestination, destinationOf(credential))) {
        changes[credential.id] = savedDestination;
      }
    }
    return changes;
  }

  private destinationKey(id: string): string {
    return `fileferry.credential.${id}.destination`;
  }

  private async readSavedDestination(id: string): Promise<CredentialDestination | null> {
    const raw = await this.context.secrets.get(this.destinationKey(id));
    if (raw === undefined) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<CredentialDestination>;
      if (typeof parsed.host !== 'string' || typeof parsed.port !== 'number' || typeof parsed.username !== 'string') {
        return null;
      }
      return {
        host: parsed.host,
        port: parsed.port,
        username: parsed.username,
        useSshConfig: parsed.useSshConfig === true,
      };
    } catch {
      return null;
    }
  }

  private async writeFile(credentials: SshCredential[]): Promise<void> {
    await writeFileAtomically(this.filePath, JSON.stringify(credentials, null, 2));
  }
}
