import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { uploadSelected } from '../../../commands/uploadSelected';
import { autoUploadFile } from '../../../services/autoUpload';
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
import { uploadToServers } from '../../../commands/uploadToServers';
import { syncToRemote } from '../../../commands/syncToRemote';
import { CommandHarness } from '../../helpers/commandHarness';
import { SharedClaims } from '../../../deployment/sharedClaims';

jest.mock('../../../transferServiceFactory', () => ({ createTransferService: jest.fn() }));

// Feature 45, M2, specification B7: which questions each action asks with
// Agent Protection on. Every one that goes ahead is a modal.
describe('questions per action, protection on', () => {
  let harness: CommandHarness;
  const REMOTE_HOOK = { postDeploy: [{ command: 'reload', location: 'remote' as const }] };
  const DEPLOY = 'modal: Deploy';

  beforeEach(async () => {
    jest.clearAllMocks();
    harness = new CommandHarness();
    harness.start();
    await harness.setting.turnOn();
  });
  afterEach(() => harness.stop());

  const expectAsked = (asked: string[], changes: string[]): void => {
    expect({ asked: harness.asked, changes: [...harness.server.changes].sort(), messages: harness.messages.filter(text => /fail|Nothing was/.test(text)) })
      .toEqual({ asked, changes: [...changes].sort(), messages: [] });
  };

  describe('uploads', () => {
    it('asks once, in the dialog', async () => {
      harness.local('a.php');
      await harness.upload('a.php');
      expectAsked([DEPLOY], ['upload /www/a.php']);
      expect(harness.modals[0]).toContain('FileFerry: deploy to "Production"?\nSFTP u@h:22');
    });

    it('ignores "don\'t ask again"', async () => {
      harness.suppressed = true;
      harness.local('a.php');
      await harness.upload('a.php');
      expectAsked([DEPLOY], ['upload /www/a.php']);
    });

    it('puts a newer, an excluded and a linked file into the same question', async () => {
      harness.configure({ type: 'ftp', excludedPaths: ['a.php'] });
      harness.local('a.php');
      harness.server.add('/www/a.php', 'x', Date.now() + 60_000, 'l');
      await harness.upload('a.php');
      expectAsked(['modal: Connect', DEPLOY], ['upload /www/a.php']);
      expect(harness.modals[1]).toContain('(1 newer on the server, 1 behind a link, 1 on an excluded path)');
    });

    it('names a deletion and the hooks', async () => {
      harness.configure({ hooks: REMOTE_HOOK });
      harness.server.add('/www/gone.php');
      await harness.upload('gone.php');
      expectAsked([DEPLOY], ['delete /www/gone.php', 'exec reload']);
      expect(harness.modals[0]).toContain('DELETE /www/gone.php');
      expect(harness.modals[0]).toContain('on the server: reload');
    });

    it('only newer: compares on the same connection and deploys the rest', async () => {
      harness.local('a.php');
      harness.server.add('/www/a.php', 'x', Date.now() + 60_000);
      await harness.upload('a.php', { onlyNewer: true });
      expectAsked([], []);
      expect(harness.messages[0]).toContain('Everything is up to date');
      harness.server.add('/www/a.php', 'x', 1000);
      await harness.upload('a.php', { onlyNewer: true });
      expectAsked([DEPLOY], ['upload /www/a.php']);
    });

    it('changes nothing when the dialog is cancelled', async () => {
      harness.modalAnswer = () => undefined;
      harness.local('a.php');
      await harness.upload('a.php');
      expectAsked(['modal: undefined'], []);
    });

    it('deploys nothing when the file changes while the dialog is open', async () => {
      harness.local('a.php');
      harness.modalAnswer = buttons => { harness.local('a.php', 'agent was here'); return buttons[buttons.length - 1]; };
      await harness.upload('a.php');
      expect(harness.server.changes).toEqual([]);
      expect(harness.messages[0]).toMatch(/Nothing was deployed to "Production": .*a\.php changed/);
    });

    it('asks again, with what changed, after more than ten minutes', async () => {
      harness.local('a.php');
      const start = Date.now();
      const clock = jest.spyOn(Date, 'now');
      harness.modalAnswer = buttons => {
        if (harness.modals.length === 0) {
          clock.mockReturnValue(start + 11 * 60_000);
          harness.local('a.php', 'other');
        }
        return buttons[buttons.length - 1];
      };
      await harness.upload('a.php');
      clock.mockRestore();
      expectAsked([DEPLOY, DEPLOY], ['upload /www/a.php']);
      expect(harness.modals[1]).toContain('IT CHANGED');
      expect(harness.server.nodes.get('/www/a.php')!.contents).toBe('other');
    });

    it('marks settings that changed since the last deploy', async () => {
      harness.local('a.php');
      await harness.upload('a.php');
      expect(harness.modals[0]).not.toContain('Changed since');
      harness.configure({ hooks: REMOTE_HOOK });
      await harness.upload('a.php');
      expect(harness.modals[1]).toContain('Changed since the last deploy: hooks');
    });

    it('logs the history and keeps working after a failure', async () => {
      harness.local('a.php');
      await harness.upload('a.php');
      const history = fs.readFileSync(path.join(harness.workspace, '.vscode', 'fileferry-history.jsonl'), 'utf-8');
      expect(JSON.parse(history.trim())).toMatchObject({ remotePath: '/www/a.php', result: 'success', trigger: 'manual' });
      harness.credential = { ...harness.credential, host: '' };
      jest.spyOn(harness.server, 'connection').mockImplementationOnce(() => { throw new Error('unreachable'); });
      await harness.upload('a.php');
      expect(harness.messages[harness.messages.length - 1]).toBe('FileFerry: Nothing was deployed: unreachable');
      await harness.upload('a.php');
      expect(harness.server.changes).toHaveLength(2);
    });

    it('a dry run is as before', async () => {
      harness.configure({}, { dryRun: true });
      harness.local('a.php');
      await harness.upload('a.php');
      expectAsked([], []);
    });
  });

  describe('local pre-deploy hooks', () => {
    const command = `node -e "require('fs').writeFileSync('built.php','built')"`;
    const RUN = 'modal: Run';

    it('ask first, run, and what they built is what is approved', async () => {
      harness.configure({ hooks: { preDeploy: [{ command, location: 'local' }], ...REMOTE_HOOK } });
      harness.local('built.php', 'old');
      await harness.upload('built.php');
      expectAsked([RUN, DEPLOY], ['upload /www/built.php', 'exec reload']);
      expect(harness.server.nodes.get('/www/built.php')!.contents).toBe('built');
      expect(harness.modals[0]).toMatch(/^FileFerry: run 1 command on this computer\?/);
      expect(harness.modals[0].replace(/\n {2}/g, '')).toContain(command);
    });

    it('run nothing when declined, and the first button does not run them', async () => {
      harness.configure({ hooks: { preDeploy: [{ command, location: 'local' }] } });
      harness.local('a.php');
      harness.modalAnswer = buttons => buttons[0];
      await harness.upload('a.php');
      expectAsked(['modal: Do Not Run'], []);
      expect(fs.existsSync(path.join(harness.workspace, 'built.php'))).toBe(false);
    });

    it('have run when the deploy is cancelled afterwards, and the message says so', async () => {
      harness.configure({ hooks: { preDeploy: [{ command, location: 'local' }] } });
      harness.local('a.php');
      harness.modalAnswer = buttons => (buttons.includes('Run') ? 'Run' : undefined);
      await harness.upload('a.php');
      expect(harness.server.changes).toEqual([]);
      expect(harness.messages).toEqual(['FileFerry: Cancelled. The local command has run, nothing was deployed.']);
    });

    it('that are too long to show say so', async () => {
      harness.configure({ hooks: { preDeploy: [{ command: `echo ${'x'.repeat(2000)}`, location: 'local' }] } });
      harness.local('a.php');
      harness.modalAnswer = () => undefined;
      await harness.upload('a.php');
      expect(harness.modals[0]).toContain('CUT OFF HERE');
      expect(harness.lines.join('\n')).toContain('x'.repeat(2000));
    });
  });

  describe('sync', () => {
    const chooseDelete = (): void => {
      harness.pickAnswer = items => items.find(item => item.label.includes('delete')) ?? items[0];
    };

    it('asks once', async () => {
      harness.local('a.php');
      await syncToRemote(harness.dependencies());
      expectAsked([DEPLOY], ['upload /www/a.php']);
    });

    it('keeps the choice about extras and puts the deletions first', async () => {
      harness.local('a.php');
      harness.server.add('/www/extra.php');
      chooseDelete();
      await syncToRemote(harness.dependencies());
      expectAsked(['pick: $(trash) Upload and delete remote extras', DEPLOY], ['delete /www/extra.php', 'upload /www/a.php']);
      expect(harness.modals[0]).toContain('DELETE /www/extra.php\nUPLOAD /www/a.php');
    });

    it('does not ask about extras again after a review', async () => {
      harness.local('a.php');
      harness.server.add('/www/extra.php');
      chooseDelete();
      harness.review = { show: async () => 'continue', reveal: jest.fn(), close: jest.fn() };
      harness.modalAnswer = buttons => (harness.modals.length === 0 ? buttons[0] : buttons[1]);
      await syncToRemote(harness.dependencies());
      expectAsked(
        ['pick: $(trash) Upload and delete remote extras', 'modal: Review files', DEPLOY], ['delete /www/extra.php', 'upload /www/a.php']
      );
    });

    it('takes a folder it cannot list for an error, not for an empty one', async () => {
      harness.local('sub/a.php');
      harness.server.add('/www/sub/a.php', 'newer', Date.now() + 60_000);
      const connection = harness.server.connection.bind(harness.server);
      jest.spyOn(harness.server, 'connection').mockImplementation(() => {
        const made = connection();
        const list = made.listDirectoryDetailed;
        return Object.assign(made, {
          listDirectoryDetailed: async (directory: string) => {
            if (directory === '/www/sub') {
              throw new Error('Permission denied');
            }
            return list(directory);
          },
        });
      });
      await syncToRemote(harness.dependencies());
      expect(harness.asked).toEqual([]);
      expect(harness.messages[0]).toContain('/www/sub (Permission denied)');
      expect(harness.server.changes).toEqual([]);
    });

    it('works for a root folder that does not exist yet', async () => {
      harness.server.nodes.delete('/www');
      harness.local('a.php');
      await syncToRemote(harness.dependencies());
      expectAsked([DEPLOY], ['upload /www/a.php']);
    });
  });

  describe('upload to servers', () => {
    const toServers = () => uploadToServers(
      { resourceUri: vscode.Uri.file(path.join(harness.workspace, 'a.php')) }, undefined, harness.dependencies()
    );

    it('lists all servers in one question', async () => {
      harness.local('a.php');
      await toServers();
      expectAsked(['pick several', DEPLOY], ['upload /staging/a.php', 'upload /www/a.php']);
      expect(harness.modals[0]).toContain('FileFerry: deploy to 2 servers?');
      expect(harness.modals[0]).toMatch(/Production\n[^]*Staging\n/);
    });

    it('takes one server after another when one has a local hook', async () => {
      harness.configure({ hooks: { preDeploy: [{ command: 'exit 0', location: 'local' }] } });
      harness.local('a.php');
      await toServers();
      expectAsked(['pick several', 'modal: Run', DEPLOY, 'modal: Run', DEPLOY], ['upload /staging/a.php', 'upload /www/a.php']);
      expect(harness.server.changes).toEqual(['upload /www/a.php', 'upload /staging/a.php']);
    });

    it('asks whether to go on after one was cancelled', async () => {
      harness.configure({ hooks: { preDeploy: [{ command: 'exit 0', location: 'local' }] } });
      harness.local('a.php');
      harness.modalAnswer = buttons => (harness.modals.length === 0 ? buttons[0] : buttons[buttons.length - 1]);
      await toServers();
      expectAsked(['pick several', 'modal: Do Not Run', 'modal: Go On', 'modal: Run', DEPLOY], ['upload /staging/a.php']);
    });

    it('one server that fails does not hide the other', async () => {
      harness.local('a.php');
      const connection = harness.server.connection.bind(harness.server);
      jest.spyOn(harness.server, 'connection').mockImplementation(() => {
        const made = connection();
        const upload = made.uploadFile;
        return Object.assign(made, {
          uploadFile: async (from: string, to: string, options?: object) => {
            if (to.startsWith('/staging')) {
              throw new Error('disk full');
            }
            return upload(from, to, options);
          },
        });
      });
      await toServers();
      expect(harness.server.changes).toEqual(['upload /www/a.php']);
      expect(harness.messages.sort()).toEqual([
        'FileFerry: "Production": 1 file(s) uploaded.', 'FileFerry: "Staging": 1 file(s) failed. Done: nothing was changed.',
      ]);
    });
  });

  describe('Remote Files', () => {
    const at = (name: string, type: 'd' | '-' = '-') => harness.item(name, type);
    interface PanelRow { action: string; run(): Promise<unknown>; asks: string[]; changes: string[]; says: string }
    const inFolderSub = (): void => {
      harness.server.add('/www/sub', '', 1000, 'd');
      harness.pickAnswer = items => items.find(item => item.label === '$(folder) sub') ?? items[0];
    };
    const PICKED = ['pick: $(folder) sub', 'pick: $(check) Select this folder'];

    const ROWS: PanelRow[] = [
      { action: 'delete', asks: ['modal: Delete'], changes: ['delete /www/a.php', 'delete /www/sub'], says: 'deleted with everything in it',
        run: () => { harness.server.add('/www/a.php'); harness.server.add('/www/sub/b.php'); return deleteRemoteItem([at('a.php'), at('sub', 'd')], harness.connection, () => undefined, harness.panel().protection); } },
      { action: 'upload files here', asks: ['file dialog', 'modal: Upload'], changes: ['upload /www/a.php'], says: '/www/a.php',
        run: () => { harness.local('a.php'); return uploadFilesHere('/www', harness.panel()); } },
      { action: 'rename', asks: ['input', 'modal: Rename'], changes: ['rename /www/a.php /www/new-name'], says: 'to /www/new-name',
        run: () => { harness.server.add('/www/a.php'); return renameRemoteItem(at('a.php').entry, harness.panel()); } },
      { action: 'rename over a file', asks: ['input', 'modal: Rename'], changes: ['delete /www/new-name', 'rename /www/a.php /www/new-name'], says: 'is replaced',
        run: () => { harness.server.add('/www/a.php'); harness.server.add('/www/new-name'); return renameRemoteItem(at('a.php').entry, harness.panel()); } },
      { action: 'move', asks: [...PICKED, 'modal: Move'], changes: ['rename /www/a.php /www/sub/a.php'], says: 'to /www/sub/a.php',
        run: () => { harness.server.add('/www/a.php'); inFolderSub(); return moveRemoteItem([at('a.php')], harness.panel()); } },
      { action: 'move over a file', asks: [...PICKED, 'modal: Move'], changes: ['delete /www/sub/a.php', 'rename /www/a.php /www/sub/a.php'], says: 'is replaced',
        run: () => { harness.server.add('/www/a.php'); inFolderSub(); harness.server.add('/www/sub/a.php'); return moveRemoteItem([at('a.php')], harness.panel()); } },
      { action: 'move several', asks: [...PICKED, 'modal: Move'], changes: ['rename /www/a.php /www/sub/a.php', 'rename /www/b.php /www/sub/b.php'], says: '/www/b.php',
        run: () => { harness.server.add('/www/a.php'); harness.server.add('/www/b.php'); inFolderSub(); return moveRemoteItem([at('a.php'), at('b.php')], harness.panel()); } },
      { action: 'change permissions', asks: ['input', 'modal: Change'], changes: ['chmod 600 /www/a.php', 'chmod 600 /www/b.php'], says: 'change permissions to 600?',
        run: () => { harness.inputAnswer = '600'; harness.server.add('/www/a.php'); harness.server.add('/www/b.php'); return chmodRemoteItem([at('a.php'), at('b.php')], harness.panel()); } },
      { action: 'new file', asks: ['input', 'modal: Create'], changes: ['upload /www/new-name'], says: '/www/new-name',
        run: () => createRemoteFile('/www', harness.panel()) },
      { action: 'new file over a file', asks: ['input', 'modal: Create'], changes: ['upload /www/new-name'], says: 'It exists',
        run: () => { harness.server.add('/www/new-name'); return createRemoteFile('/www', harness.panel()); } },
      { action: 'new folder', asks: ['input', 'modal: Create'], changes: ['mkdir /www/new-name'], says: '/www/new-name',
        run: () => createRemoteFolder('/www', harness.panel()) },
      { action: 'duplicate a file', asks: ['input', 'modal: Duplicate'], changes: ['upload /www/new-name'], says: 'as /www/new-name',
        run: () => { harness.server.add('/www/a.php'); return duplicateRemoteItem([at('a.php')], harness.panel()); } },
      { action: 'duplicate over a file', asks: ['input', 'modal: Duplicate'], changes: ['upload /www/new-name'], says: 'is replaced',
        run: () => { harness.server.add('/www/a.php'); harness.server.add('/www/new-name'); return duplicateRemoteItem([at('a.php')], harness.panel()); } },
      { action: 'duplicate a folder', asks: ['input', 'modal: Duplicate'], says: '1 file',
        changes: ['mkdir /www/new-name', 'mkdir /www/new-name/deep', 'upload /www/new-name/deep/a.php'],
        run: () => { harness.server.add('/www/sub/deep/a.php'); return duplicateRemoteItem([at('sub', 'd')], harness.panel()); } },
      { action: 'duplicate several', asks: ['modal: Duplicate'], says: '/www/a copy 2.php',
        changes: ['mkdir /www/sub copy', 'upload /www/a copy 2.php', 'upload /www/sub copy/b.php'],
        run: () => { ['/www/a.php', '/www/a copy.php', '/www/sub/b.php'].forEach(name => harness.server.add(name)); return duplicateRemoteItem([at('a.php'), at('sub', 'd')], harness.panel()); } },
    ];

    it.each(ROWS.map(row => [row.action, row] as const))('%s: one modal, after the value is known', async (_action, row) => {
      await row.run();
      expectAsked(row.asks, row.changes);
      expect(harness.modals).toHaveLength(1);
      expect(harness.modals[0]).toContain('SFTP u@h:22');
      expect(harness.modals[0]).toContain(row.says);
    });

    it.each(ROWS.map(row => [row.action, row] as const))('%s: the first button, and Cancel, change nothing', async (_action, row) => {
      harness.modalAnswer = buttons => buttons[0];
      await row.run();
      expect(harness.server.changes).toEqual([]);
      harness.modalAnswer = () => undefined;
      await row.run();
      expect(harness.server.changes).toEqual([]);
      expect(harness.messages.filter(text => /fail/i.test(text))).toEqual([]);
    });

    it('a second action on the same connection asks again', async () => {
      ['/www/a.php', '/www/b.php'].forEach(name => harness.server.add(name));
      const { protection } = harness.panel();
      await deleteRemoteItem([at('a.php')], harness.connection, () => undefined, protection);
      await expect(harness.connection.deleteRemoteFile('/www/b.php')).rejects.toThrow('not approved');
      await deleteRemoteItem([at('b.php')], harness.connection, () => undefined, protection);
      expectAsked(['modal: Delete', 'modal: Delete'], ['delete /www/a.php', 'delete /www/b.php']);
    });

    it('a command that forgets to ask changes nothing', async () => {
      harness.server.add('/www/a.php');
      await deleteRemoteItem([at('a.php')], harness.connection, () => undefined);
      expect(harness.server.changes).toEqual([]);
      expect(harness.messages[0]).toContain('not approved');
    });
  });

  describe('downloads and terminals', () => {
    const download = () => downloadToWorkspace([harness.item('a.php').entry], harness.connection, harness.configManager, harness.panel().protection);

    it('a download asks only before it replaces other contents', async () => {
      harness.server.add('/www/a.php', 'from the server');
      await download();
      await download();
      expect(harness.asked).toEqual([]);
      harness.local('a.php', 'mine');
      harness.modalAnswer = buttons => buttons[0];
      await download();
      expect(fs.readFileSync(path.join(harness.workspace, 'a.php'), 'utf-8')).toBe('mine');
      harness.modalAnswer = buttons => buttons[1];
      await download();
      expect(fs.readFileSync(path.join(harness.workspace, 'a.php'), 'utf-8')).toBe('from the server');
      expect(harness.asked).toEqual(['modal: Keep Local Files', 'modal: Replace']);
    });

    it('every terminal asks, and says what it does not control', async () => {
      const open = () => openSshTerminal({ serverId: null }, { ...harness.panel(), credentialManager: harness.credentialManager, terminal: {} as never });
      harness.modalAnswer = buttons => buttons[0];
      await open();
      expect(vscode.window.createTerminal).not.toHaveBeenCalled();
      harness.modalAnswer = buttons => buttons[1];
      await open();
      await open();
      expect(vscode.window.createTerminal).toHaveBeenCalledTimes(2);
      expect(harness.modals).toHaveLength(3);
      expect(harness.modals[0]).toContain('does not control what is typed');
    });
  });

  describe('saving an open remote file', () => {
    const SAVE = 'modal: Upload';
    const onServer = (): string => harness.server.nodes.get('/www/a.php')!.contents;
    beforeEach(() => harness.server.add('/www/a.php'));

    it('asks at the first save, then not until it is closed and opened again', async () => {
      const editor = await harness.openRemote();
      await editor.save('one');
      await editor.save('two');
      expectAsked([SAVE], ['upload /www/a.php', 'upload /www/a.php']);
      expect(onServer()).toBe('two');
      expect(harness.modals[0]).toContain('including changes written by AI agents');
      editor.close();
      await (await harness.openRemote()).save('three');
      expect(harness.asked).toEqual([SAVE, SAVE]);
    });

    it('the consent ends with the tab, also while VS Code still holds the document', async () => {
      const editor = await harness.openRemote();
      await editor.save('one');
      editor.closeTab();
      await editor.save('two');
      expect(harness.asked).toEqual([SAVE, SAVE]);
    });

    it('uploads nothing when refused, and asks again at the next save', async () => {
      const editor = await harness.openRemote();
      harness.modalAnswer = buttons => buttons[0];
      await editor.save('one');
      expect(onServer()).toBe('remote');
      expect(harness.messages[0]).toContain(`saved locally at ${editor.filePath}`);
      harness.modalAnswer = buttons => buttons[1];
      await editor.save('two');
      expect(onServer()).toBe('two');
    });

    it('never asks for an auto-save: it says once that nothing was uploaded', async () => {
      const editor = await harness.openRemote();
      await editor.save('one', vscode.TextDocumentSaveReason.AfterDelay);
      await editor.save('two', vscode.TextDocumentSaveReason.AfterDelay);
      expect([harness.asked, onServer(), harness.messages.length]).toEqual([[], 'remote', 1]);
      expect(harness.messages[0]).toContain('NOT uploaded');
      await editor.save('three');
      await editor.save('four', vscode.TextDocumentSaveReason.AfterDelay);
      expect([harness.asked, onServer()]).toEqual([[SAVE], 'four']);
    });

    it('asks again when the server goes somewhere else, or protection was switched', async () => {
      const editor = await harness.openRemote();
      await editor.save('one');
      harness.credential = { ...harness.credential, host: 'elsewhere' };
      await editor.save('two');
      expect(harness.asked).toEqual([SAVE, SAVE]);
      await harness.setting.turnOff();
      await harness.setting.turnOn();
      await editor.save('three');
      expect(harness.asked).toEqual([SAVE, SAVE, SAVE]);
    });

    it('still asks about a change someone else made', async () => {
      const editor = await harness.openRemote();
      await editor.save('one');
      harness.server.add('/www/a.php', 'someone else', 5);
      await editor.save('two');
      expect(harness.asked).toEqual([SAVE, 'modal: Overwrite']);
    });
  });

  describe('plain FTP (register R2-7)', () => {
    const CONNECT = 'modal: Connect';
    const save = async (): Promise<string> => {
      const { configManager, credentialManager, workspace } = harness;
      return (await autoUploadFile(
        harness.local('a.php'), workspace, (await configManager.getConfig())!, { credentialManager, configManager }, 'save', { applyGitIgnore: false }
      )).status;
    };

    it('asks before the first login without encryption, and not again', async () => {
      harness.configure({ type: 'ftps' });
      harness.local('a.php');
      await harness.upload('a.php');
      expect(harness.asked).toEqual([DEPLOY]);
      harness.configure({ type: 'ftp' });
      await harness.upload('a.php');
      await harness.upload('a.php');
      expect(harness.asked).toEqual([DEPLOY, CONNECT, DEPLOY, DEPLOY]);
      expect(harness.modals[1]).toContain('somebody changed its settings');
    });

    it('sends nothing when refused', async () => {
      harness.configure({ type: 'ftp' });
      harness.local('a.php');
      harness.modalAnswer = buttons => buttons[0];
      await harness.upload('a.php');
      expect([harness.asked, harness.server.connects]).toEqual([['modal: Do Not Connect'], 0]);
      expect(harness.messages[0]).toContain('FTP without encryption was not approved');
    });

    it('asks again for another login or server', async () => {
      harness.configure({ type: 'ftp' });
      harness.local('a.php');
      await harness.upload('a.php');
      harness.credential = { ...harness.credential, username: 'root' };
      await harness.upload('a.php');
      expect(harness.asked).toEqual([CONNECT, DEPLOY, CONNECT, DEPLOY]);
    });

    it('two servers with the same login share one question', async () => {
      harness.configure({ type: 'ftp' });
      harness.local('a.php');
      await uploadToServers({ resourceUri: vscode.Uri.file(path.join(harness.workspace, 'a.php')) }, undefined, harness.dependencies());
      expect(harness.asked).toEqual(['pick several', CONNECT, DEPLOY]);
    });

    it('a background upload never asks: it waits until someone connected by hand', async () => {
      harness.configure({ type: 'ftp' });
      await expect(save()).resolves.toBe('verification-required');
      expect([harness.asked, harness.server.connects]).toEqual([[], 0]);
    });

    it('is not asked with protection off', async () => {
      await harness.setting.turnOff();
      harness.configure({ type: 'ftp' });
      await expect(save()).resolves.toBe('uploaded');
      expect(harness.asked).toEqual([]);
    });
  });

  describe('reviewing first', () => {
    let shown: string[][];
    let answers: Array<'continue' | 'closed'>;
    let close: jest.Mock;

    beforeEach(() => {
      shown = [];
      answers = [];
      close = jest.fn();
      harness.review = {
        show: async (_plan, changes) => { shown.push(changes); return answers.shift() ?? 'continue'; }, reveal: jest.fn(), close,
      };
      harness.local('a.php');
      harness.modalAnswer = buttons => (shown.length === 0 ? buttons[0] : buttons[1]);
    });

    it('leads back to the dialog, which alone approves', async () => {
      await harness.upload('a.php');
      expectAsked(['modal: Review files', DEPLOY], ['upload /www/a.php']);
      expect(shown).toEqual([[]]);
      expect(close).toHaveBeenCalled();
    });

    it('closing it cancels the deploy', async () => {
      answers = ['closed'];
      await harness.upload('a.php');
      expectAsked(['modal: Review files'], []);
    });

    it('shows what changed meanwhile before it asks again', async () => {
      const show = harness.review!.show;
      harness.review!.show = async (plan, changes, settings) => {
        if (shown.length === 0) {
          harness.local('a.php', 'edited during the review');
          harness.server.add('/www/a.php');
        }
        return show(plan, changes, settings);
      };
      await harness.upload('a.php');
      expect(shown).toEqual([[], ['/www/a.php has other contents']]);
      expectAsked(['modal: Review files', DEPLOY], ['upload /www/a.php']);
      expect(harness.server.nodes.get('/www/a.php')!.contents).toBe('edited during the review');
    });

    it('a second deploy brings the first one to the front instead of asking', async () => {
      let goOn: () => void = () => undefined;
      harness.review!.show = () => new Promise(resolve => { shown.push([]); goOn = () => resolve('continue'); });
      const dependencies = harness.dependencies();
      const upload = () => uploadSelected({ resourceUri: vscode.Uri.file(path.join(harness.workspace, 'a.php')) }, undefined, dependencies);
      const first = upload();
      while (shown.length === 0) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      await upload();
      expect(harness.review!.reveal).toHaveBeenCalledTimes(1);
      expect(harness.asked).toEqual(['modal: Review files']);
      goOn();
      await first;
      expectAsked(['modal: Review files', DEPLOY], ['upload /www/a.php']);
    });
  });

  describe('two windows on one workspace', () => {
    let here: SharedClaims;
    let other: SharedClaims;

    beforeEach(() => {
      here = new SharedClaims(harness.workspace);
      other = new SharedClaims(harness.workspace);
      harness.claims = here;
      harness.local('a.php');
    });
    afterEach(async () => {
      await here.dispose();
      await other.dispose();
    });

    it('opens no second dialog for the deployment that waits in the other window', async () => {
      const announce = jest.spyOn(here, 'announce');
      await harness.upload('a.php');
      await other.announce(announce.mock.calls[0][0]);
      harness.server.nodes.delete('/www/a.php');
      await harness.upload('a.php');
      expect(harness.asked).toEqual([DEPLOY]);
      expect(harness.messages[harness.messages.length - 1]).toContain('waiting for its approval in another window');
    });

    it('deploys nothing while the other window deploys', async () => {
      const claim = await other.claim();
      await harness.upload('a.php');
      expect(harness.server.changes).toEqual([]);
      expect(harness.messages[0]).toContain('another window on this workspace is deploying');
      await claim!.release(true);
      await harness.upload('a.php');
      expect(harness.server.changes).toEqual(['upload /www/a.php']);
    });

    it('asks again when the other window deployed while the dialog was open', async () => {
      harness.modalAnswer = buttons => {
        if (harness.modals.length === 0) {
          const folder = path.join(harness.workspace, '.vscode', 'fileferry-deployments');
          fs.writeFileSync(path.join(folder, 'finished.json'), JSON.stringify({ at: Date.now() + 1 }));
        }
        return buttons[buttons.length - 1];
      };
      const asked = harness.upload('a.php');
      await asked;
      expectAsked([DEPLOY, DEPLOY], ['upload /www/a.php']);
    });

    it('leaves no waiting file or claim behind, also after Cancel', async () => {
      harness.modalAnswer = () => undefined;
      await harness.upload('a.php');
      expect(fs.readdirSync(path.join(harness.workspace, '.vscode', 'fileferry-deployments'))).toEqual([]);
    });
  });
});
