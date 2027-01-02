import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ContentChangedError } from '../../verifiedSource';
import type { FileEntry, RemoteTarget, TransferService } from '../../transferService';

interface RemoteNode {
  type: 'd' | '-' | 'l';
  contents: string;
  modifyTime: number;
}

/** A server that lives in a map. Every connection to it sees and changes the same files. */
export class InMemoryServer {
  readonly nodes = new Map<string, RemoteNode>([['/', { type: 'd', contents: '', modifyTime: 0 }]]);
  /** What changed the server, in order, for example `upload /www/a.php`. */
  readonly changes: string[] = [];
  /** How many connections were opened. */
  connects = 0;
  /** Runs just before an upload reads its local file. */
  beforeReading: (localPath: string) => void = () => undefined;

  add(remotePath: string, contents = 'remote', modifyTime = 1000, type: RemoteNode['type'] = '-'): void {
    this.nodes.set(remotePath, { type, contents, modifyTime });
    const parent = path.posix.dirname(remotePath);
    if (!this.nodes.has(parent)) {
      this.add(parent, '', modifyTime, 'd');
    }
  }

  connection(): TransferService & { execCommand(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> } {
    const { nodes, changes } = this;
    const change = (description: string): void => { changes.push(description); };
    const list = (directory: string): FileEntry[] => {
      if (nodes.get(directory)?.type !== 'd') {
        throw new Error(`No such directory: ${directory}`);
      }
      return [...nodes]
        .filter(([remotePath]) => remotePath !== '/' && path.posix.dirname(remotePath) === directory)
        .map(([remotePath, node]) => ({
          name: path.posix.basename(remotePath), type: node.type, size: node.contents.length, modifyTime: node.modifyTime, mode: '644',
        }));
    };
    let connected = false;
    return {
      get connected() { return connected; },
      connect: async () => { connected = true; this.connects += 1; },
      disconnect: async () => { connected = false; },
      uploadFile: async (localPath, remotePath, options) => {
        this.beforeReading(localPath);
        const contents = fs.readFileSync(localPath, 'utf-8');
        if (options?.expectedSha256 !== undefined
          && crypto.createHash('sha256').update(contents).digest('hex') !== options.expectedSha256) {
          throw new ContentChangedError(localPath);
        }
        this.add(remotePath, contents, Date.now());
        change(`upload ${remotePath}`);
      },
      get: async remotePath => Buffer.from(nodes.get(remotePath)!.contents),
      listDirectory: async directory => list(directory),
      listDirectoryDetailed: async directory => list(directory),
      resolveRemotePath: async remotePath => remotePath,
      statType: async remotePath => {
        const type = nodes.get(remotePath)?.type;
        return type === undefined ? null : type === 'd' ? 'd' : '-';
      },
      stat: async remotePath => {
        const node = nodes.get(remotePath);
        return node ? { mtime: new Date(node.modifyTime) } : null;
      },
      inspectTargets: async remotePaths => new Map(remotePaths.map((remotePath): [string, RemoteTarget] => {
        const node = nodes.get(remotePath);
        return [remotePath, node === undefined ? { kind: 'missing' } : node.type === 'd' ? { kind: 'folder' } : {
          kind: 'file', size: node.contents.length, modifyTimeMs: node.modifyTime, isLink: node.type === 'l',
        }];
      })),
      mkdir: async remotePath => {
        this.add(remotePath, '', Date.now(), 'd');
        change(`mkdir ${remotePath}`);
      },
      exists: async remotePath => nodes.has(remotePath),
      deleteFile: async remotePath => {
        nodes.delete(remotePath);
        change(`delete ${remotePath}`);
      },
      deleteDirectory: async remotePath => {
        [...nodes.keys()].filter(key => key === remotePath || key.startsWith(`${remotePath}/`)).forEach(key => nodes.delete(key));
        change(`delete ${remotePath}`);
      },
      rename: async (oldPath, newPath) => {
        nodes.set(newPath, nodes.get(oldPath)!);
        nodes.delete(oldPath);
        change(`rename ${oldPath} ${newPath}`);
      },
      chmod: async (remotePath, mode) => { change(`chmod ${mode.toString(8)} ${remotePath}`); },
      execCommand: async command => {
        change(`exec ${command}`);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    };
  }
}
