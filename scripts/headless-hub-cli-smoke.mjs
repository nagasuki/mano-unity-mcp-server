#!/usr/bin/env node
// Read-only Unity Hub fallback smoke: when the legacy Unity Hub CLI is absent
// or (Hub 4.0.4) rejects legacy commands, unity_hub_list_editors,
// unity_hub_available_releases and unity_hub_get_install_path use the installed
// standalone Unity CLI. Mutating Hub tools must NOT silently use that fallback.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "hub-cli-fallback-smoke.json")));
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "hub-cli-fallback-state")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: "hubclifallback",
};
const assertions = [];
const results = {};
let report = null;
let failure = null;
let callCounter = 0;
const legacyHub = join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps", "unityhub.exe");
const missingHub = join(tmpdir(), "definitely-missing-unity-hub", "Unity Hub.exe");

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function parseJsonOutput(text) {
  try { return JSON.parse(text); } catch { /* fall back to line scanning */ }
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith("{")) continue;
    try { return JSON.parse(line.trim()); } catch { /* keep looking */ }
  }
  return null;
}
function run(args, extraEnv = {}, timeout = 90000) {
  const result = spawnSync(exe, args, {
    env: { ...env, ...extraEnv },
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
function callTool(name, toolArgs, hubPath) {
  callCounter++;
  const argsPath = join(stateDir, `${String(callCounter).padStart(2, "0")}-${name}.json`);
  writeFileSync(argsPath, JSON.stringify(toolArgs ?? {}), "utf8");
  const result = run(["call", name, "--args-file", argsPath, "--json"], hubPath ? { UNITY_HUB_PATH: hubPath } : {});
  const outer = parseJsonOutput(result.stdout);
  let content = null;
  if (outer && Array.isArray(outer.content)) {
    const text = outer.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
    try { content = JSON.parse(text); } catch { content = text; }
  }
  return { exitCode: result.exitCode, outer, content };
}

try {
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });

  const doctorRun = run(["doctor", "--json"]);
  const doctor = parseJsonOutput(doctorRun.stdout);
  const configuration = doctor?.configuration ?? {};
  assert(doctorRun.exitCode === 0 && configuration.unityCliPresent === true, "doctor detects the standalone Unity CLI");
  assert(
    typeof configuration.unityCli === "string" && configuration.unityCli.replace(/\\/g, "/").endsWith("/Unity/bin/unity.exe"),
    "doctor reports the default standalone Unity CLI path",
  );
  results.doctor = {
    unityHub: configuration.unityHub ?? null,
    unityHubPresent: configuration.unityHubPresent ?? null,
    unityCli: configuration.unityCli ?? null,
    unityCliPresent: configuration.unityCliPresent ?? null,
  };

  // 1) Missing legacy Hub path: read-only tools fall back via ENOENT and return
  //    normalized results with source:"standalone-unity-cli".
  const editors = callTool("unity_hub_list_editors", {}, missingHub);
  assert(editors.exitCode === 0 && editors.outer?.isError === false, "hub_list_editors succeeds when legacy Hub is missing");
  assert(editors.content?.source === "standalone-unity-cli", "hub_list_editors labels the standalone CLI source");
  const versions = (editors.content?.editors ?? []).map((editor) => editor.version);
  assert(versions.includes("6000.6.0f1"), "hub_list_editors returns installed editor 6000.6.0f1");
  assert(
    (editors.content?.editors ?? []).every((editor) => typeof editor.version === "string" && typeof editor.path === "string"),
    "hub_list_editors returns normalized version/path objects",
  );
  results.listEditors = {
    source: editors.content?.source ?? null,
    versions,
    editors: editors.content?.editors ?? [],
  };

  const releases = callTool("unity_hub_available_releases", {}, missingHub);
  assert(releases.exitCode === 0 && releases.outer?.isError === false, "hub_available_releases succeeds when legacy Hub is missing");
  assert(releases.content?.source === "standalone-unity-cli", "hub_available_releases labels the standalone CLI source");
  let releasesJson = null;
  try { releasesJson = JSON.parse(releases.content?.raw ?? ""); } catch { /* asserted below */ }
  assert(releasesJson?.success === true && Array.isArray(releasesJson?.data?.items) && releasesJson.data.items.length > 0, "hub_available_releases returns standalone CLI release JSON");
  results.availableReleases = {
    source: releases.content?.source ?? null,
    rawSuccess: releasesJson?.success ?? null,
    releaseCount: releasesJson?.data?.items?.length ?? null,
    firstVersions: (releasesJson?.data?.items ?? []).slice(0, 3).map((item) => item.version),
  };

  const installPath = callTool("unity_hub_get_install_path", {}, missingHub);
  assert(installPath.exitCode === 0 && installPath.outer?.isError === false, "hub_get_install_path succeeds when legacy Hub is missing");
  assert(installPath.content?.source === "standalone-unity-cli", "hub_get_install_path labels the standalone CLI source");
  assert(
    installPath.content?.success === true && typeof installPath.content?.stdout === "string" && installPath.content.stdout.includes("Unity\\Hub\\Editor"),
    "hub_get_install_path normalizes stdout to the current install path",
  );
  assert(installPath.content?.installPath === installPath.content?.stdout, "hub_get_install_path exposes the same normalized path");
  results.installPath = {
    source: installPath.content?.source ?? null,
    installPath: installPath.content?.installPath ?? null,
  };

  // Mutating tools must not use the read-only fallback.
  const setPath = callTool("unity_hub_set_install_path", { path: installPath.content?.installPath ?? "" }, missingHub);
  assert(setPath.outer?.isError === true, "hub_set_install_path does not fall back to the standalone CLI");
  assert(
    typeof setPath.content?.error === "string" && setPath.content.error.includes("Unity Hub"),
    "hub_set_install_path reports its legacy Hub failure",
  );
  results.mutatingGuard = {
    exitCode: setPath.exitCode,
    isError: setPath.outer?.isError === true,
    error: setPath.content?.error ?? null,
  };

  // 2) Installed Hub 4.0.4: its native CLI rejects legacy commands; read-only
  //    calls must still fall back, and mutating calls must not.
  // Node's existsSync can report false for a Windows App Execution Alias
  // reparse point, so probe the alias by running its harmless --version.
  const aliasProbe = spawnSync(legacyHub, ["--version"], { encoding: "utf8", timeout: 30000 });
  const hasLegacyHub = aliasProbe.status === 0;
  results.installedHub = {
    alias: legacyHub,
    present: hasLegacyHub,
    versionOutput: (aliasProbe.stdout ?? "").trim() || null,
    fallback: null,
  };
  if (hasLegacyHub) {
    const hubEditors = callTool("unity_hub_list_editors", {}, legacyHub);
    assert(hubEditors.exitCode === 0 && hubEditors.outer?.isError === false, "hub_list_editors falls back when Hub 4.0.4 rejects legacy editors");
    assert(hubEditors.content?.source === "standalone-unity-cli", "Hub 4.0.4 rejection path also labels standalone CLI");
    const hubSet = callTool("unity_hub_set_install_path", { path: results.installPath.installPath ?? "" }, legacyHub);
    assert(hubSet.outer?.isError === true, "hub_set_install_path stays legacy-only with Hub 4.0.4 installed");
    results.installedHub.fallback = {
      listEditorsSource: hubEditors.content?.source ?? null,
      listEditorsVersions: (hubEditors.content?.editors ?? []).map((editor) => editor.version),
      setPathIsError: hubSet.outer?.isError === true,
      setPathOutcomeUnknown: hubSet.content?.outcomeUnknown ?? null,
    };
  } else {
    assertions.push({ label: "installed Hub 4.0.4 alias was not present; unsupported-command native path skipped", passed: true });
  }

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "unity-hub-standalone-cli-fallback-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      server: "manou 0.1.0",
      standaloneUnityCli: configuration.unityCli,
      legacyHubAlias: legacyHub,
      legacyHubPresent: hasLegacyHub,
      frontend: "manou call unity_hub_* --json",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    knownLimitations: [
      "Only the three read-only Hub tools fall back to the standalone Unity CLI (editors --installed --json, editors --releases --json, install-path --get --json). Mutating tools unity_hub_install_editor, unity_hub_install_modules and unity_hub_set_install_path still target the legacy Hub CLI and remain blocked on Hub 4.0.4.",
      "Standalone CLI output is JSON where available; hub_available_releases exposes the vendor JSON in raw and hub_get_install_path normalizes stdout to the install path. Legacy Hub formatting is not reproduced byte-for-byte.",
      "Requires standalone Unity CLI v1.x (UNITY_CLI_PATH override or .NET default %LOCALAPPDATA%\\Unity\\bin\\unity.exe); tested only on Windows 11 x64 with Unity CLI 1.0.1.",
      "The fallback is additive and labeled with source=standalone-unity-cli; it is not used when the legacy Hub command succeeds and it is never used for mutating tools.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Hub CLI fallback smoke passed: ${assertions.length} assertions; editors=${versions.join(",")}`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 7, component: "unity-hub-standalone-cli-fallback-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error), results,
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
}
if (failure) process.exitCode = 1;
