import * as crypto from 'crypto';
import * as fs from 'fs';
import type { ExtensionContext } from 'vscode';
import type { ProtectionStorage } from '../deployment/protectionSetting';

/**
 * Agent Protection in VS Code's stores: the record in SecretStorage, the
 * marker in globalState. Deliberately not in fileferry.json or any settings
 * file, which an agent can edit. Keyed by environment, like the other secrets
 * (`environmentIdentifier`), and by the real path of the workspace, so that
 * opening it through a link finds the same setting.
 */
export function vscodeProtectionStorage(
  context: Pick<ExtensionContext, 'secrets' | 'globalState'>, environmentId: string, workspaceRoot: string
): ProtectionStorage {
  const workspaceId = crypto.createHash('sha256').update(realPath(workspaceRoot)).digest('hex').slice(0, 16);
  const key = `fileferry.agentProtection.${environmentId}.${workspaceId}`;
  return {
    readRecord: async () => context.secrets.get(key),
    writeRecord: async text => context.secrets.store(key, text),
    readMarker: () => context.globalState.get<boolean>(key) === true,
    writeMarker: async on => context.globalState.update(key, on ? true : undefined),
  };
}

function realPath(workspaceRoot: string): string {
  try {
    return fs.realpathSync(workspaceRoot);
  } catch {
    return workspaceRoot;
  }
}
