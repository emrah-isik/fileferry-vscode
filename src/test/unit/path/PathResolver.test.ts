import * as path from 'path';
import { PathResolver } from '../../../path/PathResolver';

const resolver = new PathResolver();
const workspaceRoot = '/workspace';

describe('PathResolver', () => {
  it('maps a local path to remote path using a single mapping', () => {
    const result = resolver.resolve('/workspace/src/app.php', workspaceRoot, {
      rootPath: '/var/www',
      mappings: [{ localPath: '/', remotePath: '' }],
      excludedPaths: [],
    });
    expect(result).toEqual({
      localPath: '/workspace/src/app.php',
      remotePath: '/var/www/src/app.php',
    });
  });

  it('uses the most-specific (longest) matching mapping when multiple match', () => {
    const result = resolver.resolve('/workspace/public/index.php', workspaceRoot, {
      rootPath: '/var/www',
      mappings: [
        { localPath: '/', remotePath: '' },
        { localPath: '/public', remotePath: 'public_html' },
      ],
      excludedPaths: [],
    });
    expect(result.remotePath).toBe('/var/www/public_html/index.php');
  });

  it('prepends server rootPath to the resolved remote path', () => {
    const result = resolver.resolve('/workspace/index.php', workspaceRoot, {
      rootPath: '/srv/app',
      mappings: [{ localPath: '/', remotePath: 'html' }],
      excludedPaths: [],
    });
    expect(result.remotePath).toBe('/srv/app/html/index.php');
  });

  it('uses rootPath as catch-all when mappings array is empty', () => {
    const result = resolver.resolve('/workspace/src/app.php', workspaceRoot, {
      rootPath: '/var/www',
      mappings: [],
      excludedPaths: [],
    });
    expect(result.remotePath).toBe('/var/www/src/app.php');
  });

  it('throws when no mapping covers the given local path', () => {
    expect(() =>
      resolver.resolve('/workspace/src/app.php', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/other', remotePath: 'other' }],
        excludedPaths: [],
      })
    ).toThrow(/No mapping found/);
  });

  it('handles mappings with trailing slashes consistently', () => {
    const result = resolver.resolve('/workspace/src/app.php', workspaceRoot, {
      rootPath: '/var/www/',
      mappings: [{ localPath: '/', remotePath: 'html/' }],
      excludedPaths: [],
    });
    expect(result.remotePath).toBe('/var/www/html/src/app.php');
  });

  it('resolves multiple files in one call via resolveAll', () => {
    const results = resolver.resolveAll(
      ['/workspace/a.php', '/workspace/b.php'],
      workspaceRoot,
      { rootPath: '/var/www', mappings: [{ localPath: '/', remotePath: '' }], excludedPaths: [] }
    );
    expect(results).toHaveLength(2);
    expect(results[0].remotePath).toBe('/var/www/a.php');
    expect(results[1].remotePath).toBe('/var/www/b.php');
  });

  it('respects excludedPaths — skips excluded files', () => {
    expect(() =>
      resolver.resolve('/workspace/node_modules/lodash/index.js', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: ['node_modules'],
      })
    ).toThrow(/excluded/i);
  });

  describe('glob-based excludedPaths', () => {
    const serverConfig = (excludedPaths: string[]) => ({
      rootPath: '/var/www',
      mappings: [{ localPath: '/', remotePath: '' }] as Array<{ localPath: string; remotePath: string }>,
      excludedPaths,
    });

    it('excludes files matching a wildcard extension pattern like *.log', () => {
      expect(() =>
        resolver.resolve('/workspace/debug.log', workspaceRoot, serverConfig(['*.log']))
      ).toThrow(/excluded/i);
    });

    it('excludes nested files matching a wildcard extension pattern', () => {
      expect(() =>
        resolver.resolve('/workspace/logs/app.log', workspaceRoot, serverConfig(['*.log']))
      ).toThrow(/excluded/i);
    });

    it('does not exclude files that do not match the glob', () => {
      const result = resolver.resolve('/workspace/src/app.php', workspaceRoot, serverConfig(['*.log']));
      expect(result.remotePath).toBe('/var/www/src/app.php');
    });

    it('excludes dotfiles like .env', () => {
      expect(() =>
        resolver.resolve('/workspace/.env', workspaceRoot, serverConfig(['.env']))
      ).toThrow(/excluded/i);
    });

    it('excludes files matching a double-star glob like **/*.tmp', () => {
      expect(() =>
        resolver.resolve('/workspace/src/deep/nested/cache.tmp', workspaceRoot, serverConfig(['**/*.tmp']))
      ).toThrow(/excluded/i);
    });

    it('excludes a directory pattern with trailing slash glob', () => {
      expect(() =>
        resolver.resolve('/workspace/dist/bundle.js', workspaceRoot, serverConfig(['dist']))
      ).toThrow(/excluded/i);
    });

    it('supports multiple exclude patterns', () => {
      const config = serverConfig(['*.log', 'node_modules', '.env']);
      expect(() => resolver.resolve('/workspace/error.log', workspaceRoot, config)).toThrow(/excluded/i);
      expect(() => resolver.resolve('/workspace/node_modules/x/y.js', workspaceRoot, config)).toThrow(/excluded/i);
      expect(() => resolver.resolve('/workspace/.env', workspaceRoot, config)).toThrow(/excluded/i);
      // Non-excluded file should pass through
      const result = resolver.resolve('/workspace/src/index.php', workspaceRoot, config);
      expect(result.remotePath).toBe('/var/www/src/index.php');
    });

    it('excludes files matching a negated segment like vendor/**', () => {
      expect(() =>
        resolver.resolve('/workspace/vendor/autoload.php', workspaceRoot, serverConfig(['vendor/**']))
      ).toThrow(/excluded/i);
    });
  });

  // Register I-04. The expected column is what git does with the same pattern
  // in a .gitignore at the workspace root (checked with git check-ignore).
  describe('excludedPaths match like .gitignore', () => {
    const isExcluded = (pattern: string, file: string): boolean => {
      try {
        resolver.resolve(`/workspace/${file}`, workspaceRoot, {
          rootPath: '/var/www', mappings: [{ localPath: '/', remotePath: '' }], excludedPaths: [pattern],
        });
        return false;
      } catch (error) {
        expect((error as Error).message).toMatch(/excluded/i);
        return true;
      }
    };

    it.each([
      // a bare name matches a file or folder at any depth
      ['vendor', 'vendor/autoload.php', true],
      ['vendor', 'api/vendor/autoload.php', true],
      ['node_modules', 'packages/a/node_modules/x/index.js', true],
      ['.git', 'sub/.git/config', true],
      ['dist/', 'packages/a/dist/bundle.js', true],
      ['vendor', 'src/vendors/a.php', false],
      ['vendor', 'src/myvendor.php', false],
      // **/ includes the root
      ['**/node_modules', 'node_modules/x.js', true],
      ['**/node_modules', 'a/b/node_modules/x.js', true],
      // a wildcard that matches a folder covers what is in it
      ['cache*', 'var/cache-prod/a/b.php', true],
      ['.env*', '.env.d/production', true],
      // a pattern with a slash belongs to the workspace root
      ['build/tmp', 'build/tmp/a.txt', true],
      ['build/tmp', 'sub/build/tmp/a.txt', false],
      ['/build', 'build/a.js', true],
      ['/build', 'src/build/a.js', false],
      ['vendor/**', 'vendor/a/b.php', true],
      ['vendor/**', 'api/vendor/b.php', false],
      ['src/*.map', 'src/a.map', true],
      ['src/*.map', 'src/deep/a.map', false],
      // unlike git: characters that only look like a glob also match literally
      ['pages/[id]', 'pages/[id]/index.tsx', true],
      ['[id]', 'pages/[id]/index.tsx', true],
    ])('%s and %s: %s', (pattern, file, expected) => {
      expect(isExcluded(pattern, file)).toBe(expected);
    });
  });

  describe('ignoreExclusions', () => {
    it('skips exclusion checks when ignoreExclusions is true', () => {
      const result = resolver.resolve('/workspace/debug.log', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: ['*.log'],
        ignoreExclusions: true,
      });
      expect(result.remotePath).toBe('/var/www/debug.log');
    });

    it('still excludes when ignoreExclusions is false', () => {
      expect(() =>
        resolver.resolve('/workspace/debug.log', workspaceRoot, {
          rootPath: '/var/www',
          mappings: [{ localPath: '/', remotePath: '' }],
          excludedPaths: ['*.log'],
          ignoreExclusions: false,
        })
      ).toThrow(/excluded/i);
    });

    it('still excludes when ignoreExclusions is not set', () => {
      expect(() =>
        resolver.resolve('/workspace/debug.log', workspaceRoot, {
          rootPath: '/var/www',
          mappings: [{ localPath: '/', remotePath: '' }],
          excludedPaths: ['*.log'],
        })
      ).toThrow(/excluded/i);
    });
  });

  describe('rootPathOverride', () => {
    it('uses rootPathOverride instead of rootPath when set', () => {
      const result = resolver.resolve('/workspace/index.php', workspaceRoot, {
        rootPath: '/var/www',
        rootPathOverride: '/home/deploy/app',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: [],
      });
      expect(result.remotePath).toBe('/home/deploy/app/index.php');
    });

    it('falls back to rootPath when rootPathOverride is absent', () => {
      const result = resolver.resolve('/workspace/index.php', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: [],
      });
      expect(result.remotePath).toBe('/var/www/index.php');
    });

    it('falls back to rootPath when rootPathOverride is empty string', () => {
      const result = resolver.resolve('/workspace/index.php', workspaceRoot, {
        rootPath: '/var/www',
        rootPathOverride: '   ',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: [],
      });
      expect(result.remotePath).toBe('/var/www/index.php');
    });
  });

  describe('resolveLocalPath (reverse: remote → local)', () => {
    it('maps a remote path back to a local workspace path', () => {
      const result = resolver.resolveLocalPath('/var/www/src/app.php', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: [],
      });
      expect(result).toBe(path.join(workspaceRoot, 'src/app.php'));
    });

    it('uses the most-specific matching mapping', () => {
      const result = resolver.resolveLocalPath('/var/www/public_html/index.php', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [
          { localPath: '/', remotePath: '' },
          { localPath: '/public', remotePath: 'public_html' },
        ],
        excludedPaths: [],
      });
      expect(result).toBe(path.join(workspaceRoot, 'public/index.php'));
    });

    it('handles rootPathOverride', () => {
      const result = resolver.resolveLocalPath('/home/deploy/app/index.php', workspaceRoot, {
        rootPath: '/var/www',
        rootPathOverride: '/home/deploy/app',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: [],
      });
      expect(result).toBe(path.join(workspaceRoot, 'index.php'));
    });

    it('handles mapping with non-empty remotePath', () => {
      const result = resolver.resolveLocalPath('/srv/app/html/src/app.php', workspaceRoot, {
        rootPath: '/srv/app',
        mappings: [{ localPath: '/', remotePath: 'html' }],
        excludedPaths: [],
      });
      expect(result).toBe(path.join(workspaceRoot, 'src/app.php'));
    });

    it('returns null when remote path does not match rootPath', () => {
      const result = resolver.resolveLocalPath('/other/path/file.php', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: [],
      });
      expect(result).toBeNull();
    });

    it('returns null when no mapping matches the remote subpath', () => {
      const result = resolver.resolveLocalPath('/var/www/nomatch/file.php', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/public', remotePath: 'public_html' }],
        excludedPaths: [],
      });
      expect(result).toBeNull();
    });

    it('handles file directly in rootPath with empty remotePath mapping', () => {
      const result = resolver.resolveLocalPath('/var/www/index.php', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: [],
      });
      expect(result).toBe(path.join(workspaceRoot, 'index.php'));
    });
  });

  // FileFerry's own config/history/backup files must never be deployed —
  // A file outside the workspace makes path.relative() return '../…', which
  // would join into a traversing remote path (/var/www/../etc/passwd) that
  // escapes the server's configured rootPath. Reachable via the
  // activeTextEditor fallback in uploadSelected. See issue #3.
  describe('files outside the workspace root', () => {
    const baseConfig = {
      rootPath: '/var/www',
      mappings: [{ localPath: '/', remotePath: '' }],
      excludedPaths: [],
    };

    it('throws rather than building a traversing remote path', () => {
      expect(() => resolver.resolve('/etc/passwd', workspaceRoot, baseConfig))
        .toThrow(/outside the workspace/i);
    });

    it('throws for a parent-relative escape too', () => {
      expect(() => resolver.resolve('/workspace/../etc/hosts', workspaceRoot, baseConfig))
        .toThrow(/outside the workspace/i);
    });

    // The message must NOT start with "File is excluded:" — uploadSelected keys
    // on that prefix to offer "Upload Anyway" with ignoreExclusions, which must
    // never be able to override this guard.
    it('does not use the "File is excluded:" prefix that force-upload keys on', () => {
      expect(() => resolver.resolve('/etc/passwd', workspaceRoot, baseConfig))
        .toThrow(expect.not.stringMatching(/^File is excluded:/) as unknown as string);
    });

    it('still throws when ignoreExclusions is set (force-upload cannot bypass it)', () => {
      expect(() => resolver.resolve('/etc/passwd', workspaceRoot, { ...baseConfig, ignoreExclusions: true }))
        .toThrow(/outside the workspace/i);
    });

    it('resolveAll propagates the throw rather than silently dropping the file', () => {
      expect(() => resolver.resolveAll(['/workspace/app.php', '/etc/passwd'], workspaceRoot, baseConfig))
        .toThrow(/outside the workspace/i);
    });

    // A file whose NAME merely starts with '..' is inside the workspace.
    it('does not reject an in-workspace file whose name begins with ".."', () => {
      const result = resolver.resolve('/workspace/..hidden.php', workspaceRoot, baseConfig);
      expect(result.remotePath).toBe('/var/www/..hidden.php');
    });
  });

  // A backslash is a legal character in a POSIX filename. Separator
  // normalisation must key off path.sep, not rewrite every backslash, or a
  // file called `weird\name.txt` silently becomes a `weird/` directory on the
  // server. (Windows coverage lives in PathResolver.windows.test.ts.)
  //
  // Skipped on Windows, where a backslash genuinely IS a separator and the
  // premise doesn't hold.
  const describePosix = process.platform === 'win32' ? describe.skip : describe;
  describePosix('POSIX filenames containing a backslash', () => {
    it('treats a backslash as part of the name, not a separator', () => {
      const result = resolver.resolve('/workspace/weird\\name.txt', workspaceRoot, {
        rootPath: '/var/www',
        mappings: [{ localPath: '/', remotePath: '' }],
        excludedPaths: [],
      });
      expect(result.remotePath).toBe('/var/www/weird\\name.txt');
    });
  });

  // publishing your deployment config/history to the server leaks it, and on
  // FTP the missing remote .vscode dir 553s. Always excluded, unconditionally.
  describe('FileFerry artifact auto-exclusion', () => {
    const baseConfig = {
      rootPath: '/var/www',
      mappings: [{ localPath: '/', remotePath: 'html' }],
      excludedPaths: [],
    };

    it.each([
      '.vscode/fileferry.json',
      '.vscode/fileferry-history.jsonl',
      '.vscode/fileferry-backups/2026-01-01/index.php',
    ])('resolve() excludes %s', relative => {
      expect(() => resolver.resolve(`/workspace/${relative}`, workspaceRoot, baseConfig))
        .toThrow(/excluded/);
    });

    it('excludes FileFerry artifacts even when ignoreExclusions is set (force-upload)', () => {
      expect(() => resolver.resolve('/workspace/.vscode/fileferry.json', workspaceRoot, {
        ...baseConfig,
        ignoreExclusions: true,
      })).toThrow(/excluded/);
    });

    it('does NOT exclude an unrelated .vscode file (e.g. settings.json)', () => {
      const result = resolver.resolve('/workspace/.vscode/settings.json', workspaceRoot, baseConfig);
      expect(result.remotePath).toBe('/var/www/html/.vscode/settings.json');
    });

    it('resolveAll silently drops FileFerry artifacts without throwing (no Upload-Anyway prompt)', () => {
      const results = resolver.resolveAll(
        [
          '/workspace/index.php',
          '/workspace/.vscode/fileferry.json',
          '/workspace/.vscode/fileferry-history.jsonl',
        ],
        workspaceRoot,
        baseConfig
      );
      expect(results).toHaveLength(1);
      expect(results[0].remotePath).toBe('/var/www/html/index.php');
    });

    it('resolveAll still throws for user-excluded files (so the force-upload flow works)', () => {
      expect(() => resolver.resolveAll(
        ['/workspace/app.log'],
        workspaceRoot,
        { ...baseConfig, excludedPaths: ['*.log'] }
      )).toThrow(/excluded/);
    });
  });

  describe('resolveDeployable (register U-03)', () => {
    const config = { rootPath: '/var/www', mappings: [{ localPath: '/', remotePath: '' }], excludedPaths: ['.env', '*.log'] };

    it('separates excluded files from the ones to deploy', () => {
      expect(new PathResolver().resolveDeployable(
        ['/workspace/app/.env', '/workspace/app/a.log', '/workspace/app/x.php'], '/workspace', config
      )).toEqual({
        items: [{ localPath: '/workspace/app/x.php', remotePath: '/var/www/app/x.php' }],
        excludedPaths: ['/workspace/app/.env', '/workspace/app/a.log'],
      });
    });

    it('drops the files of FileFerry itself without listing them', () => {
      expect(new PathResolver().resolveDeployable(['/workspace/.vscode/fileferry.json'], '/workspace', config))
        .toEqual({ items: [], excludedPaths: [] });
    });

    it('still throws for a file that has no mapping or lies outside the workspace', () => {
      expect(() => new PathResolver().resolveDeployable(['/elsewhere/x.php'], '/workspace', config)).toThrow(/outside the workspace/);
      expect(() => new PathResolver().resolveDeployable(
        ['/workspace/x.php'], '/workspace', { ...config, mappings: [{ localPath: '/public', remotePath: '' }] }
      )).toThrow(/No mapping found/);
    });
  });

  // Register I-02: the slash was dropped, so paths were relative to the login
  // folder, and over FTP to whatever folder the previous upload had entered.
  describe('root path "/"', () => {
    const config = (remotePath: string) => ({ rootPath: '/', mappings: [{ localPath: '/', remotePath }], excludedPaths: [] });

    it.each([
      ['', '/workspace/a/b.php', '/a/b.php'],
      ['', '/workspace', '/'],
      ['public_html', '/workspace/b.php', '/public_html/b.php'],
      ['public_html', '/workspace', '/public_html'],
      ['/public_html', '/workspace/b.php', '/public_html/b.php'],
    ])('mapping to "%s": %s goes to %s', (mappingRemotePath, localPath, expected) => {
      expect(resolver.resolve(localPath, workspaceRoot, config(mappingRemotePath)).remotePath).toBe(expected);
    });

    it.each(['', 'public_html'])('finds the local file again (mapping to "%s")', mappingRemotePath => {
      const { remotePath } = resolver.resolve('/workspace/a/b.php', workspaceRoot, config(mappingRemotePath));
      expect(resolver.resolveLocalPath(remotePath, workspaceRoot, config(mappingRemotePath)))
        .toBe(path.join(workspaceRoot, 'a', 'b.php'));
    });
  });
});
