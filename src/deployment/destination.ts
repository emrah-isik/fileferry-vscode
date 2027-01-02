import type { ConnectTarget } from '../connectTarget';
import type { ResolverDeps } from '../ssh/SshConfigResolver';
import { resolveRoute } from '../ssh/routeResolution';

/** Where a connection really goes, with ssh config aliases resolved. Holds no secret. */
export interface Destination {
  protocol: ConnectTarget['type'];
  host: string;
  port: number;
  username: string;
  /** `user@host:port` of each jump host, in order. */
  jumpHosts: string[];
}

type NamedCredential = Pick<ConnectTarget, 'host' | 'port' | 'username' | 'useSshConfig' | 'privateKeyPath'> & { id: string };

/**
 * The same route the connect will take (`resolveRoute`), so that an edit in
 * `credentials.json` or `~/.ssh/config` changes the result. Throws when a jump
 * host is gone or the route cannot be followed.
 */
export function resolveDestination(
  target: ConnectTarget, credentials: NamedCredential[], sshConfig?: ResolverDeps
): Destination {
  if (target.type !== 'sftp') {
    return { protocol: target.type, host: target.host, port: Number(target.port), username: target.username, jumpHosts: [] };
  }
  const route = resolveRoute(target, sshConfig);
  return {
    protocol: 'sftp',
    host: route.target.host,
    port: Number(route.target.port),
    username: route.target.username,
    jumpHosts: route.hops.map(hop => {
      if (typeof hop !== 'string') {
        return `${hop.user}@${hop.host}:${hop.port}`;
      }
      const credential = credentials.find(candidate => candidate.id === hop);
      if (!credential) {
        throw new Error('A jump host of this server no longer exists. Open SSH Credentials to fix it.');
      }
      const resolved = resolveRoute({ ...credential, jumpHosts: undefined }, sshConfig).target;
      return `${resolved.username}@${resolved.host}:${resolved.port}`;
    }),
  };
}
