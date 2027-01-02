import { approvalText, DialogText } from './approvalText';
import { digestOf } from './canonical';
import { DeploymentPlan, settingChanges } from './deploymentPlan';

/** How long a plan may wait for the click. */
export const APPROVAL_LIFETIME_MILLISECONDS = 10 * 60_000;

export const REVIEW_BUTTON = 'Review files';
export const DEPLOY_BUTTON = 'Deploy';

/**
 * A question that an editor command cannot answer. Every approval goes through
 * it and through nothing else. The first button is the one Enter presses, so
 * it is never the one that goes ahead.
 */
export interface ApprovalDialog {
  ask(text: DialogText, buttons: string[]): Promise<string | undefined>;
}

/** Shows everything the dialog has no room for. It cannot approve. */
export interface ReviewView {
  /** Resolves when the user goes on or closes it. `changes`: what is different from the plan shown before. */
  show(plan: DeploymentPlan, changes: string[], changedSettings: Record<string, string[]>): Promise<'continue' | 'closed'>;
  /** Brings it to the front when it is open. */
  reveal(): void;
  close(): void;
}

export type ApprovalAnswer = { approved: true; plan: DeploymentPlan } | { approved: false };

/** What differs between two plans for the same deployment, in words. */
export function planChanges(before: DeploymentPlan, after: DeploymentPlan): string[] {
  const changes: string[] = [];
  for (const server of after.servers) {
    const earlier = before.servers.find(candidate => candidate.serverId === server.serverId);
    if (!earlier) {
      changes.push(`${server.serverName} was added`);
      continue;
    }
    changes.push(...settingChanges(earlier.settings, server.settings).map(name => `the setting "${name}" changed`));
    if (digestOf(earlier.destination) !== digestOf(server.destination)) {
      changes.push('the connection details changed');
    }
    const earlierUploads = new Map(earlier.uploads.map(upload => [upload.remotePath, upload]));
    for (const upload of server.uploads) {
      const old = earlierUploads.get(upload.remotePath);
      earlierUploads.delete(upload.remotePath);
      if (!old) {
        changes.push(`${upload.remotePath} was added`);
      } else if (old.sha256 !== upload.sha256) {
        changes.push(`${upload.remotePath} has other contents`);
      } else if (digestOf(old.remote) !== digestOf(upload.remote)) {
        changes.push(`${upload.remotePath} changed on the server`);
      }
    }
    changes.push(...[...earlierUploads.keys()].map(remotePath => `${remotePath} is no longer uploaded`));
    const deletionsBefore = new Map(earlier.deletions.map(deletion => [deletion.remotePath, digestOf(deletion.remote)]));
    for (const deletion of server.deletions) {
      const old = deletionsBefore.get(deletion.remotePath);
      deletionsBefore.delete(deletion.remotePath);
      if (old === undefined) {
        changes.push(`${deletion.remotePath} is now deleted as well`);
      } else if (old !== digestOf(deletion.remote)) {
        changes.push(`${deletion.remotePath} changed on the server`);
      }
    }
    changes.push(...[...deletionsBefore.keys()].map(remotePath => `${remotePath} is no longer deleted`));
  }
  return changes;
}

export interface ApprovalRequest {
  plan: DeploymentPlan;
  /** Makes the plan again from what is there now; null when nothing is left to do or the user stopped. */
  planAgain(): Promise<DeploymentPlan | null>;
  changedSettings: Record<string, string[]>;
  dialog: ApprovalDialog;
  review?: ReviewView;
  now?: () => number;
}

/**
 * Asks until the user deploys or cancels. Reviewing leads back to the dialog,
 * after everything was looked at again; what changed meanwhile is shown in the
 * review first. A plan older than ten minutes is never approved.
 */
export async function askForApproval(request: ApprovalRequest): Promise<ApprovalAnswer> {
  const { dialog, review, now = Date.now } = request;
  let { plan } = request;
  let note = '';
  for (;;) {
    const text = approvalText(plan, request.changedSettings);
    const answer = await dialog.ask(
      { message: text.message, detail: note + text.detail },
      review ? [REVIEW_BUTTON, DEPLOY_BUTTON] : [DEPLOY_BUTTON]
    );
    note = '';
    if (answer === DEPLOY_BUTTON) {
      if (now() - plan.createdAt <= APPROVAL_LIFETIME_MILLISECONDS) {
        return { approved: true, plan };
      }
      const renewed = await request.planAgain();
      if (renewed === null) {
        return { approved: false };
      }
      const changes = planChanges(plan, renewed);
      plan = renewed;
      note = `The question was open for more than 10 minutes, so everything was checked again. ${
        changes.length === 0 ? 'Nothing changed.' : 'IT CHANGED, see below.'}\n\n`;
      continue;
    }
    if (answer !== REVIEW_BUTTON || !review) {
      return { approved: false };
    }

    let changes: string[] = [];
    do {
      if (await review.show(plan, changes, request.changedSettings) === 'closed') {
        return { approved: false };
      }
      const renewed = await request.planAgain();
      if (renewed === null) {
        return { approved: false };
      }
      changes = planChanges(plan, renewed);
      plan = renewed;
    } while (changes.length > 0);
  }
}
