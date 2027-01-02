import * as path from 'path';
import { TransferService } from '../transferService';
import { ConnectTargetWithSecret } from '../connectTarget';
import { ResolvedUploadItem } from '../path/PathResolver';
import { ServerType } from '../types';

/**
 * Whether an upload replaces a symbolic link at its target instead of writing
 * the file behind it. FTP has no reliable way to resolve a link; SFTP does,
 * see SftpService.uploadFile (register B-03).
 */
export function uploadReplacesLinks(serverType: ServerType): boolean {
  return serverType !== 'sftp';
}

/**
 * Those of `remotePaths` that are symbolic links, according to the listing of
 * their folders. One listing per folder. A folder that cannot be listed (it
 * may not exist yet) and a server that does not mark links yield none.
 */
export async function findLinks(
  listDirectory: (directory: string) => Promise<Array<{ name: string; type: string }>>,
  remotePaths: string[]
): Promise<Set<string>> {
  const pathsByDirectory = new Map<string, string[]>();
  for (const remotePath of remotePaths) {
    const directory = path.posix.dirname(remotePath);
    pathsByDirectory.set(directory, [...(pathsByDirectory.get(directory) ?? []), remotePath]);
  }

  const links = new Set<string>();
  for (const [directory, directoryPaths] of pathsByDirectory) {
    let entries: Array<{ name: string; type: string }>;
    try {
      entries = await listDirectory(directory);
    } catch {
      continue;
    }
    const linkNames = new Set(entries.filter(entry => entry.type === 'l').map(entry => entry.name));
    directoryPaths
      .filter(remotePath => linkNames.has(path.posix.basename(remotePath)))
      .forEach(remotePath => links.add(remotePath));
  }
  return links;
}

/** Finds the items of a deploy whose target is a link, over its own connection. */
export async function findLinkedItems(
  transfer: TransferService,
  items: ResolvedUploadItem[],
  target: ConnectTargetWithSecret,
  options?: { interactive?: boolean }
): Promise<ResolvedUploadItem[]> {
  if (items.length === 0) {
    return [];
  }
  await transfer.connect(target, {
    password: target.password,
    passphrase: target.passphrase,
  }, { interactive: options?.interactive !== false });
  try {
    const links = await findLinks(
      directory => transfer.listDirectoryDetailed(directory),
      items.map(item => item.remotePath)
    );
    return items.filter(item => links.has(item.remotePath));
  } finally {
    await transfer.disconnect();
  }
}
