// Finding R2-3 (feature 45 findings register, section B): download can write
// outside the workspace. The reverse path mapping joins the remote remainder
// onto the workspace folder without rejecting `..`.
import * as path from 'path';
import * as fs from 'fs/promises';
import { PathResolver } from '../../../path/PathResolver';
import { downloadToWorkspace } from '../../../commands/downloadToWorkspace';
import { RemoteEntry } from '../../../remoteBrowser/RemoteFileItem';

const vscode = require('vscode');

jest.mock('fs/promises');
const mockFs = fs as jest.Mocked<typeof fs>;

const WORKSPACE_ROOT = '/home/u/project';

function isInsideWorkspace(localPath: string): boolean {
  const relative = path.relative(WORKSPACE_ROOT, localPath);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

describe('R2-3: downloads stay inside the workspace', () => {
  describe('PathResolver.resolveLocalPath', () => {
    const resolver = new PathResolver();

    it('does not map a remote path with ".." segments to a local path outside the workspace', () => {
      const result = resolver.resolveLocalPath('/var/www/../../../etc/cron.d/x', WORKSPACE_ROOT, {
        rootPath: '/var/www',
        mappings: [],
        excludedPaths: [],
      });

      expect(result).toBeNull();
    });

    it('does not follow a mapping whose local side points outside the workspace', () => {
      const result = resolver.resolveLocalPath('/var/www/html/index.php', WORKSPACE_ROOT, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/../elsewhere', remotePath: 'html' }],
        excludedPaths: [],
      });

      expect(result).toBeNull();
    });

    // Guard: passes today and must still pass after the fix.
    it('still maps an ordinary remote path into the workspace', () => {
      const result = resolver.resolveLocalPath('/var/www/html/src/app.php', WORKSPACE_ROOT, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/', remotePath: 'html' }],
        excludedPaths: [],
      });

      expect(result).toBe(path.join(WORKSPACE_ROOT, 'src', 'app.php'));
    });
  });

  describe('downloadToWorkspace', () => {
    const server = {
      id: 'srv1', type: 'sftp', credentialId: 'cred-1', credentialName: 'deploy@prod',
      rootPath: '/var/www', mappings: [{ localPath: '/', remotePath: 'html' }], excludedPaths: [],
    };
    const mockConnection = { downloadFile: jest.fn() };
    const mockConfigManager = { getConfig: jest.fn(), getServerById: jest.fn() };

    const escapingEntry: RemoteEntry = {
      name: 'x',
      type: '-',
      size: 10,
      modifyTime: 1710000000000,
      remotePath: '/var/www/html/../../../../etc/cron.d/x',
    };

    beforeEach(() => {
      jest.clearAllMocks();
      vscode.workspace.workspaceFolders = [{ uri: { fsPath: WORKSPACE_ROOT } }];
      vscode.window.withProgress.mockImplementation(
        (_options: unknown, task: (progress: { report: jest.Mock }) => Promise<unknown>) => task({ report: jest.fn() })
      );
      vscode.window.showSaveDialog = jest.fn().mockResolvedValue(undefined);
      mockConnection.downloadFile.mockResolvedValue(Buffer.from('* * * * * root id'));
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.writeFile.mockResolvedValue(undefined);
      mockConfigManager.getConfig.mockResolvedValue({ defaultServerId: 'srv1', servers: { Production: server } });
      mockConfigManager.getServerById.mockResolvedValue({ name: 'Production', server });
    });

    it('writes nothing outside the workspace without the save dialog', async () => {
      await downloadToWorkspace([escapingEntry], mockConnection as any, mockConfigManager as any);

      const writtenOutside = mockFs.writeFile.mock.calls
        .map(call => String(call[0]))
        .filter(localPath => !isInsideWorkspace(localPath));
      expect(writtenOutside).toEqual([]);
      expect(vscode.window.showSaveDialog).toHaveBeenCalledTimes(1);
    });
  });
});
