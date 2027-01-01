import * as vscode from 'vscode';
import { WithheldSecretWarning } from '../../../ui/withheldSecretWarning';

const showWarningMessage = vscode.window.showWarningMessage as unknown as jest.Mock;
const refusal = (message: string, id = 'credential-1') => ({ id, name: 'Production', message });
const settle = () => new Promise(resolve => setImmediate(resolve));

describe('warning about a withheld secret', () => {
  let answers: Array<(choice?: string) => void>;
  let log: jest.Mock;
  let warning: WithheldSecretWarning;

  beforeEach(() => {
    answers = [];
    showWarningMessage.mockReset();
    showWarningMessage.mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
    (vscode.commands.executeCommand as jest.Mock).mockClear();
    log = jest.fn();
    warning = new WithheldSecretWarning(log);
  });

  it('shows and logs one warning while the same refusal repeats', () => {
    warning.show(refusal('points to A'));
    warning.show(refusal('points to A'));

    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    expect(showWarningMessage).toHaveBeenCalledWith('FileFerry: points to A', 'Open SSH Credentials');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('[warn] points to A');
  });

  it('warns separately for another credential', () => {
    warning.show(refusal('points to A'));
    warning.show(refusal('points to A', 'credential-2'));

    expect(showWarningMessage).toHaveBeenCalledTimes(2);
  });

  it('opens the credential from the button, and can warn again afterwards', async () => {
    warning.show(refusal('points to A'));
    answers[0]('Open SSH Credentials');
    await settle();

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('fileferry.openCredentials', 'credential-1');
    warning.show(refusal('points to A'));
    expect(showWarningMessage).toHaveBeenCalledTimes(2);
  });

  it('warns again when the credential changes again while the first warning is still open', () => {
    warning.show(refusal('points to A'));
    warning.show(refusal('points to B'));

    expect(showWarningMessage).toHaveBeenLastCalledWith('FileFerry: points to B', 'Open SSH Credentials');
    expect(showWarningMessage).toHaveBeenCalledTimes(2);
  });

  it('warns again after the credential was saved while the first warning is still open', () => {
    warning.show(refusal('points to A'));
    warning.credentialChanged('credential-1');
    warning.show(refusal('points to A'));

    expect(showWarningMessage).toHaveBeenCalledTimes(2);
  });

  it('keeps one warning when an outdated one is dismissed late', async () => {
    warning.show(refusal('points to A'));
    warning.show(refusal('points to B'));
    answers[0](undefined);
    await settle();

    warning.show(refusal('points to B'));

    expect(showWarningMessage).toHaveBeenCalledTimes(2);
  });
});
