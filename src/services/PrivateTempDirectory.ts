import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// What a temporary file is for. Each area is its own subfolder.
//  - browse: remote files opened, created or duplicated from the Remote Files panel
//  - diff:   remote copies fetched for a comparison
//  - probe:  the clock-offset probe file
//  - upload: checked copies for an approved upload that overwrites directly
export type PrivateTempArea = 'browse' | 'diff' | 'probe' | 'upload';

// Editors report a path in their own normalised form (on Windows the drive
// letter's case differs from what Node returns), so kept paths are compared
// case-insensitively there.
function comparablePath(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

/**
 * The one place FileFerry writes temporary copies of remote files (R2-4).
 *
 * Until 0.16.1 these went to fixed folders under the system temporary folder
 * (`fileferry-browse`, `fileferry-diff`, `fileferry`) with default
 * permissions and names computable from the remote path. On a shared host
 * another local user could read them, or create the folder first and plant a
 * link at the expected name to redirect the write.
 *
 * Now each window (extension host) gets its own folder from `mkdtemp`: a
 * random name, created owner-only (0700), so nobody else can list it, read it
 * or plant anything in it. File names inside stay deterministic, because
 * callers rely on "same remote file, same temporary path", and that is safe
 * once the folder itself is private. Files are created 0600 as well.
 *
 * Lifecycle: a caller removes its file when it is done (`remove`), and
 * `dispose()` on deactivation removes the whole folder. The exception is a
 * file marked with `keep()`: a remote-edit copy whose last save did NOT reach
 * the server holds the only copy of the user's edits, so it survives both.
 *
 * On Windows the mode bits are ignored; the per-user %TEMP% already gives the
 * same isolation there.
 */
export class PrivateTempDirectory {
  private rootPromise: Promise<string> | null = null;
  private rootPath: string | null = null;
  // Kept path to the number of the keep() call that marked it last.
  private readonly keptPaths = new Map<string, number>();
  private keepCount = 0;

  private root(): Promise<string> {
    if (this.rootPromise === null) {
      const creation = fs.mkdtemp(path.join(os.tmpdir(), 'fileferry-')).then(createdPath => {
        this.rootPath = createdPath;
        return createdPath;
      });
      // A failed creation must not be cached: the next call tries again.
      creation.catch(() => {
        if (this.rootPromise === creation) {
          this.rootPromise = null;
        }
      });
      this.rootPromise = creation;
    }
    return this.rootPromise;
  }

  /** The folder for one area, created on first use. */
  async areaPath(area: PrivateTempArea): Promise<string> {
    const areaDirectory = path.join(await this.root(), area);
    await fs.mkdir(areaDirectory, { recursive: true, mode: 0o700 });
    return areaDirectory;
  }

  /** Where a file of this name lives in an area. Creates the folders, not the file. */
  async filePath(area: PrivateTempArea, fileName: string): Promise<string> {
    const areaDirectory = await this.areaPath(area);
    const resolvedPath = path.join(areaDirectory, fileName);
    // File names are built from remote names. One that carries a separator
    // must never place a file outside its area.
    if (path.dirname(resolvedPath) !== areaDirectory) {
      throw new Error(`Invalid temporary file name: ${fileName}`);
    }
    return resolvedPath;
  }

  /** Writes a file into an area and returns its path. */
  async write(area: PrivateTempArea, fileName: string, content: string | Buffer): Promise<string> {
    const resolvedPath = await this.filePath(area, fileName);
    await fs.writeFile(resolvedPath, content, { mode: 0o600 });
    return resolvedPath;
  }

  /** True for a path inside this window's private folder. */
  contains(candidatePath: string): boolean {
    if (this.rootPath === null) {
      return false;
    }
    const relative = path.relative(this.rootPath, candidatePath);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  /**
   * The file holds something that exists nowhere else: do not remove it.
   * Returns a mark for `release()`.
   */
  keep(filePath: string): number {
    this.keepCount += 1;
    this.keptPaths.set(comparablePath(filePath), this.keepCount);
    return this.keepCount;
  }

  /**
   * Undo `keep()`: the file is an ordinary temporary copy again. With a mark,
   * only if no later `keep()` marked the file since: an upload that finishes
   * late says nothing about the edits of a newer save (register B-06).
   */
  release(filePath: string, mark?: number): void {
    const keptPath = comparablePath(filePath);
    if (mark === undefined || this.keptPaths.get(keptPath) === mark) {
      this.keptPaths.delete(keptPath);
    }
  }

  private isKept(filePath: string): boolean {
    return this.keptPaths.has(comparablePath(filePath));
  }

  /** Best-effort removal of one file. Ignores kept files and paths that are not ours. */
  async remove(filePath: string): Promise<void> {
    if (!this.contains(filePath) || this.isKept(filePath)) {
      return;
    }
    try {
      await fs.unlink(filePath);
    } catch {
      // Already gone, or still locked by an editor on Windows: dispose() retries.
    }
  }

  /** Removes the folder. Kept files, and the folders that hold them, stay. */
  async dispose(): Promise<void> {
    const rootPath = this.rootPath;
    this.rootPromise = null;
    this.rootPath = null;
    if (rootPath === null) {
      return;
    }
    try {
      if (this.keptPaths.size === 0) {
        await fs.rm(rootPath, { recursive: true, force: true });
        return;
      }
      for (const areaName of await fs.readdir(rootPath)) {
        const areaDirectory = path.join(rootPath, areaName);
        for (const fileName of await fs.readdir(areaDirectory)) {
          const filePath = path.join(areaDirectory, fileName);
          if (!this.isKept(filePath)) {
            await fs.rm(filePath, { recursive: true, force: true });
          }
        }
      }
    } catch {
      // Deactivation must never fail on cleanup.
    } finally {
      this.keptPaths.clear();
    }
  }
}

/** One per extension host, so one per window. */
export const privateTempDirectory = new PrivateTempDirectory();
