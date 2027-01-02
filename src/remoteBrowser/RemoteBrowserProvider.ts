import * as vscode from 'vscode';
import * as path from 'path';
import { RemoteFileItem, RemoteEntry } from './RemoteFileItem';
import { RemoteBrowserConnection } from './RemoteBrowserConnection';
import { FileEntry } from '../transferService';
import { InteractionRequiredError } from '../ssh/connectErrors';

export class RemoteBrowserProvider implements vscode.TreeDataProvider<RemoteFileItem> {
  private userNavigatedPath: string | null = null;
  // The server the navigated path was last listed on. A navigated path only
  // makes sense there: when the panel moves to another server it is dropped
  // (and so is one whose listing fails) — otherwise every later render of
  // every server retried a dead path and the panel stayed on "Connection
  // failed" until Reload Window (manual §K K7 finding, 2026-09-03).
  private navigatedServerId: string | null = null;
  // Set by an explicit "Disconnect Remote Browser". While suspended the panel
  // shows a Disconnected placeholder instead of auto-reconnecting — only an
  // explicit user action (refresh command, Go to Remote Path, set default
  // server) clears it. The connection's own idle-timeout disconnect never
  // sets this, so idle sessions still reconnect transparently.
  private suspended = false;
  // The path the panel's ROOT currently shows — the last successful root
  // listing. Null before the first listing and after a failed one, so callers
  // (the "…in Current Path" create commands) can tell "not connected yet"
  // apart from a real location.
  private currentPath: string | null = null;
  // Set by resume()/navigateTo() — the gestures that request a render — and
  // consumed by the next root render. A root render without it (the view
  // becoming visible, background refreshes) is a background connect: it must
  // never prompt (18a-1b), and an unverified host shows the "Host not
  // verified" placeholder instead.
  private interactiveRenderPending = false;
  // Every real row the panel has rendered on the current server, by remote
  // path (R2-2). Commands look their targets up here instead of trusting the
  // argument they are handed, so what a prompt names and what the command
  // acts on are always an entry this provider built from a server listing.
  // Replaced folder by folder as each is listed again; never holds a
  // placeholder row. Entries under a collapsed or vanished folder can outlive
  // it: they are paths this server did list, and the server has the last word
  // when a command acts on one.
  private readonly listedItems = new Map<string, RemoteFileItem>();
  private readonly listedPathsByParent = new Map<string, string[]>();
  private listedServerId: string | null = null;

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<RemoteFileItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private readonly _onDidChangePath = new vscode.EventEmitter<string>();
  readonly onDidChangePath = this._onDidChangePath.event;

  constructor(private readonly connection: RemoteBrowserConnection) {
    // 18a-2b, Q34: a hop on the session's route evicted from the pool kills
    // the tunnel — drop to the existing Disconnected/click-to-reconnect state
    // instead of letting the next operation fail with a cryptic socket error.
    this.connection.onDidLoseRoute(() => {
      void this.suspend();
    });
  }

  getTreeItem(element: RemoteFileItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: RemoteFileItem): Promise<RemoteFileItem[]> {
    if (this.suspended) {
      if (element) {
        return [];
      }
      this.currentPath = null;
      this._onDidChangePath.fire('');
      return [this.createDisconnectedItem()];
    }

    // Only directories (and symlinks to directories) have children
    if (element) {
      const isExpandable = element.entry.type === 'd' ||
        (element.entry.type === 'l' && element.entry.symlinkTarget === 'd');
      if (!isExpandable) { return []; }
    }

    try {
      let targetPath: string;
      if (element) {
        // Expanding a folder is itself a click; if the session lapsed, the
        // reconnect inside listDirectory may prompt (default interactive).
        targetPath = element.entry.remotePath;
      } else {
        // Every root render connects here with an explicit interactivity —
        // also when a navigated path is set, so a later background render
        // (view becomes visible after an idle disconnect) cannot ride
        // listDirectory's interactive default into an unwanted prompt.
        const interactive = this.interactiveRenderPending;
        this.interactiveRenderPending = false;
        await this.connection.ensureConnected({ interactive });
        this.forgetNavigatedPathIfServerChanged();
        targetPath = this.userNavigatedPath ?? this.connection.getRootPath();
      }

      let entries: FileEntry[];
      try {
        entries = await this.connection.listDirectory(targetPath);
      } catch (err: unknown) {
        // A navigated path that cannot be listed must not be retried forever;
        // a connect failure (caught by the outer handler) keeps it.
        if (!element && this.userNavigatedPath !== null) {
          this.userNavigatedPath = null;
          this.navigatedServerId = null;
        }
        throw err;
      }
      if (!element) {
        this.currentPath = targetPath;
        this.navigatedServerId = this.userNavigatedPath !== null ? this.connection.getCurrentServerId() : null;
        this._onDidChangePath.fire(targetPath);
      }
      return await this.toTreeItems(entries, targetPath);
    } catch (err: unknown) {
      if (!element) {
        this.currentPath = null;
        this.forgetListedItems();
        this._onDidChangePath.fire('');
        if (err instanceof InteractionRequiredError) {
          return [this.createNotVerifiedItem()];
        }
      }
      return [this.createErrorItem(err)];
    }
  }

  getCurrentPath(): string | null {
    return this.currentPath;
  }

  /** The row this panel rendered for a remote path, or undefined if it never listed it. */
  findListedItem(remotePath: string): RemoteFileItem | undefined {
    return this.listedItems.get(remotePath);
  }

  /**
   * False while the panel still shows the rows and path of one server and
   * operations already go to another: from a change of the default server
   * until the new server is listed (register N-1). True when nothing is
   * listed; commands then have no row or path to act on.
   */
  async showsDefaultServer(): Promise<boolean> {
    return this.listedServerId === null
      || this.listedServerId === await this.connection.getDefaultServerId();
  }

  /** The server whose rows and path the panel shows; null when nothing is listed. */
  getListedServerId(): string | null {
    return this.listedServerId;
  }

  private rememberListing(parentPath: string, items: RemoteFileItem[]): void {
    const serverId = this.connection.getCurrentServerId();
    if (serverId !== this.listedServerId) {
      this.forgetListedItems();
      this.listedServerId = serverId;
    }
    for (const previousPath of this.listedPathsByParent.get(parentPath) ?? []) {
      this.listedItems.delete(previousPath);
    }
    for (const item of items) {
      this.listedItems.set(item.entry.remotePath, item);
    }
    this.listedPathsByParent.set(parentPath, items.map(item => item.entry.remotePath));
  }

  private forgetListedItems(): void {
    this.listedItems.clear();
    this.listedPathsByParent.clear();
    this.listedServerId = null;
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  async suspend(): Promise<void> {
    this.suspended = true;
    this.forgetListedItems();
    await this.connection.disconnect();
    this.refresh();
  }

  resume(): void {
    this.suspended = false;
    this.interactiveRenderPending = true;
    this.refresh();
  }

  private forgetNavigatedPathIfServerChanged(): void {
    if (this.userNavigatedPath === null || this.navigatedServerId === null) {
      return;
    }
    if (this.navigatedServerId !== this.connection.getCurrentServerId()) {
      this.userNavigatedPath = null;
      this.navigatedServerId = null;
    }
  }

  navigateTo(remotePath: string): void {
    this.suspended = false;
    this.interactiveRenderPending = true;
    this.userNavigatedPath = remotePath;
    this.navigatedServerId = null;
    this.refresh();
  }

  private async toTreeItems(
    entries: FileEntry[],
    parentPath: string
  ): Promise<RemoteFileItem[]> {
    const symlinkTargets = await this.connection.resolveSymlinkTargets(entries, parentPath);

    const items = entries.map(entry => {
      const remoteEntry: RemoteEntry = {
        name: entry.name,
        type: entry.type as 'd' | '-' | 'l',
        size: entry.size,
        modifyTime: entry.modifyTime,
        remotePath: path.posix.join(parentPath, entry.name),
        ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
      };
      if (entry.type === 'l' && symlinkTargets.has(entry.name)) {
        remoteEntry.symlinkTarget = symlinkTargets.get(entry.name)!;
      }
      return new RemoteFileItem(remoteEntry);
    });

    this.rememberListing(parentPath, items);

    // Sort: directories (and symlinked dirs) first, then alphabetical
    return items.sort((a, b) => {
      const aIsDir = (a.entry.type === 'd' || (a.entry.type === 'l' && a.entry.symlinkTarget === 'd')) ? 0 : 1;
      const bIsDir = (b.entry.type === 'd' || (b.entry.type === 'l' && b.entry.symlinkTarget === 'd')) ? 0 : 1;
      if (aIsDir !== bIsDir) { return aIsDir - bIsDir; }
      return a.entry.name.localeCompare(b.entry.name);
    });
  }

  // Same placeholder pattern as createErrorItem: empty remotePath marks it as
  // not a real entry, so multi-target commands filter it out.
  private createDisconnectedItem(): RemoteFileItem {
    const disconnectedEntry: RemoteEntry = {
      name: 'Disconnected',
      type: '-',
      size: 0,
      modifyTime: 0,
      remotePath: '',
    };

    const item = new RemoteFileItem(disconnectedEntry);
    // Not 'remoteFile' (the constructor's default for type '-'): that would
    // match every file-scoped context-menu clause on a row that isn't a file.
    item.contextValue = 'remotePlaceholder';
    item.description = 'Click to reconnect';
    item.iconPath = new vscode.ThemeIcon('debug-disconnect');
    item.command = { command: 'fileferry.remoteBrowser.refresh', title: 'Reconnect' };
    return item;
  }

  // Shown when a background render was refused because the host is not yet
  // trusted (or verification would need prompts). A click IS a gesture: the
  // refresh command goes through resume(), which marks the next render
  // interactive, so clicking this row raises the verification prompts.
  private createNotVerifiedItem(): RemoteFileItem {
    const notVerifiedEntry: RemoteEntry = {
      name: 'Host not verified',
      type: '-',
      size: 0,
      modifyTime: 0,
      remotePath: '', // not a real entry — multi-target commands filter it
    };

    const item = new RemoteFileItem(notVerifiedEntry);
    item.contextValue = 'remotePlaceholder'; // same reasoning as the Disconnected row
    item.description = 'Click to connect';
    item.iconPath = new vscode.ThemeIcon('shield');
    item.command = { command: 'fileferry.remoteBrowser.refresh', title: 'Connect and verify' };
    return item;
  }

  private createErrorItem(err: unknown): RemoteFileItem {
    const message = err instanceof Error ? err.message : String(err);
    let label: string;

    if (/no server configured/i.test(message)) {
      label = 'No server configured';
    } else if (/permission denied/i.test(message)) {
      label = 'Permission denied';
    } else {
      label = 'Connection failed';
    }

    // Create a minimal RemoteEntry for the error placeholder
    const errorEntry: RemoteEntry = {
      name: label,
      type: '-',
      size: 0,
      modifyTime: 0,
      remotePath: '',
    };

    const item = new RemoteFileItem(errorEntry);
    item.contextValue = 'remotePlaceholder'; // same reasoning as the Disconnected row
    item.description = message;
    item.iconPath = new vscode.ThemeIcon('warning');

    if (/no server configured/i.test(message)) {
      item.command = { command: 'fileferry.openSettings', title: 'Open settings' };
    } else {
      item.command = { command: 'fileferry.remoteBrowser.refresh', title: 'Retry connection' };
    }

    return item;
  }
}
