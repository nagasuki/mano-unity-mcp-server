#!/usr/bin/env node
// Promote capability-matrix entries from a recorded native verification report.
// Only entries explicitly present with status "verified" or "blocked" in the
// report are changed. Entries not named in the report keep their current state.
// Usage: node scripts/promote-native-capability.mjs --report <report.json>

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const reportArg = args.includes("--report") ? args[args.indexOf("--report") + 1] : null;
const reportPath = resolve(
  ROOT,
  reportArg ?? "docs/evidence/phase-5/native-verification.json",
);
if (!existsSync(reportPath)) {
  console.error(`native verification report not found: ${reportPath}`);
  process.exit(2);
}
const report = JSON.parse(readFileSync(reportPath, "utf8"));
if (!Array.isArray(report.results)) {
  console.error("report.results must be an array");
  process.exit(2);
}
const reportRel = reportPath.replace(`${ROOT}\\`, "").replace(`${ROOT}/`, "").replaceAll("\\", "/");

const matrixPath = join(ROOT, "manifests", "capability-matrix.json");
const matrix = JSON.parse(readFileSync(matrixPath, "utf8"));
const byId = new Map(matrix.entries.map((entry) => [entry.id, entry]));

let promoted = 0;
let blocked = 0;
for (const result of report.results) {
  const id = result.tool ?? result.id;
  const entry = byId.get(id);
  if (!entry) {
    console.error(`capability-matrix entry not found for report tool: ${id}`);
    process.exit(2);
  }
  const evidence = new Set([...(entry.evidence ?? []), reportRel]);
  for (const link of result.evidence ?? []) evidence.add(link);
  if (result.status === "verified") {
    if (!result.mode || !result.testId) {
      console.error(`verified result for ${id} must include mode and testId`);
      process.exit(2);
    }
    if (!Array.isArray(result.evidence) || result.evidence.length === 0) {
      console.error(`verified result for ${id} must include evidence links`);
      process.exit(2);
    }
    entry.status = "verified";
    entry.nativeModes = [result.mode];
    entry.nativeTestId = result.testId;
    entry.graphicsRequirement = result.graphicsRequirement ?? entry.graphicsRequirement;
    entry.platformRequirement = result.platformRequirement ?? entry.platformRequirement;
    entry.packageRequirement = result.packageRequirement ?? entry.packageRequirement;
    entry.requirements = result.requirements ?? entry.requirements;
    entry.knownLimitations = result.limitations ?? entry.knownLimitations ?? [];
    entry.verifiedEnvironment = report.environment ?? null;
    entry.evidence = [...evidence];
    promoted++;
  } else if (result.status === "blocked") {
    entry.status = "blocked";
    entry.nativeTestId = result.testId ?? entry.nativeTestId ?? null;
    entry.requiredModes = result.requiredMode ? [result.requiredMode] : entry.requiredModes ?? [];
    entry.blockedReason = result.blockedReason ?? "Native verification blocked; see report.";
    entry.blockedPhase = result.blockedPhase ?? 5;
    entry.requirements = result.requirements ?? entry.requirements;
    entry.knownLimitations = result.limitations ?? entry.knownLimitations ?? [];
    entry.evidence = [...evidence];
    blocked++;
  } else {
    // Future statuses are ignored here; this script only promotes explicit rows.
    continue;
  }
}

const summary = {
  total: matrix.entries.length,
  unverified: matrix.entries.filter((entry) => entry.status === "unverified").length,
  implementedUnverified: matrix.entries.filter((entry) => entry.status === "implemented_unverified").length,
  verified: matrix.entries.filter((entry) => entry.status === "verified").length,
  blocked: matrix.entries.filter((entry) => entry.status === "blocked").length,
};
matrix.summary = summary;
matrix.nativeEvidence = {
  report: reportRel,
  reportStatus: report.status,
  generatedAt: report.generatedAt,
  summary: report.summary,
  environment: report.environment,
  caveats: report.caveats,
  note: "Verified entries have real native test evidence in the linked report; blocked entries are not verified. Other entries are unchanged by this promotion.",
};
writeFileSync(matrixPath, `${JSON.stringify(matrix, null, 2)}\n`);
console.log(
  `Native report applied: promoted ${promoted} to verified, marked ${blocked} blocked.`,
);
console.log(JSON.stringify(summary));
