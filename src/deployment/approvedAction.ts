import { AsyncLocalStorage } from 'async_hooks';
import type { Mutation, MutationGuard } from './mutationGuard';
import type { ProtectionSetting } from './protectionSetting';

/** What one approval allows, and nothing else. */
export interface AllowedChanges {
  /** Where the connection was told to go, see `connectionLabel`. Any server when left out. */
  destination?: string;
  uploads?: string[];
  deletions?: string[];
  /** From and to. */
  renames?: Array<[string, string]>;
  permissions?: string[];
  folders?: string[];
  /** Remote commands as written in the settings, `${secret:NAME}` not filled in. */
  commands?: string[];
}

/** Agent Protection is on and nobody approved this change. */
export class ApprovalRequiredError extends Error {
  constructor(mutation: Mutation) {
    super(`Agent Protection is on and this change was not approved (${mutation.operation}). Nothing was changed.`);
    this.name = 'ApprovalRequiredError';
  }
}

/**
 * One approved action while it runs. It belongs to the code that `run` calls
 * and to what that code starts, not to a connection: the Remote Files panel
 * uses one connection for everything, and the next action on it must not
 * inherit this approval. It ends when the action ends.
 */
export class ApprovedAction {
  private static readonly current = new AsyncLocalStorage<ApprovedAction>();

  static get running(): ApprovedAction | undefined {
    return ApprovedAction.current.getStore();
  }

  private ended = false;
  private readonly resolvedCommands = new Set<string>();

  private constructor(private readonly allowed: AllowedChanges) {}

  static async run<Result>(allowed: AllowedChanges, action: () => Promise<Result>): Promise<Result> {
    const approved = new ApprovedAction(allowed);
    try {
      return await ApprovedAction.current.run(approved, action);
    } finally {
      approved.ended = true;
    }
  }

  /** The hook runner fills secrets into an approved command just before it runs it. */
  commandResolved(written: string, resolved: string): void {
    if (this.allowed.commands?.includes(written)) {
      this.resolvedCommands.add(resolved);
    }
  }

  permits(mutation: Mutation): boolean {
    const { allowed } = this;
    if (this.ended || (allowed.destination !== undefined && allowed.destination !== mutation.destination)) {
      return false;
    }
    const [first, second] = mutation.remotePaths;
    switch (mutation.operation) {
      case 'upload': return allowed.uploads?.includes(first) ?? false;
      case 'delete': return allowed.deletions?.includes(first) ?? false;
      case 'rename': return allowed.renames?.some(([from, to]) => from === first && to === second) ?? false;
      case 'chmod': return allowed.permissions?.includes(first) ?? false;
      case 'mkdir': return allowed.folders?.includes(first) ?? false;
      case 'exec': return mutation.command !== undefined
        && ((allowed.commands?.includes(mutation.command) ?? false) || this.resolvedCommands.has(mutation.command));
      default: return false;
    }
  }
}

/** Refuses every change that is not part of a running approved action, while protection is on. */
export function protectionGuard(setting: Pick<ProtectionSetting, 'status'>): MutationGuard {
  return mutation => {
    if (ApprovedAction.running?.permits(mutation)) {
      return undefined;
    }
    return setting.status().then(status => {
      if (status.on) {
        throw new ApprovalRequiredError(mutation);
      }
    });
  };
}
