import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { vscodeProtectionStorage } from '../../../storage/vscodeProtectionStorage';
import { ProtectionSetting } from '../../../deployment/protectionSetting';

describe('vscodeProtectionStorage', () => {
  let folder: string;
  const secrets = new Map<string, string>();
  const state = new Map<string, unknown>();
  const context = {
    secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); } },
    globalState: {
      get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => { if (value === undefined) { state.delete(key); } else { state.set(key, value); } },
    },
  } as never;
  const setting = (workspace: string, environment = 'local'): ProtectionSetting =>
    new ProtectionSetting(vscodeProtectionStorage(context, environment, workspace));

  beforeEach(() => {
    secrets.clear();
    state.clear();
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fileferry-protection-'));
    fs.mkdirSync(path.join(folder, 'a'));
    fs.mkdirSync(path.join(folder, 'b'));
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('belongs to one workspace in one environment', async () => {
    await setting(path.join(folder, 'a')).turnOn();
    await expect(setting(path.join(folder, 'a')).status()).resolves.toMatchObject({ on: true });
    await expect(setting(path.join(folder, 'b')).status()).resolves.toMatchObject({ on: false });
    await expect(setting(path.join(folder, 'a'), 'wsl').status()).resolves.toMatchObject({ on: false });
  });

  (process.platform === 'win32' ? it.skip : it)('is the same when the workspace is opened through a link', async () => {
    fs.symlinkSync(path.join(folder, 'a'), path.join(folder, 'link'));
    await setting(path.join(folder, 'link')).turnOn();
    await expect(setting(path.join(folder, 'a')).status()).resolves.toMatchObject({ on: true });
  });

  it('leaves no marker behind when it is off', async () => {
    await setting(folder).turnOn();
    await setting(folder).turnOff();
    expect(state.size).toBe(0);
  });
});
