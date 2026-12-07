# Changelog

All notable changes to this project are documented here. Release identifiers are
numeric semantic versions **without a `v` prefix**.

## [Unreleased]

## [0.1.5] - 2026-12-07

### Fixed
- Subscribe to SSH channel output before requesting command execution, so fast
  directory listings are retained on initial load and refresh after an upload.
  The race affects both the original 0.1.3 and 0.1.4 builds and could leave the
  remote pane empty even after `Upload completed`.
- Retain early SSH errors, channel closure and SCP acknowledgements, and release
  channel subscriptions when command setup fails or is cancelled.
- Apply the shared channel fix to remote navigation, refresh, folder creation,
  rename/move and file/folder transfers. Downloads refresh the local destination;
  uploads refresh the remote directory.

See [0.1.5 release notes](docs/releases/0.1.5.md).

## [0.1.4] - 2026-12-04

### Added
- A compact Transfers panel for sidebar uploads and downloads, with direction
  arrows, green completion checks, progress bars, size and elapsed time.
- Failed and cancelled transfers remain in a collapsible history, with individual
  removal and safe clearing of finished rows (up to 50).
- Progress stays indeterminate when the transport provides no total, and success
  is shown only after the SCP operation completes.

See [0.1.4 release notes](docs/releases/0.1.4.md).

## [0.1.3] - 2026-12-04

### Fixed
- Prevent the SCP sidebar DOM observer from triggering an Angular change-detection
  loop that could freeze Tabby during startup.
- Send SSH channel EOF after the final upload acknowledgement so the remote SCP
  process can exit and the interface can show `Upload completed`.
- Validate local download names and reject symbolic-link destinations to keep
  received files inside the selected directory, including on Windows.
- Accept normal download EOF only after a complete entry; still reject truncated
  records, incomplete directories and unexpected extra top-level entries.
- Enable recursive SCP mode for directory uploads.
- Cancel session transfers while waiting for channel setup, data or completion,
  without disconnecting the shared SSH session.
- Return a nonzero exit status when a remote move refuses an existing
  destination, so both SSH transport paths report failure correctly.
- Treat SCP error responses as failed transfers, including disk-full uploads
  and unreadable files inside downloaded directories.

See [0.1.3 release notes](docs/releases/0.1.3.md).

## [0.1.2] - 2026-11-26

### Added
- A **SCP Sidebar** page in Tabby's Settings tab with an *Enable the SCP file
  browser* switch (`scpSidebar.enabled`): the panel is removed or re-created at
  runtime, without restarting Tabby or unloading the plugin.
- Automatic binding to the focused SSH tab, split panes included: remote
  listings, folder creation, rename/move and recursive upload/download now run
  on that session, so Tabby's saved password or key is reused and no
  host/user/port/key has to be entered again.
- Transfers speak the **legacy SCP protocol** (`scp -t` / `scp -f`) on an exec
  channel of the bound connection: no SFTP subsystem is needed on the server and
  no local `scp`/`ssh` process is started.
- Session bar shows the bound tab; the badge reads `SCP` with a tooltip that
  distinguishes the session path from the local OpenSSH client, and the initial
  remote directory is the shell's reported working directory when available.

### Changed
- The local OpenSSH `scp -O` path is now an explicit manual fallback, used only
  while no SSH session is open.
- Remote folder favorites are keyed by the bound session's host/user/port.
- The remote move command now reports a refused overwrite on stderr, so the
  session path (which has no exit status) surfaces the same error as the manual
  path.

See [0.1.2 release notes](docs/releases/0.1.2.md).

## [0.1.1] - 2026-11-18

Second GitHub release, packaging the SFTP-style SCP sidebar improvements.

### Added
- Seven-button remote toolbar matching Better Sidebar's SFTP conventions:
  favorite folders, edit path, refresh, filter, create remote folder, upload
  file, and upload folder.
- Remote folder favorites persisted per SSH connection (host/user/port), without
  sharing settings with Better Sidebar.
- Remote directory creation over noninteractive SSH, and native picker actions
  for file/folder uploads where Tabby's Electron APIs are available.

### Changed
- SFTP-inspired remote-first file listing, breadcrumbs, columns and contextual
  file actions, while retaining standalone, Local and Split modes.
- README and documentation now highlight the current UI instead of obsolete
  comparison screenshots.
- GitHub Actions VM tests cover the toolbar and both Tabby layout modes.

### Limitations
- Manual drag-and-drop and native picker interactions are not covered by the
  automated renderer smoke tests.
- Better Sidebar integration remains a best-effort DOM compatibility adapter.

See [0.1.1 release notes](docs/releases/0.1.1.md).

## [0.1.0] - 2026-11-18

First public GitHub release.

### Added
- Independent SCP sidebar for Tabby, with an optional **SCP** tab alongside
  Better Sidebar's Profiles and SFTP views.
- Remote-first file browser with optional local and split views, folder
  navigation, search/filter, sorting, and file metadata.
- Upload and download with OpenSSH legacy `scp -O`; remote SSH listing and
  move/rename, local move/rename, copy and drag-and-drop controls.
- Safety checks for file operations; a separate explicit opt-in for complex
  remote download names requiring `scp -T`.
- GitHub Actions tests on temporary Ubuntu VMs: unit tests, real loopback
  SSH/SCP transfers, and UI smoke tests with and without Better Sidebar.

### Known limitations
- Better Sidebar integration uses DOM selectors rather than a supported API.
- Full manual drag-and-drop and cross-platform UI testing are still required.
- Uses local OpenSSH credentials, not passwords or sessions saved inside Tabby.

See [release notes](docs/releases/0.1.0.md) and
[UI consistency notes](docs/UI_PARITY.md).
