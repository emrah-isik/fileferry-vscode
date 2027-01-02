import type { ConnectTarget } from '../connectTarget';
import type { RemoteCommandRunner, TransferService } from '../transferService';

/** One change to a server that is about to happen. */
export interface Mutation {
  operation: 'upload' | 'delete' | 'rename' | 'chmod' | 'mkdir' | 'exec' | 'unknown';
  remotePaths: string[];
  /** The remote command, for `exec`. */
  command?: string;
  /** Where the connection was told to go; undefined before it connects. */
  destination?: string;
}

/** Names a connection by what it was told to dial, aliases not resolved. */
export function connectionLabel(target: Pick<ConnectTarget, 'type' | 'host' | 'port' | 'username'>): string {
  return `${target.type} ${target.username}@${target.host}:${target.port}`;
}

/** Throws or rejects to refuse a change. Returning or resolving lets it happen. */
export type MutationGuard = (mutation: Mutation) => void | Promise<void>;

/** Throws or rejects to keep a connection from being made. `interactive`: the user may be asked. */
export type ConnectionGate = (
  target: Pick<ConnectTarget, 'type' | 'host' | 'port' | 'username'>, interactive: boolean
) => Promise<void>;

type ConnectionMember = keyof TransferService | keyof RemoteCommandRunner;
// For a method that changes the server: what to tell the guard about a call.
type MutationOf = (...parameters: never[]) => Mutation;

// Every member of a connection is listed, so that a new one does not compile
// until someone has decided which kind it is.
const MEMBERS: Record<ConnectionMember, 'harmless' | MutationOf> = {
  connected: 'harmless',
  routeKeys: 'harmless',
  connect: 'harmless',
  disconnect: 'harmless',
  get: 'harmless',
  listDirectory: 'harmless',
  listDirectoryDetailed: 'harmless',
  resolveRemotePath: 'harmless',
  statType: 'harmless',
  stat: 'harmless',
  inspectTargets: 'harmless',
  exists: 'harmless',
  uploadFile: (_localPath: string, remotePath: string) => ({ operation: 'upload', remotePaths: [remotePath] }),
  deleteFile: (remotePath: string) => ({ operation: 'delete', remotePaths: [remotePath] }),
  deleteDirectory: (remotePath: string) => ({ operation: 'delete', remotePaths: [remotePath] }),
  rename: (oldPath: string, newPath: string) => ({ operation: 'rename', remotePaths: [oldPath, newPath] }),
  chmod: (remotePath: string) => ({ operation: 'chmod', remotePaths: [remotePath] }),
  mkdir: (remotePath: string) => ({ operation: 'mkdir', remotePaths: [remotePath] }),
  execCommand: (command: string) => ({ operation: 'exec', remotePaths: [], command }),
};

/**
 * The connection, with every call that changes the server put before `guard`
 * first. Calls the connection makes on itself are not asked about again: one
 * upload may create a folder and rename a temporary file.
 */
export function guardMutations<Connection extends TransferService>(
  connection: Connection, guard: MutationGuard, gate?: ConnectionGate
): Connection {
  let destination: string | undefined;
  return new Proxy(connection, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== 'function' || property === 'constructor') {
        return member;
      }
      const kind = Object.prototype.hasOwnProperty.call(MEMBERS, property)
        ? MEMBERS[property as ConnectionMember]
        : undefined;
      if (property === 'connect') {
        return (...parameters: Parameters<TransferService['connect']>): unknown => {
          destination = connectionLabel(parameters[0]);
          const connect = (): unknown => member.apply(target, parameters);
          return gate ? gate(parameters[0], parameters[2]?.interactive !== false).then(connect) : connect();
        };
      }
      if (kind === 'harmless') {
        return member.bind(target);
      }
      return (...parameters: never[]): unknown => {
        const mutation: Mutation = kind === undefined ? { operation: 'unknown', remotePaths: [] } : kind(...parameters);
        if (destination !== undefined) {
          mutation.destination = destination;
        }
        let verdict: void | Promise<void>;
        try {
          verdict = guard(mutation);
        } catch (error: unknown) {
          if (kind === undefined) {
            throw error; // it may not return a promise
          }
          return Promise.reject(error);
        }
        return verdict === undefined
          ? member.apply(target, parameters)
          : verdict.then(() => member.apply(target, parameters) as unknown);
      };
    },
  });
}

/**
 * The guard of this window. Connections look it up at every call, so switching
 * Agent Protection on counts for those that are open already. Without one,
 * which is Agent Protection off, everything is let through.
 */
class MutationGuardRegistry {
  private guard: MutationGuard | null = null;
  private gate: ConnectionGate | null = null;

  set(guard: MutationGuard, gate?: ConnectionGate): void {
    this.guard = guard;
    this.gate = gate ?? null;
  }

  clear(): void {
    this.guard = null;
    this.gate = null;
  }

  readonly checkConnection: ConnectionGate = async (target, interactive) => this.gate?.(target, interactive);

  readonly check: MutationGuard = mutation => this.guard?.(mutation) ?? undefined;
}

export const mutationGuardRegistry = new MutationGuardRegistry();
