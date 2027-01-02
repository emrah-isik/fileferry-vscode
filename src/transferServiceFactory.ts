import { TransferService } from './transferService';
import { SftpService } from './sftpService';
import { FtpService } from './ftpService';
import { ServerType } from './types';
import { guardMutations, mutationGuardRegistry } from './deployment/mutationGuard';

/**
 * The only place a connection is made. Everything it can do to a server passes
 * the mutation guard (feature 45, M2), whoever asks for it.
 */
export function createTransferService(type: ServerType): TransferService {
  return guardMutations(newTransferService(type), mutationGuardRegistry.check, mutationGuardRegistry.checkConnection);
}

function newTransferService(type: ServerType): TransferService {
  switch (type) {
    case 'ftp':
    case 'ftps':
    case 'ftps-implicit':
      return new FtpService();
    case 'sftp':
    default:
      return new SftpService();
  }
}
