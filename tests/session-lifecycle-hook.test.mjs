import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir, run } from "./helpers.mjs";

const HOOK = path.resolve("plugins/codex/scripts/session-lifecycle-hook.mjs");
const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const TRANSCRIPT_PATH_ENV = "CODEX_COMPANION_TRANSCRIPT_PATH";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const OWNED = [SESSION_ID_ENV, TRANSCRIPT_PATH_ENV, PLUGIN_DATA_ENV];

function sessionStart(envFile, sessionId) {
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: "/plugin/data" };
  if (envFile == null) {
    delete env.CLAUDE_ENV_FILE;
  } else {
    env.CLAUDE_ENV_FILE = envFile;
  }
  const result = run(process.execPath, [HOOK, "SessionStart"], {
    input: JSON.stringify({
      session_id: sessionId,
      transcript_path: `/transcripts/${sessionId}.jsonl`
    }),
    env
  });
  assert.equal(result.status, 0, result.stderr);
}

function countLines(text, pattern) {
  return text.split(/\r?\n/).filter((line) => pattern.test(line.trim())).length;
}

test("SessionStart keeps one block of exports across repeated resumes", () => {
  const envFile = path.join(makeTempDir(), "session-env.sh");
  sessionStart(envFile, "session-0");
  const afterFirst = fs.readFileSync(envFile, "utf8");

  for (let index = 1; index < 10; index += 1) {
    sessionStart(envFile, `session-${index}`);
  }
  const afterLast = fs.readFileSync(envFile, "utf8");

  for (const name of OWNED) {
    assert.equal(countLines(afterLast, new RegExp(`^export ${name}=`)), 1, name);
  }
  assert.equal(countLines(afterLast, /^# >>> codex companion session env$/), 1);
  assert.equal(countLines(afterLast, /^# <<< codex companion session env$/), 1);
  assert.match(afterLast, /^export CODEX_COMPANION_SESSION_ID='session-9'$/m);
  assert.equal(afterLast.length, afterFirst.length);
});

test("SessionStart collapses the lines an older build appended", () => {
  const envFile = path.join(makeTempDir(), "session-env.sh");
  const legacy = [];
  for (let index = 0; index < 12; index += 1) {
    legacy.push(`export ${SESSION_ID_ENV}='old-${index}'`);
    legacy.push(`export ${TRANSCRIPT_PATH_ENV}='/transcripts/old-${index}.jsonl'`);
    legacy.push(`export ${PLUGIN_DATA_ENV}='${"/plugin/data"}'`);
  }
  fs.writeFileSync(
    envFile,
    [
      "# written by another plugin",
      "export PLACER_SESSION_ID='placer-1'",
      ...legacy,
      "# trailing note from another plugin",
      ""
    ].join("\n"),
    "utf8"
  );

  sessionStart(envFile, "session-new");
  const text = fs.readFileSync(envFile, "utf8");

  for (const name of OWNED) {
    assert.equal(countLines(text, new RegExp(`^export ${name}='`)), 1, name);
  }
  assert.equal(countLines(text, /^export CODEX_COMPANION_SESSION_ID=/), 1);
  assert.match(text, /^export CODEX_COMPANION_SESSION_ID='session-new'$/m);
  assert.equal(text.split(/\r?\n/)[0], "# written by another plugin");
  assert.match(text, /^export PLACER_SESSION_ID='placer-1'$/m);
  assert.match(text, /^# trailing note from another plugin$/m);
  assert.equal(text.length < legacy.join("\n").length, true);
});

test("SessionStart leaves lines it does not own untouched", () => {
  const envFile = path.join(makeTempDir(), "session-env.sh");
  const foreign = [
    `export ${SESSION_ID_ENV}="double-quoted"`,
    `export MY_${TRANSCRIPT_PATH_ENV}=1`,
    "export CODEX_COMPANION_SESSION_ID_EXTRA='x'"
  ];
  fs.writeFileSync(envFile, `${foreign.join("\n")}\n`, "utf8");

  sessionStart(envFile, "session-new");
  const lines = fs.readFileSync(envFile, "utf8").split(/\r?\n/);

  for (const line of foreign) {
    assert.equal(lines.includes(line), true, line);
  }
});

test("SessionStart rewrites the block in place when a value changes", () => {
  const envFile = path.join(makeTempDir(), "session-env.sh");
  fs.writeFileSync(envFile, "export KEEP_ME='1'\n", "utf8");
  sessionStart(envFile, "first");
  sessionStart(envFile, "second");
  const text = fs.readFileSync(envFile, "utf8");

  assert.equal(text.split(/\r?\n/)[0], "export KEEP_ME='1'");
  assert.match(text, /^export CODEX_COMPANION_SESSION_ID='second'$/m);
  assert.doesNotMatch(text, /first/);
});

test("SessionStart does nothing when CLAUDE_ENV_FILE is not set", () => {
  const dir = makeTempDir();
  sessionStart(null, "session-no-file");
  assert.deepEqual(fs.readdirSync(dir), []);
});
