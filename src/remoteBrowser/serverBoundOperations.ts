import * as vscode from 'vscode';
import type { RemoteBrowserConnection } from './RemoteBrowserConnection';

/**
 * What a Remote Files command may do with the connection. Commands get it from
 * `RemoteBrowserConnection.forServer()`, which refuses every operation once the
 * default server is no longer the one the command was started for.
 */
export type RemoteOperations = Pick<
  RemoteBrowserConnection,
  | 'listDirectory'
  | 'resolveSymlinkTargets'
  | 'downloadFile'
  | 'uploadFile'
  | 'statRemote'
  | 'statRemoteType'
  | 'exists'
  | 'createDirectory'
  | 'rename'
  | 'chmod'
  | 'deleteRemoteFile'
  | 'deleteRemoteDirectory'
  | 'getCurrentServerId'
  | 'getRootPath'
>;

/** The default server is no longer the one the running command was started for. */
export class DefaultServerChangedError extends Error {
  constructor() {
    super('the default server changed while the command was running, and nothing was done on the new server');
    this.name = 'DefaultServerChangedError';
  }
}

/** Reports a batch that stopped because the default server changed. */
export function showBatchStopped(notDoneCount: number, totalCount: number, itemWord: string): void {
  vscode.window.showErrorMessage(
    `FileFerry: Stopped because the default server changed. ${notDoneCount} of ${totalCount} ${itemWord} ` +
    'were not processed, and nothing was done on the new server.'
  );
}
