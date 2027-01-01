// R2-4: runs against the real file system. Every instance creates its own
// folder under the system temporary folder and the test disposes it.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PrivateTempDirectory } from '../../../services/PrivateTempDirectory';

const itOnPosix = process.platform === 'win32' ? it.skip : it;

describe('PrivateTempDirectory', () => {
  let directory: PrivateTempDirectory;
  let createdRoots: string[];

  async function rootOf(instance: PrivateTempDirectory): Promise<string> {
    const root = path.dirname(await instance.areaPath('browse'));
    createdRoots.push(root);
    return root;
  }

  beforeEach(() => {
    directory = new PrivateTempDirectory();
    createdRoots = [];
  });

  afterEach(async () => {
    await directory.dispose();
    for (const root of createdRoots) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates its folder under the system temporary folder with an unpredictable name', async () => {
    const root = await rootOf(directory);
    const otherDirectory = new PrivateTempDirectory();
    const otherRoot = await rootOf(otherDirectory);

    expect(path.dirname(root)).toBe(os.tmpdir());
    expect(path.basename(root)).toMatch(/^fileferry-.{6}$/);
    expect(otherRoot).not.toBe(root);
    await otherDirectory.dispose();
  });

  it('creates the folder only once per instance', async () => {
    const firstPath = await directory.write('browse', 'a.txt', 'a');
    const secondPath = await directory.write('diff', 'b.txt', 'b');
    createdRoots.push(path.dirname(path.dirname(firstPath)));

    expect(path.dirname(path.dirname(firstPath))).toBe(path.dirname(path.dirname(secondPath)));
  });

  itOnPosix('gives the folder, its areas and its files to the owner only, whatever the umask', async () => {
    const previousUmask = process.umask(0o000);
    try {
      const root = await rootOf(directory);
      const filePath = await directory.write('browse', 'secret.php', 'secret');

      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.dirname(filePath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('writes the content and returns the same path for the same name', async () => {
    const firstPath = await directory.write('browse', 'index.remote.abc.php', 'one');
    const secondPath = await directory.write('browse', 'index.remote.abc.php', 'two');
    createdRoots.push(path.dirname(path.dirname(firstPath)));

    expect(secondPath).toBe(firstPath);
    expect(fs.readFileSync(firstPath, 'utf-8')).toBe('two');
  });

  it.each(['../escape.txt', 'sub/inner.txt', '..'])('refuses the file name %s', async (fileName) => {
    await rootOf(directory);

    await expect(directory.write('browse', fileName, 'x')).rejects.toThrow(/Invalid temporary file name/);
  });

  it('knows which paths are its own', async () => {
    const filePath = await directory.write('browse', 'a.txt', 'a');
    const root = path.dirname(path.dirname(filePath));
    createdRoots.push(root);

    expect(directory.contains(filePath)).toBe(true);
    expect(directory.contains(root)).toBe(false);
    expect(directory.contains(path.join(os.tmpdir(), 'fileferry-browse', 'a.txt'))).toBe(false);
    expect(directory.contains(path.join(root, '..', 'elsewhere.txt'))).toBe(false);
  });

  it('knows no path before the folder exists', () => {
    expect(directory.contains(path.join(os.tmpdir(), 'anything.txt'))).toBe(false);
  });

  it('removes one of its files and ignores a path that is not its own', async () => {
    const filePath = await directory.write('browse', 'a.txt', 'a');
    const root = path.dirname(path.dirname(filePath));
    createdRoots.push(root);
    const outsidePath = path.join(root, '..', `fileferry-outside-${process.pid}.txt`);
    fs.writeFileSync(outsidePath, 'not ours');

    try {
      await directory.remove(filePath);
      await directory.remove(outsidePath);

      expect(fs.existsSync(filePath)).toBe(false);
      expect(fs.existsSync(outsidePath)).toBe(true);
    } finally {
      fs.rmSync(outsidePath, { force: true });
    }
  });

  it('does not fail when the file to remove is already gone', async () => {
    const filePath = await directory.write('browse', 'a.txt', 'a');
    createdRoots.push(path.dirname(path.dirname(filePath)));
    fs.unlinkSync(filePath);

    await expect(directory.remove(filePath)).resolves.toBeUndefined();
  });

  it('does not remove a kept file, and removes it again once released', async () => {
    const filePath = await directory.write('browse', 'edits.php', 'unsaved work');
    createdRoots.push(path.dirname(path.dirname(filePath)));

    directory.keep(filePath);
    await directory.remove(filePath);
    expect(fs.existsSync(filePath)).toBe(true);

    directory.release(filePath);
    await directory.remove(filePath);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  // Register B-06: two saves of one file can overlap.
  it('releases for one save only while no later save has marked the file', async () => {
    const filePath = await directory.write('browse', 'edits.php', 'unsaved work');
    createdRoots.push(path.dirname(path.dirname(filePath)));

    const firstSave = directory.keep(filePath);
    const secondSave = directory.keep(filePath);

    directory.release(filePath, firstSave);
    await directory.remove(filePath);
    expect(fs.existsSync(filePath)).toBe(true);

    directory.release(filePath, secondSave);
    await directory.remove(filePath);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('dispose removes the whole folder when nothing is kept', async () => {
    const filePath = await directory.write('browse', 'a.txt', 'a');
    await directory.write('diff', 'b.txt', 'b');
    const root = path.dirname(path.dirname(filePath));

    await directory.dispose();

    expect(fs.existsSync(root)).toBe(false);
  });

  it('dispose leaves a kept file in place and removes everything else', async () => {
    const keptPath = await directory.write('browse', 'edits.php', 'unsaved work');
    const otherPath = await directory.write('browse', 'other.php', 'copy');
    const diffPath = await directory.write('diff', 'b.txt', 'b');
    createdRoots.push(path.dirname(path.dirname(keptPath)));
    directory.keep(keptPath);

    await directory.dispose();

    expect(fs.readFileSync(keptPath, 'utf-8')).toBe('unsaved work');
    expect(fs.existsSync(otherPath)).toBe(false);
    expect(fs.existsSync(diffPath)).toBe(false);
  });

  it('dispose before any use does nothing, and the instance works again afterwards', async () => {
    await expect(directory.dispose()).resolves.toBeUndefined();

    const firstPath = await directory.write('browse', 'a.txt', 'a');
    const firstRoot = path.dirname(path.dirname(firstPath));
    await directory.dispose();
    const secondPath = await directory.write('browse', 'a.txt', 'a');
    createdRoots.push(firstRoot, path.dirname(path.dirname(secondPath)));

    expect(path.dirname(path.dirname(secondPath))).not.toBe(firstRoot);
  });
});
