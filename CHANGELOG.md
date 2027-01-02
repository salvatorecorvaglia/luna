# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Update `ssh2` to `2.0.0` and the AWS SDK for S3 to `3.1200.0`.
- Update Electron to `45.8.3`, Framer Motion to `15.1.0`, Lucide React to
  `1.98.0`, and `@tanstack/react-virtual` to `3.15.7`.
- Remove unused password manager and shell history services.
- Remove the outdated pnpm engine constraint from `package.json`.
- Update pnpm to `12.31.0` and Biome to `2.6.12`, and add the Biome schema
  reference to `biome.json`.
- Configure Dependabot cooldowns, grouped minor and patch updates, and scoped
  commit messages.
- Fail release publication when `CHANGELOG.md` has no section for the release
  tag.

## [1.4.1] - 2026-12-23

### Added

- Suggest downloads on the website based on the visitor’s operating system
  and CPU architecture.
- Add a GitHub Pages site with a feature overview and screenshots of the
  terminal and settings.

### Changed

- Require Node.js `24.15.0` or later.
- Update TypeScript to `7.1.2`.
- Deploy the GitHub Pages site from `site/` with GitHub Actions.
- Update the AWS SDK S3 packages to `3.1194.0`, Electron to `45.8.2`, Framer Motion to `15.0.3`, Lucide to `1.94.0`, Playwright to `1.66.1`, Vite to `8.4.4`, and Biome to `2.6.11`.
- Require successful CI for the tagged commit before building release artifacts, and skip ordinary CI jobs during release builds.
- Expand `.gitignore` to exclude local runtime and deployment state and agent tooling directories.

## [1.4.0] - 2026-12-10

### Added

- Allow editing or clearing a saved S3 session token without re-entering the access key pair.
- Run packaged app startup and IPC smoke tests in the macOS, Windows, and Linux CI matrix.

### Changed

- Compare folders in the main process and submit sync transfers in batches, with per-file results and retries for rejected files.
- Share connection validation across create, update, and import. Separate SFTP channel lifecycle from file operations.
- Align the documented Node.js and pnpm requirements with the locked development dependencies.
- Update the AWS SDK S3 packages to `3.1188.0`, Electron to `45.7.0`, Framer Motion to `15.0.2`, Lucide to `1.89.0`, and Vite to `8.4.2`.

### Fixed

- Validate audit exports before prompting for a destination and publish them atomically so a failed export preserves an existing file.
- Close pending remote file dialogs when their session or directory changes and discard stale presigned URL results.
- Keep S3 objects distinct from same-named prefixes, prevent object renames from overwriting an existing destination, and use the configured region when creating AWS buckets.
- Keep SFTP uploads from moving an existing directory aside. Bound publication waits and report when backup recovery needs attention.
- Reject incomplete folder sync listings and recheck file metadata before queueing transfers.
- Fix local breadcrumbs and parent navigation on Windows. Give file panes distinct accessible names and show invalid rename and folder names inline.

### Security

- Anchor Linux saves and downloads to an open destination directory. On macOS and Windows, recheck directory identity before publication.
- Limit SSH private-key reads to regular files of at most 1 MiB and check file identity after opening.

## [1.3.2] - 2026-12-01

### Changed

- Update pnpm, Electron, TanStack Query, and frontend tooling.
- Update the AWS SDK S3 packages to `3.1182.0`, React Virtual to `3.14.31`, Lucide to `1.85.0`, and tailwind-merge to `3.7.2`.
- Add regression coverage for cancelling the startup update check.

### Security

- Pin affected `minimatch` versions in Electron packaging to `11.0.1`.

## [1.3.1] - 2026-11-20

### Added

- Add `LUNA_DISABLE_UPDATE_CHECK=1` to skip the automatic startup update check.

### Changed

- Update TanStack Query to `5.108.0`.
- Update AWS SDK packages to `3.1171.0`, better-sqlite3 to `13.2.0`, and Electron to `45.3.4`.
- Refresh frontend and development dependencies, including Framer Motion `14.14.0`, Lucide `1.75.0`, Playwright `1.65.1`, jsdom `31.0.1`, Biome `2.6.8`, and Vitest with V8 coverage `5.1.1`, along with dependency overrides and the lockfile.
- Add weekly Dependabot checks for GitHub Actions and npm dependencies; update checkout, Node.js setup, and artifact upload actions.
- Preserve tag-triggered CI runs, skip production dependency audits during release checks, and set explicit release validation and publication timeouts.

### Fixed

- Initialize the updater only once so repeated calls cannot schedule additional startup update checks.

## [1.3.0] - 2026-11-11

### Added

- Folder Sync now offers Upload, Download, or Skip choices for ambiguous matches, keyboard-accessible virtualized results, and retries for files that could not be queued.
- Added `pnpm run profile` and end-to-end coverage for performance, folder sync, and file preview interactions.

### Changed

- Text editing is limited to 512 KiB, with larger previews opened read-only; Folder Sync and preview labels now explain comparison and follow-bottom limitations.
- Shared terminal tab behavior, storage file operations, and transfer execution are consolidated into reusable components and helpers.
- Refreshed Electron, React, AWS SDK, build and test dependencies, dependency overrides, and the pnpm lockfile since 1.2.0.

### Fixed

- Linux installer CI uses the runner's existing Ruby and compiler with pinned fpm tooling; Folder Sync end-to-end tests can persist fixture credentials in disposable headless Linux profiles.
- Local and SFTP text saves publish complete temporary files and preserve existing permission bits where supported, preventing failed writes from truncating the original.
- File previews preserve edits made during a save, retain dirty content after save failures, align line numbers with wrapped text, and restore editor focus after closing search.
- Transfers are registered before progress events arrive, preventing fast transfers from becoming stuck in the renderer queue; duplicate pending requests share registration.
- Transfer cancellation retains destination ownership until cleanup finishes, prevents competing uploads to the same destination, and waits for stream or multipart upload teardown.
- Folder Sync prevents duplicate queueing after partial failures and discards stale comparisons when paths, direction, or dialog state change.

### Security

- IPC handlers accept requests only from the trusted application window's main frame and allowed document URL.
- Uploads consume validated local file handles; downloads use unique, exclusively created private temporary files without removing existing sibling files.

## [1.2.0] - 2026-10-28

### Changed

- Updated Electron to 44.9.3, Biome to 2.6.3, and refreshed AWS SDK, TanStack, Framer Motion, Lucide, Vite and Vitest dependencies and the pnpm lockfile.
- CI test, end-to-end and packaging jobs now run in parallel with quality checks; superseded workflow runs are cancelled, and coverage is collected on Linux while other platforms run tests without coverage.
- Release builds depend on tag validation and reusable CI checks; removed the pull-request dependency review job.
- Require the reusable CI quality checks before packaging releases.
- Refresh application branding and documentation, and move the packaged icon to `build/icons/`.

### Security

- Updated transitive dependency overrides for `fast-uri`, `brace-expansion`, `http-cache-semantics` and `undici`, and moved Electron's download tooling to `global-agent` 4 to remove `roarr` and `sprintf-js`.

## [1.1.0] - 2026-10-15

### Added

- macOS in-app update authenticity checks: release zips are verified against an Ed25519 signature (see `src/main/services/update-signature.ts` and `scripts/sign-update.mjs`) that binds version, file name and digest; the compiled-in public key placeholder fails closed while unsigned.
- Terminal output backpressure (`src/main/lib/output-flow.ts`) that pauses SSH/local PTY sources past a high-water mark and resumes once xterm has parsed the backlog, preventing unbounded renderer memory growth.
- Centralized file-type/preview registry (`src/shared/file-types.ts`) shared between the SFTP manager, main-process encoding and `FilePreview`, fixing image preview mismatches.
- Connection history bookkeeping extracted into `src/main/services/ssh/connection-history.ts` with throttled pruning.
- Renderer helper modules: `clipboard.ts`, `entry-names.ts`, `remote-path.ts`, `roving-tabs.ts`, `shortcut-guard.ts`, `snippets.ts`, `terminal-links.ts`, `terminal-search.ts`, `transfers.ts`.
- Additional handler-completeness, migration and component test coverage.

### Changed

- Secrets are now resolved only inside the main process; no IPC channel returns a decrypted secret to the renderer.
- README security/runtime wording updated (asar integrity validation, owner-only database/key files, no password-manager bullet).
- Biome accessibility rules `noStaticElementInteractions` and `useFocusableInteractive` promoted from off to error.
- Vitest configuration migrated from `vitest.config.ts` to `vitest.config.mts`; typechecking now also covers tooling configs.
- pnpm dependency and workspace refresh; CI documentation updated to reflect coverage floors and packaged-build end-to-end runs.
- Hardened a11y for terminal tab strips and modal shortcut handling.

### Fixed

- Clipboard writes now report success only after the write resolves.
- Snippet variable substitution is injection-safe: no RegExp construction from names and no replacement-string interpretation; unmatched placeholders are preserved.
- Remote entry names are validated against traversal, slash and control characters for rename/new-folder.
- Folder Sync transfers are now registered in the renderer transfer queue (progress, completion, cancellation).
- Terminal search decorations and result counts now render; incremental search behaves consistently.
- Home-directory symlink handling in path confinement (`realHome()`).
- Terminal tab keyboard navigation (roving focus) and shortcut suppression while modals are open.

### Security

- Strengthened file path confinement with realpath home-directory resolution.
- Hardened desktop runtime: asar integrity validation at launch, `O_NOFOLLOW` file writes, owner-only database/WAL/SHM and encrypted-key file creation.
- Reinforced IPC payload validation, resource limits, single-instance coordination and locked-keyring non-destructive handling (tests added/updated).

## [1.0.0] - 2026-09-24

### Added

- First implementation of Luna.
