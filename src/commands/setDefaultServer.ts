import * as vscode from 'vscode';
import type { ProjectConfigManager } from '../storage/ProjectConfigManager';

interface Dependencies {
  configManager: Pick<ProjectConfigManager, 'getServerById' | 'setDefaultServer'>;
  onDefaultChanged: () => void;
}

// A click on a server row passes its id; the context menu passes the tree item.
function serverIdOfArgument(argument: unknown): string | undefined {
  const candidate = typeof argument === 'object' && argument !== null
    ? (argument as { serverId?: unknown }).serverId
    : argument;
  return typeof candidate === 'string' ? candidate : undefined;
}

/**
 * "Set as Default Server" in the Servers panel. The id is written to
 * `fileferry.json`, so only the id of a configured server is accepted.
 */
export function makeSetDefaultServerHandler(dependencies: Dependencies) {
  return async (argument: unknown): Promise<void> => {
    const serverId = serverIdOfArgument(argument);
    if (serverId === undefined || !(await dependencies.configManager.getServerById(serverId))) {
      vscode.window.showErrorMessage('FileFerry: Server not found.');
      return;
    }
    await dependencies.configManager.setDefaultServer(serverId);
    dependencies.onDefaultChanged();
  };
}
