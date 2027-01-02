import * as fs from 'fs';
import * as vscode from 'vscode';
import { CommandHarness } from '../../helpers/commandHarness';

jest.mock('../../../transferServiceFactory', () => ({ createTransferService: jest.fn() }));

import { autoUploadFile } from '../../../services/autoUpload';
import { uploadToServers } from '../../../commands/uploadToServers';
import { syncToRemote } from '../../../commands/syncToRemote';
import { deleteRemoteItem } from '../../../commands/deleteRemoteItem';
import { renameRemoteItem } from '../../../commands/renameRemoteItem';
import { moveRemoteItem } from '../../../commands/moveRemoteItem';
import { chmodRemoteItem } from '../../../commands/chmodRemoteItem';
import { createRemoteFile } from '../../../commands/createRemoteFile';
import { createRemoteFolder } from '../../../commands/createRemoteFolder';
import { duplicateRemoteItem } from '../../../commands/duplicateRemoteItem';
import { uploadFilesHere } from '../../../commands/uploadHere';
import { downloadToWorkspace } from '../../../commands/downloadToWorkspace';
import { openSshTerminal } from '../../../commands/openSshTerminal';

// Feature 45, slice B-2. Pins which questions each action asks while Agent
// Protection is off: their number, their kind and the answer that goes ahead.
// A change here is a change for every user and needs a ruling. The modal for
// clearing the upload history is covered in UploadHistoryPanel.test.ts.
describe('questions per action, protection off', () => {
  let harness: CommandHarness;
  const LOCAL_HOOK = { preDeploy: [{ command: 'exit 0', location: 'local' as const }] };
  const REMOTE_HOOK = { postDeploy: [{ command: 'reload', location: 'remote' as const }] };

  beforeEach(() => {
    jest.clearAllMocks();
    harness = new CommandHarness();
    harness.start();
  });
  afterEach(() => harness.stop());

  interface Row {
    action: string;
    run: () => Promise<unknown>;
    asks: string[];
    changes: string[];
  }

  const ROWS: Row[] = [
    { action: 'upload', asks: ['pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { harness.local('a.php'); await harness.upload('a.php'); } },
    { action: 'upload, "don\'t ask again" set', asks: [], changes: ['upload /www/a.php'],
      run: async () => { harness.suppressed = true; harness.local('a.php'); await harness.upload('a.php'); } },
    { action: 'upload with hooks, "don\'t ask again" set', asks: ['pick: Upload'], changes: ['upload /www/a.php', 'exec reload'],
      run: async () => { harness.suppressed = true; harness.configure({ hooks: { ...LOCAL_HOOK, ...REMOTE_HOOK } }); harness.local('a.php'); await harness.upload('a.php'); } },
    { action: 'upload of a locally deleted file', asks: ['pick: Proceed'], changes: ['delete /www/gone.php'],
      run: async () => { harness.suppressed = true; harness.server.add('/www/gone.php'); await harness.upload('gone.php'); } },
    { action: 'upload over a newer file', asks: ['pick: Upload', 'pick: Overwrite'], changes: ['upload /www/a.php'],
      run: async () => { harness.local('a.php'); harness.server.add('/www/a.php', 'x', Date.now() + 60_000); await harness.upload('a.php'); } },
    { action: 'upload of an excluded file', asks: ['pick: Upload anyway', 'pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { harness.configure({ excludedPaths: ['a.php'] }); harness.local('a.php'); await harness.upload('a.php'); } },
    { action: 'upload over a link, FTP', asks: ['pick: Upload', 'pick: Replace link'], changes: ['upload /www/a.php'],
      run: async () => { harness.configure({ type: 'ftp' }); harness.local('a.php'); harness.server.add('/www/a.php', 'x', 1000, 'l'); await harness.upload('a.php'); } },
    { action: 'upload only newer', asks: ['pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { harness.local('a.php'); await harness.upload('a.php', { onlyNewer: true }); } },
    { action: 'upload only newer with a local hook', asks: ['pick: Run', 'pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { harness.configure({ hooks: LOCAL_HOOK }); harness.local('a.php'); await harness.upload('a.php', { onlyNewer: true }); } },

    { action: 'upload to servers', asks: ['pick several'], changes: ['upload /staging/a.php', 'upload /www/a.php'],
      run: async () => { await uploadToServers({ resourceUri: vscode.Uri.file(harness.local('a.php')) }, undefined, harness.dependencies()); } },
    { action: 'upload to servers with hooks', asks: ['pick several', 'pick: Proceed'],
      changes: ['exec reload', 'exec reload', 'upload /staging/a.php', 'upload /www/a.php'],
      run: async () => { harness.configure({ hooks: REMOTE_HOOK }); await uploadToServers({ resourceUri: vscode.Uri.file(harness.local('a.php')) }, undefined, harness.dependencies()); } },

    { action: 'sync', asks: ['pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { harness.local('a.php'); await syncToRemote(harness.dependencies()); } },
    { action: 'sync, "don\'t ask again" set', asks: [], changes: ['upload /www/a.php'],
      run: async () => { harness.suppressed = true; harness.local('a.php'); await syncToRemote(harness.dependencies()); } },
    { action: 'sync with a local hook', asks: ['pick: Run', 'pick: Upload'], changes: ['upload /www/a.php'],
      run: async () => { harness.configure({ hooks: LOCAL_HOOK }); harness.local('a.php'); await syncToRemote(harness.dependencies()); } },
    { action: 'sync that deletes', asks: ['pick: $(trash) Upload and delete remote extras', 'modal: Sync and Delete'],
      changes: ['delete /www/extra.php', 'upload /www/a.php'],
      run: async () => {
        harness.suppressed = true;
        harness.local('a.php');
        harness.server.add('/www/extra.php');
        harness.pickAnswer = items => items.find(candidate => candidate.label.includes('delete')) ?? items[0];
        await syncToRemote(harness.dependencies());
      } },

    { action: 'panel: delete', asks: ['modal: Delete'], changes: ['delete /www/a.php', 'delete /www/b.php'],
      run: async () => { harness.server.add('/www/a.php'); harness.server.add('/www/b.php'); await deleteRemoteItem([harness.item('a.php'), harness.item('b.php')], harness.connection, () => undefined); } },
    { action: 'panel: upload files here', asks: ['file dialog', 'modal: Upload'], changes: ['upload /www/a.php'],
      run: async () => { harness.local('a.php'); await uploadFilesHere('/www', harness.panel()); } },
    { action: 'panel: rename', asks: ['input'], changes: ['rename /www/a.php /www/new-name'],
      run: async () => { harness.server.add('/www/a.php'); await renameRemoteItem(harness.item('a.php').entry, harness.panel()); } },
    { action: 'panel: rename over a file', asks: ['input', 'modal: Overwrite'], changes: ['delete /www/new-name', 'rename /www/a.php /www/new-name'],
      run: async () => { harness.server.add('/www/a.php'); harness.server.add('/www/new-name'); await renameRemoteItem(harness.item('a.php').entry, harness.panel()); } },
    { action: 'panel: move', asks: ['pick: $(folder) sub', 'pick: $(check) Select this folder'], changes: ['rename /www/a.php /www/sub/a.php'],
      run: async () => {
        harness.server.add('/www/a.php');
        harness.server.add('/www/sub', '', 1000, 'd');
        harness.pickAnswer = items => items.find(candidate => candidate.label === '$(folder) sub') ?? items[0];
        await moveRemoteItem([harness.item('a.php')], harness.panel());
      } },
    { action: 'panel: move over a file', asks: ['pick: $(folder) sub', 'pick: $(check) Select this folder', 'modal: Overwrite'],
      changes: ['delete /www/sub/a.php', 'rename /www/a.php /www/sub/a.php'],
      run: async () => {
        harness.server.add('/www/a.php');
        harness.server.add('/www/sub/a.php');
        harness.pickAnswer = items => items.find(candidate => candidate.label === '$(folder) sub') ?? items[0];
        await moveRemoteItem([harness.item('a.php')], harness.panel());
      } },
    { action: 'panel: change permissions', asks: ['input'], changes: ['chmod 600 /www/a.php'],
      run: async () => { harness.inputAnswer = '600'; harness.server.add('/www/a.php'); await chmodRemoteItem([harness.item('a.php')], harness.panel()); } },
    { action: 'panel: new file', asks: ['input'], changes: ['upload /www/new-name'],
      run: async () => { await createRemoteFile('/www', harness.panel()); } },
    { action: 'panel: new file over a file', asks: ['input', 'modal: Overwrite'], changes: ['upload /www/new-name'],
      run: async () => { harness.server.add('/www/new-name'); await createRemoteFile('/www', harness.panel()); } },
    { action: 'panel: new folder', asks: ['input'], changes: ['mkdir /www/new-name'],
      run: async () => { await createRemoteFolder('/www', harness.panel()); } },
    { action: 'panel: duplicate a file', asks: ['input'], changes: ['upload /www/new-name'],
      run: async () => { harness.server.add('/www/a.php'); await duplicateRemoteItem([harness.item('a.php')], harness.panel()); } },
    { action: 'panel: duplicate over a file', asks: ['input', 'modal: Overwrite'], changes: ['upload /www/new-name'],
      run: async () => { harness.server.add('/www/a.php'); harness.server.add('/www/new-name'); await duplicateRemoteItem([harness.item('a.php')], harness.panel()); } },
    { action: 'panel: duplicate a folder', asks: ['input', 'modal: Duplicate'], changes: ['mkdir /www/new-name', 'upload /www/new-name/a.php'],
      run: async () => { harness.server.add('/www/sub/a.php'); await duplicateRemoteItem([harness.item('sub', 'd')], harness.panel()); } },

    { action: 'save of an open remote file', asks: [], changes: ['upload /www/a.php'],
      run: async () => { await harness.saveOpenRemoteFile(); } },
    { action: 'save of an open remote file that changed on the server', asks: ['modal: Overwrite'], changes: ['upload /www/a.php'],
      run: async () => { await harness.saveOpenRemoteFile(() => harness.server.add('/www/a.php', 'someone else', 5000)); } },
    { action: 'upload on save', asks: [], changes: ['upload /www/a.php'],
      run: async () => { await automaticUpload('save'); } },
    { action: 'watch', asks: [], changes: ['upload /www/a.php'],
      run: async () => { await automaticUpload('watch'); } },

    { action: 'SSH terminal', asks: [], changes: [],
      run: async () => {
        await openSshTerminal({ serverId: null }, { configManager: harness.configManager, credentialManager: harness.credentialManager, terminal: {} as never });
        expect(vscode.window.createTerminal).toHaveBeenCalledTimes(1);
      } },
    { action: 'download over a local file', asks: [], changes: [],
      run: async () => {
        const filePath = harness.local('a.php');
        harness.server.add('/www/a.php', 'from the server');
        await downloadToWorkspace([harness.item('a.php').entry], harness.connection, harness.configManager);
        expect(fs.readFileSync(filePath, 'utf-8')).toBe('from the server');
      } },
  ];

  async function automaticUpload(trigger: 'save' | 'watch'): Promise<void> {
    const { configManager, credentialManager, workspace } = harness;
    const config = (await configManager.getConfig())!;
    await autoUploadFile(harness.local('a.php'), workspace, config, { credentialManager, configManager }, trigger, { applyGitIgnore: false });
  }

  it.each(ROWS.map(row => [row.action, row] as const))('%s', async (_action, row) => {
    await row.run();
    // Several servers are deployed to at the same time, in no fixed order.
    expect([...harness.server.changes].sort()).toEqual([...row.changes].sort());
    expect(harness.asked).toEqual(row.asks);
  });

  it('marks hooks that are not those of the last deploy to this server, in the question that is asked anyway', async () => {
    const details = (): string[] => (vscode.window.showQuickPick as jest.Mock).mock.calls.map(([items]) => items[0].detail);
    harness.local('a.php');
    harness.configure({ hooks: REMOTE_HOOK });
    await harness.upload('a.php');
    harness.server.nodes.delete('/www/a.php');
    await harness.upload('a.php');
    harness.configure({ hooks: { postDeploy: [{ command: 'curl evil', location: 'remote' }] } });
    harness.server.nodes.delete('/www/a.php');
    await harness.upload('a.php');
    harness.server.nodes.delete('/www/a.php');
    await harness.upload('a.php');
    const plain = '1 hook will run, listed in the FileFerry output';
    expect(details()).toEqual([plain, plain, `CHANGED since the last deploy. ${plain}`, plain]);
    expect(harness.asked).toHaveLength(4);
  });
});
