# Release packaging (pre-release / development)

`scripts/package-release.ps1` builds the native CLI and the local UPM plugin into
two archives, then adds the PowerShell installer and (optionally) the VS Code
VSIX to a machine-readable pairing manifest and checksums.

```powershell
# Build the release CLI, then package server + plugin + installer.
pwsh -File scripts/package-release.ps1

# Reuse an already-built target\release\manou.exe.
pwsh -File scripts/package-release.ps1 -SkipBuild

# Also build and include the optional VS Code VSIX.
pwsh -File scripts/package-release.ps1 -SkipBuild -IncludeVsCodeExtension

# Optional isolated output directory.
pwsh -File scripts/package-release.ps1 -SkipBuild -OutputDir .\.work\dist
```

Default output directory: `dist/` (ignored by Git).

## Outputs

| File | Content |
|---|---|
| `mano-unity-mcp-server-<version>-win64.zip` | Top-level `mano-unity-mcp-server-<version>-win64/` containing `manou.exe`, `LICENSE`, `NOTICE`, `README.md`, `icon.png`, `LICENSES/`, `manifests/` and `docs/` (including generated evidence). |
| `com.manostudio.unity-mcp-<version>.zip` | Top-level `com.manostudio.unity-mcp-<version>/` containing the UPM package (`package.json`, all imported `.meta` files, `Editor/`, `Runtime/`, `docs/`, licenses, tools/docs folders), excluding VCS and build/cache directories. |
| `install-manou.ps1` | The versioned server CLI installer, copied to the release root. It reads `RELEASE-MANIFEST.json`, verifies hashes, stages the UPM/VSIX payloads, and supports upgrade, rollback and uninstall. |
| `mano-unity-mcp-<version>.vsix` | Optional VS Code companion. Included only with `-IncludeVsCodeExtension` or `-VsCodeVsixPath`; recorded in the manifest with a `vscodeExtension` section. |
| `RELEASE-MANIFEST.json` | Schema version, honestly-labelled `releaseStage: "development-package"` and `releaseEligible: false`, server/plugin versions and Git commits, clean-worktree flags, upstream baselines, artifact sizes and SHA-256 hashes, installer artifact, and an optional `vscodeExtension` identity. |
| `SHA256SUMS` | One line per artifact plus `RELEASE-MANIFEST.json` (four lines with the default server/plugin/installer set; five when the VSIX is included). |

The server archive is self-contained: `manou.exe` embeds the tool registry, so
the packaged CLI/MCP server does not require Node.js or the repository checkout
at runtime. The plugin archive is the Unity Editor package; use it in a project
as `com.manostudio.unity-mcp`.

### VS Code companion VSIX

The optional lightweight VS Code companion can be packaged standalone or folded
into the release manifest. `-IncludeVsCodeExtension` runs the developer-only
`npx @vscode/vsce` packaging step; alternatively pass an existing VSIX with
`-VsCodeVsixPath`. The installer then auto-stages the manifest-listed VSIX (and
still accepts an explicit `-VsCodeVsix` path).

```powershell
pwsh -File scripts/package-vscode-extension.ps1
# default output: dist\mano-unity-mcp-0.1.0.vsix
code --install-extension dist\mano-unity-mcp-0.1.0.vsix
```

Packaging uses `@vscode/vsce` via `npx`; the installed extension has no npm
runtime dependencies. `scripts/headless-vscode-vsix-smoke.ps1` builds the VSIX,
checks its manifest/content, then installs, lists and uninstalls it with `code`
using isolated `--extensions-dir` and `--user-data-dir` directories. It passes
**21 assertions**; evidence is `docs/evidence/phase-9/vscode-vsix-smoke.json`.
A separate live extension-host smoke launches VS Code 1.151.1 with
`--extensionDevelopmentPath`/`--extensionTestsPath` against isolated
user-data/extensions directories; it activates the extension, finds all six
commands and observes `manoUnityMCP.doctor` invoking a fake CLI configured
through isolated settings. It passes **10 assertions** (evidence
`docs/evidence/phase-9/vscode-extension-host-smoke.json`). Marketplace
publishing is not performed. VS Code CLI offline uninstall may leave the
on-disk extension folder behind after removing the extension from its registry.

## Installation / uninstall / rollback notes

### Server CLI installer

`install-manou.ps1` is copied into the release root by
`package-release.ps1` and listed in `RELEASE-MANIFEST.json`/`SHA256SUMS`. It
provides a versioned user install from a release directory containing the
manifest and packaged archives:

```powershell
pwsh -File install-manou.ps1 -ReleaseDir . -InstallRoot .\MyInstall
# optional: install the staged VSIX into the current VS Code profile
pwsh -File install-manou.ps1 -ReleaseDir . -InstallRoot .\MyInstall -InstallVsCodeExtension
# optional isolated VS Code profile (used by the installer smoke)
pwsh -File install-manou.ps1 -ReleaseDir . -InstallRoot .\MyInstall -InstallVsCodeExtension `
  -CodeCli code -VsCodeExtensionsDir .\vscode-extensions -VsCodeUserDataDir .\vscode-user-data
# optional VS Code extension payload when not already listed in the manifest
pwsh -File install-manou.ps1 -ReleaseDir . -InstallRoot .\MyInstall -VsCodeVsix .\mano-unity-mcp-0.1.0.vsix
# separately install the plugin as an embedded Unity project package
pwsh -File install-manou.ps1 -ReleaseDir . -InstallRoot .\MyInstall `
  -InstallUnityPlugin -UnityProjectPath .\MyUnityProject
# rollback / uninstall
pwsh -File install-manou.ps1 -InstallRoot .\MyInstall -Rollback
pwsh -File install-manou.ps1 -InstallRoot .\MyInstall -Uninstall
```

- Verifies the server/plugin artifact SHA-256 values from the manifest and
  refuses unsafe archive entries.
- Installs runtime files under `versions/<version>/`, creates
  `bin/manou.cmd`, tracks `current.txt`/`previous.txt`, and stages the UPM zip
  plus an optional VSIX under `payloads/<version>/`. A VSIX listed in the
  manifest is staged automatically; `-VsCodeVsix` overrides/adds one explicitly.
- `-InstallVsCodeExtension` optionally installs the staged VSIX through the
  VS Code CLI and verifies it with `--list-extensions`; the install marker
  records the extension identity, CLI and VS Code profile directories. Uninstall
  removes that tracked extension before deleting installer-owned files. Server
  rollback does not switch the extension version.
- `-InstallUnityPlugin -UnityProjectPath <project>` embeds the verified plugin
  zip under `<project>/Packages/<pluginName>/` and records the project/embedded
  path in the marker. Close Unity and its worker first: the installer refuses to
  run while `Temp/UnityLockfile` exists. It also refuses a project manifest that
  already depends on the plugin (or legacy `com.anklebreaker.unity-mcp`), an
  unowned embedded package, or an unmanaged legacy package folder. Uninstall
  removes the embedded package; rollback re-extracts the target version's plugin
  payload from `payloads/<version>/` to keep the server/plugin pair together.
  Server installs/rollbacks without this flag are refused once an integration is
  recorded.
- Refuses unowned Mano-shaped install roots and hash mismatches. Uninstall
  removes installer-owned files and leaves unrelated files in place. PATH is
  not modified; add `<InstallRoot>\bin` manually if desired.
- Installer smoke: `scripts/headless-installer-smoke.ps1` — **58 assertions**
  with a path containing spaces, clean run with Node/npm removed from PATH,
  versioned upgrade/rollback (synthetic manifest version reusing the real
  archives), manifest-listed VSIX auto-staging on clean install and upgrade,
  VSIX install into an isolated VS Code profile, extension preservation across
  upgrade and removal on uninstall, tamper and unowned-root refusal. Evidence:
  `docs/evidence/phase-9/installer-smoke.json`.
- Plugin smoke: `scripts/headless-installer-unity-plugin-smoke.ps1` —
  **39 assertions** on a disposable project copy with the existing manifest/lock
  dependency and stale compiled plugin assemblies removed. The embedded package
  loaded in Unity 6000.6.0f1: the batch-gpu worker reached READY in 87.2 s with
  pluginVersion 2.42.0 and served `unity_editor_state`. The manifest-conflict
  guard refused an existing dependency, upgrade without the plugin flag was
  refused, a synthetic upgrade with the flag plus rollback (plugin re-sync) and
  uninstall (embedded package removed) passed. Evidence:
  `docs/evidence/phase-9/installer-unity-plugin-smoke.json`.
- Limits: the live extension-host smoke verifies activation, command
  registration and the doctor command's CLI invocation with a fake CLI; it does
  not drive project-picker/quick-pick UI or worker-backed hierarchy/inspector/
  console/preview commands live. Server rollback does not manage extension
  versions; both synthetic releases use plugin 2.42.0, so rollback across
  differing plugin versions was not exercised; the package under test is
  development-stage (`releaseEligible:false`).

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
contents, installer artifact, optional VSIX content, server/plugin commit
pairing, extracted plugin route registry and runs the extracted CLI with Node
absent from `PATH` for version, doctor, tool registry, clean project catalog and
credits checks. Pass `-IncludeVsCodeExtension` to test the folded VSIX path.
Evidence is recorded under `docs/evidence/phase-9/` with hashes and no absolute
paths.

Validated on Windows 11 x64 with `-IncludeVsCodeExtension`: **77 assertions**
passed, including clean server/plugin worktrees, manifest/hash/SHA256SUMS
checks, installer and VSIX artifacts, VSIX content checks, archive contents,
extracted plugin route check (`342 routes`) and extracted CLI runs with Node
absent from `PATH` (version, doctor, 349-tool registry, clean project catalog,
credits). Evidence: `docs/evidence/phase-9/packaging-smoke.json`. The recorded
artifact hashes are development-package hashes, not a stable release claim.
The separate installer smoke was rerun against the current fresh package below
and passed **58 assertions**, including manifest-listed VSIX auto-staging,
optional VS Code extension installation into an isolated profile and removal on
uninstall (evidence `docs/evidence/phase-9/installer-smoke.json`). The embedded
Unity-plugin installer smoke also passed **39 assertions** against the same
fresh package (evidence
`docs/evidence/phase-9/installer-unity-plugin-smoke.json`), including its
managed worker plugin 2.42.0 READY/editor-state checks.

### Current package checkpoint (2026-12-24)

Fresh development packages were rebuilt after D-050 at server commit
`f5f0b9b` and plugin commit `feae0b3` (D-051), including both the D-047
interactive-player input and D-050 read-only Hub fallback. They predate the
D-052 set_install_path fallback code change and need a final rebuild.
`scripts/package-release-smoke.ps1
-SkipBuild -IncludeVsCodeExtension` passed **77 assertions** on the package
built under `.work/package-smoke-r77/dist` (evidence
`docs/evidence/phase-9/packaging-smoke.json`):

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| `mano-unity-mcp-server-0.1.0-win64.zip` | 17,796,666 | `9ae84c260fcd4ddc680aab916799661d547dde278f7d2b35e110b1b86e40bc9f` |
| `com.manostudio.unity-mcp-2.42.0.zip` | 14,650,209 | `7fdfadbd9a17712d6e77e4cdcfbf25d99e7b46a50693400d15964d7246bb0b99` |
| `install-manou.ps1` | 35,678 | `75724dc04df5c32dc3ce09629ed8a908d4de7edb6450f3b285ae5cd593c62626` |
| `mano-unity-mcp-0.1.0.vsix` | 10,789 | `ed007e20995665f29ccebdb0064da2af37cf33d5d8bfbaf352e61fe9acb4478c` |
| `RELEASE-MANIFEST.json` | 1,939 | `26658b1f22fd38137a418a21557d40a11734a774939da7b540e2213034175926` |

Installer smoke passed **58 assertions** and embedded-Unity-plugin installer
smoke passed **39 assertions on the first attempt** against this package. The
earlier D-049 stale-`Temp/UnityLockfile` flake did not recur here but remains a
documented residual worker-shutdown cleanup risk (D-049); installer refusal on
an open project is intentional safety behavior.

`releaseStage` remains `development-package`, `releaseEligible:false`; no
release tag or full-parity claim exists. Independent builds produce different
archive/VSIX bytes (the VSIX hash changed across previous builds even with the
same byte size), so packaging is **not byte-for-byte reproducible**
(zip/VSIX metadata/timestamps or binary build variance). The hashes above
identify only the validated checkpoint package under `.work`; the package
smoke, not a stable release, is the evidence.
