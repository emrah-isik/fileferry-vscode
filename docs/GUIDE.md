# FileFerry User Guide

This guide walks through how to use FileFerry, from first-time setup to advanced features.

For a quick overview, see the [README](../README.md).

---

## Table of Contents

- [Getting Started](#getting-started)
- [Migrating from vscode-sftp](#migrating-from-vscode-sftp)
- [Uploading Files](#uploading-files)
- [The Changed Files View](#the-changed-files-view)
- [Multi-Server Push](#multi-server-push)
- [Syncing to the Server](#syncing-to-the-server)
- [Deploy Hooks and Secrets](#deploy-hooks-and-secrets)
- [Browsing Remote Files](#browsing-remote-files)
- [Open SSH Terminal](#open-ssh-terminal)
- [Managing Remote Files](#managing-remote-files)
- [Comparing Files](#comparing-files)
- [Downloading Files](#downloading-files)
- [Deleting Remote Files](#deleting-remote-files)
- [Upload History](#upload-history)
- [Backup and Safety](#backup-and-safety)
- [Agent Protection](#agent-protection)
- [Project Settings](#project-settings)
- [Path Mappings and Exclusions](#path-mappings-and-exclusions)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Commands Reference](#commands-reference)
- [Config File Reference](#config-file-reference)
- [Troubleshooting](#troubleshooting)

---

## Getting Started

### 1. Create a Credential

Open the command palette (`Ctrl+Shift+P`) and run `FileFerry: Manage SSH Credentials`.

Click **Add Credential** and fill in the details:

| Auth Method | What you need | Protocols |
| --- | --- | --- |
| Password | Host, port, username, password | SFTP, FTP, FTPS |
| Private Key | Host, port, username, path to key file, passphrase (optional) | SFTP only |
| SSH Agent | Host, port, username (uses your running `ssh-agent`) | SFTP only |
| Keyboard Interactive | Host, port, username (server sends 2FA challenges) | SFTP only |

**2FA / keyboard-interactive note:** challenges are not limited to the *Keyboard Interactive* method. If your server asks for a verification code after a key or password step (OpenSSH `AuthenticationMethods publickey,keyboard-interactive`), FileFerry shows the same input prompts for any credential type; for password credentials a plain `Password:` challenge is answered from your keychain first, and if the server rejects that stored password, FileFerry reconnects once and asks you directly. Dismissing a prompt cancels the connection.

Prompts only appear for connections you start yourself (a deploy, **Test Connection**, browsing, a manual save of a remote edit). Background connections (upload on save, the file watcher, the Remote Files panel drawing itself, `files.autoSave`-triggered remote-edit saves) never prompt: when they would need one they fail fast with a warning instead (see [Host key verification](#host-key-verification)). A keyboard-interactive credential therefore cannot be used by background uploads at all; those always need your answer.

**FTP/FTPS note:** FTP and FTPS protocols only support password authentication. When you select an FTP protocol in Deployment Settings, the credential dropdown automatically filters to show only password-auth credentials without jump hosts (jump-host chains are SSH tunnels, SFTP only).

Passwords and passphrases are stored in your OS keychain (macOS Keychain / Windows Credential Manager / Linux libsecret). They are never written to disk or included in project files.

**A stored password only goes to the server you saved it for.** FileFerry remembers, in the keychain next to the secret, the host, port and user a credential was saved with. If those are later changed anywhere other than this screen (for example by editing FileFerry's `credentials.json` storage file by hand, or by another program), FileFerry does not use the stored password or passphrase: the connection fails with a message naming the saved and the current destination, and a warning offers **Open SSH Credentials**. The credential then shows a notice with both values. Check the details, correct them if you did not make the change, and click **Save**; saving confirms the destination and the stored secret is used again, with no need to retype it. Changing host, port or user in this screen is always fine. Credentials without a stored secret (SSH agent, a key without passphrase) are not affected.

#### Using your `~/.ssh/config` (SFTP only)

If you already have a working entry in `~/.ssh/config`, you can point a credential at it instead of re-typing the host, port, user, and key:

```text
Host prod
    HostName 203.0.113.10
    Port 2222
    User deploy
    IdentityFile ~/.ssh/prod_ed25519
```

Tick **Resolve from `~/.ssh/config`** on the credential, then enter the alias (`prod`) in the **Host** field. At connect time FileFerry reads your SSH config and fills in `HostName`, `Port`, `User`, and `IdentityFile`. You can leave Username and Private Key Path blank when the config provides them.

- **Config wins, your entries are the fallback.** A value in the matching `Host` block takes effect; anything the block omits falls back to what you typed. (If the block sets no `HostName`, the alias is used as the host.)
- **You always see what happened.** On **Save** and **Test Connection**, a summary shows the resolved target (e.g. `✓ Resolved "prod" → deploy@203.0.113.10:2222 · key ~/.ssh/prod_ed25519`) or warns when no `~/.ssh/config` exists or no `Host` block matched (in which case your entered values are used as-is). If a catch-all `Host *` block overrides a value you typed, that's called out too. When the alias has a `ProxyJump`, the summary adds the route it resolved to (`Route: local → jump@bastion.example.com:2222 → deploy@203.0.113.10:2222`), or the reason it couldn't follow it.
- **`ProxyJump` is honoured.** If the `Host` block says `ProxyJump bastion`, FileFerry tunnels through `bastion` exactly as `ssh prod` would: each jump is looked up as its own `Host` block (its `HostName`, `Port`, `User`, `IdentityFile`, and its own `ProxyJump`, so nested chains work), comma-separated lists (`ProxyJump a,b`) and literal `user@host:port` entries are accepted, and chains are capped at 8 hops (a loop is refused with a clear message). Hops that come from your SSH config are **not** stored as FileFerry credentials, so they authenticate the way `ssh` would: with the block's `IdentityFile` if there is one, else through your SSH agent, else by prompting you (`SSH login: jump@bastion:2222`); a password is never remembered for them. If a bastion needs a *stored* password, define it as a FileFerry credential and add it under **Jump hosts** instead (see below; explicit jump hosts take precedence over `ProxyJump`). Everything that opens a connection follows the config chain: deploys, Test Connection, the Remote Files panel, and the SSH terminal; the Servers panel tooltip shows the resolved route.
- **`ProxyCommand` is not supported.** FileFerry never runs external commands to reach a host. A `Host` block with `ProxyCommand` connects *directly* to its `HostName`, and you get a warning once per session (`ProxyCommand isn't supported, use ProxyJump or explicit jump hosts`) plus a line in the output channel. Replace it with `ProxyJump` or with explicit jump hosts. (When a block has both, whichever comes first in the file is the one in effect, OpenSSH's rule.)
- **Supported directives:** `HostName`, `Port`, `User`, `IdentityFile`, `ProxyJump`, with `*`/`?` wildcard `Host` patterns. `Match` blocks are not evaluated (a `Match` line ends the preceding `Host` block; nothing in it is applied), `Include` is not followed, and `ForwardAgent` is ignored. SFTP only; FTP/FTPS ignore this setting.

#### Jump hosts (SFTP only)

If a server is only reachable through a bastion (jump host), configure the chain on the **target's credential**: each hop is itself a normal credential (host, user, auth method: password, key, agent, or keyboard-interactive), and the target credential lists the hops in order, first hop → last hop before the target.

Create the hop credential(s) first, then open the target credential and use the **Jump hosts** picker on the form: add hops from the dropdown, reorder them with the ↑/↓ buttons (the connection tunnels through them top-to-bottom), and remove one with ✕. The dropdown only offers credentials that can legally be a hop: chains are flat, so a credential that has jump hosts of its own is not offered, and a credential that others already use as a hop cannot be given hops itself (the form tells you who uses it). The same rules are enforced again when you save.

**Jump hosts vs `ProxyJump`.** A credential that ticks **Resolve from `~/.ssh/config`** may get its chain from *either* source, never both: if the credential lists jump hosts here, they are used and a `ProxyJump` in the alias's `Host` block is ignored (the save summary says so, and the output channel notes it once per session); with no jump hosts listed, the `ProxyJump` chain applies. Jump-host credentials that themselves resolve from `~/.ssh/config` are resolved on their own (host, port, user, key), but chains stay flat, so a `ProxyJump` on a *hop's* alias is not followed; put the extra hop on the target credential's list instead.

**Test Connection runs the whole chain** and, when it fails, names the hop that failed (`✗ Jump host bastion.example.com (hop 1) failed: …`) rather than leaving you guessing which login broke.

A credential that is in use cannot be deleted: if servers reference it, or other credentials use it as a jump host, Delete is blocked with a message naming them (e.g. *used as a jump host by: Production via bastion*); reassign those first. Editing or deleting a credential also takes effect immediately: a pooled hop logged in with the old details is dropped, and an open Remote Files session using that credential disconnects so the next action reconnects with the new data.

At connect time FileFerry logs in to each hop in turn and tunnels the SFTP session through it (`[ssh] route: local → you@bastion:22 → you@target:22` in the output channel). Everything that opens an SSH connection uses the chain automatically: deploys, Test Connection, the Remote Files panel, remote-edit saves. Because several identities can prompt during one connect, every authentication input box is titled with who is asking (`SSH login: you@bastion:22`); answer with **that** host's credentials, not the target's.

**MFA and the chain: what to expect.** Hop connections are *pooled*: the bastion login is kept alive and shared, so its password/OTP prompt is asked **once per idle window** (the pooled connection closes after 5 minutes unused), no matter how many sessions a deploy opens through it. `FileFerry: Disconnect Remote Browser` also closes pooled hops: idle ones immediately, ones still carrying a session (a running deploy) as soon as that session finishes; it never cuts a hop out from under live traffic. If a pooled hop drops unexpectedly while the Remote Files panel is browsing through it, the panel shows its **Disconnected** row; click it to reconnect (which will re-prompt the hop's MFA if it has one). The *target* still authenticates once per session; a deploy opens several sequential sessions, so a target that itself demands a one-time code will prompt for each (TOTP servers reject code reuse, so FileFerry cannot replay one code for you). Putting the MFA on the bastion is therefore the pleasant setup; MFA on the target works, but prompts more.

Every host in the chain gets the same [host key verification](#host-key-verification) as a direct connection; expect one trust prompt per hop on first use. Background connections (upload on save, the watcher) never prompt through a chain either: an unverified hop fails fast with the usual warning.

**Server-side requirement:** the bastion must allow TCP forwarding (OpenSSH: `AllowTcpForwarding yes`, and any `PermitOpen` rules must include the next host). If the forward is refused, the connection error names the hop that refused it.

FTP/FTPS cannot use jump hosts; a credential with hops is SFTP-only. Deployment Settings enforces this everywhere: the credential dropdown for an FTP/FTPS server hides chained credentials, saving such a combination is a validation error, and Test Connection refuses it before dialing.

### 2. Add a Deployment Server

Open `FileFerry: Deployment Settings` from the command palette.

In the **Connection** tab:

1. Give the server a name (e.g. "Production" or "Staging")
2. Select the protocol: **SFTP** (recommended), **FTP**, **FTPS (Explicit TLS)**, or **FTPS (Implicit TLS)**
3. Pick the credential you just created (FTP/FTPS only shows password-auth credentials without jump hosts)
4. Set the **Root Path** to the base directory on the server (e.g. `/var/www`)
5. Optionally pin **Upload on Save** for this server (*On* / *Off*), or leave it on *Use project setting*; see [Upload on Save](#upload-on-save)

Click **Save**. Use **Test Connection** to verify everything works before deploying.

### 3. Configure Path Mappings

Switch to the **Mappings** tab to control how local paths map to remote paths.

If your project structure maps 1:1 to the server, you can skip this; files will deploy directly to the root path. Otherwise, add mapping rows:

| Local Path | Remote Path | Example result |
| --- | --- | --- |
| `/` | `html` | `src/app.php` -> `/var/www/html/src/app.php` |
| `/public` | `public_html` | `public/index.php` -> `/var/www/public_html/index.php` |

The leading `/` on the local path is shown as a fixed prefix: type `public`, not `/public`, and leave the field empty for the whole project. More specific paths (longer prefix) take priority.

Click **Save Mappings**. If a row can't be saved (for example two rows with the same local path), the reason appears in red under the field and the **Mappings** tab shows a dot until you fix it. Switching to another server while you have unsaved rows asks whether to discard them.

### 4. Your First Upload

1. Make a change to any file in your project
2. Open the **Source Control** panel
3. Select the changed file(s)
4. Press `Alt+U` or right-click and choose **FileFerry: Upload**
5. Review the confirmation summary, then confirm

That's it. The file is now on the server.

---

## Migrating from vscode-sftp

Coming from vscode-sftp (liximomo's original or the Natizyskunk fork)? FileFerry imports your `.vscode/sftp.json` in one command, and moves the plaintext passwords it finds there into your OS keychain.

### Starting the import

- Open a workspace that has a `.vscode/sftp.json` but no `fileferry.json` and FileFerry offers the import once: **Import** runs it, **Not now** is remembered for that workspace and the offer never repeats.
- The Servers panel shows an **Import from sftp.json** link whenever a `sftp.json` is present and no servers are configured.
- Run `FileFerry: Import from vscode-sftp (sftp.json)` from the Command Palette at any time.

### What carries over

| sftp.json | FileFerry |
| --- | --- |
| A single object, an array of entries, or `profiles` | One server per entry or profile (profiles are named by their key; `defaultProfile` becomes the default server) |
| `name` | The server name (de-duplicated with `-2`, `-3` when taken) |
| `protocol` and `secure` | `sftp`, `ftp`, `ftps` (`secure: true` / `"control"`), or `ftps-implicit` |
| `host`, `port`, `username` | A new SSH credential (port written explicitly: 22 for SFTP, 21 for FTP) |
| `password` | Stored in the OS keychain, never in `fileferry.json` |
| `privateKeyPath`, `passphrase` | Key authentication; a passphrase string is stored in the keychain (`passphrase: true` is reported: add it in Manage SSH Credentials) |
| `agent` | Agent authentication (`pageant` passes through) |
| `interactiveAuth` | Keyboard-interactive authentication (canned answers are not carried over) |
| `remotePath` | The server's root path (a relative path such as `./` prompts for the absolute one) |
| `context` | A path mapping from that folder |
| `ignore`, `ignoreFile` | Excluded paths, best-effort (see below) |
| `uploadOnSave` | The per-server Upload on Save override; the default profile's value also sets the project toggle |
| `watcher.files`, `watcher.autoUpload` | Watch & Auto-Upload (`autoDelete` is reported, never imported: FileFerry never deletes remote files unattended; use Sync to Remote with delete-extras) |
| `remoteTimeOffsetInHours` | The server's time offset |
| `filePerm`, `dirPerm` | File and directory permissions |
| `hop` | Jump hosts: every stage becomes a credential (`<server> hop 1`, `hop 2`, …) and the last hop is the target with the chain set; per-stage keys are treated as local paths (reported); dropped with a note on FTP servers |

### What the import asks you

The only prompts are per item, and Esc always skips: a credential without a `password` asks for one (Esc saves the credential without a password; add it later in Manage SSH Credentials), and a relative `remotePath` asks for the absolute path (Esc skips that server). Nothing else prompts: collisions and duplicates are decided by rule.

### What it never does

- Modify or delete `sftp.json`. The old extension keeps working while you switch; the report reminds you the plaintext passwords are still in that file until you remove them.
- Touch existing servers. The import is additive: an entry with the same host, port, username, and remote path as a configured server is skipped, names that are taken get a suffix, and the default server is only set when the project has none.

**Ignore patterns** are translated where both sides mean the same thing: plain names (`node_modules`, `.git`), simple globs (`*.log`), and paths (`build/tmp`, prefixed with the entry's `context`). Negations (`!keep.log`), anchored patterns (`/build`), and directory-only rules (`dist/`) are not translated; they are listed by name in the report instead of being guessed at. An `ignoreFile` is read once and inlined; later edits to that file do not carry over.

**Not carried over** (listed per server in the report): `syncOption`, `concurrency`, `connectTimeout`, `downloadOnOpen`, `useTempFile` / `openSsh`, `limitOpenFilesOnRemote`, `remoteExplorer`, `algorithms`, `sshCustomParams`, `remote`, `sshConfigPath` (FileFerry's *Use SSH config* flag reads `~/.ssh/config` itself), and `passive`.

**The report** goes to the FileFerry output channel, with one summary notification: imported servers and their credentials, skipped duplicates and entries, prompts you skipped, ignore patterns not translated, notes, unsupported options, the plaintext-password warning, and next steps. After importing: run **Test Connection** on each server (the first connection shows the host key prompt), review mappings and excluded paths in Deployment Settings, remove the `password` fields from `sftp.json`, and disable the vscode-sftp extension so both do not react to the same saves.

---

## Uploading Files

There are several ways to upload files, depending on where you are in VS Code.

### From the Source Control Panel

This is the most common workflow. Changed files appear in the SCM panel. Select one or more files and:

- Press `Alt+U`, or
- Right-click and choose **FileFerry: Upload**

FileFerry detects whether each file was modified or deleted. Modified files are uploaded; deleted files are removed from the server (with an extra confirmation prompt).

### From the Explorer Panel

Right-click any file or folder in the Explorer tree and choose **FileFerry: Upload**. This works for any file, not just git-changed ones.

When you select a folder, FileFerry recursively uploads all files inside it, except those that match your [excluded paths](#path-mappings-and-exclusions). The confirmation says how many files are skipped and the FileFerry output names them.

### From the Editor

With a file open in the editor, press `Alt+U` to upload it directly, or right-click in the text area or on the editor tab and choose **FileFerry: Upload**, **FileFerry: Upload to Servers...** or **FileFerry: Compare with Remote**. The entries appear only for files on disk, not for settings pages, untitled buffers or the left side of a git diff.

### Upload on Save

Enable this in **Project Settings** (`FileFerry: Project Settings`) to automatically upload files every time you save. This respects your `.gitignore`: ignored files are never auto-uploaded.

Toggle it quickly from the status bar without opening settings.

**Per-server override.** A server can pin its own setting in Deployment Settings → **Connection** → **Upload on Save**: *Use project setting* (the default; inherits the toggle above), *On for this server*, or *Off for this server*. The server's choice wins whenever it is the default server, so you can keep upload-on-save armed for a dev box and force it **off** for production; switching the default server to production then stops auto-uploads immediately, without touching the project toggle. The status bar shows the state that is actually in effect (marked *set on this server* when the server decided), and toggling the project setting tells you when the default server overrides it.

Upload on save runs in the background, so it never shows connection prompts. If the server's host key isn't trusted yet (or the connection would need a 2FA/verification prompt) the save is not uploaded; instead a warning appears (*host not yet trusted or verification required*) with a **Test Connection** button. Verify the host once (Test Connection, or any manual deploy) and later saves upload silently. Other connection failures show a regular error notification.

### Upload All Changed Files

`Ctrl+Alt+U` (or **FileFerry: Upload All Changed Files** from the palette) deploys everything git considers changed to the default server, no selection needed.

### Upload Only If Newer

**FileFerry: Upload Changed Files (Only If Newer)** (the `$(history)` button on the Source Control title bar) is the smart-sync variant: before uploading, each file's remote timestamp is checked, and any file whose remote copy is the **same age or newer** is skipped (skips are listed in the output channel, not in history). Re-running a deploy only pushes what actually moved forward.

### Upload from Commits

**FileFerry: Upload Files from Commit** shows your recent commits; pick one or more and FileFerry uploads the **working-tree version** of every file those commits touched.

### Watch & Auto-Upload

For build outputs and other generated files that never fire an editor save, enable the opt-in file-system watcher in **Project Settings**: turn on **Watch & auto-upload** and list workspace-relative glob patterns (e.g. `dist/**`). Files matching the globs upload automatically when they change on disk; the globs are an explicit allowlist, so they upload **even when git-ignored** (unlike upload-on-save). Changes are debounced and batched, `excludedPaths` and the file date guard still apply, and watch uploads appear in Upload History under the **Watch** source. Watch uploads never run deploy hooks.

Like upload on save, the watcher never shows connection prompts: against a host that isn't trusted yet (or one that would need a verification prompt) the batch is skipped; each file is listed in the output channel, and one *host not yet trusted or verification required* warning with a **Test Connection** button appears per batch. Verify the host once and watching resumes silently.

### Upload Confirmation

Before every deploy, FileFerry asks with a Quick Pick at the top of the window: the title names the server and the file counts (`Upload 3 files to "production"?`, or `Deploy to "production": upload 2 files and delete 1 file?` when the deploy removes files). The pick has keyboard focus as soon as it opens: **Enter** confirms the first row, **Escape** cancels, and clicking anywhere else cancels too. Each row explains itself in a second line.

For upload-only deploys (no deletions, no hooks) the pick also offers **Upload, don't ask again**, which skips the prompt for that server from then on. Deletion deploys and deploys with hooks always ask, and never offer that row. When a server has deploy hooks, the confirming row names how many commands will run and the full list is written to the FileFerry output channel, which opens alongside the pick.

To re-enable prompts, run `FileFerry: Reset Upload Confirmations`.

The one prompt that is not a Quick Pick is the Sync to Remote delete-extras confirmation, which stays a modal dialog because it deletes files that cannot be recovered.

### Atomic Upload

FileFerry uploads to a temporary file first, then renames it to the final path. This prevents partial or corrupted files on the server if the connection drops mid-transfer.

**File permissions (SFTP).** An upload over an existing file keeps that file's permissions: a `640` config file or a `755` script is still `640` or `755` afterwards. A file that did not exist yet is created as `644` (owner can write, everyone can read). **Duplicate** in the Remote Files panel gives the copy the permissions of its source. Use **Change Permissions…** in the panel when a new file needs something else, for example group write. Versions up to 0.16.1 left every file they uploaded over SFTP as `666` (writable by every account on the server); such files keep `666` when they are uploaded again, because the existing mode is kept, so set them once by hand on the server (for example `chmod 644`). Over FTP the server decides the permissions of an uploaded file.

**Symbolic links on the server (SFTP).** When the remote path is a link, for example `.env` pointing to `shared/.env` in a Capistrano or Deployer layout, FileFerry replaces the file the link points to and keeps the link. This goes for every upload, a saved remote file included, and the FileFerry output names the file that was written. A link to a folder and a link whose target does not exist are refused with an error, and the link stays as it is. Delete, rename and move in the Remote Files panel act on the link itself.

**Symbolic links over FTP.** FTP has no reliable way to find out where a link points, so an upload replaces the link with a regular file. FileFerry asks before it does, also when you chose *don't ask again*, and **Upload Files Here** names the links in its confirmation. Upload on save, Watch and auto-saved remote files never ask: they skip the file and show a warning. This needs a server that marks links in its folder listings; on others the link is replaced without a question.

---

## The Changed Files View

The FileFerry sidebar has a **Changed Files** view, FileFerry's own tree of everything git considers changed, refreshed automatically as you edit.

- Select one or more rows (Ctrl/Shift-click) and press `Alt+U` to upload the selection, or press the `$(cloud-upload)` title button, which uploads your selection, or **all** changed files when nothing is selected.
- The `$(history)` title button is the **only-if-newer** variant of the same action: selection if you have one, everything otherwise, skipping files whose remote copy is the same age or newer.
- Right-click a row for **Upload** and **Compare with Remote**.

---

## Multi-Server Push

Upload to multiple servers in a single action, useful when you want to deploy to dev, staging, and production at once.

1. Select files in the Source Control or Explorer panel
2. Right-click and choose **FileFerry: Upload to Servers...**
3. Pick which servers to push to from the list
4. Confirm the upload

All selected servers receive the files simultaneously. Each server uses its own path mappings and root path.

---

## Syncing to the Server

Beyond deploying individual changes, FileFerry can mirror a whole tree to the server in one action.

### Sync to Remote

Run **FileFerry: Sync to Remote** (Command Palette or the status-bar menu). FileFerry walks your mapped local tree and the corresponding remote tree, reconciles them, and:

- **uploads** files that are new locally or newer than their remote copy,
- **skips** files the remote already holds at the same age or newer,
- optionally **deletes remote extras**: files that exist on the server but no longer exist locally.

Cancelling while FileFerry is comparing stops the sync: nothing is uploaded or deleted.

### Sync Folder to Remote

Right-click one or more folders in the Explorer and choose **FileFerry: Sync Folder to Remote** to run the same mirror scoped to just those subtrees. Deletes (if enabled) are restricted to the folders you picked.

### Delete-extras safety

Deleting remote extras is **off by default** and asked per run. When you opt in:

1. A dry-run preview of the full plan is shown first.
2. A modal confirmation names the exact number of files that would be deleted.
3. Deletes are restricted to the mapped remote root (or the right-clicked folders).
4. Files matching `excludedPaths` are never pruned.
5. With **Back up before sync deletes** (a Project Settings toggle, on by default), each to-be-deleted file is downloaded to `.vscode/fileferry-backups/` first.

`.git` and `node_modules` are always skipped in both directions. Sync transfers appear in Upload History under the **Sync** source. Local symlinks are not synced. A link on the server is never deleted. Where a local file has the path of such a link, Sync over SFTP compares it with the real file and writes that one when the local file is newer; if the real file cannot be checked, and always over FTP, the file is left out and named in the FileFerry output. Links to folders are not followed.

---

## Deploy Hooks and Secrets

Each server can define **pre-deploy** and **post-deploy** hook commands (Deployment Settings → **Hooks** tab): build assets before upload, reload a service or run migrations after.

### How hooks run

- **Local** hooks run in your shell at the workspace root; **remote** hooks run over the deploy's own SSH connection (SFTP only; on FTP a remote hook is skipped with a warning).
- Hooks fire **only for deliberate deploys** (Upload / Upload All Changed / Only-If-Newer / To Servers / From Commits, and the Sync commands). Upload-on-save, the watcher, and every Remote Files panel operation never run them.
- Order: local pre-hooks → connect → remote pre-hooks → transfer → post-hooks. A long local build therefore never holds an SSH session idle.
- **Sync** and **Upload Changed Files (Only If Newer)** ask separately about local pre-hooks and run them **before they compare**, so what the hooks build is taken into account. The second question, about the deploy itself, lists the hooks still to come. If you cancel there, the local command has run but nothing was deployed. A dry run does not run them and says that the real list may differ.
- A failed **pre**-hook aborts the deploy before anything is transferred. A failed **post**-hook is reported but never rolls back files already uploaded. Each hook can opt into **continue on error** and a **timeout**.
- "Failed" means a non-zero exit code, a process that would not start, or a timeout, **never** stderr output on its own (many servers print banners/MOTD to stderr on success).
- Two safety gates: hooks are inert in an **untrusted workspace** (Workspace Trust), and the deploy confirmation names every command that will run.

### Keychain-backed secrets: `${secret:NAME}`

Type a secret once in the Hooks tab's **Secrets** section; the value goes into your OS keychain and the committed `fileferry.json` holds only the `${secret:NAME}` reference.

- Secrets are **per-project and machine-local**: a teammate re-enters them once; the Hooks tab flags referenced secrets that are missing on this machine.
- Resolution happens only at the moment a hook runs: dialogs, logs, and dry run always show the unresolved token, and resolved values are masked as `••••` in the output channel.
- Local hooks receive the value as an **environment variable** (the token is rewritten to your shell's own syntax), so it never enters the command string. Remote hooks inline it at exec time, briefly visible in the server's process list, so prefer the server's own environment for remote secrets.
- **Pre-flight check**: a deploy aborts before any transfer when a hook that would run references a missing or malformed secret; a post-deploy migration can't be silently skipped after the files are already live.
- Pasted a raw secret into a command? The inline warning offers a one-click **Move to keychain** that stores it and rewrites the command to a reference.

---

## Browsing Remote Files

Click the **FileFerry icon** in the activity bar to open the sidebar. It has two panels:

### Remote File Browser

Browse your remote server's filesystem. Click directories to expand them, click files to open them in the editor (editable; see [Managing Remote Files](#managing-remote-files)).

Features:

- File type icons match your VS Code icon theme
- Persistent connection that closes after 5 minutes without use, never during a running transfer. Disconnecting during a transfer stops it with an error
- **Multi-select**: Ctrl/Shift-click several rows; Delete, Download, Copy Path, Duplicate, Move, and Change Permissions all operate on the whole selection. A context-menu command only appears when it applies to *every* selected row (stock VS Code behaviour), so e.g. a mixed file+folder selection won't offer file-only commands
- Path indicator shows your current location
- Use `FileFerry: Go to Remote Path` to jump to a specific directory. A path that cannot be listed shows an error row once; the next refresh returns to the server's root path, and switching servers never carries a navigated path along
- A command belongs to the server whose files you started it on. If the default server changes while it is running or while its prompt is open, it stops, tells you how many items were not processed, and does nothing on the new server
- The terminal icon in the panel title opens a shell in the folder the panel is showing; right-click any folder for **Open SSH Terminal Here**: see [Open SSH Terminal](#open-ssh-terminal)
- Use `FileFerry: Disconnect Remote Browser` to close the connection: the panel shows a **Disconnected** row and stays offline until you click it (or navigate/refresh explicitly); internal refreshes never reconnect behind your back. The command also drains pooled jump-host connections: idle hops close immediately, hops still under a live session (a running deploy, an open SSH terminal) close when that session ends

### Host key verification

Every SFTP connection (deploys, **Test Connection**, the Remote File Browser, diffs, backups) verifies the server's SSH host key the way OpenSSH does, *trust on first use*:

- **First connection to a host**: a modal shows the key's SHA-256 fingerprint (`The authenticity of host 'example.com:22' can't be established…`). Compare it with the fingerprint your hosting provider published (or run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server) and click **Trust** to save it. Closing the dialog rejects the connection.
- **Every later connection**: the presented key is compared with the saved one; a match connects silently, no prompt.
- **`WARNING: HOST KEY FOR … HAS CHANGED!`**: the server presented a *different* key than the one you trusted. Either the server was legitimately reinstalled / its keys rotated, or something between you and the server is impersonating it (a man-in-the-middle). If you didn't expect a change, click **Cancel**: the connection is refused and nothing is sent. **Trust Anyway** replaces the saved key.

Trusted keys are kept in your OS keychain, next to your passwords, and listed in `known_hosts.json` in the extension's global storage (`~/.config/Code/User/globalStorage/esidevlabs.fileferry/` on Linux, `~/Library/Application Support/Code/User/globalStorage/esidevlabs.fileferry/` on macOS, `%APPDATA%\Code\User\globalStorage\esidevlabs.fileferry\` on Windows). Delete an entry there to re-prompt for that host. Adding or changing an entry in that file by hand does **not** make a host trusted: only answering the prompt does, so nothing that can write the file can pre-approve a server for you. Hosts trusted by an older version are carried over automatically on upgrade, with no new prompt. Trust is kept separately for local, WSL and each remote environment, as the file is. Keys are matched on the key material alone.

**Background connections never prompt.** Upload on save, the file watcher, the Remote Files panel rendering itself when it becomes visible, and `files.autoSave`-triggered remote-edit saves connect without any UI: the presented key is checked against the saved ones only. A trusted host connects silently; an unknown or changed key makes the connection fail fast instead of raising the modal: the upload paths show a non-modal *host not yet trusted or verification required* warning with a **Test Connection** button, and the Remote Files panel shows a **Host not verified, click to connect** row (clicking it is a normal, prompting connection). Trust the host once and background connections proceed silently from then on.

FTP/FTPS servers have no SSH host key; they use TLS certificates instead.

The first deploy to a host you have never trusted therefore shows the prompt too, and, while it is open, nothing is uploaded. If no prompt has opened within 20 seconds of starting a connection (the server is unreachable or silent), the connection fails with *Timed out waiting for the SSH handshake*.

> **Note (0.14.1 security fix):** in versions up to 0.14.0 the prompt was shown but did **not** block the connection: an unknown or changed host key was accepted before you answered. If you rely on host-key verification, update. In 0.14.1 only the Remote File Browser verified; every SFTP connection does now.

### Servers Panel

See all configured servers at a glance. The active server shows a filled circle indicator.

- Click a server to switch to it
- Right-click for options: **Edit Server** (opens Deployment Settings on that server), **Test Connection**, **Open SSH Terminal** (a shell on that server, in its root path; see below)
- Hover a server to see its connection route, `Route: local → jump@bastion:2222 → deploy@target:22` for a jump-host chain, with a hop whose credential was deleted shown as `(missing jump host)`; for an `~/.ssh/config` alias the route shows its resolved `ProxyJump` hops and target

---

## Open SSH Terminal

Open a shell on an SFTP server without leaving VS Code, and without an `ssh` binary. The terminal uses the same credential (keychain password, key, agent, or keyboard-interactive), the same host-key verification, the same `~/.ssh/config` resolution (including its `ProxyJump` chain), and the same jump-host chain as your deploys. A server that is only reachable through a bastion with MFA is therefore one click away, and because bastion logins are pooled, a bastion that a deploy or the Remote Files panel already opened is reused without asking again.

Three ways in, each deciding where the shell starts:

- **`FileFerry: Open SSH Terminal`** (Command Palette): the active server, in its root path.
- **Servers panel → right-click → Open SSH Terminal**: that server, in its root path (it does not have to be the active one).
- **Remote Files panel**: the terminal icon in the panel title opens a shell in the folder the panel is currently showing (whatever row happens to be selected); right-click any folder → **Open SSH Terminal Here** for that specific folder.

The tab is named `FileFerry: <server>, <path>` and opens immediately with `Connecting to <server> via <route>…`; any password, one-time-code, or host-key prompt appears as usual while the tab waits. Dismissing a prompt cancels the connection: the tab says `Connection cancelled`, keeps that on screen until you press any key, and then closes with exit code 1. Any other connection failure behaves the same way (the message names the cause, including which jump host failed).

What to expect:

- **A login shell in the right directory.** The session changes into the directory and then `exec`s your login shell (`$SHELL`, falling back to `/bin/sh`), so your profile loads as it would over `ssh`. If the directory does not exist or is not readable, the `cd` fails silently and the shell opens in your home directory instead.
- **No MOTD, no `~/.ssh/rc`.** FileFerry opens an *exec* session rather than a plain interactive shell session (that is what keeps the start-up race-free) and OpenSSH prints the message of the day and runs `~/.ssh/rc` only for shell sessions. Everything your shell's own start-up files do still happens.
- **POSIX shells only.** The start-up command is POSIX `sh` syntax; a server whose login shell is not POSIX-compatible (Windows OpenSSH with `cmd`/PowerShell, for instance) will not start correctly.
- **Resizing works**, and the shell's exit status becomes the terminal's exit code: typing `exit` closes the tab; closing the tab ends the session.
- **`FileFerry: Disconnect Remote Browser` leaves the terminal alone.** A jump host under an open terminal stays connected until the last terminal (and any deploy) using it finishes; then it closes. If the hop drops for another reason (the bastion restarted, or you edited the hop's credential), the terminal prints `connection to <hop> lost` and closes on your next keypress, so whatever the shell printed before stays readable.
- **Agent forwarding is not requested**, even if your `~/.ssh/config` says `ForwardAgent yes`; the terminal authenticates with the server's credential only.
- Each invocation opens its own terminal; several can be open at once, on the same or different servers. FTP/FTPS servers cannot open a terminal; the command refuses with a message.

---

## Managing Remote Files

The Remote Files panel is a full file manager. Every operation below shares the same ground rules:

- **Dry Run applies**: with dry run on, the operation logs its plan to the output channel (`$(beaker)` in the status bar) and touches nothing.
- **Deploy hooks never fire**: panel operations are file-manager actions, not deploys.
- **Collisions are never merged**: writing onto an existing *file* asks **Overwrite / Cancel**; onto an existing *folder* the operation aborts with an error. In multi-select mode nothing ever prompts and nothing is overwritten: colliding items are auto-renamed or skipped and reported.
- Only operations that move bytes appear in Upload History (see [Upload History](#upload-history)); rename, move, and permission changes log nothing.

### Edit in Place

Click a file to open it in an editor wired to the server it came from: edit, save, and the file uploads straight back, no download-edit-upload round-trip.

Every save is guarded: if the file **changed on the server** since you opened it, a modal offers **Overwrite** or **Show Diff** (server version side by side with yours) before anything is lost; a file merely *touched* (same content, newer timestamp) uploads without nagging. Saves honour Dry Run and Backup Before Overwrite and log to history under **Remote Edit**. If you switch the project's default server while editing, the save is blocked with a warning instead of landing on the wrong server.

If you **rename or move** an open file (or a folder containing it) from the panel, the edit session follows: the next save uploads to the new path. The editor tab keeps its original name (cosmetic only).

FTP note: FTP reports timestamps at second granularity, so conflict detection there is slightly coarser.

**Where the local copy lives.** The file you edit is a temporary copy in a private folder that FileFerry creates per window under the system temporary folder (a random name, readable only by your user account; the same folder holds the remote copies used by Compare). The copy is deleted when you close its editor tab, and the whole folder is removed when the window closes or reloads. One exception protects your work: if a save did **not** reach the server (connection lost, conflict cancelled, Dry Run), that copy is kept, at the path named in the message, even after the window closes. Saving it again uploads it, as long as the window has not been reloaded since. Two things to know about a kept copy: **opening the same remote path again** from the panel, on this or another server, downloads a fresh version over it, so copy your edits somewhere else first; and **after a window reload** it is an ordinary local file, and saving it no longer uploads anything. To bring its edits back then, open the file from the Remote Files panel and paste them in. A remote file's tab may also come back empty after a reload, with a "file not found" notice; open that file again from the panel too.

### New File / New Folder

Right-click a folder for **New File…** / **New Folder…**, or use the panel menu's **New File/Folder in Current Path…** to create at the path the panel currently shows. A new file is created empty and opens immediately in the edit-in-place flow: create → type → save lands on the server in one motion (logged under **Remote Create**). Names are validated as you type: no slashes or backslashes, not `.` or `..`.

### Rename

**Rename…** on any file or folder. The input is prefilled with the current name; for files only the stem is selected, so typing replaces the name and keeps the extension. Renaming to the unchanged name is a silent no-op. The prompt shows the item's full remote path; the same holds for the Duplicate, Move and Change Permissions prompts on a single item.

### Duplicate

**Duplicate…** copies a file or a whole folder next to itself.

- A single file prefills `<stem> copy<ext>` (`index.php` → `index copy.php`); a folder prefills `<name> copy`.
- A multi-selection never prompts: copies are auto-named `copy`, `copy 2` … `copy 9`, then skipped and reported when every name is taken.
- **Folder duplicates confirm with real numbers**: the tree is scanned first and the confirmation shows the exact file count and size, e.g. *"Duplicate '/var/www/assets' → 'assets copy', 214 files, 132 MB (3 symlinks skipped)?"*. Empty subfolders are recreated; symlinks are never copied but are counted and named.
- A scan error **aborts before anything is written**: you never get a silently partial copy. Cancelling mid-copy stops at the next file and reports what was copied and what remains; nothing is rolled back.
- Copies move bytes, so each copied file logs to history under **Remote Duplicate**.

### Move

**Move to Folder…** relocates files and folders. A QuickPick browser picks the destination: navigate with the `$(folder)` rows and `..`, confirm with **Select this folder**.

- Moving a folder into itself (or its own subtree) is refused before anything is touched; an item already in the chosen folder is skipped with a note.
- A selected folder carries its selected contents with it (nested selections are deduplicated).
- Open edit sessions on moved files follow to the new path. Moves log no history (no bytes move).

### Change Permissions

**Change Permissions…** prompts for an octal mode (`644`, `755`, `2775`), prefilled with the file's **current mode** when the server reports one. One prompt applies to every selected item (not prefilled for multi-selections). Deliberately **non-recursive** on folders: a folder's mode changes, its contents don't. To chmod a folder *and* specific children, select them together.

FTP honesty: on servers that reject `SITE CHMOD`, the panel reports the failure; it never fakes success.

### Upload Here

**Upload Files Here…** and **Upload Folder Here…** (context menu on any remote folder, plus **…to Current Path** variants in the panel menu) put local files at exactly that remote path.

- **This deliberately bypasses your path mappings and deploy settings**: it is "put these bytes there", not a deploy, and the single up-front confirmation says so, together with the exact file count and a note that same-named remote files will be overwritten.
- A folder upload recreates the subfolder skeleton and walks **everything**: there is no skip-list, so a folder containing `node_modules` uploads it too; the count in the confirmation makes that visible before anything transfers.
- Uploads are cancellable mid-run; the remainder is reported. Each uploaded file logs to history under **Remote Upload**.

### Remote-window pickers (WSL / SSH / containers)

In a remote VS Code window the native OS file dialog can't browse the window's filesystem, so VS Code falls back to a limited "simple dialog". FileFerry replaces it where it falls short: **Upload Folder Here…** uses a QuickPick browser with an explicit **Select this folder** row, and **Upload Files Here…** is a two-step picker: *step 1 of 2* navigates to a folder (**Choose files from this folder**), *step 2 of 2* multi-selects its files with checkboxes (Space toggles, Enter confirms). Desktop windows keep the native dialogs.

---

## Comparing Files

### Local vs Remote (from Source Control or Editor)

Select a file and press `Alt+P` or right-click and choose **FileFerry: Compare with Remote**. This opens VS Code's diff editor showing your local version on the left and the server version on the right.

### Remote vs Local (from Remote File Browser)

Right-click a file in the Remote File Browser and choose **Compare with Local**. Same diff view, initiated from the remote side.

### When there's nothing to see

Both compare commands classify the files before opening a diff: **identical** files report "is identical" and skip the diff entirely, and files that differ **only in line endings** (CRLF vs LF, or a trailing newline) say so explicitly (noting that a deploy would still overwrite them) instead of opening an empty-looking diff.

---

## Downloading Files

Right-click a file in the Remote File Browser and choose **Download to Workspace**.

- If the file's remote path matches a path mapping, it downloads to the corresponding local path
- If no mapping matches, FileFerry prompts you to choose a save location
- A mapped download always stays inside the workspace folder. If the mapped path would fall outside it (for example a remote path containing `..`), FileFerry prompts for a save location instead

---

## Deleting Remote Files

### Deploying Deleted Files

When you delete a file locally, it appears as deleted in the Source Control panel. Select it and press `Alt+U`. FileFerry will:

1. Detect that the file no longer exists on disk
2. Show a confirmation listing what will be deleted, **always shown**, regardless of "don't ask again"
3. Remove the file from the server after you confirm

### Deleting from the Remote File Browser

Right-click a file or folder in the Remote File Browser and choose **Delete from Server**. A confirmation prompt always appears before deletion, and it names the full remote path of what will be deleted, not just the file name.

While the delete runs, a progress notification (*Deleting "name"...* or *Deleting 3 items...*) shows the item currently being removed; it closes by itself when the delete finishes. With a multi-selection, one confirmation names the exact count ("Delete 3 items from the server?") and lists the remote path of each item (the first ten, then a count), deletes run sequentially, and failures are aggregated into a single message. A selection containing both a folder and files inside it is deduplicated first: the folder delete covers its children, and the count stays honest.

---

## Upload History

FileFerry automatically logs every upload operation to a per-project history file. You can browse, filter, and clear the history from a dedicated panel.

### Viewing History

Open the Upload History panel from any of these places:

- **Command Palette**: `FileFerry: Upload History`
- **Status bar menu**: click the FileFerry status bar item, then choose **Upload History**
- **Post-upload notification**: click the **Show History** button that appears after each upload

The panel shows a table of all uploads with columns for timestamp, file, server, action (upload/delete), **source** (how the transfer was triggered), result (success/failed/cancelled), and error message. The file column shows the local file you deployed; for **Remote Edit**, **Remote Create** and **Remote Duplicate** rows, which have no file of yours behind them, it shows the remote path instead. Result badges are coloured (green for success, red for failed); source badges all share one neutral style.

The **Source** column distinguishes: **Manual**, **On Save**, **Multi-Server**, **Watch**, **Sync**, **Remote Edit** (edit-in-place saves), **Remote Create** (panel-created files), **Remote Duplicate**, and **Remote Upload** (upload-here). Only byte-moving operations are logged: renames, moves, permission changes, and deletes from the panel don't appear.

### Filtering

Use the controls at the top of the panel to narrow down the history:

- **Server dropdown**: show only entries for a specific server
- **Result dropdown**: filter by success, failed, or cancelled
- **Source dropdown**: filter by any of the trigger sources above
- **File search**: free-text search across local and remote file paths

Filtering runs in the extension, not in the webview.

### Clearing History

Click **Clear History** to remove all entries. A confirmation prompt appears first. This cannot be undone.

### Configuration

History logging is always on by default. To adjust or disable it, add `historyMaxEntries` to your `.vscode/fileferry.json`:

- Default: `10000` entries. When exceeded, the oldest entries are trimmed automatically.
- Set to `0` to disable history logging entirely.

History is stored in `.vscode/fileferry-history.jsonl` and is machine-local; it should not be committed to git.

---

## Backup and Safety

### Dry Run Mode

Enable dry run mode to preview exactly what would be uploaded or deleted, without actually transferring anything. No connections are opened; no files are moved.

When dry run is on:

- The **FileFerry output channel** shows a structured plan listing every file that would be uploaded (with local → remote paths) and every remote path that would be deleted, grouped by server.
- A notification appears with the total count and a **Show Log** button.
- **Upload on save is silently skipped**: no notification, no log line.
- The status bar changes to `$(eye) ServerName, DRY RUN` so you can't forget the mode is active.

**Note:** FileDateGuard results are not shown in dry run output; that check requires a remote connection and dry run is purely local.

Enable or disable dry run in any of these places:

- **Project Settings**: `FileFerry: Project Settings` from the command palette
- **Status bar menu**: click the FileFerry status bar item and choose **Dry Run Mode**

### Backup Before Overwrite

When enabled, FileFerry downloads the existing remote file before uploading your new version. Backups are stored in `.vscode/fileferry-backups/` in your workspace.

Enable this in **Project Settings** (`FileFerry: Project Settings`).

### File Date Guard

FileFerry checks whether the remote file is newer than your local copy before uploading. If it is, a Quick Pick names the files (`2 files are newer on "production". Overwrite them?`) with **Overwrite** and **Cancel** rows: Enter overwrites, Escape cancels, so you can compare first. With Upload to Servers the question is asked per server, and cancelling skips that server only. The guard never offers "don't ask again".

### Excluded Paths

Set glob patterns in the Mappings tab to skip files that should never be uploaded. Common patterns:

```text
node_modules, *.log, .env, .git, vendor
```

### Ignore Patterns

These patterns prevent matching files from being deployed. They work like a `.gitignore` at the workspace root:

- A name without a slash (`vendor`, `*.log`, `.env`) matches a file or folder of that name at any depth, so `vendor` also covers `api/vendor`.
- A pattern with a slash (`build/tmp`, `/build`) is relative to the workspace root. Use `/build` to exclude only the top folder and keep `src/build`.
- A matching folder covers everything in it.
- Negations (`!keep.log`) are not supported.

If you upload a single file that matches one, a Quick Pick asks whether to upload it anyway (Enter uploads, Escape cancels). When you upload a folder or several files, the excluded ones are skipped and the rest is uploaded; the confirmation says how many. Upload to Servers skips them per server and names them in the FileFerry output, and Sync skips excluded files silently.

---

## Agent Protection

For workspaces where an AI agent works. An agent in your editor can run editor commands and edit files, and that is enough to start a deploy and to answer a normal upload question. With Agent Protection on, FileFerry asks in a dialog that no editor command was found to answer, and then does exactly what the dialog described.

It is **off by default**. Without it, everything in this guide works as described elsewhere.

### Turn it on and off

Run **FileFerry: Agent Protection** from the Command Palette. It belongs to the workspace you have open, and a shield in the status bar shows that it is on. Turning it on needs no confirmation; turning it off asks in the dialog.

The setting is stored in your OS keychain, not in `fileferry.json` or your editor settings, because an agent can edit those. Other windows of the same editor follow it. Another editor on the same folder has its own setting. If the stored state is missing or damaged, protection counts as on until you repair it with the same command.

### What the dialog shows

- **Where it goes:** protocol, user, host and port with `~/.ssh/config` aliases resolved, jump hosts, root path, and the workspace.
- **What happens:** deletions first, then uploads, then the hook commands that run during the deploy. About ten files are listed, the rest is counted.
- **What to look at twice:** files that are newer on the server, behind a link, outside the root path, from outside the workspace, or on an excluded path, and settings that changed since the last deploy.

Names come from files that an agent may have written. Characters that hide or reorder text are shown as codes, for example `[U+202E]`, and long paths are shortened in the middle so that the file name stays visible.

**Review files** is the first button, so Enter never deploys. It opens a page with every file and a **Diff** for each, which shows exactly the contents that would be deployed. **Continue** checks everything again and brings the question back. Nothing can be approved on that page.

### What an approval covers

One approval covers the exact file contents, the target paths, the deletions, the hook commands, the destination and the server's settings. It is used once and is good for ten minutes.

Before the first change FileFerry checks all of it again. If a file, a setting or a file on the server is different, nothing is deployed and the message names the reason. Files are checked once more while they are sent: if one changes at that moment, the file on the server stays as it is, the deploy stops, and you are told what was uploaded until then.

### What asks

| Action | With Agent Protection on |
| --- | --- |
| Every upload command, Upload to Servers, Sync | The dialog, also where you chose *don't ask again* |
| Local pre-deploy hooks | A question of their own, before they run. Then the deploy is worked out and asked about |
| Remote Files: delete, rename, move, permissions, new file or folder, duplicate, upload here | One question per action, after you entered the name or value |
| Saving an open remote file | The first save. After that it uploads until you close the file. Auto-save never asks and uploads nothing before that |
| Upload on save, Watch | Once for the rule: what uploads, and where to. **Every changed file then uploads without asking, including changes written by AI agents and other tools.** When the rule changes, it pauses until you approve it again |
| SSH terminal | Every time. FileFerry does not control what is typed in it |
| Download to Workspace | Before it replaces a local file with other contents |
| First login over plain FTP | Once per server and user, because the password travels unencrypted |

Browsing, opening, comparing, testing a connection and dry runs do not ask.

With several windows on the same workspace, one protected deploy runs at a time, and the same deploy waits for its approval in one window only. The windows tell each other through `.vscode/fileferry-deployments/`, which holds no names or paths, is git-ignored and is never uploaded.

### What it does not do

- **It does not contain an agent.** An agent that can use a shell can deploy without FileFerry, for example with `scp` and your SSH keys.
- **Any program running under your user account can press the dialog's button,** also in the background. The dialog stops editor commands, tools and file edits, not programs on your computer. It is a reviewed path, not a lock.
- **It does not stop reading.** An agent can still use FileFerry to browse and open files on the server.
- **It does not see what happens on the server** between the last check and the upload, and remote hooks can change whatever they have access to. Some FTP servers report no exact dates, so changes there can be missed.
- **A server that asks for a one-time code asks twice:** once to work out the deploy and once to carry it out.

Without Agent Protection two things still tell you about changes from outside: a notice when the settings for upload on save or Watch were changed by something other than FileFerry, and a *CHANGED since the last deploy* mark where the upload question names hook commands.

---

## Project Settings

Open with `FileFerry: Project Settings` from the command palette, or click the FileFerry status bar item and choose **Project Settings**.

This is a per-project settings panel for toggling features that apply to the current workspace:

- **Dry run mode**: preview what would be deployed without transferring any files
- **Upload on save**: auto-deploy files when you save
- **File date guard**: warn before overwriting a remote file newer than your local copy
- **Backup before overwrite**: download remote files before replacing them (with retention controls)
- **Watch & auto-upload**: the file-system watcher and its glob patterns (see [Uploading Files](#uploading-files))
- **Back up before sync deletes**: download files before Sync to Remote's delete-extras removes them (on by default)

These settings are stored in `.vscode/fileferry.json` alongside your server bindings.

### Root Path Override

In the Mappings tab of Deployment Settings, you can override a server's root path for the current project. This lets you reuse the same server definition across projects that deploy to different directories.

### Sharing Config with Teammates

`.vscode/fileferry.json` contains no secrets: only server IDs, path mappings, and project settings. It's safe to commit to git. Each teammate will need to set up credentials on their own machine, but the server configuration and mappings will be shared.

---

## Path Mappings and Exclusions

### How Mappings Work

Mappings translate local workspace paths to remote server paths. Each mapping has a local path (relative to your workspace root, stored with a leading `/`; FileFerry adds it if you leave it out) and a remote path (relative to the server's root path).

**Example:** With root path `/var/www` and this mapping:

| Local Path | Remote Path |
| --- | --- |
| `/src` | `app/src` |

The local file `src/index.php` uploads to `/var/www/app/src/index.php`.

### Priority

When multiple mappings match a file, the most specific (longest) local path wins.

### No Mappings

If no mappings are configured, all files map directly to the server root path. A local file `src/index.php` with root path `/var/www` uploads to `/var/www/src/index.php`.

### Excluded Paths Reference

Comma-separated glob patterns set in the Mappings tab. Files matching these patterns are skipped during folder uploads, Upload to Servers and Sync; a single-file Upload asks whether to upload the file anyway. Use this for files that should never be deployed: `node_modules, *.log, .env`. See [Ignore Patterns](#ignore-patterns) for how they match.

---

## Keyboard Shortcuts

| Key | Action | Context |
| --- | --- | --- |
| `Alt+U` | Upload selected files | Source Control, Explorer, or Editor |
| `Alt+U` | Upload the selected rows | FileFerry → Changed Files view |
| `Alt+P` | Compare with Remote | Source Control or Editor |
| `Shift+Alt+U` | Upload to multiple servers | Source Control, Explorer, or Editor |
| `Ctrl+Alt+U` | Upload all changed files | Source Control, Explorer, or Editor |

Customize via `Preferences -> Keyboard Shortcuts` and search for `fileferry`.

---

## Commands Reference

| Command | Description |
| --- | --- |
| `FileFerry: Upload` | Upload selected files (SCM, Explorer, or Editor) |
| `FileFerry: Upload to Servers...` | Upload selected files to multiple servers |
| `FileFerry: Upload All Changed Files` | Deploy everything git considers changed to the default server (no selection needed) |
| `FileFerry: Upload Changed Files (Only If Newer)` | Same, but skip files whose remote copy is the same age or newer |
| `FileFerry: Upload Files from Commit` | Pick recent commit(s) from a list; uploads the working-tree version of every file those commits touched |
| `FileFerry: Sync to Remote` | Mirror the whole mapped local tree to the server (opt-in delete-extras) |
| `FileFerry: Sync Folder to Remote` | The same mirror scoped to right-clicked Explorer folder(s) |
| `FileFerry: Compare with Remote` | Diff local file against the server version |
| `FileFerry: Deployment Settings` | Open server, mapping, and hooks configuration |
| `FileFerry: Project Settings` | Open project-level toggles |
| `FileFerry: Upload History` | View and filter upload history for this project |
| `FileFerry: Manage SSH Credentials` | Add, edit, or delete credentials |
| `FileFerry: Switch Server` | Change the default server for this project |
| `FileFerry: Go to Remote Path` | Navigate the Remote File Browser to a path |
| `FileFerry: Disconnect Remote Browser` | Suspend the remote browser connection until explicitly resumed; also drains idle pooled jump hosts (ones held by a deploy or an open SSH terminal close on last release) |
| `FileFerry: Open SSH Terminal` | Open a shell on the active server in its root path, through its jump hosts (SFTP only) |
| `FileFerry: Import from vscode-sftp (sftp.json)` | Import `.vscode/sftp.json` servers, mappings, and ignore patterns; passwords go to the OS keychain (additive, never edits `sftp.json`) |
| `FileFerry: Reset Upload Confirmations` | Re-enable upload prompts |
| `FileFerry: Agent Protection` | Turn Agent Protection on or off for this workspace |
| `FileFerry: Test Connection` | Verify a server's credentials; with several servers it asks which one, default first (the Servers panel right-click tests the clicked server directly) |
| `FileFerry: New File/Folder in Current Path…` | Create an entry at the path the panel currently shows |
| `FileFerry: Upload Files/Folder to Current Path…` | Upload local files or a folder to the path the panel currently shows |

Remote Files panel context menu (right-click a file or folder):

| Command | Description |
| --- | --- |
| `New File…` / `New Folder…` | Create an entry inside the clicked folder |
| `Upload Files Here…` / `Upload Folder Here…` | Put local files or a folder tree at the clicked folder (bypasses mappings) |
| `Rename…` | Rename the clicked file or folder |
| `Duplicate…` | Copy file(s) or folder(s) next to themselves (auto-named in multi-select) |
| `Move to Folder…` | Move the selection to a destination picked in a folder browser |
| `Change Permissions…` | Set an octal mode on the selection (prefilled with the current mode) |
| `Download to Workspace` | Download remote file(s) to the mapped local path |
| `Compare with Local` | Diff a remote file against the local version |
| `Copy Remote Path` | Copy the selected remote path(s) to clipboard |
| `Open SSH Terminal Here` | Open a shell in the clicked folder (also in the panel title, for the folder currently shown) |
| `Delete from Server` | Delete the selection (with confirmation) |

Servers panel context menu (right-click a server): `Edit Server`, `Test Connection`, `Open SSH Terminal` (a shell on that server, in its root path).

---

## Config File Reference

`.vscode/fileferry.json` holds your server definitions, path mappings, and project toggles. You normally don't edit it by hand (Deployment Settings and Project Settings write it for you), but it's safe to commit and useful to read during code review or troubleshooting.

For the full field-by-field reference (including the JSON Schema, defaults, and worked examples), see [CONFIG.md](./CONFIG.md).

---

## Troubleshooting

### "No project binding found"

You haven't configured a server for this project yet. Open **Deployment Settings**, add or select a server, configure path mappings, and save.

### "fileferry.json has a syntax error"

`.vscode/fileferry.json` is strict JSON: comments and trailing commas are not allowed. FileFerry does not change a file it cannot read, so settings are not saved until you fix it. Open the file and look at the **Problems** panel for the place.

### "Default server not found"

The server saved in `.vscode/fileferry.json` no longer exists in your global config. Open **Deployment Settings** and save the configuration again.

### "Authentication failed"

Your saved credential may be stale or incorrect. Open **Manage SSH Credentials**, edit the credential, and re-enter the password or passphrase.

### "No such file" on upload

FileFerry creates missing remote directories automatically. If this still fails, check that your user has write permission on the remote path.

### Upload or compare goes to the wrong path

Check your path mappings in **Deployment Settings**. The most specific (longest) matching local path wins. If no mappings are set, files map directly to the server root.

### "No mapping found" after adding mappings

Once a server has any mapping, only files under a mapped local path deploy; there is no catch-all. Add a `/` row (empty local path in the Mappings tab) to cover everything else, or a row for the folder in question.

### A mapping row won't save

Look for red text under the row and a dot on the **Mappings** tab: the usual cause is two rows with the same local path. Versions up to 0.14.1 showed nothing at all in this situation and the row silently disappeared on the next click.

### SSH key not working

Key file permissions must be `600`:

```bash
chmod 600 ~/.ssh/id_rsa
```

SSH rejects keys with loose permissions. FileFerry will warn you when saving a key credential with incorrect permissions.

### "WARNING: HOST KEY FOR … HAS CHANGED!"

The server's SSH host key differs from the one saved on first connection. See [Host key verification](#host-key-verification); if you didn't expect the change (server reinstall, key rotation), click **Cancel** and check with whoever runs the server before trusting the new key.

### "Connection cancelled" / "Timed out waiting for the SSH handshake"

*Connection cancelled* means you dismissed a host-key or 2FA prompt; run the command again and answer it. *Timed out waiting for the SSH handshake (20 s) before any prompt opened* means the server never got as far as asking anything: check host, port, and firewall, then **Test Connection** from the Servers panel.

### "Host not yet trusted or verification required"

A background connection (upload on save, the file watcher, an autosave-triggered remote-edit save) needed a host-key or 2FA prompt it is not allowed to show. Click **Test Connection** in the warning (or run any manual deploy) and answer the prompts once; background uploads then work. The Remote Files panel shows the same situation as a **Host not verified, click to connect** row: click it to connect with the prompts.

### "Jump host … failed" for a host that comes from `~/.ssh/config`

A `ProxyJump` hop from your SSH config is not a FileFerry credential, so nothing is stored for it: it authenticates with the block's `IdentityFile`, else your SSH agent, else by prompting you, and a background connection (upload on save, the watcher, the Remote Files tree) cannot prompt, so it fails with the *verification required* warning until you connect once manually. If the hop refuses all of those (`no IdentityFile, no agent`, or *All configured authentication methods failed* with a hint about ProxyJump hosts), either add an `IdentityFile` to its `Host` block, load its key into your agent, or define the bastion as a FileFerry credential (with its password in the keychain) and list it under **Jump hosts** on the target credential; explicit jump hosts take precedence over `ProxyJump`.

### "ProxyCommand isn't supported"

The `Host` block FileFerry resolved has a `ProxyCommand`. FileFerry never runs external commands to reach a server, so it connected to the block's `HostName` directly (this warning appears once per session). Replace the `ProxyCommand` with `ProxyJump bastion`, or add the bastion as a FileFerry credential under **Jump hosts**.

### The SSH terminal opens in my home directory

The terminal changes into the requested directory before starting your shell; when that `cd` fails (the path does not exist on the server, or your user cannot enter it) the failure is silent and the login shell starts in `$HOME` instead. Check the server's root path in Deployment Settings, or the folder you right-clicked. Also expected: no message of the day and no `~/.ssh/rc`; the terminal is an exec session (see [Open SSH Terminal](#open-ssh-terminal)).

### Remote File Browser shows an error

Click the error item to retry the connection, or check your server configuration in **Deployment Settings**. If the server is unreachable, verify the host, port, and credentials.

### Upload on save not working

Make sure it's enabled in **Project Settings**. Files in your `.gitignore` are never auto-uploaded. Check that the file you're saving isn't excluded by your ignore patterns.

### "Unreadable directory (listing denied)" on FTP

Duplicating or browsing hit a directory your FTP user cannot read. Some FTP servers report such directories as *empty* rather than failing; FileFerry probes and refuses instead; otherwise a folder duplicate would silently produce a partial copy. Fix the directory's permissions on the server (or exclude it) and retry.

### A remote hook didn't run on FTP

Remote hooks need an SSH exec channel, which only SFTP provides. On FTP/FTPS servers the remote hook is skipped with a warning; local hooks run normally.
