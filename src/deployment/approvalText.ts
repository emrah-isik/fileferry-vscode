import { HookCommand } from '../models/ProjectConfig';
import { DeploymentPlan, PlannedUpload, ServerPlan } from './deploymentPlan';
import { Destination } from './destination';

// The native dialog cuts a line that is too wide at its END, which is the file
// name, and it does not scroll (slice B-0). So lines are shortened here.
const LINE_LENGTH = 60;
const MAX_FILES = 10;
const MAX_COMMANDS = 3;
const MAX_SERVERS_IN_FULL = 3;

// Control, format, unassigned and private characters, separators, and every
// space that is not the ordinary one: they hide, reorder or imitate text.
const UNSAFE_CHARACTER = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/gu;

/** Text from outside, with every character that could mislead made visible. */
export function visibleText(text: string): string {
  return text.replace(UNSAFE_CHARACTER, character =>
    `[U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`);
}

/** Keeps the start and, above all, the end: that is the file name. Marks what is left out. */
export function shortened(text: string, length = LINE_LENGTH): string {
  const shown = [...visibleText(text)];
  if (shown.length <= length) {
    return shown.join('');
  }
  const startLength = Math.floor((length - 5) / 3);
  return `${shown.slice(0, startLength).join('')} ... ${shown.slice(-(length - 5 - startLength)).join('')}`;
}

/** Never leaves anything out: for a host name, which decides where everything goes. */
function wrapped(text: string): string {
  const shown = [...visibleText(text)];
  const lines: string[] = [];
  for (let start = 0; start < shown.length; start += LINE_LENGTH) {
    lines.push(shown.slice(start, start + LINE_LENGTH).join(''));
  }
  return lines.join('\n  ');
}

const PROTOCOL_NAMES: Record<Destination['protocol'], string> = {
  sftp: 'SFTP', ftp: 'FTP (not encrypted)', ftps: 'FTPS', 'ftps-implicit': 'FTPS',
};

export function destinationText(destination: Destination): string {
  const address = `${destination.username}@${destination.host}:${destination.port}`;
  const lines = [wrapped(`${PROTOCOL_NAMES[destination.protocol]} ${address}`)];
  if (destination.jumpHosts.length > 0) {
    lines.push(wrapped(`through ${destination.jumpHosts.join(', ')}`));
  }
  return lines.join('\n');
}

export function countOf(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** What is special about an upload, in the words the dialog and the review use. */
export function uploadFlags(upload: PlannedUpload): string[] {
  const { remote } = upload;
  return [
    ...(remote.kind === 'missing' ? ['new'] : []),
    ...(upload.newerOnServer ? ['newer on the server'] : []),
    ...(remote.kind === 'file' && remote.isLink
      ? [remote.realPath === undefined ? 'link, will be replaced' : `link to ${visibleText(remote.realPath)}`] : []),
    ...(upload.outsideRoot ? ['outside the root path'] : []),
    ...(upload.outsideWorkspace ? ['from outside the workspace'] : []),
    ...(upload.excluded ? ['excluded path'] : []),
  ];
}

function countsText(server: ServerPlan): string {
  const parts = [
    ...(server.deletions.length > 0 ? [`delete ${countOf(server.deletions.length, 'file')}`] : []),
    ...(server.uploads.length > 0 ? [`upload ${countOf(server.uploads.length, 'file')}`] : []),
  ];
  const notes = ([
    ['newer on the server', upload => upload.newerOnServer],
    ['behind a link', upload => upload.remote.kind === 'file' && upload.remote.isLink],
    ['outside the root path', upload => upload.outsideRoot],
    ['from outside the workspace', upload => upload.outsideWorkspace],
    ['on an excluded path', upload => upload.excluded],
  ] as Array<[string, (upload: PlannedUpload) => boolean]>)
    .map(([label, matches]) => ({ label, count: server.uploads.filter(matches).length }))
    .filter(note => note.count > 0)
    .map(note => `${note.count} ${note.label}`);
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1) + (notes.length > 0 ? `\n(${notes.join(', ')})` : '');
}

/** One line per file, deletions first; the rest is counted. */
function fileLines(server: ServerPlan, limit: number): string[] {
  const lines = [
    ...server.deletions.map(deletion => `DELETE ${shortened(deletion.remotePath)}`),
    ...server.uploads.map(upload => `UPLOAD ${shortened(upload.remotePath)}`),
  ];
  return lines.length <= limit
    ? lines
    : [...lines.slice(0, limit), `... and ${lines.length - limit} more, see Review files`];
}

/** Paths for a question about a Remote Files action: shortened, and counted when there are many. */
export function pathLines(remotePaths: string[], limit = MAX_FILES): string[] {
  const lines = remotePaths.map(remotePath => shortened(remotePath));
  return lines.length <= limit ? lines : [...lines.slice(0, limit), `... and ${lines.length - limit} more`];
}

export function commandLines(hooks: HookCommand[]): string[] {
  const lines = hooks.map(hook => `${hook.location === 'local' ? 'on this computer' : 'on the server'}: ${shortened(hook.command)}`);
  return lines.length <= MAX_COMMANDS
    ? lines
    : [...lines.slice(0, MAX_COMMANDS), `... and ${lines.length - MAX_COMMANDS} more, see Review files`];
}

// Enough for a dialog that does not scroll, with the lines around them.
const MAX_LOCAL_COMMAND_LINES = 16;

/**
 * Asks about commands that run on the user's own computer. They are shown in
 * full as long as there is room: a part that is left out could be the part
 * that matters. Otherwise the text says so and where to read them.
 */
export function localCommandsText(serverName: string, workspace: string, hooks: HookCommand[]): DialogText {
  const inFull = hooks.map(hook => wrapped(hook.command));
  const fits = inFull.join('\n').split('\n').length <= MAX_LOCAL_COMMAND_LINES;
  return {
    message: `FileFerry: run ${countOf(hooks.length, 'command')} on this computer?`,
    detail: [
      `Before the deploy to "${shortened(serverName, 30)}"`,
      `Workspace: ${shortened(workspace, LINE_LENGTH - 11)}`,
      '',
      ...(fits ? inFull : [
        'CUT OFF HERE. Read them in full in the FileFerry output before you run them.',
        ...hooks.slice(0, MAX_FILES).map(hook => shortened(hook.command)),
        ...(hooks.length > MAX_FILES ? [`... and ${hooks.length - MAX_FILES} more`] : []),
      ]),
      '',
      'You are asked about the deploy itself afterwards.',
    ].join('\n'),
  };
}

export interface DialogText {
  message: string;
  detail: string;
}

/**
 * The text of the approval dialog. Every name in it comes from files that an
 * agent may have written, so nothing is shown as it is. `changedSettings`
 * holds, per server id, the settings that differ from the last approved deploy.
 */
export function approvalText(plan: DeploymentPlan, changedSettings: Record<string, string[]> = {}): DialogText {
  const workspace = `Workspace: ${shortened(plan.workspace, LINE_LENGTH - 11)}`;
  const changed = (server: ServerPlan): string[] => {
    const names = changedSettings[server.serverId] ?? [];
    return names.length > 0 ? [`Changed since the last deploy: ${names.join(', ')}`] : [];
  };
  if (plan.servers.length === 1) {
    const [server] = plan.servers;
    return {
      message: `FileFerry: deploy to "${shortened(server.serverName, 40)}"?`,
      detail: [
        destinationText(server.destination),
        `Root path: ${shortened(server.rootPath, LINE_LENGTH - 11)}`,
        workspace,
        '',
        countsText(server),
        ...fileLines(server, MAX_FILES),
        ...changed(server),
        ...(server.hooks.length > 0 ? ['', 'Also runs', ...commandLines(server.hooks)] : []),
      ].join('\n'),
    };
  }
  const message = `FileFerry: deploy to ${plan.servers.length} servers?`;
  if (plan.servers.length > MAX_SERVERS_IN_FULL) {
    return {
      message,
      detail: [workspace, '', ...plan.servers.map(server => wrapped(
        `${shortened(server.serverName, 25)}: ${server.destination.host}, ${server.deletions.length} to delete, ${server.uploads.length} to upload`
      ))].join('\n'),
    };
  }
  // Each keeps its destination and counts; the files are in the review.
  return {
    message,
    detail: [
      workspace,
      ...plan.servers.flatMap(server => [
        '',
        shortened(server.serverName),
        destinationText(server.destination),
        countsText(server) + (server.hooks.length > 0 ? `, run ${countOf(server.hooks.length, 'command')}` : ''),
        ...changed(server),
      ]),
    ].join('\n'),
  };
}
