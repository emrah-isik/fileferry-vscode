import * as vscode from 'vscode';

jest.mock('../../../services/HookRunner', () => ({ runHooks: jest.fn(), preflightHookSecrets: jest.fn() }));

import { runHooks, preflightHookSecrets } from '../../../services/HookRunner';
import { runLocalHooksFirst } from '../../../commands/localHooksFirst';
import { SecretMaskingOutputChannel } from '../../../services/SecretMaskingOutputChannel';

const mockRunHooks = runHooks as jest.Mock;
const mockPreflight = preflightHookSecrets as jest.Mock;
const build = { command: 'npm run build', location: 'local' as const };
const remotePre = { command: 'php artisan down', location: 'remote' as const };
const post = { command: 'php artisan up', location: 'remote' as const };

describe('runLocalHooksFirst (register U-14)', () => {
  const output = { appendLine: jest.fn(), show: jest.fn() } as any;
  const confirmation = { confirmLocalHooks: jest.fn() } as any;
  const secrets = { has: jest.fn(), get: jest.fn() } as any;
  const run = (overrides: object = {}) => runLocalHooksFirst({
    hooks: { preDeploy: [build, remotePre], postDeploy: [post] },
    remoteHooksCanRun: true, workspaceRoot: '/workspace', dryRun: false, isTrusted: true,
    label: 'Production', confirmation, output, secrets, ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    confirmation.confirmLocalHooks.mockResolvedValue(true);
    mockRunHooks.mockResolvedValue({ ok: true });
    mockPreflight.mockReturnValue({ ok: true });
    (vscode.window.withProgress as jest.Mock) = jest.fn().mockImplementation(
      (_options: any, task: (progress: any, token: any) => Promise<any>) => task({ report: jest.fn() }, { isCancellationRequested: false })
    );
    (vscode.window.showErrorMessage as jest.Mock).mockResolvedValue(undefined);
  });

  it('asks, then runs only the local pre-deploy hooks, and returns the hooks still to come', async () => {
    const result = await run();
    expect(confirmation.confirmLocalHooks).toHaveBeenCalledWith([build]);
    expect(mockRunHooks).toHaveBeenCalledTimes(1);
    expect(mockRunHooks.mock.calls[0][0]).toMatchObject({ phase: 'pre', hooks: [build], remote: null, workspaceRoot: '/workspace' });
    expect(result).toMatchObject({ proceed: true, ranCount: 1, remainingHooks: { preDeploy: [remotePre], postDeploy: [post] } });
  });

  it('keeps masking the secrets of these hooks in the output of the later ones', async () => {
    const result = await run();
    expect(result.output).toBeInstanceOf(SecretMaskingOutputChannel);
    expect(mockRunHooks.mock.calls[0][0].output).toBe(result.output);
    mockRunHooks.mock.calls[0][0].registerSecretValuesForMasking(['s3cret']);
    result.output.appendLine('token s3cret');
    expect(output.appendLine).toHaveBeenCalledWith('token ••••');
  });

  it("runs them in the user's own shell", async () => {
    (vscode.env as { shell?: string }).shell = '/usr/bin/zsh';
    await run();
    (vscode.env as { shell?: string }).shell = undefined;
    expect(mockRunHooks.mock.calls[0][0].shell).toBe('/usr/bin/zsh');
  });

  it('runs nothing when the user declines', async () => {
    confirmation.confirmLocalHooks.mockResolvedValue(false);
    await expect(run()).resolves.toMatchObject({ proceed: false, ranCount: 0 });
    expect(mockRunHooks).not.toHaveBeenCalled();
  });

  it('checks the secrets of every hook that will run before the first one runs', async () => {
    mockPreflight.mockReturnValue({ ok: false });
    await expect(run({ remoteHooksCanRun: false })).resolves.toMatchObject({ proceed: false });
    expect(mockPreflight).toHaveBeenCalledWith(expect.objectContaining({ preDeploy: [build], postDeploy: [], secrets }));
    expect(mockRunHooks).not.toHaveBeenCalled();
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('pre-deploy hook failed'), 'Show Log');
  });

  it('stops with an error when a hook fails', async () => {
    mockRunHooks.mockResolvedValue({ ok: false });
    await expect(run()).resolves.toMatchObject({ proceed: false });
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('pre-deploy hook failed'), 'Show Log');
  });

  it.each([
    ['there is no local pre-deploy hook', { hooks: { preDeploy: [remotePre], postDeploy: [post] } }],
    ['there are no hooks', { hooks: undefined }],
    ['the workspace is not trusted', { isTrusted: false }],
    ['it is a dry run', { dryRun: true }],
  ])('asks and runs nothing when %s', async (_reason, overrides) => {
    const result = await run(overrides);
    expect(result).toMatchObject({ proceed: true, ranCount: 0, output });
    expect(result.remainingHooks).toEqual('hooks' in overrides ? overrides.hooks : { preDeploy: [build, remotePre], postDeploy: [post] });
    expect(confirmation.confirmLocalHooks).not.toHaveBeenCalled();
    expect(mockRunHooks).not.toHaveBeenCalled();
  });
});
