import * as fs from 'fs';
import * as path from 'path';
import { importsOf, pathsToPackage } from '../../helpers/moduleImports';

// Feature 45, M2 architecture rule: the approval and deployment core must not
// reach `vscode`, type names included. The dialog, secrets, settings and
// output come in through interfaces that the editor side implements.
const sourceRoot = path.resolve(__dirname, '../../..');
const ENGINE_FILES = [
  'services/UploadOrchestratorV2.ts',
  'services/HookRunner.ts',
  'services/SecretMaskingOutputChannel.ts',
  'services/SyncTreeWalker.ts',
  'services/DryRunReporter.ts',
].map(file => path.join(sourceRoot, file));

function sourceFilesUnder(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFilesUnder(fullPath) : entry.name.endsWith('.ts') ? [fullPath] : [];
  });
}

describe('deployment core boundary', () => {
  const coreFiles = sourceFilesUnder(path.join(sourceRoot, 'deployment'));

  it('has files to check', () => {
    expect(coreFiles.length).toBeGreaterThan(0);
  });

  it('never reaches vscode, directly or through another file', () => {
    expect(pathsToPackage([...coreFiles, ...ENGINE_FILES], 'vscode', sourceRoot)).toEqual([]);
  });

  it('would notice: the editor side does reach it', () => {
    expect(pathsToPackage([path.join(sourceRoot, 'commands/localHooksFirst.ts')], 'vscode', sourceRoot))
      .toContain('commands/localHooksFirst.ts');
  });

  it.each([
    ["import * as vscode from 'vscode';"],
    ["import type { OutputChannel } from 'vscode';"],
    ["export type { OutputChannel } from 'vscode';"],
    ["import vscode = require('vscode');"],
    ["const vscode = require('vscode');"],
    ["const load = () => import('vscode');"],
    ["let output: import('vscode').OutputChannel;"],
  ])('recognises %s', sourceText => {
    expect(importsOf(sourceText)).toEqual(['vscode']);
  });
});
