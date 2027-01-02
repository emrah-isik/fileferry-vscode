import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ProjectConfig, ProjectServer } from '../models/ProjectConfig';

// A missing (or empty) file means "no configuration yet". The other two say
// nothing about what the file holds, so it must not be written over.
type ConfigFileState = 'read' | 'missing' | 'malformed' | 'unreadable';

export class ProjectConfigManager {
  private readonly _onDidSaveConfig = new vscode.EventEmitter<void>();
  readonly onDidSaveConfig = this._onDidSaveConfig.event;

  private workspaceRoot(): string {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      throw new Error('No workspace open');
    }
    return folders[0].uri.fsPath;
  }

  private getConfigPath(): string {
    return path.join(this.workspaceRoot(), '.vscode', 'fileferry.json');
  }

  private async readConfigFile(): Promise<{ state: ConfigFileState; config: ProjectConfig | null }> {
    const filePath = this.getConfigPath(); // throws without a workspace
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf-8');
    } catch (error: unknown) {
      const missing = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
      return { state: missing ? 'missing' : 'unreadable', config: null };
    }
    if (raw.trim() === '') {
      return { state: 'missing', config: null };
    }
    try {
      const value: unknown = JSON.parse(raw);
      return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? { state: 'read', config: value as ProjectConfig }
        : { state: 'malformed', config: null };
    } catch {
      return { state: 'malformed', config: null };
    }
  }

  /** Null when there is no configuration, and also when the file cannot be used: see getConfigProblem. */
  async getConfig(): Promise<ProjectConfig | null> {
    try {
      return (await this.readConfigFile()).config;
    } catch {
      return null; // no workspace open
    }
  }

  /** Why fileferry.json exists but cannot be used, or null when nothing is wrong with it. */
  async getConfigProblem(): Promise<string | null> {
    const { state } = await this.readConfigFile();
    if (state === 'malformed') {
      return '.vscode/fileferry.json has a syntax error (comments and trailing commas are not allowed).';
    }
    return state === 'unreadable' ? '.vscode/fileferry.json could not be read.' : null;
  }

  async saveConfig(config: ProjectConfig): Promise<void> {
    // Every change starts from getConfig(), which is null for a file with a
    // syntax error: writing would replace all servers in it (register I-01).
    const problem = await this.getConfigProblem();
    if (problem !== null) {
      throw new Error(`${problem} Nothing was saved. Fix the file and try again.`);
    }
    const filePath = this.getConfigPath();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(config, null, 2), 'utf-8');
    this._onDidSaveConfig.fire();
  }

  dispose(): void {
    this._onDidSaveConfig.dispose();
  }

  private emptyConfig(): ProjectConfig {
    return { defaultServerId: '', servers: {} };
  }

  async addServer(name: string, server: ProjectServer): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    if (config.servers[name]) {
      throw new Error(`Server name "${name}" already exists`);
    }
    config.servers[name] = server;
    await this.saveConfig(config);
  }

  async removeServer(name: string): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    const server = config.servers[name];
    delete config.servers[name];
    if (server && config.defaultServerId === server.id) {
      config.defaultServerId = '';
    }
    await this.saveConfig(config);
  }

  async renameServer(oldName: string, newName: string): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    if (!config.servers[oldName]) {
      throw new Error(`Server "${oldName}" not found`);
    }
    if (config.servers[newName]) {
      throw new Error(`Server name "${newName}" already exists`);
    }
    config.servers[newName] = config.servers[oldName];
    delete config.servers[oldName];
    await this.saveConfig(config);
  }

  async setDefaultServer(serverId: string): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    config.defaultServerId = serverId;
    await this.saveConfig(config);
  }

  async getServerById(id: string): Promise<{ name: string; server: ProjectServer } | undefined> {
    const config = await this.getConfig();
    if (!config) { return undefined; }
    for (const [name, server] of Object.entries(config.servers)) {
      if (server.id === id) {
        return { name, server };
      }
    }
    return undefined;
  }

  async getServer(name: string): Promise<ProjectServer | undefined> {
    const config = await this.getConfig();
    return config?.servers[name];
  }

  // The deploy hooks for a server, from the committed fileferry.json. Secrets
  // in commands are ${secret:NAME} keychain references, never values.
  async getServerHooks(serverName: string): Promise<ProjectServer['hooks'] | undefined> {
    const config = await this.getConfig();
    return config?.servers[serverName]?.hooks;
  }

  async getServerNames(): Promise<string[]> {
    const config = await this.getConfig();
    return config ? Object.keys(config.servers) : [];
  }

  /** Upload on save and watch off, for the project and for its default server. */
  async turnOffAutomaticUpload(): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    config.uploadOnSave = false;
    for (const server of Object.values(config.servers)) {
      if (server.id === config.defaultServerId) {
        delete server.uploadOnSave;
      }
    }
    if (config.watch) {
      config.watch.enabled = false;
    }
    await this.saveConfig(config);
  }

  async toggleUploadOnSave(): Promise<boolean> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    config.uploadOnSave = !config.uploadOnSave;
    await this.saveConfig(config);
    return config.uploadOnSave;
  }

  async toggleFileDateGuard(): Promise<boolean> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    // fileDateGuard defaults to true when undefined, so toggling undefined → false
    config.fileDateGuard = config.fileDateGuard === false;
    await this.saveConfig(config);
    return config.fileDateGuard;
  }

  async toggleBackupBeforeOverwrite(): Promise<boolean> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    config.backupBeforeOverwrite = !config.backupBeforeOverwrite;
    await this.saveConfig(config);
    return config.backupBeforeOverwrite;
  }

  async toggleSyncBackupBeforeDelete(): Promise<boolean> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    // syncBackupBeforeDelete defaults to true when undefined, so toggling undefined → false
    config.syncBackupBeforeDelete = config.syncBackupBeforeDelete === false;
    await this.saveConfig(config);
    return config.syncBackupBeforeDelete;
  }

  async setBackupRetentionDays(days: number): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    config.backupRetentionDays = days;
    await this.saveConfig(config);
  }

  async setBackupMaxSizeMB(mb: number): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    config.backupMaxSizeMB = mb;
    await this.saveConfig(config);
  }

  async toggleDryRun(): Promise<boolean> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    config.dryRun = !config.dryRun;
    await this.saveConfig(config);
    return config.dryRun;
  }

  async toggleWatch(): Promise<boolean> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    const enabled = !config.watch?.enabled;
    config.watch = { enabled, patterns: config.watch?.patterns ?? [] };
    await this.saveConfig(config);
    return enabled;
  }

  async setWatchPatterns(patterns: string[]): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    config.watch = { enabled: config.watch?.enabled ?? false, patterns };
    await this.saveConfig(config);
  }

  // Sets a server's deploy hooks in the committed fileferry.json. Per-server
  // because "restart nginx on prod" is server-specific (see feature 27).
  async setServerHooks(serverName: string, hooks: ProjectServer['hooks']): Promise<void> {
    const config = (await this.getConfig()) ?? this.emptyConfig();
    const server = config.servers[serverName];
    if (!server) {
      throw new Error(`Server "${serverName}" not found`);
    }
    server.hooks = hooks;
    await this.saveConfig(config);
  }
}
