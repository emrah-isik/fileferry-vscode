import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { uploadSelected } from '../../../commands/uploadSelected';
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
      expectAsked([DEPLOY], ['upload /www/a.php']);
      expect(harness.modals[0]).toContain('(1 newer on the server, 1 behind a link, 1 on an excluded path)');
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
