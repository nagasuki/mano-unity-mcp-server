#!/usr/bin/env node
// Test-runner retention cleanup probe. Starts a managed worker and invokes the
// private MCPTestRunnerCommands.CleanupExpiredJobs retention routine through
// unity_execute_code reflection with synthetic completed TestJobs:
//  - an expired job (>30 min) is evicted while an immediately fresh job remains
//  - >128 retained jobs triggers count-pressure eviction down to 128 while the
//    newest job is preserved
//  - SnapshotBytes > 32 MiB triggers byte-pressure eviction of the oversized
//    non-newest job
// All synthetic jobs are removed and the eviction counter is restored.

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const exe = resolve(arg("--exe", join(process.cwd(), "target", "release", "manou.exe")));
const projectPath = resolve(arg("--project"));
const projectName = basename(projectPath);
const stateDir = resolve(arg("--state-dir", join(process.cwd(), "..", ".work", "headless-test-retention-state")));
const instance = arg("--instance", "headlesstestretention");
const reportPath = resolve(arg("--report", join(process.cwd(), "..", ".work", "headless-test-retention-smoke.json")));
const env = {
  ...process.env,
  MANO_SUPERVISOR_DIR: stateDir,
  MANO_PROJECTS_FILE: join(stateDir, "projects.json"),
  MANO_SUPERVISOR_INSTANCE: instance,
  MANO_IDLE_CHECK_MS: "1000",
  MANO_WORKER_IDLE_MS: "300000",
  MANO_WORKER_STARTUP_TIMEOUT_MS: "1200000",
  UNITY_BRIDGE_TIMEOUT: "600000",
};
const probeCode = `
var commandsType = System.Type.GetType("UnityMCP.Editor.MCPTestRunnerCommands, AnkleBreaker.UnityMCP.Editor");
if (commandsType == null) return new { success = false, error = "MCPTestRunnerCommands type not found" };
var flags = System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic;
var instanceFlags = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic;
var jobType = commandsType.GetNestedType("TestJob", System.Reflection.BindingFlags.NonPublic);
var statusType = commandsType.GetNestedType("TestJobStatus", System.Reflection.BindingFlags.NonPublic);
if (jobType == null || statusType == null) return new { success = false, error = "TestJob types not found" };
var jobsField = commandsType.GetField("_jobs", flags);
var evictionsField = commandsType.GetField("_historyEvictions", flags);
var cleanup = commandsType.GetMethod("CleanupExpiredJobs", flags);
var serialize = commandsType.GetMethod("SerializeHistoryRetention", flags);
if (jobsField == null || evictionsField == null || cleanup == null || serialize == null) return new { success = false, error = "retention reflection members not found" };
var jobs = (System.Collections.IDictionary)jobsField.GetValue(null);
var succeeded = System.Enum.Parse(statusType, "Succeeded");
var fJobId = jobType.GetField("JobId", instanceFlags);
var fMode = jobType.GetField("Mode", instanceFlags);
var fStatus = jobType.GetField("Status", instanceFlags);
var fStarted = jobType.GetField("StartedAt", instanceFlags);
var fCompleted = jobType.GetField("CompletedAt", instanceFlags);
var fSnapshotDirty = jobType.GetField("SnapshotDirty", instanceFlags);
var fSnapshotBytes = jobType.GetField("SnapshotBytes", instanceFlags);
var editMode = System.Enum.Parse(fMode.FieldType, "EditMode");
var initialJobs = jobs.Count;
var initialEvictions = (int)evictionsField.GetValue(null);
if (initialJobs != 0) {
    return new { success = false, error = "expected empty test job history before retention probe", initialJobs = initialJobs, initialEvictions = initialEvictions };
}
var now = System.DateTime.UtcNow;
var exp = System.Activator.CreateInstance(jobType);
fJobId.SetValue(exp, "mano-retention-exp0");
fMode.SetValue(exp, editMode);
fStatus.SetValue(exp, succeeded);
fStarted.SetValue(exp, now.AddMinutes(-32));
fCompleted.SetValue(exp, now.AddMinutes(-31));
fSnapshotDirty.SetValue(exp, false);
fSnapshotBytes.SetValue(exp, 0L);
jobs.Add("mano-retention-exp0", exp);
var fresh = System.Activator.CreateInstance(jobType);
fJobId.SetValue(fresh, "mano-retention-fresh0");
fMode.SetValue(fresh, editMode);
fStatus.SetValue(fresh, succeeded);
fStarted.SetValue(fresh, now);
fCompleted.SetValue(fresh, now);
fSnapshotDirty.SetValue(fresh, false);
fSnapshotBytes.SetValue(fresh, 0L);
jobs.Add("mano-retention-fresh0", fresh);
var changedExpiry = (bool)cleanup.Invoke(null, null);
var expRemoved = !jobs.Contains("mano-retention-exp0");
var freshRetained = jobs.Contains("mano-retention-fresh0");
var expiryEvictions = (int)evictionsField.GetValue(null) - initialEvictions;
var fakeKeys = new System.Collections.Generic.List<string>();
foreach (System.Collections.DictionaryEntry entry in jobs) {
    var key = entry.Key as string;
    if (key != null && key.StartsWith("mano-retention-")) fakeKeys.Add(key);
}
foreach (var key in fakeKeys) jobs.Remove(key);

var batchBase = System.DateTime.UtcNow.AddSeconds(10);
for (var i = 0; i < 150; i++) {
    var job = System.Activator.CreateInstance(jobType);
    fJobId.SetValue(job, "mano-retention-batch-" + i);
    fMode.SetValue(job, editMode);
    fStatus.SetValue(job, succeeded);
    fStarted.SetValue(job, batchBase.AddSeconds(i));
    fCompleted.SetValue(job, System.DateTime.UtcNow);
    fSnapshotDirty.SetValue(job, false);
    fSnapshotBytes.SetValue(job, 0L);
    jobs.Add("mano-retention-batch-" + i, job);
}
var beforeMaxEvictions = (int)evictionsField.GetValue(null);
var changedMax = (bool)cleanup.Invoke(null, null);
var countAfterMax = jobs.Count;
var oldestRemoved = !jobs.Contains("mano-retention-batch-0");
var newestRetained = jobs.Contains("mano-retention-batch-149");
var maxEvictions = (int)evictionsField.GetValue(null) - beforeMaxEvictions;
fakeKeys = new System.Collections.Generic.List<string>();
foreach (System.Collections.DictionaryEntry entry in jobs) {
    var key = entry.Key as string;
    if (key != null && key.StartsWith("mano-retention-")) fakeKeys.Add(key);
}
foreach (var key in fakeKeys) jobs.Remove(key);

var big = System.Activator.CreateInstance(jobType);
fJobId.SetValue(big, "mano-retention-big0");
fMode.SetValue(big, editMode);
fStatus.SetValue(big, succeeded);
fStarted.SetValue(big, System.DateTime.UtcNow.AddMinutes(-2));
fCompleted.SetValue(big, System.DateTime.UtcNow);
fSnapshotDirty.SetValue(big, false);
fSnapshotBytes.SetValue(big, 33L * 1024L * 1024L);
jobs.Add("mano-retention-big0", big);
var newest = System.Activator.CreateInstance(jobType);
fJobId.SetValue(newest, "mano-retention-newest0");
fMode.SetValue(newest, editMode);
fStatus.SetValue(newest, succeeded);
fStarted.SetValue(newest, System.DateTime.UtcNow.AddMinutes(1));
fCompleted.SetValue(newest, System.DateTime.UtcNow);
fSnapshotDirty.SetValue(newest, false);
fSnapshotBytes.SetValue(newest, 0L);
jobs.Add("mano-retention-newest0", newest);
var beforeByteEvictions = (int)evictionsField.GetValue(null);
var changedByte = (bool)cleanup.Invoke(null, null);
var bigRemoved = !jobs.Contains("mano-retention-big0");
var byteFreshRetained = jobs.Contains("mano-retention-newest0");
var byteEvictions = (int)evictionsField.GetValue(null) - beforeByteEvictions;
fakeKeys = new System.Collections.Generic.List<string>();
foreach (System.Collections.DictionaryEntry entry in jobs) {
    var key = entry.Key as string;
    if (key != null && key.StartsWith("mano-retention-")) fakeKeys.Add(key);
}
foreach (var key in fakeKeys) jobs.Remove(key);
evictionsField.SetValue(null, initialEvictions);
var serialized = serialize.Invoke(null, null);
var serializedType = serialized.GetType();
var retainedJobs = serializedType.GetProperty("retainedJobs").GetValue(serialized);
var maxJobsValue = serializedType.GetProperty("maxJobs").GetValue(serialized);
var expiryMinutes = serializedType.GetProperty("expiryMinutes").GetValue(serialized);
var snapshotBudgetBytes = serializedType.GetProperty("snapshotBudgetBytes").GetValue(serialized);
return new {
    success = true,
    initialJobs = initialJobs,
    initialEvictions = initialEvictions,
    finalJobs = jobs.Count,
    expiry = new { changed = changedExpiry, removed = expRemoved, freshRetained = freshRetained, evictionsDelta = expiryEvictions },
    maxJobs = new { changed = changedMax, countAfter = countAfterMax, oldestRemoved = oldestRemoved, newestRetained = newestRetained, evictionsDelta = maxEvictions },
    byteBudget = new { changed = changedByte, bigRemoved = bigRemoved, newestRetained = byteFreshRetained, evictionsDelta = byteEvictions },
    retention = new { retainedJobs = retainedJobs, maxJobs = maxJobsValue, expiryMinutes = expiryMinutes, snapshotBudgetBytes = snapshotBudgetBytes }
};
`;
const assertions = [];
let report = null;
let failure = null;
const steps = [];

function assert(condition, label) {
  assertions.push({ label, passed: Boolean(condition) });
  if (!condition) throw new Error(`assertion failed: ${label}`);
}
function run(args, timeout = 900000) {
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  return { exitCode: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
function parseJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* try line scan */ }
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.startsWith("{")) continue;
    try { return JSON.parse(line); } catch { /* keep looking */ }
  }
  return null;
}
function callTool(name, args, timeout = 600000) {
  const argsPath = join(stateDir, `${String(steps.length + 1).padStart(2, "0")}-${name}.json`);
  writeFileSync(argsPath, JSON.stringify(args), "utf8");
  const result = run(["call", name, "--project", projectName, "--args-file", argsPath, "--json"], timeout);
  const outer = parseJson(result.stdout);
  let text = "";
  if (Array.isArray(outer?.content)) {
    text = outer.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
  }
  let content = null;
  try { content = JSON.parse(text); } catch { content = null; }
  const data = content?.data && typeof content.data === "object" ? content.data : content;
  const payload = data?.result ?? data?.data ?? data ?? content;
  steps.push({ tool: name, exitCode: result.exitCode, isError: outer?.isError === true, textBytes: text.length });
  return { exitCode: result.exitCode, outer, content, payload, text };
}

try {
  spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  const registration = run(["project", "add", "--path", projectPath, "--json"]);
  assert(registration.exitCode === 0, "project registered");
  const worker = run(["worker", "start", "--project", projectName, "--mode", "batch-gpu", "--policy", "warm", "--json"], 1500000);
  assert(worker.exitCode === 0 && /"state"\s*:\s*"READY"/.test(worker.stdout), "managed batch-gpu worker is READY");
  const probe = callTool("unity_execute_code", { code: probeCode });
  if (!probe.payload?.success) {
    console.error(`RETENTION PROBE RESPONSE: ${probe.text.slice(0, 2500)}`);
  }
  assert(probe.exitCode === 0 && probe.outer?.isError === false && probe.payload?.success === true, "retention reflection probe executed in Unity worker");
  const p = probe.payload;
  assert(p.initialJobs === 0, "test job history starts empty in fresh worker");
  assert(p.expiry?.changed === true && p.expiry?.removed === true && p.expiry?.freshRetained === true, "expired completed job is evicted and fresh job retained");
  assert(p.expiry?.evictionsDelta === 1, "expiry eviction increments history eviction count");
  assert(p.maxJobs?.changed === true && p.maxJobs?.countAfter === 128 && p.maxJobs?.oldestRemoved === true && p.maxJobs?.newestRetained === true, "count pressure evicts oldest jobs down to 128 while retaining newest");
  assert(p.maxJobs?.evictionsDelta === 22, "150-job pressure evicts 22 jobs and counts evictions");
  assert(p.byteBudget?.changed === true && p.byteBudget?.bigRemoved === true && p.byteBudget?.newestRetained === true, "byte budget pressure evicts oversized non-newest job");
  assert(p.byteBudget?.evictionsDelta === 1, "byte-pressure eviction increments history eviction count");
  assert(p.retention?.maxJobs === 128 && p.retention?.expiryMinutes === 30 && p.retention?.snapshotBudgetBytes === 33554432, "retention metadata reports 128 jobs, 30 minutes and 32 MiB budget");
  assert(p.finalJobs === 0, "synthetic jobs removed and job history restored empty");

  report = {
    schemaVersion: 1,
    phase: 8,
    component: "test-retention-smoke",
    status: "pass",
    environment: {
      os: "Windows 11 x64",
      unity: "6000.6.0f1",
      mode: "batch-gpu managed worker, EditMode plugin assembly loaded",
      frontend: "manou call unity_execute_code --project ... --json",
    },
    assertions: assertions.map((item) => item.label),
    assertionsPassed: assertions.length,
    probe: p,
    steps,
    knownLimitations: [
      "Retention cleanup was exercised by invoking the real private MCPTestRunnerCommands.CleanupExpiredJobs routine via reflection in a native Unity worker with synthetic completed TestJobs and synthetic timestamps/bytes. It does not wait a real 30 minutes.",
      "The synthetic jobs were removed and the eviction counter restored; fresh-worker history started empty and ended empty. Real SessionState persistence across an editor process restart was not exercised here.",
      "This verifies cleanup/eviction mechanics and historyRetention config, not concurrent test execution or real long-running historical jobs.",
    ],
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Test retention smoke passed: ${assertions.length} assertions`);
} catch (error) {
  failure = error;
  report = {
    schemaVersion: 1, phase: 8, component: "test-retention-smoke", status: "failed",
    assertions: assertions.map((item) => item.label), assertionsPassed: assertions.length,
    error: String(error?.stack ?? error), steps,
  };
  try { writeFileSync(reportPath, JSON.stringify(report, null, 2)); } catch { /* best effort */ }
  console.error(String(error?.stack ?? error));
} finally {
  try { spawnSync(exe, ["daemon", "stop", "--discard-unsaved", "--json"], { env, encoding: "utf8", timeout: 120000 }); } catch { /* best effort */ }
}
if (failure) process.exitCode = 1;
