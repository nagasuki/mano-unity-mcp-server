#!/usr/bin/env node
// Validates the saved lighting verification artifacts (before/after snapshots,
// lighting tool reads, and the audit summary) and writes the lighting smoke
// report. The artifacts were produced by real Unity/URP tool calls and the
// lighting_audit tool; this script only checks them and records unresolved
// findings, it does not claim a clean lighting gate.
//
// Usage: node scripts/check-lighting-evidence.mjs [--evidence-dir docs/evidence/phase-7]

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const here = dirname(fileURLToPath(import.meta.url));
const evidenceDir = resolve(arg("--evidence-dir", join(here, "..", "docs", "evidence", "phase-7")));
const readJson = (name) => JSON.parse(readFileSync(join(evidenceDir, name), "utf8"));
const before = readJson("lighting-before-snapshot.json");
const after = readJson("lighting-after-snapshot.json");
const toolReads = readJson("lighting-tool-reads.json");
const audit = readJson("lighting-audit-summary.json");
const assertions = [];

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function toolData(wrapper) {
  const text = (wrapper.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  const inner = JSON.parse(text);
  return inner?.data && typeof inner.data === "object" ? inner.data : inner;
}
function lightByName(snapshot, name) {
  return (snapshot.lights ?? []).find((light) => light.name === name);
}
function run() {
  assert(before.scene === "ManoLightingVerifyScene" && after.scene === "ManoLightingVerifyScene", "before/after snapshots are from the URP verification scene");
  assert(before.pipeline === "ManoLightingURP" && after.pipeline === "ManoLightingURP", "URP pipeline is active in both snapshots");
  assert(before.lights.length === 0 && before.lightingSettings === null && before.volumes.length === 0 && before.environment.sun === null, "baseline scene had no lights, lighting settings, volumes or assigned sun");
  assert(before.probes.lightProbeGroups === 0 && before.probes.reflectionProbes === 0 && before.renderers[0].ssao === null, "baseline probe counts are zero and no SSAO feature is present");

  const sun = lightByName(after, "Sun_Key_Golden");
  const fill = lightByName(after, "Fill_Practical_Golden");
  assert(after.lights.length === 2 && Boolean(sun) && Boolean(fill), "tool-created key and fill lights are present");
  assert(sun.type === "Directional" && sun.unit === "Lux" && sun.intensity === 8000 && sun.shadowType === "Soft", "key light is a soft 8000 lux directional");
  assert(fill.type === "Point" && fill.unit === "Lumen" && fill.intensity === 100531 && fill.shadowType === "None" && fill.range === 25, "fill/practical light is a non-shadowed 100531 lumen point light in range 25");
  assert(sun.bakeType === "Realtime" && fill.bakeType === "Realtime", "both lights are realtime");
  assert(after.environment.sun === "Sun_Key_Golden" && after.environment.ambientMode === "Skybox" && after.environment.ambientIntensity === 1, "sun is assigned and ambient mode/intensity are authored");
  assert(after.environment.fog === true && after.environment.fogMode === "ExponentialSquared" && after.environment.fogDensity === 0.003, "environment tool settings applied fog and its mode/density");
  assert(after.probes.lightProbeGroups === 1 && after.probes.reflectionProbes === 1, "tool-created reflection probe and light probe group are present");
  assert(after.lightingSettings !== null && typeof after.lightingSettings.lightmapper === "string", "a LightingSettings asset is assigned");
  assert(after.volumes.length === 1 && after.volumes[0].profile === "ManoLightingVolumeProfile" && after.volumes[0].global === true, "global tier volume uses the authored profile");
  assert(after.volumes[0].overrides?.Tonemapping?.mode?.on === true && after.volumes[0].overrides.Tonemapping.mode.v === "ACES", "volume enables ACES tonemapping");
  assert(after.volumes[0].overrides?.ColorAdjustments?.postExposure?.on === true, "volume includes ColorAdjustments exposure control (relative post-exposure)");
  assert(after.camera.urpCamera?.postProcessing === true && after.camera.hdr === true, "URP camera enables post-processing and HDR");
  assert(after.urp.fields.m_ShadowCascadeCount === 4 && after.urp.fields.m_SoftShadowsSupported === true && after.urp.fields.m_ShadowDistance === 80, "URP asset uses four cascades, soft shadows and distance 80");
  assert(after.renderers[0].ssao === null, "SSAO renderer feature remains absent (recorded unresolved warning)");

  const info = toolData(toolReads.lightingInfo);
  const summary = toolData(toolReads.graphicsLightingSummary);
  assert(info.lightCount === 2 && info.lights.some((light) => light.name === "Sun_Key_Golden") && info.lights.some((light) => light.name === "Fill_Practical_Golden"), "lighting_info reports both authored lights");
  assert(info.ambientMode === "Skybox" && info.ambientIntensity === 1 && info.fogEnabled === true && info.fogDensity === 0.003, "lighting_info reports the authored environment");
  assert(summary.lightCount === 2 && summary.lights.every((light) => light.enabled === true && light.gameObjectActive === true), "graphics_lighting_summary reports both lights active");

  assert(audit.baseline.score === 81 && audit.baseline.errors === 2 && audit.after.score === 94 && audit.after.errors === 0, "lighting_audit scores improved and errors were resolved");
  assert(audit.after.resolved.includes("no-lights") && audit.after.resolved.includes("no-tonemapping"), "audit confirms lights and tonemapping were the resolved errors");
  assert(audit.after.warningsList.includes("gi-no-static-geometry") && audit.after.warningsList.includes("ssao-missing"), "audit warnings for GI static flags and SSAO remain unresolved");
  assert(audit.baseline.findings.includes("shadow-cascades-low") && audit.after.resolved.includes("shadow-cascades-low") && audit.after.resolved.includes("no-lighting-settings"), "shadow cascade and lighting-settings warnings were resolved");

  const report = {
    schemaVersion: 1,
    phase: 7,
    component: "lighting-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      renderPipeline: "URP 17.6.0 (built-in package) on a disposable fixture copy",
      qualityLevel: after.qualityLevel,
      scene: after.scene,
      workerMode: "batch-gpu managed worker",
    },
    exposurePlan: {
      conditions: "golden-hour",
      keyLux: 8000,
      keyToFillRatio: 4,
      recommendedEV100: 11.84,
      recommendedUnityExposure: 0.0002273,
      tonemapping: "ACES",
      note: "URP 17 in this project has no Exposure volume override; exposure is represented by ColorAdjustments.postExposure (0 in this verification scene) and the audit lists no-exposure-control as an accepted plugin-config exception.",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    artifacts: {
      beforeSnapshot: "docs/evidence/phase-7/lighting-before-snapshot.json",
      afterSnapshot: "docs/evidence/phase-7/lighting-after-snapshot.json",
      toolReads: "docs/evidence/phase-7/lighting-tool-reads.json",
      auditSummary: "docs/evidence/phase-7/lighting-audit-summary.json",
      fixtureSetupScript: "scripts/new-urp-lighting-fixture.ps1",
    },
    lightingAudit: {
      before: audit.baseline,
      after: audit.after,
      unresolved: audit.unresolved,
    },
    toolsExercised: [
      "unity_lighting_info",
      "unity_lighting_create (Directional key + Point practical/fill)",
      "unity_lighting_set_environment",
      "unity_lighting_create_reflection_probe",
      "unity_lighting_create_light_probe_group",
      "unity_graphics_lighting_summary",
    ],
    unresolvedFindings: [
      "gi-no-static-geometry: Baked GI is enabled by the created LightingSettings but no renderer is marked Contribute GI; no bake was run.",
      "ssao-missing: no Screen Space Ambient Occlusion renderer feature is present on the active renderer.",
      "gi-not-baked (suggestion): no lightmap exists because Generate Lighting was not run; no bake statistics were collected.",
      "no-exposure-control is an accepted exception in this URP 17 setup; ColorAdjustments.postExposure is present but left at 0, so the rendered exposure was not artistically calibrated.",
    ],
    limitations: [
      "The verification scene, URP pipeline assets, volume profile, LightingSettings asset, materials and modified URP asset live in the disposable .work/urp-lighting-fixture; they are test evidence, not a committed production game look.",
      "The plugin lighting tools do not expose light units, bake type, lighting settings, volume creation, URP shadow cascade/soft-shadow settings or LightProbeGroup positions. Those were completed through unity_execute_code and separate editor API calls after using the lighting tools.",
      "Only one golden-hour exterior rig was exercised (8000-lux soft directional key, 100531-lumen non-shadowed point, skybox ambient at intensity 1, fog). Fill ratio was taken from the exposure plan, but actual in-scene illuminance/fill was not measured; no preview render was captured.",
      "Lighting audit was run before and after the rig changes; the summary records score/finding counts and lists, not the full Markdown reports. No lighting bake, GI static markup, SSAO feature or lightmap UV work was performed.",
      "Only Windows 11 x64, Unity 6000.6.0f1, URP 17.6.0 and quality level Very Low were tested.",
    ],
  };
  const reportPath = join(evidenceDir, "lighting-smoke.json");
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Lighting evidence smoke passed: ${assertions.length} assertions`);
}
try {
  run();
} catch (error) {
  console.error(String(error?.stack ?? error));
  process.exitCode = 1;
}
