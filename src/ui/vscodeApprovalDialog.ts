import * as vscode from 'vscode';
import type { ApprovalDialog } from '../deployment/deploymentApproval';

/**
 * The approval dialog in VS Code: a modal message. It is the only surface no
 * editor command was found to answer; a Quick Pick, an input box and a button
 * in a notification all can be (register F4 and slice B-0). Another program
 * running as the user can still press its buttons (M2-8).
 */
export const vscodeApprovalDialog: ApprovalDialog = {
  ask: async (text, buttons) =>
    vscode.window.showWarningMessage(text.message, { modal: true, detail: text.detail }, ...buttons),
};
