<p align="center">
  <img src="resources/luna.svg" alt="Luna logo" width="96" height="96">
</p>

<p align="center">
  <a href="https://github.com/salvatorecorvaglia/luna/releases/latest"><img src="https://img.shields.io/github/v/release/salvatorecorvaglia/luna?label=release&style=flat-square&labelColor=14161b&color=397dbf" alt="Release"></a>
  <a href="https://github.com/salvatorecorvaglia/luna/releases"><img src="https://img.shields.io/github/downloads/salvatorecorvaglia/luna/total?label=downloads&style=flat-square&labelColor=14161b&color=449160" alt="Downloads"></a>
  <a href="https://github.com/salvatorecorvaglia/luna"><img src="https://img.shields.io/github/stars/salvatorecorvaglia/luna?label=stars&logo=github&logoColor=white&style=flat-square&labelColor=14161b&color=af7928" alt="Stars"></a>
  <a href="https://github.com/salvatorecorvaglia/luna/commits/main"><img src="https://img.shields.io/github/last-commit/salvatorecorvaglia/luna?label=last%20commit&style=flat-square&labelColor=14161b&color=c3437b" alt="Last commit"></a>
  <a href="https://github.com/salvatorecorvaglia/luna/blob/main/LICENSE"><img src="https://img.shields.io/github/license/salvatorecorvaglia/luna?label=license&style=flat-square&labelColor=14161b&color=6850d8" alt="License"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-x64-397dbf?style=flat-square&labelColor=14161b" alt="Windows x64">
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon%20%7C%20Intel-c3437b?style=flat-square&labelColor=14161b&logo=apple&logoColor=white" alt="macOS Apple Silicon | Intel">
  <img src="https://img.shields.io/badge/Linux-x64%20%7C%20ARM64-af7928?style=flat-square&labelColor=14161b&logo=linux&logoColor=white" alt="Linux x64 | ARM64">
  <img src="https://img.shields.io/badge/built%20with-Electron%20%C2%B7%20React%20%C2%B7%20TypeScript-6850d8?style=flat-square&labelColor=14161b" alt="Built with Electron · React · TypeScript">
</p>

# Luna

**Cross-platform remote & local workflow workstation**

**Luna** is a high-performance, cross-platform desktop application designed to streamline your remote and local workflows. Browse SSH/SFTP servers and S3-compatible object stores side-by-side with your local filesystem, with a powerful terminal (SSH or local shell) just a tab away.

![Luna demo](images/overview.png)

---

## Features ✨

### 🖥️ High-Performance Terminals

-   **Hardware Acceleration:** Powered by [xterm.js](https://xtermjs.org/) using WebGL and Canvas renderers for low-latency rendering.
-   **Advanced Layouts & Presets:** Supports vertical and horizontal split panes, dynamic resizing, and saving/restoring workspace layout presets.
-   **Broadcast Input:** Broadcast commands to multiple active terminal tabs simultaneously.
-   **Automation & Snippet Vault:** Store reusable command snippets in a searchable Snippet Vault and record automated terminal keypress sequences with the Macro Recorder.
-   **Session Audit:** Export detailed session audit logs in JSON, HTML, or plain text formats.
-   **Built-in CLI Reference:** Access interactive, searchable CLI command reference documentation directly inside the terminal workstation.
-   **Session Recovery:** Long-lived session management in the main process preserves scrollback buffers, cursor states, and tab setups through renderer reloads or window refreshes (e.g., `Cmd+R`).
-   **Reliable Reconnection:** Automatically re-establishes dropped SSH sessions according to your `ssh.autoReconnect` preference, with clear status feedback if a manual reconnect attempt fails.
-   **Custom Themes:** Dynamically maps terminal color palettes directly onto the React application UI for unified styling.

### 🔌 SSH Port Forwarding & Tunnel Manager

-   **Full Tunneling Support:** Configure and manage Local, Remote, and Dynamic (SOCKS5 proxy) SSH tunnels.
-   **Live Status Monitoring:** Monitor active tunnels, port bindings, and forwarding status directly from the interactive Status Bar.
-   **Explicit Public Binds:** A bind is certified as loopback by address, never by hostname, so a doctored `/etc/hosts` entry cannot turn a local forward into a publicly reachable one without the opt-in.

### 📁 SFTP File Manager & Folder Sync

-   **Folder Synchronization:** Compare files one directory level at a time using sizes and timestamps, resolve ambiguous matches with Upload, Download, or Skip, and queue transfers in either direction. Content equality and changes made on both sides are not verified.
-   **Visual File Operations:** Drag-and-drop file transfers, directory creation, deletion, and renaming over remote SSH channels.
-   **Enhanced Inline File Editor:** Preview, search, word-wrap, and edit local or remote text files up to 512 KiB inside `FilePreview`; larger previews are read-only. Local and SFTP saves publish complete temporary files and preserve permission bits where supported.
-   **Enhanced Accessibility:** Fully optimized keyboard navigation (e.g., Space to toggle multi-row selection) and standard-compliant ARIA attributes. Split-pane and sidebar handles are focusable `separator`s that resize with the arrow keys, and transfer progress is exposed as a labelled `progressbar`.
-   **Safety Guards:** Protective recursion depth limits and warning thresholds to prevent accidental bulk deletions.
-   **Corruption-Safe Downloads:** Downloads write to a temporary file and are atomically renamed into place, preventing partial or corrupted files if a transfer is interrupted.

### 🪣 S3 Object Storage Browser

-   **Multi-Provider Support:** Seamlessly connect to AWS S3 and any S3-compatible APIs (MinIO, Cloudflare R2, Backblaze B2, etc.).
-   **Pagination & Safety Limits:** Intelligently paginates massive buckets, offering user alerts to prevent application hangs or memory limits.
-   **Presigned URLs:** Generate temporary access URLs for object sharing with customizable expiration times.

### 🔒 Enterprise-Grade Security & Credential Tools

-   **IPC Payload Validation:** Enforces strict payload validation and input sanitization across all main-process IPC service handlers to protect internal services.
-   **IPC Resource Limits:** Rate limiters and session caps on S3, SSH, and credential IPC channels bound resource usage from a chatty or compromised renderer, and a single-instance lock prevents concurrent processes from racing database or credential writes.
-   **Secrets Stay in the Main Process:** Passwords and key passphrases are encrypted at rest by the main process and resolved there at connect time; no IPC channel returns a decrypted secret to the renderer.
-   **OS-Protected Credentials:** Integrates with system keychains (Keychain Services on macOS, Credential Manager on Windows, Gnome Keyring/libsecret on Linux) to prevent credential leakage. On Linux the backend actually in use is inspected: a `basic_text` keyring encrypts with a hardcoded key and is reported as unprotected rather than counted as OS-backed.
-   **Non-Destructive Key Handling:** A locked or access-denied keyring is a hard, recoverable error — Luna reports a `locked` state, leaves the encrypted master key byte-for-byte intact instead of regenerating it, and asks you to unlock and restart. Credential rows that cannot be decrypted are retained for re-entry, never deleted.
-   **Tamper Protection:** Actively audits and alerts the operator of corrupted or unauthorized credential modifications on disk.
-   **Hardened Desktop Runtime:** Electron fuses disable `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, and `--inspect`, and the app loads only from the asar, whose integrity is validated at launch; top-level navigation is allowlisted to the bundled renderer; the database (with its WAL/SHM siblings) and the encrypted key file are created owner-only; and file writes open with `O_NOFOLLOW` so the path cannot be swapped for a symlink after validation.
-   **No Third-Party Assets At Runtime:** Inter and JetBrains Mono ship inside the app as `woff2` subsets, so both Content-Security-Policy definitions are `'self'`-only and no launch makes a CDN request.
-   **Clear Visibility:** Alerts the user immediately via toast notifications if the workspace falls back to unencrypted plaintext or memory-only keys due to missing OS libraries.

### 📥 One-Click Importers

-   **SSH Config Parser:** Import connection configurations directly from your system SSH config file (`~/.ssh/config`).
-   **WinSCP Importer:** Auto-import WinSCP profiles, including parsing of registry exports (`.reg` files).
-   **MobaXterm & PuTTY Importers:** Auto-import session profiles from MobaXterm (`.mxtsessions` / `.mxtpro`) and PuTTY registry exports (`.reg`).

---

## Getting Started 🚀

### Installation

1.  Clone the repository:

    ```bash
    git clone https://github.com/salvatorecorvaglia/luna.git
    cd luna
    ```

2.  Install dependencies:

    ```bash
    pnpm install
    ```

### Development Workflow

Start the Electron builder dev server with live hot-reloading:

```bash
pnpm run dev
```

### Build & Package

Compile the app — main, preload and renderer bundles are written to `out/`:

```bash
pnpm run build
```

Produce an installer for your current operating system:

```bash
pnpm run package
```
Installers are written to the `dist/` directory.

To get an unpacked application directory without building an installer — useful for inspecting
what actually ships inside the asar — use:

```bash
pnpm run package:dir
```

### Linting & Formatting

We use **Biome** for fast formatting, linting, and quality checks:

```bash
# Check code style and run lint checks
pnpm run lint

# Automatically fix format issues and safe lints
pnpm run format
```

---

## Contributing 🤝

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## Changelog 📜

Detailed release history and version changes can be found in [CHANGELOG.md](CHANGELOG.md).

## Security 🔐

If you discover a security vulnerability, please see our [Security Policy](SECURITY.md).

## License 📝

Distributed under the MIT License. See [LICENSE](LICENSE) for more information.

## Author ✍️

[Salvatore Corvaglia](https://github.com/salvatorecorvaglia)
