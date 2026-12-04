import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { readJsonFile, writeJsonFile } from "./fs.mjs";
import { getReviewSnapshot } from "./git.mjs";
import { resolveStateDir } from "./state.mjs";

function snapshotPath(cwd, sessionId) {
  const hash = createHash("sha256").update(sessionId).digest("hex");
  return path.join(resolveStateDir(cwd), `stop-review-${hash}.json`);
}

function discardSnapshot(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Keep hooks working even if their snapshot storage is unavailable.
  }
}

export function captureReviewBaseline(cwd, sessionId) {
  if (!sessionId) {
    return;
  }
  const file = snapshotPath(cwd, sessionId);
  // Background subagent reports can fire UserPromptSubmit before the turn stops.
  if (fs.existsSync(file)) {
    return;
  }
  const tempFile = `${file}.${process.pid}.tmp`;
  try {
    const snapshot = getReviewSnapshot(cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonFile(tempFile, snapshot);
    fs.linkSync(tempFile, file);
  } catch {
    // Another hook may already have captured the baseline. If storage failed, Stop can still review.
  } finally {
    discardSnapshot(tempFile);
  }
}

export function clearReviewBaseline(cwd, sessionId) {
  if (sessionId) {
    discardSnapshot(snapshotPath(cwd, sessionId));
  }
}

export function getTurnRepositoryChanges(cwd, sessionId) {
  if (!sessionId) {
    return null;
  }
  try {
    const before = readJsonFile(snapshotPath(cwd, sessionId));
    const after = getReviewSnapshot(cwd);
    const beforeFiles = new Map(before.files);
    const afterFiles = new Map(after.files);
    const files = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])]
      .filter((name) => beforeFiles.get(name) !== afterFiles.get(name))
      .sort();
    const dirtySubmodules = [...new Set([...(before.dirtySubmodules ?? []), ...after.dirtySubmodules])].sort();
    return { beforeHead: before.head, afterHead: after.head, files, dirtySubmodules };
  } catch {
    return null;
  }
}
