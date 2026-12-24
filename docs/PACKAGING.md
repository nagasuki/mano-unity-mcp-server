# Release packaging (pre-release / development)

`scripts/package-release.ps1` builds the native CLI and the local UPM plugin into
two archives with a machine-readable pairing manifest and checksums.

```powershell
# Build the release CLI, then package server + plugin.
pwsh -File scripts/package-release.ps1

# Reuse an already-built target\release\manou.exe.
pwsh -File scripts/package-release.ps1 -SkipBuild

# Optional isolated output directory.
pwsh -File scripts/package-release.ps1 -SkipBuild -OutputDir .\.work\dist
```

Default output directory: `dist/` (ignored by Git).

## Outputs

| File | Content |
|---|---|
| `mano-unity-mcp-server-<version>-win64.zip` | Top-level `mano-unity-mcp-server-<version>-win64/` containing `manou.exe`, `LICENSE`, `NOTICE`, `README.md`, `icon.png`, `LICENSES/`, `manifests/` and `docs/` (including generated evidence). |
| `com.manostudio.unity-mcp-<version>.zip` | Top-level `com.manostudio.unity-mcp-<version>/` containing the UPM package (`package.json`, all imported `.meta` files, `Editor/`, `Runtime/`, `docs/`, licenses, tools/docs folders), excluding VCS and build/cache directories. |
| `RELEASE-MANIFEST.json` | Schema version, honestly-labelled `releaseStage: "development-package"` and `releaseEligible: false`, server/plugin versions and Git commits, clean-worktree flags, upstream baselines, artifact sizes and SHA-256 hashes. |
| `SHA256SUMS` | Three lines covering both archives and `RELEASE-MANIFEST.json`. |

The server archive is self-contained: `manou.exe` embeds the tool registry, so
the packaged CLI/MCP server does not require Node.js or the repository checkout
at runtime. The plugin archive is the Unity Editor package; use it in a project
as `com.manostudio.unity-mcp`.

### VS Code companion VSIX

The optional lightweight VS Code companion is packaged separately (it is not
currently folded into the server/UPM release manifest):

```powershell
pwsh -File scripts/package-vscode-extension.ps1
# default output: dist\mano-unity-mcp-0.1.0.vsix
code --install-extension dist\mano-unity-mcp-0.1.0.vsix
```

Packaging uses the developer-only `@vscode/vsce` tool via `npx`; the installed
extension has no npm runtime dependencies. `scripts/headless-vscode-vsix-smoke.ps1`
builds the VSIX, checks its manifest/content, then installs, lists and
uninstalls it with `code` using isolated `--extensions-dir` and
`--user-data-dir` directories. It passes **21 assertions**; evidence is
`docs/evidence/phase-9/vscode-vsix-smoke.json`. Marketplace publishing and a
live extension-host activation are not performed. VS Code CLI offline
uninstall may leave the on-disk extension folder behind after removing the
extension from its registry.

## Installation / uninstall / rollback notes

### Server CLI installer

`scripts/install-manou.ps1` provides a versioned user install from a release
directory containing `RELEASE-MANIFEST.json` and the packaged archives:

```powershell
pwsh -File scripts/install-manou.ps1 -ReleaseDir .\dist -InstallRoot .\MyInstall
# optional VS Code extension payload staging
pwsh -File scripts/install-manou.ps1 -ReleaseDir .\dist -InstallRoot .\MyInstall -VsCodeVsix .\dist\mano-unity-mcp-0.1.0.vsix
# rollback / uninstall
pwsh -File scripts/install-manou.ps1 -InstallRoot .\MyInstall -Rollback
pwsh -File scripts/install-manou.ps1 -InstallRoot .\MyInstall -Uninstall
```

- Verifies the server/plugin artifact SHA-256 values from the manifest and
  refuses unsafe archive entries.
- Installs runtime files under `versions/<version>/`, creates
  `bin/manou.cmd`, tracks `current.txt`/`previous.txt`, and stages the UPM zip
  plus an optional VSIX under `payloads/<version>/`.
- Refuses unowned Mano-shaped install roots and hash mismatches. Uninstall
  removes installer-owned files and leaves unrelated files in place. PATH is
  not modified; add `<InstallRoot>\bin` manually if desired.
- Installer smoke: `scripts/headless-installer-smoke.ps1` — 45 assertions with
  a path containing spaces, clean run with Node/npm removed from PATH,
  versioned upgrade/rollback (synthetic manifest version reusing the real
  archives), uninstall preservation, tamper and unowned-root refusal, and
  payload staging. Evidence: `docs/evidence/phase-9/installer-smoke.json`.
- Limits: UPM/VSIX installation into Unity/VS Code remains a separate explicit
  step; the installer is not yet folded into the release manifest/zips; the
  package under test is development-stage (`releaseEligible:false`).

- Manual server/CLI path: extract the server archive to a stable directory and run
  `manou.exe` from there (optionally add that directory to `PATH`). Stop your
  owned workers/daemon with `manou worker stop` / `manou daemon stop` before
  removing the directory during uninstall. User-scoped project catalogs and
  worker state live outside the archive; remove them separately if desired.
- Plugin: extract `com.manostudio.unity-mcp-<version>/` into a project's
  `Packages/` folder (or point a local `file:` dependency at it). Keep only one
  of `com.manostudio.unity-mcp` / `com.anklebreaker.unity-mcp` in a project.
  Migration, dependency cleanup, GUID-preservation constraints and rollback
  steps are in the plugin repository's `docs/MIGRATION.md`; package file
  install/uninstall notes are in its `README.md`.
- Rollback: keep the previous paired archives; stop owned workers, replace the
  extracted server directory and/or plugin folder with the previous versions,
  and restore the recorded server/plugin Git pair. Do not mix an unverified
  server/plugin pair in one project.
- This packaging path is pre-release. It does **not** claim full parity or make
  a stable release; the Phase 10 release gate, version tags, live VS Code
  extension-host validation and final release artifact regeneration remain
  required before a release claim. The installer smoke cited above validates the
  0.1.0 installer mechanics; it does not make the package release-eligible.

## Verification

`scripts/package-release-smoke.ps1` builds/packages (pass `-SkipBuild` to reuse
the release binary when debugging), verifies the manifest, hashes, archive
contents, server/plugin commit pairing, extracted plugin route registry and
runs the extracted CLI with Node absent from `PATH` for version, doctor, tool
registry, clean project catalog and credits checks. Evidence is recorded under
`docs/evidence/phase-9/` with hashes and no absolute paths.

Validated on Windows 11 x64: **56 assertions** passed, including clean
server/plugin worktrees, manifest/hash/SHA256SUMS checks, archive contents,
extracted plugin route check (`342 routes`) and extracted CLI runs with Node
absent from `PATH` (version, doctor, 349-tool registry, clean project catalog,
credits). Evidence: `docs/evidence/phase-9/packaging-smoke.json`. The recorded
artifact hashes are development-package hashes, not a stable release claim.
