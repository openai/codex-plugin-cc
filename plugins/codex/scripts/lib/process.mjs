import { spawnSync } from "node:child_process";
import fs from "node:fs";
import process from "node:process";

const DEFAULT_START_TIME_TIMEOUT_MS = 2000;

export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    stdio: options.stdio ?? "pipe",
    shell: options.shell ?? (process.platform === "win32" ? (process.env.SHELL || true) : false),
    ...(options.timeout != null ? { timeout: options.timeout } : {}),
    windowsHide: true
  });

  return {
    command,
    args,
    status: result.status ?? 0,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

export function parseProcStatStartTime(statText) {
  if (typeof statText !== "string") {
    return null;
  }
  const closeParen = statText.lastIndexOf(")");
  if (closeParen === -1) {
    return null;
  }
  const fields = statText.slice(closeParen + 1).trim().split(/\s+/);
  // Field 3 (state) is index 0 after "(comm)"; field 22 (starttime) is index 19.
  const startTicks = fields[19];
  return startTicks && /^\d+$/.test(startTicks) ? startTicks : null;
}

export function readProcessStartTime(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }

  const platform = options.platform ?? process.platform;
  const timeout = options.timeout ?? DEFAULT_START_TIME_TIMEOUT_MS;

  if (platform === "linux") {
    const readFileSyncImpl = options.readFileSyncImpl ?? fs.readFileSync;
    try {
      return parseProcStatStartTime(readFileSyncImpl(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return null;
    }
  }

  const runCommandImpl = options.runCommandImpl ?? runCommand;

  if (platform === "win32") {
    const result = runCommandImpl(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToFileTimeUtc()`
      ],
      {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        timeout
      }
    );
    if (result.error || result.status !== 0) {
      return null;
    }
    const value = result.stdout.trim();
    return /^\d+$/.test(value) ? value : null;
  }

  const result = runCommandImpl("ps", ["-o", "lstart=", "-p", String(pid)], {
    cwd: options.cwd,
    env: {
      ...(options.env ?? process.env),
      LC_ALL: "C",
      TZ: "UTC"
    },
    shell: false,
    timeout
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  const value = result.stdout.trim().replace(/\s+/g, " ");
  return value || null;
}

export function readProcessStartTimes(pids, options = {}) {
  const uniquePids = [...new Set((Array.isArray(pids) ? pids : []).filter((pid) => Number.isInteger(pid) && pid > 0))];
  const results = new Map();
  if (uniquePids.length === 0) {
    return results;
  }

  const platform = options.platform ?? process.platform;
  const timeout = options.timeout ?? DEFAULT_START_TIME_TIMEOUT_MS;

  if (platform === "linux") {
    const readFileSyncImpl = options.readFileSyncImpl ?? fs.readFileSync;
    for (const pid of uniquePids) {
      try {
        const value = parseProcStatStartTime(readFileSyncImpl(`/proc/${pid}/stat`, "utf8"));
        if (value) {
          results.set(pid, value);
        }
      } catch {
        // Process exited or unreadable.
      }
    }
    return results;
  }

  const runCommandImpl = options.runCommandImpl ?? runCommand;

  if (platform === "win32") {
    const result = runCommandImpl(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-Process -Id ${uniquePids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)=$($_.StartTime.ToUniversalTime().ToFileTimeUtc())" }`
      ],
      {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        timeout
      }
    );
    if (result.error || result.status !== 0) {
      return results;
    }
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^(\d+)=(\d+)$/.exec(line.trim());
      if (match) {
        results.set(Number.parseInt(match[1], 10), match[2]);
      }
    }
    return results;
  }

  const result = runCommandImpl("ps", ["-o", "pid=,lstart=", "-p", uniquePids.join(",")], {
    cwd: options.cwd,
    env: {
      ...(options.env ?? process.env),
      LC_ALL: "C",
      TZ: "UTC"
    },
    shell: false,
    timeout
  });
  if (result.error || result.status !== 0) {
    return results;
  }
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) {
      const normalized = match[2].replace(/\s+/g, " ");
      if (normalized) {
        results.set(Number.parseInt(match[1], 10), normalized);
      }
    }
  }
  return results;
}

export function terminateVerifiedProcessTree(pid, expectedStartTime, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { attempted: false, delivered: false, method: null, skippedReason: "invalid-pid" };
  }

  const expected = typeof expectedStartTime === "string" ? expectedStartTime.trim() : "";
  if (!expected) {
    return { attempted: false, delivered: false, method: null, skippedReason: "missing-start-time" };
  }

  const hasPrefetched = Object.prototype.hasOwnProperty.call(options, "actualStartTime");
  const readStartTimeImpl = options.readProcessStartTimeImpl ?? readProcessStartTime;
  const actual = hasPrefetched ? options.actualStartTime : readStartTimeImpl(pid, options);
  if (!actual) {
    return { attempted: false, delivered: false, method: null, skippedReason: "unreadable-start-time" };
  }

  if (actual !== expected) {
    return { attempted: false, delivered: false, method: null, skippedReason: "start-time-mismatch" };
  }

  return {
    ...terminateProcessTree(pid, options),
    skippedReason: null
  };
}

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isFinite(pid)) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    if (!result.error && looksLikeMissingProcessMessage(combinedOutput)) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try {
        killImpl(pid, "SIGTERM");
        return { attempted: true, delivered: true, method: "process" };
      } catch (innerError) {
        if (innerError?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "process" };
        }
        throw innerError;
      }
    }

    return { attempted: true, delivered: false, method: "process-group" };
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
