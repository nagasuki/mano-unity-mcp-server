#!/usr/bin/env node
// Promote ONLY contract-verified entries based on an actual differential report.
// Mock/contract evidence never promotes native Unity parity; entries remain
// implemented_unverified until native fixtures are recorded in later phases.
//
// Usage: node scripts/update-capability-matrix.mjs --differential <report.json>

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const reportArg = args.includes("--differential") ? args[args.indexOf("--differential") + 1] : null;
if (!reportArg) {
  console.error("usage: node scripts/update-capability-matrix.mjs --differential <report.json>");
  process.exit(2);
}
const reportPath = resolve(ROOT, reportArg);
if (!existsSync(reportPath)) {
  console.error(`report not found: ${reportPath}`);
  process.exit(2);
}
const report = JSON.parse(readFileSync(reportPath, "utf8"));
const matrixPath = join(ROOT, "manifests", "capability-matrix.json");
const matrix = JSON.parse(readFileSync(matrixPath, "utf8"));
const relativeReport = reportPath.replace(`${ROOT}\\`, "").replaceAll("\\", "/");
const reportRelToRepo = relativeReport.startsWith("docs/") ? relativeReport : `docs/${relativeReport}`;

if (report.status !== "pass") {
  console.error(`refusing to promote entries: differential report status is ${report.status}`);
  process.exit(1);
}

const toolByName = new Map((report.tools || []).map((tool) => [tool.name, tool]));
const extraById = new Map((report.extraCases || []).map((entry) => [entry.id, entry]));
const checkById = new Map((report.checks || []).map((entry) => [entry.id, entry]));

let promotedTools = 0;
let promotedRoutes = 0;
for (const entry of matrix.entries) {
  // Contract evidence must never downgrade native or explicitly blocked states.
  if (entry.status === "verified" || entry.status === "blocked") continue;
  if (entry.surface === "upstream-tool") {
    const result = toolByName.get(entry.id);
    if (!result?.ok) continue;
    entry.contractTestId = `oracle:differential:${entry.id}`;
    entry.status = "implemented_unverified";
    entry.requirements = "contract verified against pinned Node oracle; native Unity fixture verification pending";
    const evidence = new Set(entry.evidence || []);
    evidence.add(`${reportRelToRepo}#tools[name=${entry.id}]`);
    entry.evidence = [...evidence];
    promotedTools++;
  } else if (entry.surface === "upstream-route") {
    let testId = null;
    if (entry.id === "route:_meta/routes") {
      if (checkById.get("tools-list")?.ok) testId = "oracle:differential:catalog-dynamic-only-tool";
    } else if (entry.id === "route:uma/rename-asset") {
      if (extraById.get("gateway-dynamic-only-route")?.ok) testId = "oracle:differential:gateway-dynamic-only-route";
    }
    if (!testId) continue;
    entry.contractTestId = testId;
    entry.status = "implemented_unverified";
    entry.requirements = "route contract verified through dynamic gateway/catalog; native fixture verification pending";
    const evidence = new Set(entry.evidence || []);
    evidence.add(`${reportRelToRepo}#extraCases[id=${testId.split(":").pop()}]`);
    entry.evidence = [...evidence];
    promotedRoutes++;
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
matrix.contractEvidence = {
  report: reportRelToRepo,
  reportStatus: report.status,
  generatedAt: report.generatedAt,
  differentialCounts: report.counts,
  note: "Status implemented_unverified means code exists and the mock/contract oracle matched. It does not mean native Unity parity is verified.",
};
writeFileSync(matrixPath, `${JSON.stringify(matrix, null, 2)}\n`);
console.log(
  `Contract pass applied to ${promotedTools} tools and ${promotedRoutes} routes; existing verified/blocked entries were left unchanged.`,
);
console.log(JSON.stringify(summary));
