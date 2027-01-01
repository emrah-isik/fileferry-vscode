import * as crypto from 'crypto';
import { readFileSync } from 'fs';

function readMachineId(): string {
  return readFileSync('/etc/machine-id', 'utf-8').trim();
}

/**
 * Names the environment whose global storage folder this window uses.
 *
 * SecretStorage is one store on the client for local, WSL, Remote-SSH and
 * container windows alike; `globalStorageUri` is a separate folder in each.
 * State in SecretStorage that describes a file in that folder is keyed by
 * this identifier (register C-04).
 *
 * It decides whether a one-time upgrade may still read trust from a plain
 * file, so it must not change through anything a file-writing process can do:
 * no identifier file in the storage folder, no environment variable, and no
 * host name (it changes with the network on some systems). `/etc/machine-id`
 * belongs to root. Where it is absent, remote machines with the same storage
 * path share one identifier and the second one is not upgraded: its secrets
 * are refused until confirmed, which is the safe side.
 */
export function environmentIdentifier(
  remoteName: string | undefined,
  storageDirectory: string,
  machineId: () => string = readMachineId
): string {
  const parts = [remoteName ?? 'local', storageDirectory];
  if (remoteName !== undefined) {
    try {
      parts.push(machineId());
    } catch {
      // No machine id on this system; see above.
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}
