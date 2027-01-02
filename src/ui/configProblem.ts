import * as vscode from 'vscode';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';

/** The settings screens show an unusable fileferry.json as if nothing were configured; this says why. */
export async function showConfigProblem(configManager: Pick<ProjectConfigManager, 'getConfigProblem'>): Promise<boolean> {
  const problem = await configManager.getConfigProblem().catch(() => null); // no workspace open
  if (problem === null) {
    return false;
  }
  vscode.window.showErrorMessage(`FileFerry: ${problem} Your servers and settings cannot be used until it is fixed.`);
  return true;
}
