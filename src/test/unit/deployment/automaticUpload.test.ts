import * as vscode from 'vscode';
import { CommandHarness } from '../../helpers/commandHarness';

jest.mock('../../../transferServiceFactory', () => ({ createTransferService: jest.fn() }));

import { AutomaticUploads } from '../../../commands/automaticUploads';
import { AutomaticUploadConsents } from '../../../deployment/automaticUpload';
import { autoUploadFile } from '../../../services/autoUpload';
import { vscodeApprovalDialog } from '../../../ui/vscodeApprovalDialog';
import { ProjectConfig } from '../../../models/ProjectConfig';

describe('automatic upload (feature 45, M2)', () => {
  let harness: CommandHarness;
  let uploads: AutomaticUploads;
  const ALLOW = 'modal: Allow';
  const WATCH: Partial<ProjectConfig> = { uploadOnSave: true, watch: { enabled: true, patterns: ['dist/**'] } };

  const save = async (): Promise<unknown> => {
    const { configManager, credentialManager, workspace, server } = harness;
    server.nodes.forEach(node => { node.modifyTime = 1; }); // never newer than the local file
    const outcome = await autoUploadFile(
      harness.local('a.php'), workspace, (await configManager.getConfig())!,
      { credentialManager, configManager, automaticUploads: uploads }, 'save', { applyGitIgnore: false }
    );
    return outcome.status === 'skipped' ? outcome.reason : outcome.status;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    harness = new CommandHarness();
    harness.start();
    harness.configure({}, WATCH);
    const { protection } = harness.dependencies();
    uploads = new AutomaticUploads({
      configManager: harness.configManager, consents: new AutomaticUploadConsents(harness.setting), dialog: vscodeApprovalDialog,
      readServer: serverId => protection.readServer(serverId), turnOff: () => harness.configManager.turnOffAutomaticUpload(),
    });
  });
  afterEach(() => harness.stop());

  describe('protection on', () => {
    beforeEach(() => harness.setting.turnOn());

    it('is paused until the rule is approved, and told once', async () => {
      await expect(save()).resolves.toBe('not-approved');
      await expect(save()).resolves.toBe('not-approved');
      expect(harness.server.connects).toBe(0);
      expect(harness.messages).toEqual(['FileFerry: Automatic upload to "Production" is paused until you approve it as it is set now.']);
      await uploads.ask('production');
      await expect(save()).resolves.toBe('uploaded');
      expect(harness.asked).toEqual([ALLOW]);
      for (const text of ['SFTP u@h:22', 'Every file you save', 'dist/**', 'written by AI agents']) {
        expect(harness.modals[0]).toContain(text);
      }
    });

    it('the first button keeps it paused', async () => {
      harness.modalAnswer = buttons => buttons[0];
      await uploads.ask('production');
      await expect(save()).resolves.toBe('not-approved');
    });

    it.each<[string, () => void]>([
      ['a watch glob', () => harness.configure({}, { ...WATCH, watch: { enabled: true, patterns: ['dist/**', '**'] } })],
      ['an exclusion', () => harness.configure({ excludedPaths: [] as string[], mappings: [{ localPath: '/', remotePath: 'x' }] }, WATCH)],
      ['the root path', () => harness.configure({ rootPath: '/other' }, WATCH)],
      ['the protocol', () => harness.configure({ type: 'ftp' }, WATCH)],
      ['the host of the credential', () => { harness.credential = { ...harness.credential, host: 'elsewhere' }; }],
    ])('pauses again when something else changed %s', async (_what, change) => {
      await uploads.ask('production');
      await expect(save()).resolves.toBe('uploaded');
      change();
      await expect(save()).resolves.toBe('not-approved');
    });

    it('another default server needs its own approval', async () => {
      await uploads.ask('production');
      harness.configure({}, { ...WATCH, defaultServerId: 'staging' });
      await expect(save()).resolves.toBe('not-approved');
    });

    it('a change in a panel keeps a valid consent, a command does not', async () => {
      await uploads.ask('production');
      await uploads.followPanelChange(() => harness.configManager.setWatchPatterns(['build/**']));
      await expect(save()).resolves.toBe('uploaded');
      await uploads.followCommandChange(() => harness.configManager.setWatchPatterns(['**']));
      await expect(save()).resolves.toBe('not-approved');
    });

    it('a change in a panel does not accept what was written before it (M2-6)', async () => {
      await uploads.ask('production');
      harness.configure({}, { ...WATCH, watch: { enabled: true, patterns: ['**'] } });
      await uploads.followPanelChange(async () => { await harness.configManager.toggleUploadOnSave(); });
      await expect(save()).resolves.toBe('not-approved');
    });

    it('a damaged setting has no consent', async () => {
      await uploads.ask('production');
      jest.spyOn(harness.setting, 'status').mockResolvedValue({ on: true, damaged: true });
      await expect(save()).resolves.toBe('not-approved');
    });

    it('turning protection off and on again pauses it', async () => {
      await uploads.ask('production');
      await harness.setting.turnOff();
      await harness.setting.turnOn();
      await expect(save()).resolves.toBe('not-approved');
    });
  });

  describe('protection off', () => {
    it('uploads without a word the first time and every time after', async () => {
      await expect(save()).resolves.toBe('uploaded');
      await expect(save()).resolves.toBe('uploaded');
      expect([harness.asked, harness.messages]).toEqual([[], []]);
    });

    it('goes on uploading after a change from outside, and says so once', async () => {
      await save();
      harness.configure({}, { ...WATCH, watch: { enabled: true, patterns: ['**'] } });
      await expect(save()).resolves.toBe('uploaded');
      await expect(save()).resolves.toBe('uploaded');
      expect(harness.messages).toEqual(['FileFerry: What uploads automatically to "Production" was changed outside FileFerry. It is still uploading.']);
      expect(harness.asked).toEqual([]);
    });

    it('says nothing about a change made through FileFerry', async () => {
      await save();
      await uploads.followCommandChange(() => harness.configManager.setDefaultServer('staging'));
      const { configManager } = harness;
      expect((await configManager.getConfig())!.defaultServerId).toBe('staging');
      await save();
      await uploads.followPanelChange(() => configManager.setWatchPatterns(['x/**']));
      await save();
      expect(harness.messages).toEqual([]);
    });

    it('Turn Off in the notice turns it off', async () => {
      await save();
      harness.configure({ uploadOnSave: true }, { ...WATCH, watch: { enabled: true, patterns: ['**'] } });
      (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce('Turn Off');
      await save();
      await new Promise(resolve => setTimeout(resolve, 20));
      const config = (await harness.configManager.getConfig())!;
      expect([config.uploadOnSave, config.watch!.enabled, config.servers.Production.uploadOnSave]).toEqual([false, false, undefined]);
    });

    it('a keychain that fails changes nothing', async () => {
      jest.spyOn(harness.setting, 'record').mockRejectedValue(new Error('locked'));
      await expect(save()).resolves.toBe('uploaded');
      expect(harness.messages).toEqual([]);
    });
  });
});
