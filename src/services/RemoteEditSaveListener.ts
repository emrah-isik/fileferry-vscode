import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as crypto from 'crypto';
import { RemoteBrowserConnection } from '../remoteBrowser/RemoteBrowserConnection';
import { RemoteEditSession, RemoteEditSessionRegistry } from './RemoteEditSessionRegistry';
import { privateTempDirectory } from './PrivateTempDirectory';
import { ProjectConfigManager } from '../storage/ProjectConfigManager';
import { ProjectConfig, ProjectServer } from '../models/ProjectConfig';
import { UploadHistoryService } from './UploadHistoryService';
import { UploadHistoryEntry } from '../models/UploadHistoryEntry';
import { shortened, visibleText } from '../deployment/approvalText';
import { ActionApprovals, activeApprovals, Consent } from '../commands/actionApprovals';
import { findLinks, uploadReplacesLinks } from './remoteLinks';
import { BackupService } from './BackupService';
import { InteractionRequiredError } from '../ssh/connectErrors';
import { showVerificationRequiredWarning } from '../ui/verificationRequiredWarning';

interface Dependencies {
  registry: RemoteEditSessionRegistry;
  connection: RemoteBrowserConnection;
  configManager: ProjectConfigManager;
  output: vscode.OutputChannel;
  protection?: ActionApprovals;
}

/** Agent Protection: saves of this file are approved until it is closed. */
interface SaveConsent extends Consent {
  serverId: string;
  remotePath: string;
}

interface ConflictCheckResult {
  outcome: 'proceed' | 'cancelled' | 'diff-shown';
  remoteExists: boolean;
  remoteBytes?: Buffer; // downloaded during the check — reused for backup/diff
}

// True while some editor tab (plain, or either side of a diff) shows the file.
function isShownInATab(uri: Pick<vscode.Uri, 'fsPath'>): boolean {
  const tabGroups = vscode.window.tabGroups?.all ?? [];
  return tabGroups.some(tabGroup => tabGroup.tabs.some(tab => {
    const input = tab.input as { uri?: vscode.Uri; original?: vscode.Uri; modified?: vscode.Uri } | undefined;
    return [input?.uri, input?.original, input?.modified].some(shownUri => shownUri?.fsPath === uri.fsPath);
  }));
}

// Uploads a save in an editor opened from the Remote Files panel back to the
// originating server (feature 32a).
//
// Deliberately does NOT go through UploadOrchestratorV2: deploy hooks (#27)
// run only for deliberate deploys, and a remote-edit save is a single-file
// write, not a deploy.
//
// Invariant: a save on a REGISTERED temp path ends in exactly one of
// upload / prompt / visible error (dry run counts as its visible log line).
// There is no silent return past the registry lookup — an editor that shows
// "saved" while the bytes went nowhere is this feature's worst failure mode.
export class RemoteEditSaveListener {
  // The save reason arrives on onWillSaveTextDocument, but the upload runs on
  // onDidSaveTextDocument — record it here between the two. Consumed (and
  // cleared) by every save, registered or not, so the map cannot grow.
  private readonly pendingSaveReasons = new Map<string, vscode.TextDocumentSaveReason>();

  // By the editor's own path, like the sessions.
  private readonly consents = new Map<string, SaveConsent>();
  private readonly toldToSaveByHand = new Set<string>();

  constructor(private readonly dependencies: Dependencies) {}

  register(): vscode.Disposable {
    const willSaveSubscription = vscode.workspace.onWillSaveTextDocument(
      event => this.pendingSaveReasons.set(event.document.uri.fsPath, event.reason)
    );
    const saveSubscription = vscode.workspace.onDidSaveTextDocument(
      document => this.handleSave(document)
    );
    // The mapping is dropped, and the temporary copy with it (R2-4): a copy
    // of a remote file must not outlive its editor. Two exceptions. A copy
    // whose last save did not reach the server is the only place the edits
    // exist, so it is kept (see handleSave). And VS Code also fires this
    // event when a document's language mode changes while its tab stays
    // open: a file still shown in a tab keeps its copy and its mapping.
    // Dropping the mapping there would leave an open editor whose saves
    // upload nothing and say nothing, and whose copy, never marked as kept,
    // would go with the tab, taking the edits with it.
    const closeSubscription = vscode.workspace.onDidCloseTextDocument(document => {
      if (isShownInATab(document.uri)) {
        return;
      }
      this.dependencies.registry.unregister(document.uri.fsPath);
      this.consents.delete(document.uri.fsPath);
      this.toldToSaveByHand.delete(document.uri.fsPath);
      if (privateTempDirectory.contains(document.uri.fsPath)) {
        void privateTempDirectory.remove(document.uri.fsPath);
      }
    });
    // VS Code reports a document as closed some time after its tab is gone. A
    // consent to save ends with the tab: what happens after that, the user no
    // longer sees.
    const tabSubscription = vscode.window.tabGroups?.onDidChangeTabs?.(() => {
      for (const filePath of this.consents.keys()) {
        if (!isShownInATab({ fsPath: filePath })) {
          this.consents.delete(filePath);
        }
      }
    });
    return {
      dispose: () => {
        tabSubscription?.dispose();
        willSaveSubscription.dispose();
        saveSubscription.dispose();
        closeSubscription.dispose();
      },
    };
  }

  private async handleSave(document: vscode.TextDocument): Promise<void> {
    const reason = this.pendingSaveReasons.get(document.uri.fsPath);
    this.pendingSaveReasons.delete(document.uri.fsPath);

    const session = this.dependencies.registry.get(document.uri.fsPath);
    if (!session) {
      return; // not opened from the Remote Files panel
    }

    // From this save until an upload succeeds, the temporary file is the only
    // copy of these edits ("Your edits are saved locally at ..."): it must
    // survive closing the editor and closing the window.
    const keepMark = privateTempDirectory.keep(document.uri.fsPath);

    // Only a Manual save is a user gesture; files.autoSave saves (AfterDelay,
    // FocusOut) are background triggers whose connects must never prompt
    // (18a-1b). An unrecorded reason is treated as manual — failing open to
    // interactive only risks a prompt, never a silent background one.
    const interactive = reason === undefined || reason === vscode.TextDocumentSaveReason.Manual;

    const fileName = path.basename(session.remotePath);
    try {
      await this.uploadBack(document, session, fileName, interactive, keepMark);
    } catch (err: unknown) {
      if (err instanceof InteractionRequiredError) {
        // Background save against an unverified host: fail fast with the
        // shared warning instead of a generic upload error (H2).
        const server = await this.dependencies.configManager.getServerById(session.serverId);
        showVerificationRequiredWarning(
          server?.name ?? 'the server',
          session.serverId,
          `Your edits are saved locally at ${document.uri.fsPath}.`
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const reason = message.replace(/\.$/, '');
      vscode.window.showErrorMessage(
        `FileFerry: Upload of ${fileName} failed — ${reason}. Your edits are saved locally at ${document.uri.fsPath}.`
      );
    }
  }

  private async uploadBack(
    document: vscode.TextDocument,
    session: RemoteEditSession,
    fileName: string,
    interactive: boolean,
    keepMark: number
  ): Promise<void> {
    const { configManager, output } = this.dependencies;

    const config = await configManager.getConfig();
    if (!config || !config.defaultServerId) {
      vscode.window.showErrorMessage(
        `FileFerry: ${fileName} was not uploaded — no server is configured. Your edits are saved locally at ${document.uri.fsPath}.`
      );
      return;
    }

    const originalServer = await configManager.getServerById(session.serverId);
    if (!originalServer) {
      vscode.window.showErrorMessage(
        `FileFerry: ${fileName} was not uploaded — the server it was opened from no longer exists. Your edits are saved locally at ${document.uri.fsPath}.`
      );
      return;
    }
    const serverName = originalServer.name;

    // The config's default server is definitionally where an upload would go:
    // ensureConnected() re-reads it on every call and silently re-targets.
    // Comparing against the live connection id instead would race a
    // default-server swap and could land the file on the wrong server.
    if (session.serverId !== config.defaultServerId) {
      const currentServer = await configManager.getServerById(config.defaultServerId);
      const currentName = currentServer ? `"${currentServer.name}"` : 'another server';
      vscode.window.showWarningMessage(
        `FileFerry: ${fileName} was opened from "${serverName}", but the Remote Files panel now targets ${currentName} — it was NOT uploaded. ` +
        `Switch the default server back to "${serverName}" and save again. Your edits are saved locally at ${document.uri.fsPath}.`
      );
      return;
    }

    if (config.dryRun) {
      output.appendLine(
        `[remote-edit] DRY RUN — would upload ${document.uri.fsPath} → ${session.remotePath} (${serverName})`
      );
      vscode.window.setStatusBarMessage(`$(beaker) Dry run — would upload ${fileName}`, 5000);
      return;
    }

    const approvals = await activeApprovals(this.dependencies.protection);
    if (!approvals) {
      await this.carryOutSave(document, session, config, originalServer, fileName, interactive, keepMark);
      return;
    }
    const consent = await this.consentFor(approvals, document, session, fileName, interactive);
    await consent?.run(() => this.carryOutSave(document, session, config, originalServer, fileName, interactive, keepMark));
  }

  /**
   * Agent Protection: opening a remote file is a command and asks nothing, so
   * it is no consent to change it (register M2-5). The first save asks, and the
   * answer counts until the file is closed. A background save never asks.
   */
  private async consentFor(
    approvals: ActionApprovals, document: vscode.TextDocument, session: RemoteEditSession, fileName: string, interactive: boolean
  ): Promise<Consent | undefined> {
    const filePath = document.uri.fsPath;
    const known = this.consents.get(filePath);
    if (known && known.serverId === session.serverId && known.remotePath === session.remotePath && await known.isValid()) {
      return known;
    }
    this.consents.delete(filePath);
    if (!interactive) {
      if (!this.toldToSaveByHand.has(filePath)) {
        this.toldToSaveByHand.add(filePath);
        vscode.window.showWarningMessage(
          `FileFerry: ${visibleText(fileName)} was NOT uploaded. Agent Protection asks before the first save: save it by hand to decide. ` +
          `Your edits are saved locally at ${filePath}.`
        );
      }
      return undefined;
    }
    const consent = await approvals.askForConsent(session.serverId, {
      title: 'save this file on the server?',
      lines: [
        shortened(session.remotePath), '',
        'Until you close it, every later save uploads without asking,',
        'including changes written by AI agents and other tools.',
      ],
      refuse: 'Do Not Upload', goAhead: 'Upload', changes: { uploads: [session.remotePath] },
    });
    if (!consent) {
      vscode.window.showWarningMessage(
        `FileFerry: ${visibleText(fileName)} was not uploaded. Your edits are saved locally at ${filePath}.`
      );
      return undefined;
    }
    this.consents.set(filePath, { ...consent, serverId: session.serverId, remotePath: session.remotePath });
    return consent;
  }

  private async carryOutSave(
    document: vscode.TextDocument,
    session: RemoteEditSession,
    config: ProjectConfig,
    { name: serverName, server }: { name: string; server: ProjectServer },
    fileName: string,
    interactive: boolean,
    keepMark: number
  ): Promise<void> {
    // Bound to the file's own server: the conflict prompt below can stay open
    // while the default server changes (register B-01).
    const connection = this.dependencies.connection.forServer(session.serverId);
    const conflict = await this.checkForConflict(document, session, serverName, fileName, interactive);
    if (conflict.outcome !== 'proceed') {
      await this.logHistory(config, session, serverName, document, 'cancelled');
      return;
    }

    if (uploadReplacesLinks(server.type)
      && !(await this.mayReplaceLink(document, session, serverName, fileName, interactive))) {
      await this.logHistory(config, session, serverName, document, 'cancelled');
      return;
    }

    if (config.backupBeforeOverwrite && conflict.remoteExists) {
      // A failure here propagates and aborts the upload: overwriting after
      // silently skipping the promised backup would defeat the setting.
      const remoteBytes = conflict.remoteBytes ?? await connection.downloadFile(session.remotePath, { interactive });
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (workspaceRoot) {
        await BackupService.writeBackup(session.remotePath, remoteBytes, serverName, workspaceRoot);
      }
    }

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Uploading ${fileName} to ${serverName}...`,
        },
        () => connection.uploadFile(document.uri.fsPath, session.remotePath, { interactive })
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      await this.logHistory(config, session, serverName, document, 'failed', message);
      throw err; // handleSave shows the visible error
    }

    // The server has the bytes now: an ordinary temporary copy again, unless
    // a newer save has marked it in the meantime.
    privateTempDirectory.release(document.uri.fsPath, keepMark);

    await this.refreshSessionBaseline(document, session);
    vscode.window.setStatusBarMessage(`$(check) Uploaded ${fileName} → ${serverName}`, 3000);
    await this.logHistory(config, session, serverName, document, 'success');
  }

  // FTP only (register B-03). True when the target is no link, or the user
  // agrees to lose it. A background save never asks.
  private async mayReplaceLink(
    document: vscode.TextDocument,
    session: RemoteEditSession,
    serverName: string,
    fileName: string,
    interactive: boolean
  ): Promise<boolean> {
    const connection = this.dependencies.connection.forServer(session.serverId);
    const links = await findLinks(
      directory => connection.listDirectory(directory, { interactive }),
      [session.remotePath]
    );
    if (links.size === 0) {
      return true;
    }
    const explanation = `${fileName} is a link on "${serverName}", and FTP cannot write to its target.`;
    if (!interactive) {
      vscode.window.showWarningMessage(
        `FileFerry: ${explanation} It was NOT uploaded. Save it by hand to decide. ` +
        `Your edits are saved locally at ${document.uri.fsPath}.`
      );
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      explanation,
      {
        modal: true,
        detail: `Uploading replaces the link with a regular file. Your edits are saved locally at ${document.uri.fsPath}.`,
      },
      'Replace Link'
    );
    return choice === 'Replace Link';
  }

  private async checkForConflict(
    document: vscode.TextDocument,
    session: RemoteEditSession,
    serverName: string,
    fileName: string,
    interactive: boolean
  ): Promise<ConflictCheckResult> {
    const connection = this.dependencies.connection.forServer(session.serverId);

    // Fail closed (D4): an unreadable mtime is a suspected conflict, never
    // "no conflict". Precedent: the v0.9.0 NaN-mtime bug silently disabled
    // the file-date guard. NaN never compares equal, so it lands on the
    // suspected path below. A verification refusal is NOT a suspected
    // conflict though — it must propagate to the fail-fast warning, not
    // raise the conflict modal from a background save.
    let remoteStat: { mtime: Date } | null = null;
    let statFailed = false;
    try {
      remoteStat = await connection.statRemote(session.remotePath, { interactive });
    } catch (statError: unknown) {
      if (statError instanceof InteractionRequiredError) {
        throw statError;
      }
      statFailed = true;
    }

    if (!statFailed && remoteStat === null) {
      const choice = await vscode.window.showWarningMessage(
        `${fileName} was deleted on "${serverName}" since you opened it.`,
        {
          modal: true,
          detail: `Uploading will recreate it. Your edits are saved locally at ${document.uri.fsPath}.`,
        },
        'Upload Anyway'
      );
      return choice === 'Upload Anyway'
        ? { outcome: 'proceed', remoteExists: false }
        : { outcome: 'cancelled', remoteExists: false };
    }

    const remoteMtimeMs = remoteStat ? remoteStat.mtime.getTime() : Number.NaN;

    // Both timestamps are readings of the SAME remote clock, so the server's
    // skew (timeOffsetMs) cancels out of the comparison. Any difference is
    // suspicious — including mtime moving backwards: a restored backup is
    // still someone else's change.
    //
    // Known gaps, accepted for v1:
    //  - FTP mtime (MDTM) is second-granular, a weaker guarantee than SFTP:
    //    an edit landing in the same second as the baseline is invisible to
    //    the mtime check (the sha256 check below still catches it whenever
    //    anything DID move the mtime).
    //  - A remote edit that preserves mtime exactly (rsync -t, a restore that
    //    resets timestamps) is invisible entirely; catching it would cost a
    //    full download on every save.
    if (!statFailed && remoteMtimeMs === session.downloadedMtimeMs) {
      return { outcome: 'proceed', remoteExists: true };
    }

    // Suspected conflict — confirm against the content before prompting: a
    // merely-touched file (same bytes, new mtime) uploads without a prompt.
    // This is also what keeps FTP's coarse mtime workable.
    let remoteBytes: Buffer | undefined;
    try {
      remoteBytes = await connection.downloadFile(session.remotePath, { interactive });
      const remoteSha256 = crypto.createHash('sha256').update(remoteBytes).digest('hex');
      if (remoteSha256 === session.sha256) {
        return { outcome: 'proceed', remoteExists: true, remoteBytes };
      }
    } catch (downloadError: unknown) {
      if (downloadError instanceof InteractionRequiredError) {
        throw downloadError;
      }
      // content unreadable too — prompt without a diff option
    }

    const message = statFailed || Number.isNaN(remoteMtimeMs)
      ? `Could not verify whether ${fileName} changed on "${serverName}" since you opened it.`
      : `${fileName} changed on "${serverName}" since you opened it (remote modified ${remoteStat!.mtime.toISOString()}).`;
    const choices = remoteBytes ? ['Overwrite', 'Show Diff'] : ['Overwrite'];

    const choice = await vscode.window.showWarningMessage(
      message,
      {
        modal: true,
        detail: `Overwriting will discard that change. Your edits are saved locally at ${document.uri.fsPath}.`,
      },
      ...choices
    );

    const remoteExists = remoteBytes !== undefined || !statFailed;
    if (choice === 'Overwrite') {
      return { outcome: 'proceed', remoteExists, remoteBytes };
    }
    if (choice === 'Show Diff' && remoteBytes) {
      await this.showConflictDiff(document, remoteBytes, serverName, fileName);
      return { outcome: 'diff-shown', remoteExists, remoteBytes };
    }
    return { outcome: 'cancelled', remoteExists, remoteBytes };
  }

  private async showConflictDiff(
    document: vscode.TextDocument,
    remoteBytes: Buffer,
    serverName: string,
    fileName: string
  ): Promise<void> {
    const extension = path.extname(document.uri.fsPath);
    const conflictTempPath = path.join(
      path.dirname(document.uri.fsPath),
      `${path.basename(document.uri.fsPath, extension)}.conflict${extension}`
    );
    await fs.writeFile(conflictTempPath, remoteBytes);
    await vscode.commands.executeCommand(
      'vscode.diff',
      vscode.Uri.file(conflictTempPath),
      document.uri,
      `${fileName}: on "${serverName}" ↔ your edits`
    );
  }

  private async refreshSessionBaseline(
    document: vscode.TextDocument,
    session: RemoteEditSession
  ): Promise<void> {
    // The remote now holds this save's bytes, so BOTH baselines must move: a
    // stale sha256 would flag the next merely-touched save as a conflict
    // (the hash check would compare the remote against pre-edit content).
    let downloadedMtimeMs = Number.NaN; // NaN fails closed; the hash check rescues
    try {
      const remoteStat = await this.dependencies.connection.forServer(session.serverId).statRemote(session.remotePath);
      if (remoteStat) {
        downloadedMtimeMs = remoteStat.mtime.getTime();
      }
    } catch {
      // keep NaN
    }

    let sha256 = ''; // never matches — fails closed
    try {
      const savedBytes = await fs.readFile(document.uri.fsPath);
      sha256 = crypto.createHash('sha256').update(savedBytes).digest('hex');
    } catch {
      // keep ''
    }

    this.dependencies.registry.register(document.uri.fsPath, {
      ...session,
      downloadedMtimeMs,
      sha256,
    });
  }

  private async logHistory(
    config: ProjectConfig,
    session: RemoteEditSession,
    serverName: string,
    document: vscode.TextDocument,
    result: UploadHistoryEntry['result'],
    error?: string
  ): Promise<void> {
    // Best-effort: a history failure must never mask a completed upload.
    try {
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const historyMaxEntries = config.historyMaxEntries ?? 10000;
      if (!workspaceRoot || historyMaxEntries <= 0) {
        return;
      }
      const historyService = new UploadHistoryService(workspaceRoot, historyMaxEntries);
      await historyService.log([{
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        serverId: session.serverId,
        serverName,
        localPath: document.uri.fsPath,
        remotePath: session.remotePath,
        action: 'upload',
        result,
        ...(error !== undefined ? { error } : {}),
        trigger: 'remote-edit',
      }]);
      await historyService.enforceRetention();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.dependencies.output.appendLine(`[remote-edit] Failed to write upload history: ${message}`);
    }
  }
}
