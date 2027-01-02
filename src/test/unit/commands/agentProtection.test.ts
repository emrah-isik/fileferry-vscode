import * as vscode from 'vscode';
import { ProtectionStatusItem, suggestAgentProtection, switchAgentProtection } from '../../../commands/agentProtection';
import { ProtectionSetting } from '../../../deployment/protectionSetting';

describe('Agent Protection command, status bar and suggestion', () => {
  let record: string | undefined;
  let marker: boolean;
  let setting: ProtectionSetting;
  let answer: string | undefined;
  const ask = jest.fn(async () => answer);
  const item = { text: '', tooltip: '', command: '', show: jest.fn(), hide: jest.fn(), dispose: jest.fn() };
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  const isOn = async () => (await setting.status({ fresh: true })).on;

  beforeEach(() => {
    jest.clearAllMocks();
    record = undefined;
    marker = false;
    answer = undefined;
    setting = new ProtectionSetting({
      readRecord: async () => record, writeRecord: async text => { record = text; },
      readMarker: () => marker, writeMarker: async on => { marker = on; },
    });
    (vscode.window.createStatusBarItem as jest.Mock).mockReturnValue(item);
    (vscode.window.showInformationMessage as jest.Mock).mockReset().mockResolvedValue(undefined);
    (vscode.window.showWarningMessage as jest.Mock).mockReset().mockResolvedValue(undefined);
  });

  it('turns on without a question', async () => {
    await switchAgentProtection(setting, { ask });
    expect(ask).not.toHaveBeenCalled();
    await expect(isOn()).resolves.toBe(true);
  });

  it('turns off only through the dialog, whose first button keeps it on', async () => {
    await setting.turnOn();
    await switchAgentProtection(setting, { ask });
    expect((ask.mock.calls[0] as unknown[])[1]).toEqual(['Keep It On', 'Turn Off']);
    await expect(isOn()).resolves.toBe(true);
    answer = 'Turn Off';
    await switchAgentProtection(setting, { ask });
    await expect(isOn()).resolves.toBe(false);
  });

  it('repairs a damaged state', async () => {
    await setting.turnOn();
    record = undefined;
    answer = 'Keep It On';
    await switchAgentProtection(setting, { ask });
    await expect(setting.status({ fresh: true })).resolves.toEqual({ on: true, damaged: false });
  });

  it('needs a folder', async () => {
    await switchAgentProtection(undefined, { ask });
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Open a folder first'));
  });

  it('shows a shield only while it is on, and names a damaged state once', async () => {
    const status = new ProtectionStatusItem(setting);
    await settle();
    expect(item.show).not.toHaveBeenCalled();
    await setting.turnOn();
    await settle();
    expect([item.text, item.show.mock.calls.length]).toEqual(['$(shield) Protected', 1]);
    record = '{';
    await status.refresh();
    await status.refresh();
    expect(item.text).toBe('$(shield) Protection needs repair');
    expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
    await setting.turnOff();
    await settle();
    expect(item.hide).toHaveBeenCalled();
    status.dispose();
  });

  describe('suggestion', () => {
    const stored = new Map<string, unknown>();
    const globalState = { get: (key: string) => stored.get(key), update: async (key: string, value: unknown) => { stored.set(key, value); } } as never;
    const agent = (isBuiltin: boolean) => (vscode.extensions.getExtension as jest.Mock)
      .mockImplementation(id => (id === 'anthropic.claude-code' ? { packageJSON: { isBuiltin } } : undefined));
    const suggest = (servers = true) => suggestAgentProtection(globalState, setting, async () => servers);
    const shown = () => (vscode.window.showInformationMessage as jest.Mock).mock.calls.length;

    beforeEach(() => stored.clear());

    it('appears once, where an agent was installed and a server is set up', async () => {
      agent(false);
      await suggest(false);
      expect(shown()).toBe(0);
      await suggest();
      await suggest();
      expect(shown()).toBe(1);
    });

    it('does not appear without an agent, for a built-in one, or when it is on already', async () => {
      (vscode.extensions.getExtension as jest.Mock).mockReturnValue(undefined);
      await suggest();
      agent(true);
      await suggest();
      agent(false);
      await setting.turnOn();
      await suggest();
      expect(shown()).toBe(0);
    });
  });
});
