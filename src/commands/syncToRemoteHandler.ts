import * as vscode from 'vscode';
import { syncToRemote } from './syncToRemote';
import { CredentialManager } from '../storage/CredentialManager';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';
import type { ProtectedDeployments } from './protectedDeployments';

interface Dependencies {
  credentialManager: CredentialManager;
  configManager: ProjectConfigManager;
  context: vscode.ExtensionContext;
  output: vscode.OutputChannel;
  protection?: ProtectedDeployments;
}

export function makeSyncToRemoteHandler(dependencies: Dependencies) {
  return () => syncToRemote(dependencies);
}
