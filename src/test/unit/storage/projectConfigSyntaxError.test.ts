// Register I-01: a fileferry.json with a syntax error was read as "no
// configuration", and the next change of any setting replaced the whole file.
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ProjectConfigManager } from '../../../storage/ProjectConfigManager';

const BROKEN = '{\n  // my servers\n  "defaultServerId": "a",\n  "servers": { "A": { "id": "a" }, "B": { "id": "b" } }\n}';

describe('ProjectConfigManager with a fileferry.json it cannot read', () => {
  let workspaceFolder: string;
  let configFile: string;
  let manager: ProjectConfigManager;
  const write = (contents: string) => fs.writeFile(configFile, contents);

  beforeEach(async () => {
    workspaceFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'fileferry-test-'));
    await fs.mkdir(path.join(workspaceFolder, '.vscode'));
    configFile = path.join(workspaceFolder, '.vscode', 'fileferry.json');
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: workspaceFolder } }];
    manager = new ProjectConfigManager();
  });

  afterEach(() => fs.rm(workspaceFolder, { recursive: true, force: true }));

  it.each<[string, (configManager: ProjectConfigManager) => Promise<unknown>]>([
    ['a toggle', configManager => configManager.toggleDryRun()],
    ['a change of the default server', configManager => configManager.setDefaultServer('b')],
    ['a whole new configuration', configManager => configManager.saveConfig({ defaultServerId: '', servers: {} })],
  ])('refuses %s and leaves the file as it is', async (_name, change) => {
    await write(BROKEN);
    const saved = jest.fn();
    manager.onDidSaveConfig(saved);

    await expect(change(manager)).rejects.toThrow(/fileferry\.json.*syntax error.*Nothing was saved/s);

    expect(await fs.readFile(configFile, 'utf-8')).toBe(BROKEN);
    expect(saved).not.toHaveBeenCalled();
  });

  it('refuses a file that holds something other than an object', async () => {
    await write('[]');

    await expect(manager.toggleDryRun()).rejects.toThrow(/Nothing was saved/);
  });

  it('refuses when the file exists but cannot be read', async () => {
    await fs.mkdir(configFile); // reading a folder fails on every platform

    await expect(manager.toggleDryRun()).rejects.toThrow(/could not be read.*Nothing was saved/s);
  });

  it.each([['missing', null], ['empty', ''], ['blank', ' \n']])('writes when the file is %s', async (_name, contents) => {
    if (contents !== null) { await write(contents); }

    await manager.toggleDryRun();

    expect(JSON.parse(await fs.readFile(configFile, 'utf-8'))).toEqual({ defaultServerId: '', servers: {}, dryRun: true });
  });

  it('describes the problem for the settings screens, and none when the file is fine', async () => {
    await write(BROKEN);
    expect(await manager.getConfigProblem()).toMatch(/syntax error/);

    await write('{"defaultServerId":"","servers":{}}');
    expect(await manager.getConfigProblem()).toBeNull();
  });
});
