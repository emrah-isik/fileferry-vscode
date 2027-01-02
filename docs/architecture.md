# FileFerry Architecture

This document covers the nine key design decisions that shape FileFerry's codebase.

---

## 1. Two-Tier Data Model

FileFerry separates concerns across two storage layers:

```text
SSH Credentials  (global, per VS Code install)
      │  referenced by credentialId (UUID)
      ▼
Project Config  (per workspace, .vscode/fileferry.json)
```

**SSH Credentials** (`globalStorageUri/credentials.json`) store connection details: host, port, username, auth method, optional private key path or agent socket path, an optional `useSshConfig` flag (the host is an `~/.ssh/config` alias, resolved at connect time), and an optional ordered `jumpHosts` list of other credential ids (first hop → last hop before the target; flat: validation rejects nesting from both sides, self-reference, and dangling ids). Secret fields (password, passphrase) are never in this file; they live in the OS keychain.

**Project Config** (`.vscode/fileferry.json`) is workspace-local. It contains:

- `defaultServerId`: UUID of the active server
- `uploadOnSave`: optional per-project toggle; a server's own optional `uploadOnSave` overrides it while that server is the default (feature 35a). `resolveUploadOnSave(config, server)` (`src/services/uploadOnSaveResolution.ts`) is the one place the rule lives; `UploadOnSaveService`, the status bar, and the toggle command all read the default server's resolution from it
- `dryRun`: optional toggle (defaults to `false`); when true, upload commands resolve paths and report the plan but skip all transfers and connections
- `fileDateGuard`: optional toggle (defaults to `true`); when false, skips the remote mtime check before upload
- `backupBeforeOverwrite`: optional toggle (defaults to `false`); when true, downloads remote files to `.vscode/fileferry-backups/` before uploading
- `backupRetentionDays`: optional number (defaults to `7`); days to keep backup folders before cleanup deletes them
- `backupMaxSizeMB`: optional number (defaults to `100`); max total backup size in MB; oldest folders are deleted until under the limit
- `historyMaxEntries`: optional number (defaults to `10000`); max entries in the upload history JSONL file; set to `0` to disable history logging
- `servers`: a map of display names to `ProjectServer` objects

Each `ProjectServer` holds its UUID (`id`), protocol (`type`), credential reference (`credentialId` + human-readable `credentialName`), `rootPath`, path `mappings`, and `excludedPaths`. It contains no secrets and is safe to commit to git.

This design means credentials are configured once and shared across all projects, while server definitions (including path mappings) are specific to each project.

**A file that cannot be used is never overwritten:** `ProjectConfigManager.getConfig()` returns null both for a missing file and for one with a syntax error, so callers that start from an empty config would replace it. `saveConfig()`, the only writer, therefore refuses while `getConfigProblem()` reports a problem, and the settings panels and the vscode-sftp import show that problem on opening.

**Migration from v0.4:** On activation, if a legacy `servers.json` (global) and old-format `.vscode/fileferry.json` (binding) exist, they are merged into the new project config format automatically. The old `servers.json` is left in place but no longer read.

**Import from vscode-sftp (feature 35b):** `src/importers/vscodeSftp/` holds pure modules behind thin command glue, following the `ConfigMigration` shape (pure converter + injected dependencies). `parser` flattens the three `sftp.json` shapes (single object, array, `profiles`) into one `SftpJsonEntry` per future server, tolerates JSONC, and emits typed notices for what it drops. `mapper` turns entries into `{ config, credentials, report }` per the feature-35 field-mapping table; its only impure edges are two injected prompts (a missing password, a relative `remotePath`) where Esc skips the item. `ignoreTranslator` maps the gitignore dialect onto `excludedPaths` for the compatible subset only (plain names, simple globs, inner-slash paths prefixed with the `context`); negations, anchored, and trailing-slash rules are reported by name, never guessed. `report` renders the output-channel report and the one-line summary; `detection` decides the one-time offer (a `workspaceState` flag remembers *Not now*) and the `fileferry.vscodeSftpDetected` context key behind the Servers welcome-view hint. `commands/importFromVscodeSftp.ts` reads the file, inlines any `ignoreFile`, maps, saves credentials (keychain) before the config so no id dangles, refreshes, and reports. The import is additive: existing servers are never touched, duplicates (host + port + username + root path) are skipped, the default server is set only when none is set, and `sftp.json` is never modified. Imported `hop` chains become stored credentials with `jumpHosts` (never the `sshconfig:<alias>` synthetic path).

---

## 2. Secret Storage Strategy

Passwords and passphrases never touch the filesystem.

- **Storage**: VSCode's `SecretStorage` API (`context.secrets`) maps credential IDs to JSON blobs `{ password?, passphrase? }`. SecretStorage is backed by the OS native keychain (macOS Keychain, Windows Credential Manager, Linux libsecret).
- **Webview isolation**: `CredentialManager.getAll()` returns credentials without secret fields. The `init` message sent to webviews on load never contains passwords.
- **Transient secrets**: The SSH Credentials form sends passwords to the extension only on explicit Save or Test Connection actions, and only in those message payloads. They are never re-displayed after save.
- **Blank = keep existing**: Saving a credential with an empty password/passphrase string passes `undefined` to `CredentialManager.save()`, which skips the keychain write, leaving the previously stored secret intact.
- **Secrets are bound to their destination (R2-1).** Credential metadata (`credentials.json`) is a plain file, so anything that can write it could change `host` and have the stored password sent there. `CredentialManager.save()`, the only writer FileFerry uses (credential screen, clone, vscode-sftp import), therefore also stores the destination, `{ host, port, username, useSshConfig }`, in SecretStorage under `fileferry.credential.<id>.destination`. `getWithSecret()`, the single chokepoint every connect goes through (deploys, Remote Files, Test Connection, jump hosts, the SSH terminal), throws `CredentialDestinationChangedError` instead of returning a password or passphrase when the file no longer matches that record, and fires `onDidWithholdSecret`; `WithheldSecretWarning` (`ui/`) turns the event into one warning per credential and refusal with an **Open SSH Credentials** button; a different refusal, or one after the credential was saved, warns again even while the earlier warning is still open in the notification list. The credential screen receives `destinationChanges` (id to saved destination) with `init`, `credentialsUpdated` and `credentialSaved`, shows a notice on the affected credential, and re-reads the file on every reveal; pressing Save goes through `save()` and confirms the values shown. A credential with no stored secret (agent, unencrypted key) is never refused. Upgrade path: `migrateDestinationBindings()` runs at activation and lazily before any save or lookup; it records the destination of every credential that has none, from the file as it is then, and sets the marker `fileferry.credentialDestinations.migrated.<environment>`. SecretStorage is one store for local, WSL and Remote-SSH windows while `credentials.json` exists once per environment, so each environment is upgraded once; `<environment>` comes from `environmentIdentifier()` (remote type, storage path and, for remote windows, `/etc/machine-id`), which nothing that can only write files can change. Remote machines without a machine id and with the same storage path share an identifier, and the later ones refuse old secrets until they are confirmed. A file that cannot be read or parsed leaves the upgrade open for the next call. After the marker, a stored secret without a record is refused, so removing a record never earns a fresh one. Not bound: the protocol (it belongs to the server in `fileferry.json`), `authMethod`, key path and jump hosts; and for `useSshConfig` credentials the real host comes from `~/.ssh/config`, which this cannot cover.
- **Agent auth**: When `authMethod` is `agent`, no secrets are stored or requested at all. The SSH agent socket handles authentication.
- **Keyboard-interactive auth**: When `authMethod` is `keyboard-interactive`, no secrets are stored. Challenges are not tied to that method, though: since 18a-1a every interactive SSH connect sets `tryKeyboard`, so a server whose `AuthenticationMethods` adds `keyboard-interactive` after a key or password step gets its challenges answered through the same VS Code input prompts (see *SSH connect providers* in §7). For password credentials, one `/password/i` challenge is answered from the keychain before the user is asked.
- **Host key verification**: The trusted key of each host is a SecretStorage entry, `fileferry.knownHost.<environment>.[host]:port` (R2-1; trust is per environment, like the file), and that entry alone can make `HostKeyManager.check()` answer `trusted`; `changed` means the keychain holds a different key. `globalStorageUri/known_hosts.json` is still written on every `trust()` as a readable mirror and for downgrades, and keeps one power: a host with no entry in the file is `unknown` (the documented way to be asked again), so the file can revoke trust but never grant it (a seen removal also deletes the keychain entry, so writing the entry back restores nothing). Only a readable file revokes: while it is damaged or unreadable every host is `unknown`, and trust returns when the file does. On upgrade `migrateKnownHosts()` (at activation, and lazily before any check or trust) copies the file's entries into SecretStorage once and sets `fileferry.knownHosts.migrated.<environment>`. `trust()` writes the file before the keychain entry, so another window never sees trust without its line in the file. Two windows trusting different hosts at the same moment can still lose one line; that host is asked about again. Both JSON files are replaced atomically (`src/storage/atomicJsonFile.ts`). `HostKeyManager` takes the secret store and the environment identifier as constructor arguments. The file's format is `{ "[host]:port": { type, key, addedAt } }`; `key` is the base64 host-key blob ssh2 hands to `hostVerifier`, `type` is `ssh2.utils.parseKey(key).type` (`ssh-unknown` when unparseable, and on every entry written before 0.14.1). **Matching is on `key` alone; `type` is informational.** On first connection the user is prompted to trust the key; if a key changes, a critical warning is shown. `HostKeyManager` handles storage (checks and trusts run one at a time through an in-process promise chain); `hostKeyPrompt` handles the VS Code modal UI; `VscodeHostKeyProvider` (`src/ssh/vscodeConnectProviders.ts`) ties them together and is applied to **every** SSH connect through the provider registry (§7), not only the Remote Files panel, as in 0.14.1. Prompting is reserved for interactive connects; a background connect (`interactive: false`, §7) uses the provider's store-only `checkStored` and fails closed instead of prompting. **The `hostVerifier` passed to ssh2 must be the callback form** `(key, verify) => void`: ssh2 (`lib/client.js`) treats any non-`undefined` return value, a Promise included, as the verdict, so an `async` verifier auto-accepts before the prompt resolves (the 0.14.1 fix); `TransferService.connect`'s option type admits only that shape. Errors during the check fail closed (`verify(false)`).

---

## 3. SCM Integration

FileFerry hooks into VSCode's native Source Control panel rather than building its own file tree.

**Command registration** (`package.json`):

```json
"menus": {
  "scm/resourceState/context": [
    { "command": "fileferry.uploadSelected", "group": "fileferry@1" },
    { "command": "fileferry.uploadToServers", "group": "fileferry@2" }
  ]
}
```

**Argument shape**: When invoked from the SCM context menu, VSCode passes `(primaryResource: SourceControlResourceState, allSelected: SourceControlResourceState[])`. When invoked via keyboard shortcut (`Alt+U` / `Alt+Shift+U`), `allSelected` contains everything currently highlighted in the SCM panel.

**`ScmResourceResolver`** normalises both call shapes:

- If `allSelected` is non-empty, use it (multi-select case).
- Otherwise, fall back to `[primaryResource]` (single right-click case).
- Filter out resources where `resourceUri.fsPath` no longer exists on disk (deleted files).

Both `uploadSelected` and `uploadToServers` are hidden from the Command Palette (`"when": "false"`) to prevent accidental invocation outside the SCM/Explorer context.

---

## 4. Path Resolution

`PathResolver.resolve()` maps a local absolute path to a remote absolute path using the server's root path and the active server binding's path mappings.

**Algorithm**:

1. Convert the local absolute path to a workspace-relative path.
2. Check the exclusion patterns (`isExcludedPath` in `src/path/excludedPathMatcher.ts`): `.gitignore` rules at the workspace root, tested against the path and each of its parent folders. If any pattern matches, throw `FileExcludedError`. Use `resolveDeployable()` for a selection of several files: it returns the excluded ones in a list instead.
3. Find the mapping with the longest `localPath` prefix that matches the relative path. More-specific mappings win over catch-all `/` mappings.
4. Combine: `server.rootPath` + `mapping.remotePath` + path suffix after the mapping prefix.

**Example**:

```text
rootPath: /var/www
mappings: [{ localPath: '/', remotePath: '/html' },
           { localPath: '/public', remotePath: '/public_html' }]

local: /workspace/public/index.php
  → workspace-relative: /public/index.php
  → best match: /public (longer than /)
  → remote: /var/www/public_html/index.php
```

**Containment (both directions)**: `resolve()` throws for a local file outside the workspace, so an upload cannot build a remote path that escapes `rootPath`. `resolveLocalPath()`, the reverse mapping used by Download to Workspace and Compare with Local, returns `null` when the mapped local path would lie outside the workspace (`..` segments in the remote path or in a mapping's local side). Callers treat `null` as "no local counterpart": a download falls back to the save dialog.

If no mapping matches and there is no `/` catch-all, a `NoMappingError` is thrown and the file is skipped with a warning.

---

## 5. Webview Message Protocol

All four webview panels (Deployment Settings, SSH Credentials, Project Settings, Upload History) use the same handshake pattern:

```text
Webview boots → sends { command: 'ready' }
Extension responds → sends { command: 'init', ...data }
```

Using `ready`→`init` rather than injecting data into the HTML means the webview can always request a refresh, and the extension can send updated state without reconstructing the HTML.

**Message directions**:

| Direction | Panel | Commands |
| --------- | ----- | -------- |
| Webview → Extension | Deployment Settings | `ready`, `saveServer`, `deleteServer`, `setDefaultServer`, `cloneServer`, `saveMapping`, `deleteMapping`, `confirmDiscardMappings` (`{ next }`, the navigation to carry out if the user confirms), `testConnection`, `browseDirectory`, `openCredentials` |
| Extension → Webview | Deployment Settings | `init` (`{ config, credentials }`, optionally `selectedServerId` to preselect; Edit Server passes the clicked one), `selectServer` (`{ id }`, the same when the panel is already open), `configUpdated` (`{ config }`), `credentialsUpdated`, `testResult`, `validationError`, `discardMappingsConfirmed` (`{ next }` echoed back), `directorySelected`, `browseDone`, `browseError` |
| Webview → Extension | SSH Credentials | `ready`, `saveCredential`, `deleteCredential`, `cloneCredential`, `testConnection`, `browsePrivateKey` |
| Extension → Webview | SSH Credentials | `init` (optionally `{ selectedId }` to preselect; Deployment Settings' Manage… link passes the server's current credential), `selectCredential` (switches selection when the panel is already open), `credentialSaved`, `credentialDeleted`, `testResult` (a jump-host failure additionally carries `{ hopIndex, hopHost }` so the webview can name the failing hop, 18a-2b), `validationError`, `warning`, `privateKeySelected` |
| Webview → Extension | Project Settings | `ready`, `toggleDryRun`, `toggleUploadOnSave`, `toggleFileDateGuard`, `toggleBackupBeforeOverwrite`, `setBackupRetentionDays`, `setBackupMaxSizeMB` |
| Extension → Webview | Project Settings | `init` (`{ config }`), `configUpdated` (`{ config }`) |
| Webview → Extension | Upload History | `ready`, `filter` (`{ serverId?, result?, search?, trigger? }`; `search` matches local and remote paths), `clear` |
| Extension → Webview | Upload History | `init` (`{ entries, servers }`), `filtered` (`{ entries }`), `cleared`. Each entry carries a computed `displayPath` (`historyDisplayPath`: the remote path for `remote-edit`, `remote-create` and `remote-duplicate`, whose `localPath` is a temporary copy; otherwise the local path) |

**Validation flow**: All validation runs in the extension process (pure `src/utils/validation.ts` functions with no VSCode dependencies). The webview receives `{ command: 'validationError', errors: { [field]: message } }` and renders inline field errors. This keeps the webview thin and ensures validation logic is unit-testable without a webview environment. Two invariants, both from issue #14: (1) the webview's error router must place **every** key: named fields go to their slot, `mappings[i].localPath|remotePath` under that row, `excludedPaths[i]` under that field, and anything unrecognised into the owning tab's banner (an allowlist silently dropped the mapping errors up to 0.14.1); (2) user-typed mappings pass through `normalizeMappings` (leading `/` added, trimmed, empty = `/`) **before** `validateMappings`, on both `saveMapping` and `saveServer`; the two routes must never disagree on what is valid.

**CSP**: All four panels use `default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'`: no inline scripts, no external resources, bundled JS loaded via nonce.

The Deployment Settings panel additionally carries the hook-secrets messages (`storeSecret`, `deleteSecret`, `renameSecret` → `secretsUpdated`/`secretError`): secret *names* flow to the webview for the missing-secret indicators, secret *values* only ever flow inward on an explicit store.

The SSH Credentials panel's jump-host picker (18a-2b) needs no messages of its own: `init` already carries every credential's `jumpHosts`, the webview keeps the picker edits as a per-selection draft (mirroring `validateSshCredential`'s chain rules for eligibility), and the draft rides out in the ordinary `saveCredential`/`testConnection` payloads. Ids are stored, names are display-only.

---

## 6. Singleton Panel Pattern

All four webview panels (`DeploymentSettingsPanel`, `SshCredentialPanel`, `ProjectSettingsPanel`, `UploadHistoryPanel`) use a static singleton pattern:

```typescript
class DeploymentSettingsPanel {
  private static currentPanel: DeploymentSettingsPanel | undefined;

  static createOrShow(context, deps): void {
    if (DeploymentSettingsPanel.currentPanel) {
      DeploymentSettingsPanel.currentPanel.panel.reveal(column);
      return;
    }
    // create new panel...
    DeploymentSettingsPanel.currentPanel = new DeploymentSettingsPanel(...);
  }

  dispose(): void {
    DeploymentSettingsPanel.currentPanel = undefined;
    this.panel.dispose();
    // clean up disposables...
  }
}
```

**Why**: VSCode allows multiple webview panels of the same type to exist simultaneously, which would result in duplicate settings tabs. The singleton ensures there is at most one instance of each panel open at any time.

**Cross-panel navigation**: The "Manage Credentials" button in Deployment Settings sends `{ command: 'openCredentials' }` to the extension, which calls `vscode.commands.executeCommand('fileferry.openCredentials')`. This keeps the two panels decoupled: neither panel holds a reference to the other.

**`retainContextWhenHidden: true`**: All four panels keep their JavaScript state alive when the tab is hidden. This preserves in-progress form edits when the user briefly switches tabs.

---

## 7. TransferService Abstraction

FileFerry supports multiple protocols (SFTP, FTP, FTPS) through a shared `TransferService` interface:

```typescript
interface TransferService {
  readonly connected: boolean;
  connect(target: ConnectTarget, credentials, options?): Promise<void>;
  uploadFile(localPath, remotePath, options?: { newFileMode?: number; expectedSha256?: string }): Promise<void>;
  inspectTargets(remotePaths): Promise<Map<string, RemoteTarget>>; // throws when it cannot tell
  get(remotePath): Promise<Buffer>;
  listDirectory(remotePath): Promise<Array<{ name: string; type: string }>>;
  listDirectoryDetailed(remotePath): Promise<FileEntry[]>;
  resolveRemotePath(remotePath): Promise<string>;
  statType(remotePath): Promise<'d' | '-' | null>;
  stat(remotePath): Promise<{ mtime: Date } | null>;
  mkdir(remotePath, recursive?): Promise<void>;
  exists(remotePath): Promise<boolean>;
  deleteFile(remotePath): Promise<void>;
  deleteDirectory(remotePath): Promise<void>;
  rename(oldPath, newPath): Promise<void>;
  chmod(remotePath, mode): Promise<void>;
  disconnect(): Promise<void>;
}
```

**Implementations**: `SftpService` wraps `ssh2-sftp-client` for SSH-based transfers. `FtpService` wraps `basic-ftp` for plain FTP, FTPS with explicit TLS, and FTPS with implicit TLS.

**Factory**: `createTransferService(type: ServerType)` returns the correct implementation based on the server's protocol type. All consumers (upload orchestrator, backup service, file date guard, diff service, remote browser) use this factory instead of instantiating a specific service directly.

**Connect payload**: `connect()` takes a `ConnectTarget` (`src/connectTarget.ts`), the credential's connection fields plus the *server's* `type`, which a credential does not carry (a credential is reusable across servers; the protocol belongs to the server). Every call site builds it with `toConnectTarget(credential, server.type)` rather than hand-assembling an object, and the interface requires `type`, so a bare `SshCredentialWithSecret` no longer type-checks as a payload. `FtpService.connect` decides its TLS mode from `type` (`ftps` → explicit, `ftps-implicit` → implicit); `SftpService.connect` ignores it. Before the feature 35 pre-work most paths passed the credential straight through, so `ftps` / `ftps-implicit` servers dialed with `secure: false` everywhere except the Servers-tree Test Connection.

**Remote command execution is deliberately NOT on the interface.** Only SSH transports can exec, so `RemoteCommandRunner` (`execCommand`) is a separate capability implemented by `SftpService` alone; callers narrow with the `canExec()` type predicate; the ssh2 `Client` it execs on comes from `getRawClient()` (`src/ssh/rawClient.ts`), the single typed accessor for ssh2-sftp-client's unpublished `.client`. `execCommand` returns stdout, stderr, and the raw exit code without judging success; hook failure is decided on **exit code only**, never on stderr (servers print MOTD/banners to stderr on success). Deploy hooks (feature 27) are its only consumer; the SSH terminal (feature 20) deliberately does not go through it: it opens no SFTP session at all but dials its own raw client and execs on that (see *SSH terminal* below).

**Protocol-specific constraints**:

- FTP/FTPS only supports password authentication, and cannot use jump-host chains (they are SSH tunnels). The Deployment Settings webview filters the credential dropdown to password-only, chain-free credentials when an FTP protocol is selected; `validateProjectServer` rejects the combination at save time, `handleTestConnection` pre-checks it before dialing, and `FtpService.connect` (the last line of defence against a hand-edited config) warns through the registry's `warn` sink and connects directly rather than silently ignoring the chain (Q9/M7).
- Host key verification applies to every SSH connection: SFTP sessions (`SftpService.connect()` takes the `HostKeyProvider` from the registry below unless the caller passes an explicit `hostVerifier`), jump-host dials, and the SSH terminal's raw client (the latter two through `createCredentialDialer`). FTP/FTPS have no SSH host key and pass nothing.
- `FileEntry` is a protocol-agnostic type (`{ name, type, size, modifyTime, mode? }`) that replaces the ssh2-specific `SftpClient.FileInfo` across the codebase. `mode` is the listing-derived octal permission string (`"644"`), always present on SFTP, only for unix-style listings on FTP; consumers must not assume it.
- FTP `mkdir` is basic-ftp's `ensureDir`: it always creates missing parents *and* changes the client's working directory, acceptable only because every FileFerry remote path is absolute and callers pre-check collisions with `exists()`.
- **Complete uploads (SFTP).** A resolved `put()` does not prove that the data was stored: when the server refuses a write (disk or quota full), ssh2 closes the write stream without an error. `SftpService.uploadFile` therefore compares the size of the temporary file with the local file before the rename, and fails with *Upload incomplete* instead of replacing the live file; the direct-overwrite fallback is checked afterwards. A server that reports no size is accepted. FTP servers report this case themselves.
- **Upload mode (SFTP).** `SftpService.uploadFile` always names the mode of the file it writes: the mode of the file it replaces (one `lstat` before the upload, plus the resolution below when it is a link), otherwise `options.newFileMode`, otherwise `0o644`. It must, because ssh2's SFTP write stream applies its mode with an explicit chmod and defaults to `0o666`, which the server's umask does not narrow. The remote duplicate passes the source's listing mode as `newFileMode`. `FtpService.uploadFile` ignores the option; the FTP server decides.
- **Remote links (SFTP).** The rename that ends an upload would replace a symbolic link by a regular file. `SftpService.resolveUploadTarget` therefore follows a link with `realPath` and writes, temporary file included, next to the real file; the connect log names it. A broken link and a link to a folder throw before anything is written. A server that does not resolve the link gets a direct overwrite through it.
- **Remote links (FTP).** `services/remoteLinks.ts` finds links among the targets from one listing per folder, for every protocol but SFTP. Deliberate uploads ask (`UploadConfirmation.confirmReplaceLinks`, never suppressed), background uploads skip the file (`remote-link` outcome of `autoUploadFile`).
- Honest failures: `FtpService.chmod` propagates `SITE CHMOD` rejections (the deploy path best-efforts at its own call site), and an **empty** FTP listing is verified with a `cd` probe: some servers report permission-denied directories as empty, which would otherwise let a recursive copy silently skip a subtree.

**SSH connect providers** (`src/ssh/connectProviders.ts`, vscode-free; implementations in `src/ssh/vscodeConnectProviders.ts`, registered once from `extension.ts`):

- `connectProviderRegistry` is set once at activation with a `KeyboardInteractiveProvider` (`prompt(request, context) → string[] | null`, `null` = cancelled), a `HostKeyProvider` (`verify(target, key, context, verdict): void`, **callback form only**, the same ssh2 contract as `hostVerifier`; an `async` implementation would auto-accept), and a `log` sink. `SftpService.connect()` uses them for every connect whose `options` carry no explicit `hostVerifier` / `keyboardInteractive` (explicit wins), so no call site wires prompt UI. `sftpService.ts` still imports no `vscode`.
- Whether a connect may raise UI is the caller's call: `connect(server, credentials, { interactive })` (default `true`; on the `TransferService` interface, threaded through `FileDateGuard.check`/`partitionByNewerLocal`, `BackupService.backup`, `UploadOrchestratorV2.upload`, and `RemoteBrowserConnection.ensureConnected`). **Interactive** (a provider must also be present for prompts to exist): `tryKeyboard: true` for *every* auth method (ssh2 never attempts keyboard-interactive otherwise, so a `publickey,keyboard-interactive` server could not authenticate) and `readyTimeout: 0` (ssh2's timer spans the whole auth phase and would kill a TOFU modal or an OTP typed from a phone). Instead a `PrePromptTimer` (20 s) guards only the stretch before the first prompt opens (`context.promptOpened()` cancels it); the connect is raced against it and against a cancelled prompt, and the client is ended on either.
- **`interactive: false` never prompts but still verifies** (18a-1b): the host key goes through the provider's `checkStored(target, key)` (a store-only lookup that never writes) and an `unknown`/`changed` verdict fails the connect closed with `HostNotTrustedError` (`src/ssh/connectErrors.ts`, vscode-free); a keyboard-interactive credential fails before dialing with `VerificationRequiredError`; `tryKeyboard: false`, ssh2's default `readyTimeout`, no timer, and the explicit `hostVerifier`/`keyboardInteractive` options are ignored too. Both errors extend `InteractionRequiredError`, which the background callers recognise: upload-on-save and the watcher (both of upload-on-save's connections), `files.autoSave`-driven remote-edit saves, and the Remote Files tree's no-gesture root render; the first three surface the shared non-modal warning (`src/ui/verificationRequiredWarning.ts`, with a *Test Connection* button), the tree shows a *Host not verified, click to connect* placeholder row whose click goes through `resume()` and is therefore an interactive render. Connects with no providers registered (unit tests) also keep ssh2's defaults and `tryKeyboard: false`.
- `createKeyboardInteractiveListener` builds the per-session `keyboard-interactive` listener. ssh2 emits one event per `USERAUTH_INFO_REQUEST`, so a PAM stack yields several *rounds*; the listener counts them and **coalesces per `(user@host:port, round, prompt texts)`** through the registry's `KeyboardInteractiveCoordinator`: concurrent connects hitting the same round of the same challenge await the one open prompt; a round-2 prompt never receives a round-1 answer. A cancelled shared prompt aborts every waiter. When the server repeats an identical prompt after a *replayed* answer (TOTP servers reject reuse) the session is re-prompted once, directly; a third identical prompt is answered empty so ssh2 fails the auth cleanly. Password credentials answer one `/password/i` challenge from the keychain first. ssh2's default auth handler offers keyboard-interactive exactly **once** per connection, so a rejected silent keychain answer would otherwise consume the only attempt before the user sees anything ("All configured authentication methods failed"); `connect()` therefore reconnects once with the auto-answer disabled when an auth failure follows a keychain answer that never showed a prompt: at most one retry, never after the user actually typed. The retry offers **keyboard-interactive only** (no password auth): the password is known-rejected, and stock Ubuntu sshd (`UsePAM`) kills the connection after a successful keyboard-interactive auth that follows a failed password auth on the same connection (reproduced with the OpenSSH CLI itself).
- Route/prompt lines go to the plain `FileFerry` output channel with an `[ssh]` prefix. That channel is **not** secret-masked, so the log receives target, round and outcome only, never an answer or password.

**`~/.ssh/config` and route resolution** (`src/ssh/SshConfigResolver.ts`, `src/ssh/routeResolution.ts`, `src/ssh/routeDescription.ts`, all vscode-free; feature 19 + 18b):

- `resolveHostAlias(alias, deps)` parses the user's SSH config with OpenSSH's *first obtained value wins* rule over `Host` blocks (`*`/`?` patterns) and returns `HostName`/`Port`/`User`/`IdentityFile` (tilde-expanded) plus, since 18b, the raw `ProxyJump` (absent for `none`) and `ProxyCommand` values, only one of the two, whichever the block specifies first, as OpenSSH does. A `Match` line ends the preceding `Host` block and is otherwise not evaluated (M6); `Include` is unsupported. `applySshConfig(credential, resolved)` is the pure merge (config wins, credential value is the fallback, the alias stays the host when there is no `HostName`). `ResolverDeps` (config path, home dir, file reader, local user) is how tests inject a config; production passes nothing.
- `resolveChain(alias, deps)` turns the alias's `ProxyJump` into `ResolvedHop[]` in connect order (Q4): each token (`[user@]host[:port]`, comma lists, bracketed IPv6) is looked up as its own `Host` block (its own `ProxyJump` is followed first, recursively), a literal user/port overrides the block's, a hop with no user anywhere gets the local login name (OpenSSH behaviour), the chain is capped at `MAX_PROXY_JUMP_HOPS` (8), and an alias cycle throws `SshConfigChainError`. A hop whose block carries a `ProxyCommand` is returned with it attached so callers can warn.
- `resolveRoute(credential, deps)` is the single decision every consumer makes: no `useSshConfig` → the credential's `jumpHosts` (credential ids); otherwise `applySshConfig` on the target and, when the credential has explicit `jumpHosts`, those (a `ProxyJump` on the alias is *ignored* and produces a note, Q5-1), else the `ProxyJump` chain (`ResolvedHop`s). `ProxyCommand` hosts (target or hop) are collected; `reportRouteNotices(route, providers)` logs each note and warns about each `ProxyCommand` host **once per extension session** through the registry `warn` sink, never executed (Q5-2). `SftpService.connect()` and `SshTerminal.connect()` both go through this pair (and accept `sshConfig: ResolverDeps` for tests), so a server is reached the same way by a deploy and by a terminal. `describeRoute(credential, credentials, deps)` renders the same decision as `local → hop… → target` for the Servers tooltip and the terminal banner (explicit hops by credential, a deleted one as `(missing jump host)`, config hops by resolved `user@host:port`, or the chain error in parentheses); the credential-panel summary (`describeResolution`, now given the credential's `jumpHosts`) shows the route, the explicit-wins note, and `ProxyCommand` notes.

**Jump-host chains** (`src/ssh/chainConnect.ts` + `src/ssh/JumpHostPool.ts`, both vscode-free, 18a-2a):

- When the resolved route has hops, `SftpService.connect()` calls `chainConnect(target, hops)` with `ChainHop[]`, each entry a credential id or a `ResolvedHop` from `ProxyJump` (18b). A credential id is looked up through the registry's `jumpHosts.resolveCredential` and, when that hop credential itself opts into `~/.ssh/config`, resolved independently with `applySshConfig` (R8-5; a `ProxyJump` on the *hop's* alias is logged as ignored: chains are flat, Q3). A config-derived hop is never stored: it becomes a synthetic `SshCredentialWithSecret` for this dial only, pooled under `sourceId` `sshconfig:<alias>` (so `evictBySourceId` never matches it, while the canonical `user@host:port` pool key still dedupes it against a stored credential for the same host), with its auth chosen per Q15: `IdentityFile` → key auth; else `resolveAgentSocket()` → agent; else keyboard-interactive through the registry provider (ssh2's default auth handler tries these in that order on one connection, and `tryKeyboard` is on for interactive dials); a background (`interactive: false`) dial then fails before dialing with `VerificationRequiredError` like any prompt-only hop, and with no prompt provider at all the chain fails with `hop N (<alias>): no IdentityFile, no agent, add IdentityFile or define it as a FileFerry credential`. An *All configured authentication methods failed* on a config hop carries a hint naming the three things such a hop can authenticate with. Every hop is leased from the pool, each hop *N*+1 dials over a fresh `forwardOut('127.0.0.1', 0, next.host, next.port)` from hop *N*, and the last hop's forward to the target becomes the `sock` that `ssh2-sftp-client.connect()` passes to ssh2 untouched (verified pass-through, no raw-client fallback). Hop clients are raw `ssh2.Client`s owned by the chain layer; each dial registers its own keyboard-interactive listener and host verifier honouring the same `interactive` flag as the target connect (interactive: provider `verify` + the pre-prompt timer; background: store-only `checkStored`, failing closed with `HostNotTrustedError`, and a keyboard-interactive hop fails before dialing with `VerificationRequiredError`). The keychain-retry constraint applies per hop too: after a rejected silent keychain answer the re-dial drops the known-rejected password and asks the user.
- Failures wrap in `HopConnectError { hopIndex, hopHost, cause }` (a refused forward to the target is attributed to the last hop; that is where `AllowTcpForwarding`/`PermitOpen` live); `SftpService` re-throws an `InteractionRequiredError` cause directly so the 18a-1b background fail-fast handling works through chains. The route is logged once per connect (`[ssh] route: local → …`), never with secrets.
- **`JumpHostPool`** shares live *hop* connections only (target sessions are never pooled): ref-counted leases keyed by canonical `user@hostname:port` after resolution (hostname lowercased; two credentials resolving to the same key share the first-connected client, logged). Concurrent acquires share one in-flight dial: a cancelled prompt rejects every waiter, an auth failure gives each waiter one retry of its own, and a jump host that closes the connection during the login (its login grace time ended) rejects every waiter. Pooled hops set `keepaliveInterval: 15000` / `keepaliveCountMax: 3`; an unexpected close/error evicts the connection and fires `onDidEvict(key)`; a failed `forwardOut` evicts and reconnects **once** (which may legitimately re-prompt the bastion's MFA, logged `re-authenticating to <hop>`) before retrying the forward. A forward the jump host itself refuses (ssh2 reports a numeric `reason`: target port closed, `PermitOpen`) is not retried and leaves the shared connection open, because other sessions may be using it. The singleton lives in `extension.ts` and reaches the connect path through the registry's `jumpHosts` entry (pool + hop-credential resolver: `CredentialManager.getWithSecret` needs the VS Code context, `chainConnect` must not).
- **Connection lifetime**: deploy sessions stay per-operation (connect, transfer, disconnect) and the Remote Files panel keeps its 5-minute idle session, but the *hops under them* outlive them: the last release starts a 5-minute idle timer, so a bastion password/OTP is asked once per idle window rather than once per session. `drain()`, wired to `FileFerry: Disconnect Remote Browser` via `src/commands/disconnectRemoteBrowser.ts` (18a-2b, no separate command), closes idle hops immediately and marks held hops close-on-last-release; it never cuts a hop under a live session (a deploy, the panel, or an open SSH terminal).
- **Credential changes propagate** (18a-2b, H3): `CredentialManager` fires `onDidChange({ id, kind: 'save' | 'delete' })` after every write, the single source of change events, so programmatic saves (the future importer) behave like panel edits. Subscribers, wired in `extension.ts`: the pool's `evictBySourceId(id)` closes hops dialed with the changed credential (this one **does** fire `onDidEvict`, unlike drain/idle closes: live holders' tunnels just died); `RemoteBrowserConnection` drops a session whose own credential changed and aborts an in-flight connect using it; and the extension-level `credentialsChangedEmitter` (now a thin void adapter over the manager event; `SshCredentialPanel` no longer reports changes itself) refreshes the Servers view and Deployment Settings.
- **`onDidEvict` consumers** (Q34): `RemoteBrowserConnection` records its session's hop pool keys at connect, read from `SftpService.routeKeys` (`ChainConnectResult.hopKeys`, the keys actually dialed, config-derived hops included, 18b) rather than recomputed from the credential list; on a matching eviction it fires `onDidLoseRoute`, and `RemoteBrowserProvider` drops the panel to its existing Disconnected/click-to-reconnect state. Short-lived sessions just fail with `HopConnectError`; `SshTerminal` (feature 20) is the second consumer; see *SSH terminal* below.
- **Cancellable connects** (18a-2b §I wedge fix): `connect()` accepts `options.signal` (an `AbortSignal`); aborting rejects the connect with `ConnectionCancelledError`, ends the client, releases chain leases, and, via `PromptContext.signal` → the keyboard-interactive provider → a `CancellationToken` on the input box, dismisses an open prompt (`ignoreFocusOut` would otherwise keep it alive). `chainConnect` races every acquire/forward against the signal and releases a lease that settles after the race. `RemoteBrowserConnection` uses this to guard its single shared connection: overlapping `ensureConnected` calls join one in-flight connect, and a default-server change, credential change, suspend, or disconnect aborts it; previously a connect parked on an open MFA prompt (chain phase, `connected` still false) survived the switch and wedged every later panel render until Reload Window.
- Accepted quirk (R8-14): hops are verified by `host:port` as typed, so two *different* private hosts that share an IP behind different bastions collide in the trust store exactly as they would in OpenSSH's `known_hosts`: the second one triggers the changed-key warning.

**SSH terminal** (`src/terminal/SshTerminal.ts`, `src/commands/openSshTerminal.ts`, `src/ssh/dialClient.ts`, feature 20):

- `SshTerminal` implements `vscode.Pseudoterminal`. `open(dims)` writes the banner (`Connecting to <server> via <route>…`) at once and dials in the background: only then is the credential loaded with its secret, its route resolved (`resolveRoute`, `~/.ssh/config` applied and its `ProxyJump` chain, explicit jump hosts winning, notices reported, 18b), and `dialClient` asked for a raw ssh2 `Client`; the terminal never opens an SFTP session, so `getRawClient`/`execCommand` are not involved. The shell runs as `client.exec("cd -- '<path>' 2>/dev/null; exec \"${SHELL:-/bin/sh}\" -l", { pty: { term: 'xterm-256color', rows, cols } })` (R7: an exec session, not `shell()` plus a written `cd`; no banner race, no echoed command; the trade-off, documented in the guide, is that sshd skips MOTD and `~/.ssh/rc` for exec sessions and the command is POSIX-only). The path is single-quoted (`'` → `'\''`). `initialDimensions` may be `undefined` → 80×24 (R8-13); `setDimensions` → `setWindow`. Output goes through a per-stream `StringDecoder` so a multi-byte character split across chunks survives. `'exit'` records the status and `'close'` fires `onDidClose(code ?? 1)` at once (Q29); a dismissed prompt or any dial failure writes the message plus *Press any key to close this terminal* and delivers exit code 1 on the next keypress (R8-12, deferred: VS Code disposes an extension terminal the instant `onDidClose` fires, so an immediate close hid the message, manual §K finding); closing the tab aborts an in-flight dial through the terminal's own `AbortSignal` (input boxes are dismissed, host-key modals are not; accepted, the late verdict lands on a rejected dial).
- `dialClient(credential, { interactive, signal, openSock? })` is the vscode-free raw dial. It reuses the hop dialer (`createCredentialDialer`, exported from `chainConnect.ts`, the pool's `JumpHostDialer` generalised to take an `openSock` thunk instead of a pool handle), so a direct or chained target gets the registry's keyboard-interactive listener and host verifier, `DEFAULT_ALGORITHMS`, `tryKeyboard` + `readyTimeout: 0`, the pre-prompt timer, and the F8 rule: an auth failure after a silent keychain answer is retried once with the auto-answer disabled and the known-rejected password dropped. `openSock` is called again for the retry so a dead forward is never reused.
- Chains: when the credential has `jumpHosts`, `openSock` runs `chainConnect` (same pool, same per-hop prompts; the replacement chain is acquired before the previous one is released) and the terminal HOLDS the leases for the life of the shell; `drain()` marks the hop close-on-last-release and the shell's exit, a failure, or the tab closing releases it (Q25). `chainConnect` now also returns `hopKeys`, the leased hops' canonical pool keys; the terminal subscribes to `onDidEvict` and on a matching key tears the session down, writes `connection to <hop> lost`, and holds the tab for the keypress like any other failure (Q34). The same §K pass fixed a pre-existing panel bug: `RemoteBrowserProvider` now drops a navigated path (Go to Remote Path) whose listing fails or that belongs to a previous server (`navigatedServerId`), instead of retrying it on every render of every server until Reload Window. Agent forwarding is never requested (Q24; backlog: opt-in per terminal).
- Entry points (Q11), one core in `openSshTerminal(selection, deps)`: `fileferry.openSshTerminal` (palette → active server, `rootPath`), `fileferry.servers.openSshTerminal` (Servers tree `2_manage` → that server, `rootPath`), `fileferry.remoteBrowser.openSshTerminalHere` (Remote Files `remoteDirectory` context → the clicked folder) and `fileferry.remoteBrowser.openSshTerminalCurrentPath` (the panel `view/title` icon → the panel's current path). These are two commands, not one: VS Code passes the selected tree row to a title command that shares its id, which would override the current path with the selected folder (manual §K K7), the same split the createFile/createFileInCurrentPath pair uses. The tab is named `FileFerry: <server>, <path>`; FTP/FTPS servers are refused before anything is dialed; both tree-argument commands are hidden from the palette (L6). The banner's route comes from the non-secret credential list through the shared `describeRoute` (explicit hops, or the alias's `ProxyJump` chain, 18b; a deleted hop shows as `(missing jump host)`, then `chainConnect` fails on it). The pseudoterminal is driven in unit tests with fake ssh2 clients (the jest `vscode` mock provides `window.createTerminal`) and, at the wire level, against ssh2's in-process `Server`, direct and through a real bastion forward.

---

## 8. Deploy Hooks and Secret Resolution

Per-server `preDeploy`/`postDeploy` hooks live in the committed `fileferry.json`. Local hooks run via `spawn(cmd, { shell })` at the workspace root, in the user's own shell (`vscode.env.shell`, passed in by the commands) or the platform default; remote hooks run over the deploy's own SSH connection (see `RemoteCommandRunner` above). They are wired into `UploadOrchestratorV2` behind a `runHooks` flag so that only **deliberate** deploys fire them: upload-on-save, the watcher, and every Remote Files panel operation never do. Order: local pre → connect → remote pre → transfer → post; a failed pre-hook aborts before any transfer. Sync and only-newer uploads compare local with remote files, so they run the local pre-hooks themselves first (`commands/localHooksFirst.ts`, with its own confirmation and the secret preflight of all hooks) and pass `localPreDeployHooksDone` to the orchestrator; the masking output channel of that run is handed on, so secrets stay masked in later hooks.

**The deployment core does not import `vscode`.** That covers everything in `src/deployment/` and five files in `src/services/`: `UploadOrchestratorV2`, `HookRunner`, `SecretMaskingOutputChannel`, `SyncTreeWalker` and `DryRunReporter`. What they need from the editor comes in through the interfaces in `src/deployment/hostInterfaces.ts`, which VS Code's own types satisfy, so the commands pass their objects as they are. `src/test/unit/deployment/coreBoundary.test.ts` follows every import from these files, type-only imports included, and names the chain of files when one reaches `vscode`.

**Every change to a server passes the mutation guard.** `createTransferService` is the only place a connection is made, and it returns the connection wrapped by `guardMutations` (`src/deployment/mutationGuard.ts`). Uploads, deletes, renames, chmod, mkdir and remote commands are put before the window's guard first; it throws to refuse one. Reading and connecting are never asked about. With Agent Protection off it lets everything through (see §10). Each member of `TransferService` is classified in one table that does not compile when a member is missing, and an unclassified method counts as a change. The guard sees what callers ask for, not the steps a transport takes inside one upload. `connectionSources.test.ts` fails when a connection is made elsewhere. The SSH terminal dials its own client and is outside this guard; `openSshTerminal` asks itself.

**Secrets** (`${secret:NAME}`): `HookSecretManager` stores values in `context.secrets`, keyed per project by a hash of the workspace root; the committed config only ever holds the reference by name. Resolution happens at the last moment before a hook runs (`hookSecretResolution`): local hooks get the value injected as an environment variable (the token is rewritten to the shell's own `$NAME` syntax, so the value never enters the command string); remote hooks inline it at exec time. A pre-flight check aborts the whole deploy before any transfer when a hook that would run references a missing secret. `SecretMaskingOutputChannel` masks resolved values as `••••` in all output.

---

## 9. The Remote Files Panel Write Layer

The panel graduated from a browser to a file manager (features 32–33). Its design pivots:

- **`RemoteBrowserConnection`** owns one lazily-connected `TransferService` for the panel: `ensureConnected()` before every operation (all go through `runOperation`), a 5-minute idle timeout after the last running one (never during one), reconnect keyed to server *identity* (a default-server or credential change drops the session; a `rootPath` edit doesn't). A session the server or the network closes stops counting as `connected` (`SftpService` listens for the raw client's `close`, and releases its jump-host leases there), so the next operation reconnects. When FileFerry ends a session itself (a server switch, a disconnect), `settleOnEnd` (`src/ssh/settleOnEnd.ts`) rejects the operations still running on it: the library would leave them pending, and a listing that never settles stops VS Code from refreshing the panel at all. Panel writes go through its thin passthroughs (`uploadFile`, `createDirectory`, `rename`, `chmod`, `statRemoteType`, deletes), never through `UploadOrchestratorV2`, which is exactly why panel operations can never fire deploy hooks.
- **Commands take their targets from the panel's listing, not from their argument.** Any extension or agent can run a `fileferry.remoteBrowser.*` command with an argument of its own making, so the argument is only read for a remote path. `RemoteBrowserProvider` indexes every real row it renders by remote path (`findListedItem`; replaced folder by folder on each listing, cleared on disconnect, on a server change and on a failed root listing; placeholder rows are never indexed). `resolveListedTargets` / `resolveListedTarget` in `commands/remoteTargets.ts` map the (clicked, selected) pair to those rows, and every row command in `extension.ts` goes through them. A path the panel has not listed makes the whole command act on nothing, with an error naming the path. The rows and the current path belong to the server that was listed, while operations run on the default server; from a change of the default until the new listing, `onCurrentListing` refuses every command that acts on a row or on the current path (`registerPanelCommand` in `extension.ts`). That check covers the start of a command; for the rest of it, `panelConnection()` hands the command `RemoteBrowserConnection.forServer(listedServerId)`, a view (`RemoteOperations`) in which every operation first checks that the default server is still that one and otherwise throws `DefaultServerChangedError`. Batch loops stop on that error and report how many items were not processed. `RemoteEditSaveListener` binds each save to the file's own server the same way. Never pass the unbound connection to a command that writes. Prompts for delete, rename, duplicate, move and change permissions show the full remote path. When adding a panel command, resolve its target the same way; never read `item.entry` from the raw argument.
- **Temporary copies live in a private per-window folder.** `PrivateTempDirectory` (`services/`, exported singleton `privateTempDirectory`) is the only place FileFerry writes local copies of remote files: edit-in-place, create, duplicate, both Compare commands and the clock-offset probe. The folder comes from `mkdtemp` under the system temporary folder (random name, 0700), with one subfolder per area (`browse`, `diff`, `probe`) and files created 0600; file names inside stay deterministic (`<base>.remote.<hash><ext>`), because "same remote file, same local path" is relied on and is safe once the folder is private. Lifecycle: callers `remove()` what they are done with; `RemoteEditSaveListener` removes a copy when its document closes (unless a tab still shows it, since VS Code also fires close on a language-mode change); `deactivate()` calls `dispose()`. A copy whose last save did not upload is marked with `keep()` and survives both, because it is the only copy of the user's edits; a successful upload or a fresh open `release()`s it. Each save gets its own mark from `keep()`, and its upload releases only that mark, so a slow earlier upload cannot lift the protection of a later save that failed. Never write remote content to `os.tmpdir()` directly.
- **Edit sessions**: opening a remote file downloads it to a temp path and registers a `RemoteEditSessionRegistry` entry (server identity, remote path, baseline mtime + sha256). `RemoteEditSaveListener` uploads on save, using raw mtime *inequality* plus a sha256 comparison to separate *changed* (conflict modal) from merely *touched* (silent upload), and re-baselines after every successful upload. Renames and moves call `rewriteRemotePath(serverId, oldPath, newPath)` (exact match for files, prefix match for folders), so open sessions follow the file instead of recreating it under the old name.
- **Two remote walkers with opposite error contracts**, deliberately: `SyncTreeWalker.walkRemoteTree` swallows listing errors into an empty subtree (correct for sync: "remote root not created yet" means everything uploads), while `StrictRemoteTreeWalker.walkRemoteTreeStrict` **throws** on any listing error and also emits directories (empty ones must be recreated). Folder duplication uses the strict walker: a blind spot aborts before a single write rather than producing a partial copy that reports success.
- **History triggers**: `UploadHistoryEntry.trigger` is a closed union (`manual | multi-server | save | watch | sync | remote-edit | remote-create | remote-duplicate | remote-upload`). Panel operations that move bytes log with their own trigger; rename/move/chmod/delete log nothing, keeping the `action` union (`upload | delete`) untouched.
- **Remote-window pickers**: in remote windows (`vscode.env.remoteName` set) the native file dialog degrades to VS Code's simple dialog, which can't confirm a folder from its list and ignores multi-select. `pickLocalDirectory` (navigation QuickPick with an explicit confirm row) and `pickLocalFiles` (two-step: folder, then a `canPickMany` checkbox list) replace it there; desktop windows keep native dialogs. `pickRemoteDirectory` is the same navigation pattern over the panel's own connection, used by Move.

---

## 10. Agent Protection

Off by default, per workspace. The user-facing behaviour and its limits are in `docs/GUIDE.md`; this is how it is built. Everything in `src/deployment/` is free of `vscode` (§8).

- **The approval dialog is the only thing that approves.** `ApprovalDialog.ask` is a modal message (`ui/vscodeApprovalDialog.ts`). Quick Picks, input boxes and notification buttons can be answered with `executeCommand`, so they may choose *what* to do but never that it *happens*. Its first button never goes ahead, because that is the one Enter presses.
- **An approval is an `ApprovedAction`** (`deployment/approvedAction.ts`): the exact paths, commands and the destination it allows, carried in an `AsyncLocalStorage`. It belongs to the running action and what that starts, ends with it, and is never stored on a connection, because the Remote Files panel uses one connection for everything. `protectionGuard` refuses every change that no running approved action permits, so a command that forgets to ask fails instead of changing the server.
- **Deployments** go through `deployWithApproval` (`deployment/protectedDeployment.ts`): gather the changes over an open connection, `planServer` (hashes, `inspectTargets`, resolved destination, settings digests), announce, `askForApproval`, claim, `runServerPlan`. The run reads settings and credential again, hashes the files again and inspects the targets again before the first change, over one connection. Commands hand over a `ServerRequest` with a `gather` function; `ProtectedDeployments` (`commands/`) lends the core the editor's side and reports.
- **Verified uploads.** `uploadFile(..., { expectedSha256 })` hashes the bytes while it sends them to the temporary file and throws `ContentChangedError` before the rename. Where the folder takes no temporary file, a checked private copy is sent instead.
- **`inspectTargets` throws when it cannot tell.** `stat` and the sync walker take some failures for "not there", which is fine without protection and not for an approval.
- **Setting.** `ProtectionSetting` keeps a record in SecretStorage and a marker in globalState. A marker without a confirming record counts as on and damaged, with no consents.
- **Consents** last longer than one action: saves of an open remote file (until it is closed), and the automatic-upload rule (`deployment/automaticUpload.ts`, a digest in the record). A panel change moves the rule's consent along only when it was valid just before (`followPanelChange`); a command ends it, because anyone can run a command.
- **Windows** compete for lease files in `.vscode/fileferry-deployments/` (`deployment/fileLease.ts`): created exclusively, renewed every 10 seconds, free after 60. A plan older than the last finished run is made again.
- **Every command is classified** in `everyCommandIsClassified.test.ts`. `promptsPerAction.test.ts` pins the questions without protection, `promptsProtected.test.ts` those with it.
