import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { readJsonFile, writeJsonFile } from "./fs.mjs";
import { getReviewSnapshot } from "./git.mjs";
import { resolveStateDir } from "./state.mjs";

const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const INTERRUPTION_MESSAGES = new Set([
  "[Request interrupted by user]",
  "[Request interrupted by user for tool use]"
]);

function snapshotPath(cwd, sessionId) {
  const hash = createHash("sha256").update(sessionId).digest("hex");
  return path.join(resolveStateDir(cwd), `stop-review-${hash}.json`);
}

function replacementPath(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${file}.${stat.ino}.${stat.birthtimeNs}.lock`;
  } catch {
    return null;
  }
}

function discardSnapshot(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Keep hooks working even if their snapshot storage is unavailable.
  }
}

function transcriptSize(transcriptPath) {
  if (!transcriptPath) {
    return null;
  }
  try {
    return fs.statSync(transcriptPath).size;
  } catch (error) {
    return error.code === "ENOENT" ? 0 : null;
  }
}

function hasNewInterruption(transcriptPath, before, end) {
  if (!Number.isSafeInteger(before) || end === null || end === before) {
    return false;
  }
  if (end < before) {
    return true;
  }

  let fd;
  try {
    // An interruption marker is near the end of the transcript when the next
    // prompt arrives. Bound the hook's read even for a long session.
    const start = Math.max(before, end - TRANSCRIPT_TAIL_BYTES);
    const bytes = Buffer.alloc(end - start);
    fd = fs.openSync(transcriptPath, "r");
    const length = fs.readSync(fd, bytes, 0, bytes.length, start);
    return bytes.subarray(0, length).toString("utf8").split("\n").some((line) => {
      if (!line.includes("[Request interrupted by user")) {
        return false;
      }
      try {
        const entry = JSON.parse(line);
        if (entry.type !== "user" || entry.isSidechain || entry.message?.role !== "user") {
          return false;
        }
        const content = entry.message.content;
        const text = Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
          ? content[0].text
          : content;
        return INTERRUPTION_MESSAGES.has(text);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

export function captureReviewBaseline(cwd, sessionId, transcriptPath) {
  if (!sessionId) {
    return;
  }
  const file = snapshotPath(cwd, sessionId);
  const replacing = replacementPath(file);
  const transcriptOffset = transcriptSize(transcriptPath);
  if (replacing) {
    try {
      const before = readJsonFile(file);
      // Extra prompt events can arrive in the same turn. Only a subsequent
      // interruption in the main transcript invalidates the saved baseline.
      if (!hasNewInterruption(transcriptPath, before?.transcriptOffset, transcriptOffset)) {
        return;
      }
    } catch {
      // Replace an unreadable baseline with a fresh one when possible.
    }
  }

  let snapshot;
  try {
    snapshot = { ...getReviewSnapshot(cwd), transcriptOffset };
  } catch {
    // Keep the failed first attempt so a same-turn submission cannot use
    // a repository that already contains this turn's edits as a baseline.
    snapshot = { unavailable: true, transcriptOffset };
  }
  writeReviewBaseline(file, snapshot, replacing);
}

export function preserveUnavailableReviewBaseline(cwd, sessionId, transcriptPath) {
  if (!sessionId) {
    return;
  }
  const file = snapshotPath(cwd, sessionId);
  const replacing = replacementPath(file);
  if (replacing) {
    try {
      const before = readJsonFile(file);
      if (before?.unavailable || Array.isArray(before?.files)) {
        return;
      }
    } catch {
      // An unreadable snapshot cannot be the starting point for this turn.
    }
  }
  writeReviewBaseline(file, { unavailable: true, transcriptOffset: transcriptSize(transcriptPath) }, replacing);
}

function writeReviewBaseline(file, snapshot, replacing) {
  const tempFile = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonFile(tempFile, snapshot);
    if (replacing) {
      // Claim this particular baseline only after the Git snapshot is ready.
      // Another prompt may have refreshed or cleared it while Git was running.
      fs.linkSync(tempFile, replacing);
      if (replacementPath(file) !== replacing) {
        discardSnapshot(replacing);
        return;
      }
      // Rename consumes the claim atomically. If it fails, Stop must fall back
      // to review until the old baseline and its claim are cleared together.
      fs.renameSync(replacing, file);
    } else {
      fs.linkSync(tempFile, file);
    }
  } catch {
    // Another hook may already have captured the baseline. If storage failed, Stop can still review.
  } finally {
    discardSnapshot(tempFile);
  }
}

export function clearReviewBaseline(cwd, sessionId) {
  if (sessionId) {
    const file = snapshotPath(cwd, sessionId);
    const replacing = replacementPath(file);
    discardSnapshot(file);
    if (replacing) {
      discardSnapshot(replacing);
    }
  }
}

function fileStamps(files) {
  // A parent index and a nested linked worktree can refer to the same path.
  return new Map(files.map(([name, stamp, prefix = ""]) => [`${prefix}\0${name}`, stamp]));
}

export function getTurnRepositoryChanges(cwd, sessionId) {
  if (!sessionId) {
    return null;
  }
  try {
    const file = snapshotPath(cwd, sessionId);
    const replacing = replacementPath(file);
    const before = readJsonFile(file);
    if (!before || before.unavailable) {
      return null;
    }
    const after = getReviewSnapshot(cwd);
    if (!replacing || replacementPath(file) !== replacing || fs.existsSync(replacing)) {
      // An overlapping or unfinished replacement cannot prove there were no edits.
      return null;
    }
    const beforeFiles = fileStamps(before.files);
    const afterFiles = fileStamps(after.files);
    const changedFiles = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])]
      .filter((key) => beforeFiles.get(key) !== afterFiles.get(key))
      .map((key) => key.slice(key.indexOf("\0") + 1));
    const files = [...new Set(changedFiles)].sort();
    const beforeInconclusive = before.inconclusivePaths ?? before.dirtySubmodules ?? [];
    const inconclusivePaths = [...new Set([...beforeInconclusive, ...after.inconclusivePaths])].sort();
    const beforeHeads = new Map(before.worktreeHeads);
    const afterHeads = new Map(after.worktreeHeads);
    const worktreeChanges = [...new Set([...beforeHeads.keys(), ...afterHeads.keys()])]
      .filter((name) => beforeHeads.get(name) !== afterHeads.get(name))
      .sort()
      .map((name) => ({
        path: name,
        beforeHead: beforeHeads.get(name) ?? null,
        afterHead: afterHeads.get(name) ?? null
      }));
    return { beforeHead: before.head, afterHead: after.head, files, inconclusivePaths, worktreeChanges };
  } catch {
    return null;
  }
}
