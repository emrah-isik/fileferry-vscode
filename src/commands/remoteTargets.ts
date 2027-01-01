import * as vscode from 'vscode';
import { RemoteFileItem } from '../remoteBrowser/RemoteFileItem';

export type FindListedItem = (remotePath: string) => RemoteFileItem | undefined;

// The one field a command argument contributes: a remote path to look up. A
// context-menu command receives a tree item (`{ entry }`); a row click passes
// the bare entry. Anything else, including the provider's placeholder rows
// (empty path), yields nothing.
function remotePathOfArgument(argument: unknown): string | undefined {
  if (typeof argument !== 'object' || argument === null) {
    return undefined;
  }
  const candidate = argument as { entry?: unknown; remotePath?: unknown };
  const entry = typeof candidate.entry === 'object' && candidate.entry !== null
    ? candidate.entry as { remotePath?: unknown }
    : candidate;
  return typeof entry.remotePath === 'string' && entry.remotePath !== ''
    ? entry.remotePath
    : undefined;
}

/**
 * Turn the (clickedItem, selectedItems) pair VS Code passes to
 * view/item/context commands on a multi-select tree into the items the
 * command acts on: the full selection when there is one, otherwise the
 * clicked item.
 *
 * Any extension or agent can run these commands with an argument of its own
 * making (R2-2), so the argument is never used as the target. Only its remote
 * path is read, and the target is the row the Remote Files panel itself
 * rendered for that path. Name, type and every other field therefore always
 * come from a server listing. If any requested path is not in the listing the
 * command acts on nothing and an error names the path; the provider's
 * placeholder rows are dropped silently, as before.
 */
export function resolveListedTargets(
  clickedArgument: unknown,
  selectedArguments: unknown,
  findListedItem: FindListedItem
): RemoteFileItem[] {
  const candidates: unknown[] = Array.isArray(selectedArguments) && selectedArguments.length > 0
    ? selectedArguments
    : [clickedArgument];

  const requestedPaths = new Set<string>();
  for (const candidate of candidates) {
    const remotePath = remotePathOfArgument(candidate);
    if (remotePath !== undefined) {
      requestedPaths.add(remotePath);
    }
  }

  const targets: RemoteFileItem[] = [];
  const unlistedPaths: string[] = [];
  for (const remotePath of requestedPaths) {
    const listedItem = findListedItem(remotePath);
    if (listedItem) {
      targets.push(listedItem);
    } else {
      unlistedPaths.push(remotePath);
    }
  }

  if (unlistedPaths.length > 0) {
    vscode.window.showErrorMessage(
      `FileFerry: ${unlistedPaths.map(remotePath => `"${remotePath}"`).join(', ')} ` +
      `${unlistedPaths.length === 1 ? 'is' : 'are'} not in the Remote Files listing. Refresh the panel and try again.`
    );
    return [];
  }
  return targets;
}

/** Single-target form of resolveListedTargets, for commands that act on the clicked item only. */
export function resolveListedTarget(
  clickedArgument: unknown,
  findListedItem: FindListedItem
): RemoteFileItem | undefined {
  return resolveListedTargets(clickedArgument, undefined, findListedItem)[0];
}

/**
 * Wraps a panel command that acts on a listed row or on the panel's current
 * path. Those belong to the server that was listed, while the connection
 * follows the default server, so after a switch the command would act on the
 * same path of a different server. It is refused until the panel has caught up.
 */
export function onCurrentListing<Arguments extends unknown[], Result>(
  panel: { showsDefaultServer(): Promise<boolean> },
  command: (...commandArguments: Arguments) => Result | Promise<Result>
): (...commandArguments: Arguments) => Promise<Result | undefined> {
  return async (...commandArguments) => {
    if (!(await panel.showsDefaultServer())) {
      vscode.window.showErrorMessage(
        'FileFerry: The default server has changed and the Remote Files panel still shows the previous server. ' +
        'Nothing was done. Wait for the panel to load or refresh it, then try again.'
      );
      return undefined;
    }
    return command(...commandArguments);
  };
}

/**
 * Drop any target whose path sits under another selected directory's path.
 * Deleting the ancestor removes its descendants with it, so acting on a
 * descendant afterwards would fail — and counting it would make the
 * confirmation dialog overstate the work. Symlinks to directories count as
 * parents too: deleting one removes the link, leaving descendant paths
 * dangling.
 */
export function dropDescendantTargets(targets: RemoteFileItem[]): RemoteFileItem[] {
  const directoryPaths = targets
    .filter(target =>
      target.entry.type === 'd' ||
      (target.entry.type === 'l' && target.entry.symlinkTarget === 'd')
    )
    .map(target => target.entry.remotePath);

  return targets.filter(target => {
    const targetPath = target.entry.remotePath;
    return !directoryPaths.some(directoryPath =>
      directoryPath !== targetPath &&
      targetPath.startsWith(directoryPath.endsWith('/') ? directoryPath : directoryPath + '/')
    );
  });
}

const MAXIMUM_PATHS_IN_PROMPT = 10;

/**
 * The remote paths a multi-target confirmation is about to act on, one per
 * line for a modal's detail text. Long selections are cut off with a count so
 * the dialog stays readable.
 */
export function describeRemotePaths(remotePaths: string[]): string {
  if (remotePaths.length <= MAXIMUM_PATHS_IN_PROMPT) {
    return remotePaths.join('\n');
  }
  const shownPaths = remotePaths.slice(0, MAXIMUM_PATHS_IN_PROMPT);
  return `${shownPaths.join('\n')}\n… and ${remotePaths.length - MAXIMUM_PATHS_IN_PROMPT} more`;
}
