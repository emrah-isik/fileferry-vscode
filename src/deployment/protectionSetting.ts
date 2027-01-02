/** Where the setting lives. The editor side decides the keys, one pair per workspace. */
export interface ProtectionStorage {
  /** Protected storage (the OS keychain). Undefined when nothing is stored. */
  readRecord(): Promise<string | undefined>;
  writeRecord(text: string): Promise<void>;
  /** A plain second place that says "protection was turned on here". */
  readMarker(): boolean;
  writeMarker(on: boolean): Promise<void>;
}

/** What is stored in protected storage for one workspace. */
export interface ProtectionRecord {
  version: 1;
  enabled: boolean;
  /** Digest of the automatic-upload rule the user approved. */
  automaticUploadConsent?: string;
  /** Digest of the rule as last seen, for the notice while protection is off. */
  automaticUploadSeen?: string;
  /** Credentials that may connect over unencrypted FTP. */
  plainFtpCredentials?: string[];
  /** Per server id: digests of settings and hooks at the last approved deploy. */
  lastDeploys?: Record<string, Record<string, string>>;
}

export interface ProtectionStatus {
  on: boolean;
  /** On only because the stored state cannot be trusted. No consent counts. */
  damaged: boolean;
}

// How long an answer is reused. Short enough that a change in another window
// counts for the next action here, long enough for a batch of uploads.
const REUSE_MILLISECONDS = 2000;

/**
 * Agent Protection, on or off for one workspace (feature 45, M2).
 *
 * The state is kept in two places, so that removing one does not turn it off:
 * whenever the marker says it was on and the record does not confirm a clean
 * state, it counts as on, without any consent. Someone who never turned it on
 * has no marker, and a keychain that fails must not turn it on for them.
 *
 * This is a barrier against file edits, not a boundary: a process that erases
 * both stores returns the workspace to off.
 */
export class ProtectionSetting {
  private known: { status: ProtectionStatus; readAt: number } | null = null;
  private lastUpdate: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly storage: ProtectionStorage,
    private readonly now: () => number = Date.now
  ) {}

  async status(options?: { fresh?: boolean }): Promise<ProtectionStatus> {
    if (this.known && !options?.fresh && this.now() - this.known.readAt <= REUSE_MILLISECONDS) {
      return this.known.status;
    }
    const record = await this.storage.readRecord().then(parseRecord, () => null);
    const marker = this.storage.readMarker();
    const status = { on: marker || record?.enabled === true, damaged: marker && record?.enabled !== true };
    this.known = { status, readAt: this.now() };
    return status;
  }

  /** The stored record; an empty one when nothing usable is stored. */
  async record(): Promise<ProtectionRecord> {
    return parseRecord(await this.storage.readRecord()) ?? { version: 1, enabled: false };
  }

  /** Also repairs a damaged state. Gives no consent by itself. */
  async turnOn(): Promise<void> {
    await this.enqueue(async () => {
      const previous = await this.record().catch(() => null);
      await this.write(withoutConsents({ version: 1, enabled: true, lastDeploys: previous?.lastDeploys }));
      await this.storage.writeMarker(true);
    });
    this.changed();
  }

  /** The caller has asked the user in the approval dialog. */
  async turnOff(): Promise<void> {
    await this.enqueue(async () => {
      const previous = await this.record().catch(() => null);
      await this.storage.writeMarker(false);
      await this.write(withoutConsents({ version: 1, enabled: false, lastDeploys: previous?.lastDeploys }));
    });
    this.changed();
  }

  /** Changes the stored record. One at a time, so that no change is lost in this window. */
  async update(change: (record: ProtectionRecord) => void): Promise<void> {
    await this.enqueue(async () => {
      const record = await this.record();
      change(record);
      await this.write(record);
    });
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  private write(record: ProtectionRecord): Promise<void> {
    return this.storage.writeRecord(JSON.stringify(record));
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const result = this.lastUpdate.then(work);
    this.lastUpdate = result.catch(() => undefined);
    return result;
  }

  private changed(): void {
    this.known = null;
    this.listeners.forEach(listener => listener());
  }
}

function withoutConsents(record: ProtectionRecord): ProtectionRecord {
  const { automaticUploadConsent: _consent, plainFtpCredentials: _credentials, ...rest } = record;
  return rest;
}

/** Null for anything this version cannot be sure about. */
function parseRecord(text: string | undefined): ProtectionRecord | null {
  if (text === undefined) {
    return null;
  }
  try {
    const value = JSON.parse(text) as Partial<ProtectionRecord> | null;
    return value?.version === 1 && typeof value.enabled === 'boolean' ? value as ProtectionRecord : null;
  } catch {
    return null;
  }
}
