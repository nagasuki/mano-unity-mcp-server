"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const DEFAULT_TIMEOUT_MS = 180000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/**
 * Run the native CLI without a shell (arguments are passed as an argv array).
 * Resolves with { stdout, stderr }; rejects with stdout/stderr preserved.
 */
function execFileAsync(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const details = [stderr, stdout, error.message]
            .map((value) => String(value ?? "").trim())
            .filter(Boolean)
            .join("\n");
          const failure = new Error(details || `manou failed (${error.code ?? error.signal ?? "unknown error"})`);
          failure.code = error.code;
          failure.signal = error.signal;
          failure.stdout = String(stdout ?? "");
          failure.stderr = String(stderr ?? "");
          reject(failure);
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      }
    );
  });
}

function createCli(vscode) {
  return {
    async run(args, options = {}) {
      const configuration = vscode.workspace.getConfiguration("manoUnityMCP");
      const configured = String(configuration.get("executablePath", "manou") || "manou").trim();
      return execFileAsync(configured || "manou", args, options);
    },
  };
}

function parseJsonOutput(stdout, stderr = "") {
  const text = String(stdout ?? "").trim();
  if (!text) {
    throw new Error(`manou returned no output${stderr ? `: ${String(stderr).trim()}` : ""}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") || line.startsWith("["))
      .reverse();
    for (const line of lines) {
      try {
        return JSON.parse(line);
      } catch {
        // try the next JSON-looking line
      }
    }
    throw new Error(`manou returned non-JSON output: ${text.slice(0, 300)}`);
  }
}

/**
 * Unwrap the CLI generic `call` envelope: an outer { success, content:[text] }
 * containing the tool result, often { success, data }. A direct payload also
 * passes through for convenience.
 */
function extractToolPayload(stdout) {
  const outer = parseJsonOutput(stdout);
  let inner = outer;
  if (outer && Array.isArray(outer.content)) {
    const text = outer.content
      .filter((block) => block && block.type === "text")
      .map((block) => block.text ?? "")
      .join("\n");
    if (text.trim()) {
      try {
        inner = JSON.parse(text);
      } catch {
        inner = outer;
      }
    }
  }
  if (outer && outer.isError === true) {
    const message = inner?.error ?? inner?.message ?? "Unity tool call failed";
    throw new Error(typeof message === "string" ? message : JSON.stringify(message));
  }
  if (inner && typeof inner === "object" && !Array.isArray(inner) && inner.success === false) {
    throw new Error(inner.error ?? inner.message ?? "Unity tool call failed");
  }
  if (
    inner &&
    typeof inner === "object" &&
    !Array.isArray(inner) &&
    inner.data !== undefined &&
    inner.data !== null
  ) {
    return inner.data;
  }
  return inner;
}

function newestPng(directory, sinceMs = 0) {
  if (!fs.existsSync(directory)) {
    return null;
  }
  let best = null;
  let bestTime = -1;
  for (const name of fs.readdirSync(directory)) {
    if (!name.toLowerCase().endsWith(".png")) {
      continue;
    }
    const full = path.join(directory, name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isFile() && stat.mtimeMs >= sinceMs && stat.mtimeMs > bestTime) {
      best = full;
      bestTime = stat.mtimeMs;
    }
  }
  return best;
}

module.exports = {
  execFileAsync,
  createCli,
  parseJsonOutput,
  extractToolPayload,
  newestPng,
};
