import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { TimeOffsetDetector } from '../../../services/TimeOffsetDetector';

jest.mock('fs/promises');

// Built with the same path calls the source makes, so it holds on Windows CI.
const TEMP_ROOT = path.join(os.tmpdir(), 'fileferry-test');

const mockService = {
  uploadFile: jest.fn().mockResolvedValue(undefined),
  stat: jest.fn(),
  deleteFile: jest.fn().mockResolvedValue(undefined),
};

describe('TimeOffsetDetector', () => {
  let detector: TimeOffsetDetector;
  let dateSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    detector = new TimeOffsetDetector();
    (fs.mkdtemp as jest.Mock).mockResolvedValue(TEMP_ROOT);
    (fs.mkdir as jest.Mock).mockResolvedValue(undefined);
    (fs.writeFile as jest.Mock).mockResolvedValue(undefined);
    (fs.unlink as jest.Mock).mockResolvedValue(undefined);
    mockService.deleteFile.mockResolvedValue(undefined);
  });

  afterEach(() => {
    dateSpy?.mockRestore();
  });

  it('returns remoteMtime minus local midpoint', async () => {
    const localBefore = 1000;
    const localAfter = 1200;
    const remoteMtime = new Date(2100); // 2100ms epoch
    let callCount = 0;
    dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => callCount++ === 0 ? localBefore : localAfter);
    mockService.stat.mockResolvedValueOnce({ mtime: remoteMtime });

    const offset = await detector.detect(mockService as any);

    // localEstimate = (1000 + 1200) / 2 = 1100
    // offsetMs = 2100 - 1100 = 1000
    expect(offset).toBe(1000);
  });

  // The schema declares timeOffsetMs as an integer; an odd sum of the two local
  // readings puts the midpoint on half a millisecond (issue 33).
  it.each([
    ['behind', 412],
    ['ahead', 2100],
  ])('returns whole milliseconds when the local midpoint is fractional and the remote clock is %s', async (_direction, remoteMilliseconds) => {
    const localMidpoint = 1100.5;
    dateSpy = jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1201);
    mockService.stat.mockResolvedValueOnce({ mtime: new Date(remoteMilliseconds) });

    const offset = await detector.detect(mockService as any);

    expect(Number.isInteger(offset)).toBe(true);
    expect(Math.abs(offset - (remoteMilliseconds - localMidpoint))).toBeLessThanOrEqual(0.5);
  });

  it('uploads probe to /tmp/.fileferry-time-probe on remote', async () => {
    dateSpy = jest.spyOn(Date, 'now').mockReturnValue(0);
    mockService.stat.mockResolvedValueOnce({ mtime: new Date(0) });

    await detector.detect(mockService as any);

    expect(mockService.uploadFile).toHaveBeenCalledWith(
      expect.any(String),
      '/tmp/.fileferry-time-probe'
    );
  });

  it('stats /tmp/.fileferry-time-probe after upload', async () => {
    dateSpy = jest.spyOn(Date, 'now').mockReturnValue(0);
    mockService.stat.mockResolvedValueOnce({ mtime: new Date(0) });

    await detector.detect(mockService as any);

    expect(mockService.stat).toHaveBeenCalledWith('/tmp/.fileferry-time-probe');
  });

  it('swallows deleteFile errors silently', async () => {
    dateSpy = jest.spyOn(Date, 'now').mockReturnValue(0);
    mockService.stat.mockResolvedValueOnce({ mtime: new Date(0) });
    mockService.deleteFile.mockRejectedValueOnce(new Error('Permission denied'));

    await expect(detector.detect(mockService as any)).resolves.toBeDefined();
  });

  it('writes the local probe file to the private temporary folder, uploads it and removes it', async () => {
    dateSpy = jest.spyOn(Date, 'now').mockReturnValue(0);
    mockService.stat.mockResolvedValueOnce({ mtime: new Date(0) });

    await detector.detect(mockService as any);

    const probePath = (fs.writeFile as jest.Mock).mock.calls[0][0] as string;
    expect(probePath.startsWith(TEMP_ROOT)).toBe(true);
    expect(fs.writeFile).toHaveBeenCalledWith(probePath, expect.any(String), { mode: 0o600 });
    expect(mockService.uploadFile).toHaveBeenCalledWith(probePath, expect.any(String));
    expect(fs.unlink).toHaveBeenCalledWith(probePath);
  });
});
