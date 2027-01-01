import * as vscode from 'vscode';
import type { WithheldSecretEvent } from '../storage/CredentialManager';

const OPEN_CREDENTIALS = 'Open SSH Credentials';

/**
 * Tells the user that a stored secret was withheld, with the way to resolve
 * it, whatever the failing operation reports itself.
 *
 * One deploy reads a credential several times, so a repeated refusal shows one
 * warning. VS Code keeps a warning open in the notification list after its
 * toast is gone, so an open one must not silence a refusal for a different
 * destination, or one that follows after the credential was saved.
 */
export class WithheldSecretWarning {
  private readonly openWarnings = new Map<string, WithheldSecretEvent>();

  constructor(private readonly log: (line: string) => void) {}

  show(event: WithheldSecretEvent): void {
    if (this.openWarnings.get(event.id)?.message === event.message) {
      return;
    }
    this.openWarnings.set(event.id, event);
    this.log(`[warn] ${event.message}`);

    const closed = (): void => {
      // A newer warning may have taken this one's place.
      if (this.openWarnings.get(event.id) === event) {
        this.openWarnings.delete(event.id);
      }
    };
    vscode.window.showWarningMessage(`FileFerry: ${event.message}`, OPEN_CREDENTIALS).then(
      choice => {
        closed();
        if (choice === OPEN_CREDENTIALS) {
          void vscode.commands.executeCommand('fileferry.openCredentials', event.id);
        }
      },
      closed
    );
  }

  credentialChanged(credentialId: string): void {
    this.openWarnings.delete(credentialId);
  }
}
