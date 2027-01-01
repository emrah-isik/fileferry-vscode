import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { readJsonFile, writeFileAtomically } from '../../../storage/atomicJsonFile';

describe('atomicJsonFile', () => {
  let directory: string;
  let filePath: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fileferry-atomic-'));
    filePath = path.join(directory, 'nested', 'data.json');
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('creates the folder and the file, and leaves no temporary file', async () => {
    await writeFileAtomically(filePath, '{"a":1}');

    expect(await fs.readFile(filePath, 'utf-8')).toBe('{"a":1}');
    expect(await fs.readdir(path.dirname(filePath))).toEqual(['data.json']);
  });

  it('never shows a reader a partial file', async () => {
    const contents = JSON.stringify({ filler: 'x'.repeat(2_000_000) });
    await writeFileAtomically(filePath, contents);
    let writing = true;
    const writes = (async () => {
      for (let count = 0; count < 15; count++) {
        await writeFileAtomically(filePath, contents).catch((error: unknown) => {
          // Windows refuses to replace an open file, and this reader hardly
          // ever closes it: a write may give up, but must not leave half a file.
          if (process.platform !== 'win32') {
            throw error;
          }
        });
      }
    })().finally(() => { writing = false; });
    while (writing) {
      expect((await readJsonFile(filePath)).state).toBe('read');
    }
    await writes;
  });

  it('waits for a reader that has the file open for a moment', async () => {
    await writeFileAtomically(filePath, '"old"');
    const reader = await fs.open(filePath, 'r');
    setTimeout(() => void reader.close(), 50);

    await writeFileAtomically(filePath, '"new"');

    expect(await fs.readFile(filePath, 'utf-8')).toBe('"new"');
  });

  (process.platform === 'win32' ? it.skip : it)('keeps the permissions of the file it replaces', async () => {
    await writeFileAtomically(filePath, '1');
    await fs.chmod(filePath, 0o600);

    await writeFileAtomically(filePath, '2');

    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
  });

  it('removes its temporary file when the replacement fails', async () => {
    await fs.mkdir(filePath, { recursive: true });
    await fs.writeFile(path.join(filePath, 'occupied'), '');

    await expect(writeFileAtomically(filePath, '1')).rejects.toThrow();

    expect(await fs.readdir(path.dirname(filePath))).toEqual(['data.json']);
  });

  it('tells a missing, a malformed and an unreadable file apart', async () => {
    expect((await readJsonFile(filePath)).state).toBe('missing');
    await writeFileAtomically(filePath, '{ not json');
    expect((await readJsonFile(filePath)).state).toBe('malformed');
    expect((await readJsonFile(directory)).state).toBe('unreadable');
  });
});
