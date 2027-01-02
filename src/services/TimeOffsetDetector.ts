import { TransferService } from '../transferService';
import { privateTempDirectory } from './PrivateTempDirectory';

const REMOTE_PROBE_PATH = '/tmp/.fileferry-time-probe';

export class TimeOffsetDetector {
  async detect(service: TransferService): Promise<number> {
    const localTempPath = await privateTempDirectory.write('probe', 'time-probe', 'fileferry-time-probe');

    const localBefore = Date.now();
    await service.uploadFile(localTempPath, REMOTE_PROBE_PATH);
    const remoteStat = await service.stat(REMOTE_PROBE_PATH);
    const localAfter = Date.now();

    try {
      await service.deleteFile(REMOTE_PROBE_PATH);
    } catch {
      // Swallow silently — creds may lack delete permission; tiny file in /tmp is harmless
    }

    await privateTempDirectory.remove(localTempPath);

    const localEstimate = (localBefore + localAfter) / 2;
    const offsetMs = (remoteStat?.mtime.getTime() ?? localEstimate) - localEstimate;
    // The midpoint can end in .5, and the schema declares timeOffsetMs as an integer.
    return Math.round(offsetMs);
  }
}
