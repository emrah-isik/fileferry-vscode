import * as fs from 'fs';
import * as path from 'path';

// Feature 45, M2: every command is listed here with what it can change. A new
// command fails this test until someone has decided, and one that changes a
// server needs its questions in promptsPerAction and promptsProtected.
type Effect =
  /** Changes a server, and asks in the approval dialog while protection is on. */
  | 'asks'
  /** Changes settings or local state only. Deployments still ask. */
  | 'settings'
  /** Reads, shows or navigates. */
  | 'harmless';

const COMMANDS: Record<string, Effect> = {
  'fileferry.agentProtection': 'settings',
  'fileferry.uploadSelected': 'asks',
  'fileferry.uploadToServers': 'asks',
  'fileferry.syncToRemote': 'asks',
  'fileferry.syncFolderToRemote': 'asks',
  'fileferry.uploadAllChanged': 'asks',
  'fileferry.uploadOnlyNewer': 'asks',
  'fileferry.uploadFromCommits': 'asks',
  'fileferry.changedFiles.uploadSelection': 'asks',
  'fileferry.changedFiles.uploadOnlyNewer': 'asks',
  'fileferry.remoteBrowser.delete': 'asks',
  'fileferry.remoteBrowser.rename': 'asks',
  'fileferry.remoteBrowser.duplicate': 'asks',
  'fileferry.remoteBrowser.move': 'asks',
  'fileferry.remoteBrowser.chmod': 'asks',
  'fileferry.remoteBrowser.uploadFilesHere': 'asks',
  'fileferry.remoteBrowser.uploadFolderHere': 'asks',
  'fileferry.remoteBrowser.uploadFilesToCurrentPath': 'asks',
  'fileferry.remoteBrowser.uploadFolderToCurrentPath': 'asks',
  'fileferry.remoteBrowser.createFile': 'asks',
  'fileferry.remoteBrowser.createFolder': 'asks',
  'fileferry.remoteBrowser.createFileInCurrentPath': 'asks',
  'fileferry.remoteBrowser.createFolderInCurrentPath': 'asks',
  'fileferry.openSshTerminal': 'asks',
  'fileferry.servers.openSshTerminal': 'asks',
  'fileferry.remoteBrowser.openSshTerminalHere': 'asks',
  'fileferry.remoteBrowser.openSshTerminalCurrentPath': 'asks',
  'fileferry.remoteBrowser.downloadToWorkspace': 'asks',
  'fileferry.switchServer': 'settings',
  'fileferry.servers.setDefault': 'settings',
  'fileferry.toggleUploadOnSave': 'settings',
  'fileferry.toggleDryRun': 'settings',
  'fileferry.resetConfirmations': 'settings',
  'fileferry.importFromVscodeSftp': 'settings',
  'fileferry.openSettings': 'harmless',
  'fileferry.openCredentials': 'harmless',
  'fileferry.openProjectSettings': 'harmless',
  'fileferry.showUploadHistory': 'harmless',
  'fileferry.showRemoteDiff': 'harmless',
  'fileferry.statusBarMenu': 'harmless',
  'fileferry.testConnection': 'harmless',
  'fileferry.servers.testConnection': 'harmless',
  'fileferry.servers.refresh': 'harmless',
  'fileferry.servers.editServer': 'harmless',
  'fileferry.changedFiles.refresh': 'harmless',
  'fileferry.remoteBrowser.refresh': 'harmless',
  'fileferry.remoteBrowser.openFile': 'harmless',
  'fileferry.remoteBrowser.copyPath': 'harmless',
  'fileferry.remoteBrowser.diffWithLocal': 'harmless',
  'fileferry.remoteBrowser.navigateTo': 'harmless',
  'fileferry.remoteBrowser.disconnect': 'harmless',
};

const root = path.resolve(__dirname, '../../../..');
const extensionSource = fs.readFileSync(path.join(root, 'src/extension.ts'), 'utf-8');

describe('every command', () => {
  const registered = [...extensionSource.matchAll(/(?:registerCommand|registerPanelCommand)\(\s*'([^']+)'/g)].map(match => match[1]);

  it('is classified, and nothing is classified that does not exist', () => {
    expect([...registered].sort()).toEqual(Object.keys(COMMANDS).sort());
  });

  it('of the menus is registered', () => {
    const { contributes } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')) as { contributes: { commands: Array<{ command: string }> } };
    expect(contributes.commands.map(({ command }) => command).filter(command => !registered.includes(command))).toEqual([]);
  });

  it('that changes a server is given the approvals', () => {
    for (const [command, effect] of Object.entries(COMMANDS).filter(([, value]) => value === 'asks')) {
      const start = extensionSource.search(new RegExp(`(registerCommand|registerPanelCommand)\\(\\s*'${command.replace(/\./g, '\\.')}'`));
      const rest = extensionSource.slice(start + 20);
      const next = rest.search(/registerCommand\(|registerPanelCommand\(/);
      const body = next === -1 ? rest : rest.slice(0, next);
      expect({ command, given: /\bprotection\b|openTerminal\(/.test(body) }).toEqual({ command, given: effect === 'asks' });
    }
    expect(extensionSource).toMatch(/openSshTerminal\(selection, \{\s*protection,/);
  });
});
