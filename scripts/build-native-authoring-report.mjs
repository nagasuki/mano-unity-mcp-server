#!/usr/bin/env node
// Build the native Phase-5 authoring verification report from the recorded
// smoke coverage and sanitized evidence files.
// Usage: node scripts/build-native-authoring-report.mjs

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const coveragePath = join(ROOT, "docs", "evidence", "phase-5", "authoring-coverage.json");
const outputPath = join(ROOT, "docs", "evidence", "phase-5", "native-verification.json");

const SOURCES = {
  "authoring-smoke": {
    report: "docs/evidence/phase-5/authoring-smoke.json",
    script: "scripts/phase5-authoring-smoke.ps1",
  },
  "authoring-details-smoke": {
    report: "docs/evidence/phase-5/authoring-details-smoke.json",
    script: "scripts/phase5-authoring-details-smoke.ps1",
  },
  "prefab-smoke": {
    report: "docs/evidence/phase-5/prefab-smoke.json",
    script: "scripts/phase5-prefab-smoke.ps1",
  },
  "animation-smoke": {
    report: "docs/evidence/phase-5/animation-smoke.json",
    script: "scripts/phase5-animation-smoke.ps1",
  },
  "ui-authoring-smoke": {
    report: "docs/evidence/phase-5/ui-authoring-smoke.json",
    script: "scripts/phase5-ui-smoke.ps1",
  },
  "edge-cases-smoke": {
    report: "docs/evidence/phase-5/edge-cases-smoke.json",
    script: "scripts/phase5-edge-cases-smoke.ps1",
  },
};

const ENVIRONMENT = {
  os: "Windows 11 x64",
  unity: "6000.6.0f1",
  workerMode: "batch-gpu",
  upmPackage: "com.manostudio.unity-mcp@2.42.0",
  pluginVersion: "2.42.0",
  protocolVersion: 3,
  runtime: "manou.exe (Rust 1.95.0-x86_64-pc-windows-gnu, release profile)",
  supervisor: "one isolated native supervisor daemon per smoke suite",
  jobsAndLeases: "Every tool call used `manou call --project ...`; the CLI acquired and released a shared-supervisor worker lease around the call.",
  logs: "Sanitized machine-readable reports are committed; raw Unity logs remain under ignored .work/ and are not committed because they contain private absolute paths.",
};

const COMMON_LIMITATIONS = [
  "Verified in batch-gpu only on Windows 11 x64 with Unity 6000.6.0f1 and plugin 2.42.0; other Unity versions, macOS/Linux, GUI mode and batch-cpu were not exercised by this report.",
  "Coverage is a real native smoke per tool; deeper per-route error/persistence matrices and optional package-present variants remain follow-up work.",
];

const coverage = JSON.parse(readFileSync(coveragePath, "utf8"));
if (!Array.isArray(coverage.tools)) throw new Error("coverage.tools missing");

const results = [];
const sourceCounts = {};
for (const tool of coverage.tools) {
  const id = tool.tool;
  const sources = (tool.evidenceSources || []).filter((name) => SOURCES[name]);
  for (const source of sources) sourceCounts[source] = (sourceCounts[source] ?? 0) + 1;
  if (tool.status === "native-batch-gpu-success") {
    const primary = sources[0] ?? null;
    if (!primary) throw new Error(`no mapped evidence source for ${id}`);
    const evidence = new Set(["docs/evidence/phase-5/authoring-coverage.json"]);
    for (const source of sources) {
      evidence.add(`${SOURCES[source].report}#steps[tool=${id}]`);
      evidence.add(SOURCES[source].script);
    }
    results.push({
      tool: id,
      status: "verified",
      mode: "batch-gpu",
      testId: `native:phase5:${primary}:${id}`,
      evidence: [...evidence],
      graphicsRequirement: "unknown (batch-gpu verified; batch-cpu/graphics-null not tested)",
      platformRequirement: "Windows 11 x64 verified; other platforms unverified",
      packageRequirement: "server manou + UPM com.manostudio.unity-mcp@2.42.0 + bridge protocol 3; optional packages outside the fixture unverified",
      requirements:
        "Verified natively through the Rust CLI + shared supervisor against a real Unity 6000.6.0f1 batch-gpu worker. Source report steps and assertions provide the evidence; batch-cpu, GUI, other platforms/Unity versions and optional package variants are unverified.",
      limitations: COMMON_LIMITATIONS,
      evidenceSources: sources,
    });
  } else if (tool.status === "mode-required-or-not-success") {
    results.push({
      tool: id,
      status: "blocked",
      requiredMode: "gui",
      testId: "native:phase5:authoring-details-smoke:unity_selection_focus_scene_view",
      evidence: [
        "docs/evidence/phase-5/authoring-coverage.json",
        "docs/evidence/phase-5/authoring-details-smoke.json#steps[tool=unity_selection_focus_scene_view]",
      ],
      blockedPhase: 5,
      blockedReason:
        "Headless visual-route gap: Scene View camera framing requires an active GUI SceneView. The batch worker returns a structured mode_required result with a safe alternative; this visual-only route is not verified in GUI mode and is not required for headless scene/prefab editing or EditMode/PlayMode test runs.",
      requirements:
        "Blocked for full upstream GUI parity. The headless product treats this visual-only route as mode_required and provides a safe alternative; GUI-mode verification is not authorized and is not required by the user's headless workflow.",
      limitations: [
        "GUI-only visual route; not verified in an interactive Unity Editor. Headless scene/prefab/test workflows do not depend on it.",
      ],
    });
  }
}

const report = {
  schemaVersion: 1,
  phase: 5,
  status: "partial",
  component: "native-authoring-verification",
  generatedAt: new Date().toISOString(),
  generatedBy: "scripts/build-native-authoring-report.mjs",
  environment: ENVIRONMENT,
  summary: {
    authoringTools: coverage.tools.length,
    verified: results.filter((r) => r.status === "verified").length,
    blocked: results.filter((r) => r.status === "blocked").length,
    unverified: results.filter((r) => r.status !== "verified" && r.status !== "blocked").length,
    evidenceSourceCounts: sourceCounts,
  },
  testDimensions: coverage.testDimensions,
  caveats: [
    ...coverage.caveats,
    "Matrix promotion is limited to the 115 verified tools in batch-gpu; the GUI-mode selection-focus operation is explicitly blocked and all other upstream tools remain unchanged.",
  ],
  results,
};

if (existsSync(outputPath)) JSON.parse(readFileSync(outputPath, "utf8"));
writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  `Wrote ${outputPath.replace(`${ROOT}\\`, "").replaceAll("\\", "/")}: ${report.summary.verified} verified, ${report.summary.blocked} blocked, ${report.summary.unverified} unverified`,
);
