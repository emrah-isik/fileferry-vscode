import { InteractionRequiredError } from '../ssh/connectErrors';
import { ApprovalDialog } from './deploymentApproval';
import { shortened } from './approvalText';
import { ConnectionGate, connectionLabel } from './mutationGuard';
import { ProtectionSetting } from './protectionSetting';

/** A background connection would be the first over unencrypted FTP. Nobody is asked there. */
export class PlainFtpNotApprovedError extends InteractionRequiredError {
  constructor(label: string) {
    super(`FTP without encryption is not approved yet for ${label}. Connect once by hand to decide.`);
    this.name = 'PlainFtpNotApprovedError';
  }
}

const CONNECT = 'Connect';

/**
 * Asks before a login goes over unencrypted FTP for the first time (register
 * R2-7): an edit in `fileferry.json` can switch a server from FTPS to FTP, and
 * the stored password would then travel in the clear. Only while Agent
 * Protection is on, once per login and server.
 */
export function plainFtpGate(
  setting: Pick<ProtectionSetting, 'status' | 'record' | 'update'>, dialog: ApprovalDialog
): ConnectionGate {
  const asking = new Map<string, Promise<boolean>>();

  const ask = async (label: string): Promise<boolean> => {
    const answer = await dialog.ask({
      message: 'FileFerry: connect without encryption?',
      detail: [
        shortened(label.replace(/^ftp /, '')),
        '',
        'This server is set to plain FTP. Your password and your files',
        'can be read by anyone on the way to the server.',
        'If it used FTPS or SFTP before, somebody changed its settings.',
      ].join('\n'),
    }, ['Do Not Connect', CONNECT]);
    if (answer !== CONNECT) {
      return false;
    }
    await setting.update(record => {
      record.plainFtpCredentials = [...new Set([...(record.plainFtpCredentials ?? []), label])];
    });
    return true;
  };

  return async (target, interactive) => {
    if (target.type !== 'ftp') {
      return;
    }
    const status = await setting.status();
    if (!status.on) {
      return;
    }
    const label = connectionLabel(target);
    const approved = status.damaged ? [] : (await setting.record().catch(() => null))?.plainFtpCredentials ?? [];
    if (approved.includes(label)) {
      return;
    }
    if (!interactive) {
      throw new PlainFtpNotApprovedError(label);
    }
    // Several connections of one action share one question.
    const question = asking.get(label) ?? ask(label).finally(() => asking.delete(label));
    asking.set(label, question);
    if (!(await question)) {
      throw new Error('Not connected: FTP without encryption was not approved.');
    }
  };
}
