import type { SshCredentialWithSecret } from '../models/SshCredential';
import type { CredentialManager } from '../storage/CredentialManager';

/**
 * Looks up a jump host's credential for the chain dialer. Null means the
 * credential was deleted, which the dialer reports as such. Any other failure
 * (a refused secret, an unavailable keychain) is passed on, so the user reads
 * the real reason.
 */
export function createHopCredentialResolver(
  credentialManager: Pick<CredentialManager, 'getAll' | 'getWithSecret'>
): (id: string) => Promise<SshCredentialWithSecret | null> {
  return async (id) => {
    const credentials = await credentialManager.getAll();
    return credentials.some(credential => credential.id === id) ? credentialManager.getWithSecret(id) : null;
  };
}
