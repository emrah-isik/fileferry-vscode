import type { AllowedChanges } from '../deployment/approvedAction';

/** A question about one action that is not a deployment. */
export interface ActionQuestion {
  /** Follows "FileFerry: ", for example `delete 2 items?`. */
  title: string;
  /** What exactly happens. Shown under the destination; names must be made visible. */
  lines: string[];
  goAhead: string;
  /** The first button, the one Enter presses. */
  refuse: string;
  /** Everything the action may change on the server, and nothing else. */
  changes: AllowedChanges;
}

/** An approval that stays for a while, for example until a file is closed. */
export interface Consent {
  /** False when protection was switched, or the server goes somewhere else now. Then ask again. */
  isValid(): Promise<boolean>;
  /** Runs one action as part of what was approved. */
  run<Result>(action: () => Promise<Result>): Promise<Result>;
}

/** Asks about Remote Files actions, downloads and terminals while Agent Protection is on. */
export interface ActionApprovals {
  isOn(): Promise<boolean>;
  /**
   * Asks, and runs `action` as the approved one when the user goes ahead.
   * `serverId` null means the default server. Undefined when it did not run.
   */
  runApproved<Result>(
    serverId: string | null, question: ActionQuestion, action: () => Promise<Result>
  ): Promise<Result | undefined>;
  /** Asks once for something that happens again and again. Undefined when refused. */
  askForConsent(serverId: string | null, question: ActionQuestion): Promise<Consent | undefined>;
}

/** The approvals when protection is on, otherwise undefined: then everything is asked as it always was. */
export async function activeApprovals(approvals: ActionApprovals | undefined): Promise<ActionApprovals | undefined> {
  return approvals && await approvals.isOn() ? approvals : undefined;
}
