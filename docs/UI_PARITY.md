# SCP and SFTP: a consistent Better Sidebar experience

## Goal

SCP should feel like a third view of Better Sidebar, not a competing two-pane
file manager. In particular, selecting **SCP** beside **Profiles** and **SFTP**
should not force users to learn a different layout.

## Default layout

The redesigned view is **remote-first**. It follows this hierarchy:

```text
[ Profiles ] [ SFTP ] [ SCP ]      (tabs supplied by Better Sidebar, when installed)
-----------------------------------------------------
[server name] [SCP]                   [SSH] [refresh] [more]
[ Remote ] [ Local ] [ Split ]         [hidden] [sort]
[ Filter files...                                 ]
[ ↑ ] [ /remote/directory                      ] [⟳]
-----------------------------------------------------
Name                           Size       Modified
📁 directory                   4 KB       18/11/26
📄 file.txt                    8 KB       18/11/26
-----------------------------------------------------
[Upload] [Download] [Rename] [Two panes]
Ready
```

Without Better Sidebar, the plugin supplies its own **SCP** heading. Its file
browser looks the same in either installation mode. The plugin remains fully
independent; no Better Sidebar files or internal Angular components are imported.

## Behavior

- **Remote** is the default view, with a full-height file listing, sortable
  Name/Size/Modified columns, a path bar, and a compact action toolbar.
- **Local** is a secondary view used for selecting upload sources and inspecting
  downloaded files. The current local and remote selections are preserved when
  switching between views.
- **Split** shows both file lists for drag-and-drop transfers. It is available
  when needed but does not consume most of the sidebar by default.
- **SSH connection details** are collapsed behind the settings icon, keeping
  the browser visually similar to the SFTP panel.
- **Filter** and **show hidden files** work on both lists. Sorting keeps
  folders ahead of files. Icon, size, and modified-date metadata are shown
  using the same compact column structure in both views.
- **Right-click** on an entry opens a short context menu for opening folders,
  transferring files and renaming/moving entries.
- **Upload** switches to the Local view to select an item when no source is
  selected; the next Upload action copies it to the remote directory.
- **Download** copies the selected remote entry to the active local directory.
- **Move** within a filesystem preserves the existing confirmation behavior.
  Copying between local and remote keeps the original; it does not perform a
  destructive cross-host move.
- **Settings → SCP Sidebar** holds the only global switch: turning *Enable the
  SCP file browser* off removes the tab and the panel immediately, without a
  restart, and turning it on restores it in the current placement.

## SFTP toolbar parity implemented on main

The following controls were checked against the public Better Sidebar SFTP
template (`src/components/sftpBrowser.component.pug` and its stylesheet):

| Better Sidebar SFTP control | SCP equivalent |
| --- | --- |
| Breadcrumb / path edit | Remote path crumbs with inline editing |
| Star / Favorite folders | Persisted SCP remote favorites, scoped per SSH endpoint |
| Refresh | Reload the current remote directory over SSH |
| Filter icon | Toggle the on-demand filename filter |
| New remote folder | Non-recursive `mkdir --` via the local SSH client |
| Upload file | Native Electron file picker, then explicit SCP upload |
| Upload folder | Native Electron directory picker, then recursive SCP upload |
| Sortable columns / parent row | Remote file table and a `..` up-level row |

This adapts the **interface conventions**, not Better Sidebar's Angular SFTP
component. Both now read the same Tabby SSH session: the SCP pane binds to the
focused SSH tab and runs SCP traffic on it, so Tabby's saved password or key is
reused. The manual `scp -O` path stays available when no SSH session is open.

Native file dialogs depend on `@electron/remote` being exposed by the installed
Tabby runtime; if it is unavailable, use Local view instead. SCP drag-out to
the operating system and every advanced SFTP context-menu action have **not**
been implemented; do not claim complete feature parity.

The real current toolbar screenshot is
![SFTP-style SCP toolbar inside Better Sidebar](screenshots/after-sftp-toolbar.webp)

It was taken by [the successful combined GitHub Actions GUI job](https://github.com/p4535992/tabby-sidebar-scp/actions/runs/44311878384)
(Tabby 1.0.238 with Better Sidebar 1.0.11), then cropped to the toolbar.
No UI elements were generated or altered. The VM has no remote SSH host selected.

## Transfer history

The SCP view has its own compact **Transfers** section, following the visual
conventions of Better Sidebar's
[transfer list](https://github.com/TooMuhtsh/tabby-better-sidebar/blob/master/src/components/transfers.component.pug).
It uses upload/download arrows while running, green checks and a full green
bar after success, red failure indicators, and muted cancelled filenames.
Rows show elapsed time and a percentage only when the transport supplies a
total; otherwise they show transferred bytes or Sending/Receiving with an
indeterminate bar. The final SCP acknowledgement and operation result decide
success, not the byte count.

The section is hidden until the first sidebar transfer, can be collapsed, and
keeps at most 50 rows for the lifetime of the component. Clearing or removing
finished rows never cancels an active transfer. Each row's tooltip preserves
its session, source, destination and failure reason. The advanced dialog remains
independent. History is neither persisted to disk nor shared with SFTP.

The list scrolls within a bounded height, supports keyboard buttons and focus,
and disables the progress animation when reduced motion is requested.

## Technical boundaries

This is an **SFTP-inspired interface**, not the original Better Sidebar SFTP
component. There is no supported API that shares that component with another
plugin. The optional Better Sidebar tab injection remains a compatibility
adapter and must be verified whenever Better Sidebar changes its DOM.

The plugin binds to the focused SSH tab (split panes included) and performs
listings, moves and recursive transfers through that session with the legacy
SCP protocol, with no local process and no extra credentials. When no SSH
session is open it
falls back to local OpenSSH `scp -O` transfers and SSH/GNU find listings, which
need their own key/agent and host-key setup. Remote legacy SCP downloads with
complex filenames retain the existing explicit `scp -T` confirmation rule. No
new file-editing, bookmarks or native OS drag-out behavior is implied by the UI.

## Validation

The [GitHub Actions test run #44311878384](https://github.com/p4535992/tabby-sidebar-scp/actions/runs/44311878384)
passed the real SSH/SCP loopback tests plus Tabby GUI checks in both standalone
and Better Sidebar combined modes. The combined CDP assertions checked all seven
toolbar buttons, the default remote-only view, the permissions column, and
switching into and out of SCP. This is not a full interactive test of file-dialog
selection, favorite persistence or drag-and-drop, which remain to be tested manually.

The transfer-history UI was also checked locally on Windows in Tabby 1.0.238,
both standalone and with Better Sidebar 1.0.11. The renderer probe uses synthetic
transfer states to check icons, progress, collapse, safe clearing and a 260 px
sidebar. Component tests exercise completion, late failures and cancellation
with controlled transport promises; these UI checks do not perform a live
remote transfer.
