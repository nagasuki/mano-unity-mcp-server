#!/usr/bin/env node
// Render a concise review document from manifests/capability-matrix.json.
// Usage: node scripts/render-capability-matrix.mjs

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const matrix = JSON.parse(readFileSync(join(root, "manifests", "capability-matrix.json"), "utf8"));
const bySurface = new Map();
for (const entry of matrix.entries) {
  const key = entry.surface;
  if (!bySurface.has(key)) bySurface.set(key, []);
  bySurface.get(key).push(entry);
}
const countBy = (list, key) => {
  const out = {};
  for (const item of list) out[item[key]] = (out[item[key]] ?? 0) + 1;
  return out;
};
const lines = [];
lines.push("# Capability Matrix");
lines.push("");
lines.push("Generated from `manifests/capability-matrix.json`. Do not hand-edit this summary; regenerate with `node scripts/render-capability-matrix.mjs`.");
lines.push("");
lines.push("## Summary");
lines.push("");
lines.push("| Surface | Entries | Status |");
lines.push("|---|---:|---|");
for (const [surface, entries] of bySurface) {
  const status = countBy(entries, "status");
  lines.push(`| ${surface} | ${entries.length} | ${Object.entries(status).map(([k, v]) => `${k}: ${v}`).join(", ")} |`);
}
lines.push("");
lines.push(`Total: **${matrix.summary.total}** entries — ${matrix.summary.unverified} unverified, ${matrix.summary.implementedUnverified} implemented-unverified, ${matrix.summary.verified} verified, ${matrix.summary.blocked} blocked.`);
if (matrix.summary.blockedOutOfScope !== undefined) {
  lines.push(`Blocked breakdown: ${matrix.summary.blockedOutOfScope} entries are excluded optional-package scope (user decision 2026-12-24); ${matrix.summary.blockedInScope} entries remain in-scope blocked (2 Unity Hub editor/module install tools legacy-CLI incompatible, 9 GUI-only user-accepted blocked, 1 instance selection, 1 internal route).`);
}
lines.push("");
lines.push("## Verification rules");
lines.push("");
for (const note of matrix.notes) lines.push(`- ${note}`);
lines.push("");
lines.push("## Status by phase");
lines.push("");
lines.push("| Phase | Unverified | Implemented unverified | Verified | Blocked |");
lines.push("|---|---:|---:|---:|---:|");
const phaseOf = (entry) => {
  if (entry.surface === "mano-tool") return "new-capability";
  if (entry.surface === "upstream-route") return "route-special";
  if (entry.tier === "advanced") return "2-or-native";
  return "2-contract";
};
for (const phase of ["2-contract", "2-or-native", "route-special", "new-capability"]) {
  const list = matrix.entries.filter((e) => phaseOf(e) === phase);
  const s = countBy(list, "status");
  lines.push(`| ${phase} | ${s.unverified ?? 0} | ${s.implemented_unverified ?? 0} | ${s.verified ?? 0} | ${s.blocked ?? 0} |`);
}
lines.push("");
lines.push("A route or tool may move from `unverified` only with recorded test evidence. Mock-only tests do not verify native Unity parity.");
lines.push("");
writeFileSync(join(root, "docs", "CAPABILITY_MATRIX.md"), `${lines.join("\n")}\n`);
console.log(`Wrote docs/CAPABILITY_MATRIX.md (${matrix.entries.length} entries)`);
