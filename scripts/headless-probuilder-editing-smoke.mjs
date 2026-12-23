#!/usr/bin/env node
// ProBuilder editing smoke on the optional-packages fixture: extrude, bevel,
// subdivide, delete/translate/flip faces, assign a face material, boolean
// union, combine, probuilderize, center-pivot and mesh export.
//
// Usage: node scripts/headless-probuilder-editing-smoke.mjs --exe <manou.exe> --project <optional-fixture> --report <json>

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-probuilder-state")));
const instance = arg("--instance", "headlessprobuilder");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-probuilder-editing-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "900000",
  MANO_WORKER_STARTUP_TIMEOUT_MS: "1200000",
  UNITY_BRIDGE_TIMEOUT: "600000",
};
const runId = Date.now();
const name = (label) => `ManoPB_${label}_${runId}`;
const materialPath = `Assets/ManoPBEditingMaterial-${runId}.mat`;
const exportPath = `Assets/ManoPBEditingMesh-${runId}.asset`;
const scenePath = "Assets/ManoPBEditingSmokeScene.unity";
const assertions = [];
const results = {};
const steps = [];
let report = null;
let failure = null;
let materialCreated = false;
let meshExported = false;

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function runCli(args, timeout = 1200000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
let argCounter = 0;
function invokeTool(tool, toolArgs = {}, allowError = false) {
  argCounter++;
  const argsPath = join(stateDir, `${String(argCounter).padStart(2, "0")}-${tool}.json`);
  writeFileSync(argsPath, JSON.stringify(toolArgs), "utf8");
  const result = runCli(["call", tool, "--project", projectName, "--args-file", argsPath, "--json"]);
  let outer = null;
  for (const line of result.stdout.split(/\r?\n/).reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      outer = JSON.parse(line);
      break;
    } catch {
      // keep looking
    }
  }
  const text = (Array.isArray(outer?.content) ? outer.content : [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
  steps.push({ tool, isError: outer?.isError === true || result.exitCode !== 0, exitCode: result.exitCode, resultBytes: text.length });
  if ((result.exitCode !== 0 || outer?.isError === true || !outer) && !allowError) {
    throw new Error(`${tool} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 800)} ${result.stderr.slice(0, 400)}`);
  }
  return { outer, text };
}
function callTool(tool, toolArgs = {}) {
  const { text } = invokeTool(tool, toolArgs);
  let inner;
  try {
    inner = JSON.parse(text);
  } catch {
    throw new Error(`${tool} returned no JSON text payload`);
  }
  if (inner?.success === false) throw new Error(inner.error ?? `${tool} reported success=false`);
  return inner?.data && typeof inner.data === "object" ? inner.data : inner;
}
async function createCube(label, extra = {}) {
  const cube = await callTool("unity_probuilder_create_shape", { shape: "cube", name: label, ...extra });
  if (!cube || cube.name !== label) throw new Error(`failed to create ProBuilder cube ${label}`);
  return cube;
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const registration = runCli(["project", "add", "--path", projectPath, "--json"]);
  if (registration.exitCode !== 0) throw new Error(`project add failed: ${registration.stdout}${registration.stderr}`);
  const worker = runCli(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 1500000);
  if (worker.exitCode !== 0) throw new Error(`worker start failed: ${worker.stdout}${worker.stderr}`);
  await callTool("unity_scene_new", { discardUnsavedChanges: true });
  await callTool("unity_scene_save", { path: scenePath, overwrite: true });

  const extrudeName = name("Extrude");
  await createCube(extrudeName);
  const extrude = await callTool("unity_probuilder_extrude_faces", { path: extrudeName, faceIndices: [0], distance: 0.5 });
  assert(extrude.success === true && extrude.extrudedFaces === 1 && extrude.newFaces === 4 && extrude.distance === 0.5, "extrude-faces extrudes one face by 0.5");
  assert(extrude.faceCount === 10 && extrude.vertexCount === 40, "extrude-faces reports the expanded cube topology");
  const extrudeInfo = await callTool("unity_probuilder_info", { path: extrudeName });
  assert(extrudeInfo.isProBuilder === true && extrudeInfo.faceCount === 10, "extrude-faces result remains editable ProBuilder geometry");
  results.extrude = { faces: extrude.faceCount, vertices: extrude.vertexCount, newFaces: extrude.newFaces };

  const bevelName = name("Bevel");
  await createCube(bevelName);
  const bevel = await callTool("unity_probuilder_bevel_edges", { path: bevelName, faceIndices: [0], amount: 0.1 });
  assert(bevel.success === true && bevel.beveledEdges === 4 && bevel.changed === true && bevel.amount === 0.1, "bevel-edges bevels four face edges");
  const bevelInfo = await callTool("unity_probuilder_info", { path: bevelName });
  assert(bevelInfo.isProBuilder === true && bevelInfo.faceCount > 6, "bevel-edges adds geometry and leaves a ProBuilder mesh");
  results.bevel = { faces: bevel.faceCount, vertices: bevel.vertexCount, beveledEdges: bevel.beveledEdges };

  const subName = name("Subdivide");
  await createCube(subName);
  const subdivide = await callTool("unity_probuilder_subdivide", { path: subName });
  assert(subdivide.success === true && subdivide.subdividedFaces === 6 && subdivide.faceCount === 24 && subdivide.vertexCount === 96, "subdivide splits all six cube faces");
  const subInfo = await callTool("unity_probuilder_info", { path: subName });
  assert(subInfo.isProBuilder === true && subInfo.faceCount === 24, "subdivide result remains editable ProBuilder geometry");
  results.subdivide = { faces: subdivide.faceCount, vertices: subdivide.vertexCount, subdividedFaces: subdivide.subdividedFaces };

  const deleteName = name("Delete");
  await createCube(deleteName);
  const deleted = await callTool("unity_probuilder_delete_faces", { path: deleteName, faceIndices: [0] });
  assert(deleted.success === true && deleted.deletedFaces === 1 && deleted.faceCount === 5 && deleted.vertexCount === 20, "delete-faces removes one cube face");
  const deleteInfo = await callTool("unity_probuilder_info", { path: deleteName });
  assert(deleteInfo.isProBuilder === true && deleteInfo.faceCount === 5, "delete-faces result remains editable ProBuilder geometry");
  results.deleteFaces = { faces: deleted.faceCount, vertices: deleted.vertexCount };

  const translateName = name("Translate");
  await createCube(translateName);
  const translated = await callTool("unity_probuilder_translate_faces", { path: translateName, faceIndices: [0], translation: { x: 0, y: 0.5, z: 0 } });
  assert(translated.success === true && translated.movedFaces === 1 && translated.translation?.y === 0.5, "translate-faces moves one face's vertices");
  const translateInfo = await callTool("unity_probuilder_info", { path: translateName });
  assert(translateInfo.isProBuilder === true && translateInfo.faceCount === 6, "translate-faces preserves face count");
  results.translate = { movedFaces: translated.movedFaces, translation: translated.translation };

  const flipName = name("Flip");
  await createCube(flipName);
  const flipped = await callTool("unity_probuilder_flip_normals", { path: flipName });
  assert(flipped.success === true && flipped.flippedFaces === 6, "flip-normals flips all six cube faces");
  const flipInfo = await callTool("unity_probuilder_info", { path: flipName });
  assert(flipInfo.isProBuilder === true && flipInfo.faceCount === 6, "flip-normals result remains editable ProBuilder geometry");
  results.flip = { flippedFaces: flipped.flippedFaces };

  const material = await callTool("unity_material_create", { path: materialPath, shader: "Standard", color: { r: 0.8, g: 0.2, b: 0.2, a: 1 }, overwrite: true });
  assert(material.success === true && material.path === materialPath, "fixture material is created for face assignment");
  materialCreated = true;
  const materialName = name("Material");
  await createCube(materialName);
  const assigned = await callTool("unity_probuilder_set_face_material", { path: materialName, material: materialPath, faceIndices: [0] });
  assert(assigned.success === true && assigned.faces === 1 && assigned.materialPath === materialPath, "set-face-material assigns a material to one face");
  const materialInfo = await callTool("unity_probuilder_info", { path: materialName });
  assert(materialInfo.isProBuilder === true && materialInfo.submeshCount === 2, "face material assignment creates a second submesh");
  results.faceMaterial = { faces: assigned.faces, materialPath: assigned.materialPath, submeshCount: materialInfo.submeshCount };

  const boolA = name("BoolA");
  const boolB = name("BoolB");
  const boolResultName = name("BoolResult");
  await createCube(boolA, { position: { x: 0, y: 0, z: 0 } });
  await createCube(boolB, { position: { x: 0.5, y: 0, z: 0 } });
  const boolean = await callTool("unity_probuilder_boolean", { operation: "union", targetPath: boolA, otherPath: boolB, name: boolResultName, deleteSources: false });
  assert(boolean.success === true && boolean.operation === "union" && boolean.name === boolResultName && boolean.editableProBuilder === true, "boolean union returns an editable ProBuilder result");
  assert(Array.isArray(boolean.sourceInstanceIds) && boolean.sourceInstanceIds.length === 2 && boolean.sourcesDeleted === false, "boolean union records two retained sources");
  const booleanInfo = await callTool("unity_probuilder_info", { path: boolResultName });
  assert(booleanInfo.isProBuilder === true && booleanInfo.faceCount === 20 && Math.abs(booleanInfo.bounds.size.x - 1.5) < 0.001, "boolean union result has merged topology and 1.5-unit X bounds");
  results.boolean = { operation: boolean.operation, vertexCount: boolean.vertexCount, resultingFaces: booleanInfo.faceCount, boundsX: booleanInfo.bounds.size.x };

  const combineA = name("CombineA");
  const combineB = name("CombineB");
  await createCube(combineA, { position: { x: 3, y: 0, z: 0 } });
  await createCube(combineB, { position: { x: 4, y: 0, z: 0 } });
  const combined = await callTool("unity_probuilder_combine", { paths: [combineA, combineB] });
  assert(combined.success === true && combined.name === combineA && combined.combined === 2 && combined.faceCount === 12, "combine merges two cubes into the first object");
  const combineInfo = await callTool("unity_probuilder_info", { path: combineA });
  assert(combineInfo.isProBuilder === true && combineInfo.faceCount === 12 && combineInfo.vertexCount === 48, "combined object remains a 12-face ProBuilder mesh");
  results.combine = { combined: combined.combined, faces: combined.faceCount, vertices: combined.vertexCount };

  const probuilderizedName = name("ProBuilderize");
  await callTool("unity_gameobject_create", { name: probuilderizedName, primitiveType: "Cube", position: { x: 6, y: 0, z: 0 } });
  const probuilderized = await callTool("unity_probuilder_probuilderize", { path: probuilderizedName });
  assert(probuilderized.success === true && probuilderized.converted === true, "probuilderize converts a regular cube");
  const probuilderizedInfo = await callTool("unity_probuilder_info", { path: probuilderizedName });
  assert(probuilderizedInfo.isProBuilder === true && probuilderizedInfo.faceCount === 6 && probuilderizedInfo.vertexCount === 24, "probuilderize result is an editable six-face mesh");
  results.probuilderize = { converted: probuilderized.converted, faces: probuilderized.faceCount, vertices: probuilderized.vertexCount };

  const centerName = name("Center");
  await createCube(centerName, { position: { x: 7, y: 1, z: 0 } });
  const centered = await callTool("unity_probuilder_center_pivot", { path: centerName });
  assert(centered.success === true && centered.centeredPivot === true, "center-pivot reports a centered pivot");
  const centerInfo = await callTool("unity_probuilder_info", { path: centerName });
  assert(centerInfo.isProBuilder === true && centerInfo.faceCount === 6, "center-pivot preserves editable ProBuilder geometry");
  results.centerPivot = { centeredPivot: centered.centeredPivot };

  const exportName = name("Export");
  await createCube(exportName, { position: { x: 8, y: 0, z: 0 } });
  const exported = await callTool("unity_probuilder_export_mesh", { path: exportName, outputPath: exportPath, overwrite: true });
  assert(exported.success === true && exported.assetPath === exportPath && exported.vertexCount === 24, "export-mesh reports the exported asset path and vertex count");
  meshExported = existsSync(join(projectPath, exportPath));
  assert(meshExported === true, "export-mesh writes the mesh asset under Assets");
  results.exportMesh = { assetPath: exported.assetPath, vertexCount: exported.vertexCount, fileWritten: meshExported };

  report = {
    schemaVersion: 1,
    phase: 7,
    component: "probuilder-editing-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu managed worker, warm policy",
      frontend: "manou CLI generic call (native Rust routing)",
      optionalPackages: { probuilder: "6.1.4", shaderGraph: "17.6.0", inputSystem: "1.20.2", memoryProfiler: "1.2.2", mppm: "3.0.0" },
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    results,
    steps,
    limitations: [
      "ProBuilder editing verification used default cube objects and one operation per feature. Boolean subtract/intersect, polygon/UV/vertex-color editing, material blending, collider options, pivot edge cases, undo integration and GUI workflows were not exercised.",
      "Mesh export was checked by asset-path existence and the reported vertex count; reimport into Unity and external use were not exercised.",
      "Set-face-material used a Standard-shader material created for the fixture; other shader/pipeline materials were not exercised.",
      "Only Windows 11 x64, Unity 6000.6.0f1, ProBuilder 6.1.4 was exercised.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`ProBuilder editing smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1,
    phase: 7,
    component: "probuilder-editing-smoke",
    status: "failed",
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    error: String(error?.stack ?? error),
    results,
    steps,
  };
  try {
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
  } catch {
    // best effort
  }
  console.error(String(error?.stack ?? error));
} finally {
  if (meshExported || failure) {
    try { invokeTool("unity_asset_delete", { path: exportPath }, true); } catch { /* best effort */ }
  }
  if (materialCreated || failure) {
    try { invokeTool("unity_asset_delete", { path: materialPath }, true); } catch { /* best effort */ }
  }
  try { invokeTool("unity_scene_new", { discardUnsavedChanges: true }, true); } catch { /* best effort */ }
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
}
if (failure) process.exitCode = 1;
