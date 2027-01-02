import test from "node:test";
import assert from "node:assert/strict";
import process from "node:process";

import {
  parseProcStatStartTime,
  readProcessStartTime,
  readProcessStartTimes,
  terminateProcessTree,
  terminateVerifiedProcessTree
} from "../plugins/codex/scripts/lib/process.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

test("parseProcStatStartTime handles spaces and parentheses in comm", () => {
  // Fields 3..22: state(3) ppid(4) ... starttime(22)
  const fieldsAfterComm = [
    "S", "1", "2", "3", "4", "5", "6", "7", "8", "9",
    "10", "11", "12", "13", "14", "15", "16", "17", "18", "987654321",
    "20", "21"
  ].join(" ");
  assert.equal(parseProcStatStartTime(`42 (my (worker) 1) ${fieldsAfterComm}`), "987654321");
  assert.equal(parseProcStatStartTime("malformed"), null);
});

test("readProcessStartTime reads platform-specific start times", () => {
  assert.equal(
    readProcessStartTime(42, {
      platform: "linux",
      readFileSyncImpl(filePath) {
        assert.equal(filePath, "/proc/42/stat");
        return "42 (node) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 123456 20";
      }
    }),
    "123456"
  );

  assert.equal(
    readProcessStartTime(42, {
      platform: "darwin",
      runCommandImpl(command, args, opts) {
        assert.equal(command, "ps");
        assert.deepEqual(args, ["-o", "lstart=", "-p", "42"]);
        assert.equal(opts.shell, false);
        assert.equal(opts.env.LC_ALL, "C");
        assert.equal(opts.env.TZ, "UTC");
        return { command, args, status: 0, signal: null, stdout: "  Fri Jan  2 09:00:00 2027 \n", stderr: "", error: null };
      }
    }),
    "Fri Jan 2 09:00:00 2027"
  );

  assert.equal(
    readProcessStartTime(42, {
      platform: "win32",
      runCommandImpl(command, args, opts) {
        assert.equal(command, "powershell.exe");
        assert.equal(opts.shell, false);
        assert.ok(args.includes("-NoProfile"));
        return { command, args, status: 0, signal: null, stdout: "134433291609316956\r\n", stderr: "", error: null };
      }
    }),
    "134433291609316956"
  );

  const live = readProcessStartTime(process.pid);
  assert.equal(typeof live, "string");
  assert.ok(live.length > 0);
});

test("terminateVerifiedProcessTree terminates only when start time matches", () => {
  let killed = 0;
  const runCommandImpl = () => {
    killed += 1;
    return { command: "taskkill", args: [], status: 0, signal: null, stdout: "", stderr: "", error: null };
  };

  const missing = terminateVerifiedProcessTree(1234, null, {
    platform: "win32",
    runCommandImpl,
    readProcessStartTimeImpl() {
      throw new Error("should not read start time when expected start time is missing");
    }
  });
  assert.equal(missing.attempted, false);
  assert.equal(missing.skippedReason, "missing-start-time");
  assert.equal(killed, 0);

  const unreadable = terminateVerifiedProcessTree(1234, "100", {
    platform: "win32",
    runCommandImpl,
    readProcessStartTimeImpl: () => null
  });
  assert.equal(unreadable.attempted, false);
  assert.equal(unreadable.skippedReason, "unreadable-start-time");
  assert.equal(killed, 0);

  const mismatched = terminateVerifiedProcessTree(1234, "100", {
    platform: "win32",
    runCommandImpl,
    readProcessStartTimeImpl: () => "200"
  });
  assert.equal(mismatched.attempted, false);
  assert.equal(mismatched.skippedReason, "start-time-mismatch");
  assert.equal(killed, 0);

  const matched = terminateVerifiedProcessTree(1234, "100", {
    platform: "win32",
    runCommandImpl,
    readProcessStartTimeImpl: () => "100"
  });
  assert.equal(matched.attempted, true);
  assert.equal(matched.delivered, true);
  assert.equal(matched.skippedReason, null);
  assert.equal(killed, 1);

  const prefetchedMatch = terminateVerifiedProcessTree(1234, "100", {
    platform: "win32",
    runCommandImpl,
    actualStartTime: "100",
    readProcessStartTimeImpl() {
      throw new Error("should not probe when actualStartTime is prefetched");
    }
  });
  assert.equal(prefetchedMatch.delivered, true);
  assert.equal(killed, 2);

  const prefetchedMismatch = terminateVerifiedProcessTree(1234, "100", {
    platform: "win32",
    runCommandImpl,
    actualStartTime: "999",
    readProcessStartTimeImpl() {
      throw new Error("should not probe when actualStartTime is prefetched");
    }
  });
  assert.equal(prefetchedMismatch.attempted, false);
  assert.equal(prefetchedMismatch.skippedReason, "start-time-mismatch");
  assert.equal(killed, 2);
});

test("readProcessStartTimes batches multiple PIDs into one platform query", () => {
  let winCalls = 0;
  const winMap = readProcessStartTimes([101, 202, 101], {
    platform: "win32",
    runCommandImpl(command, args) {
      winCalls += 1;
      assert.equal(command, "powershell.exe");
      assert.ok(args.at(-1).includes("101,202"));
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "101=134433291609316956\r\n202=134433291609999999\r\n",
        stderr: "",
        error: null
      };
    }
  });
  assert.equal(winCalls, 1);
  assert.equal(winMap.get(101), "134433291609316956");
  assert.equal(winMap.get(202), "134433291609999999");

  let darwinCalls = 0;
  const darwinMap = readProcessStartTimes([101, 202], {
    platform: "darwin",
    runCommandImpl(command, args) {
      darwinCalls += 1;
      assert.equal(command, "ps");
      assert.deepEqual(args, ["-o", "pid=,lstart=", "-p", "101,202"]);
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "  101 Fri Jan  2 09:00:00 2027\n  202 Fri Jan  2 09:01:00 2027\n",
        stderr: "",
        error: null
      };
    }
  });
  assert.equal(darwinCalls, 1);
  assert.equal(darwinMap.get(101), "Fri Jan 2 09:00:00 2027");
  assert.equal(darwinMap.get(202), "Fri Jan 2 09:01:00 2027");

  const liveMap = readProcessStartTimes([process.pid]);
  assert.equal(liveMap.get(process.pid), readProcessStartTime(process.pid));
});
