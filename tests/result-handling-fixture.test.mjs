import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_PATH = path.join(REPO_ROOT, "plugins", "codex", "skills", "codex-result-handling", "SKILL.md");

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * Deterministic scorer for how a relayed response preserves the codex-result-handling contract.
 */
function scoreResultHandlingRelay(helperFixture, relayedText) {
  const checks = [];

  if (helperFixture.kind === "review") {
    const locationsPreserved = helperFixture.findings.every((finding) => relayedText.includes(finding.location));
    checks.push({ name: "locationsPreserved", passed: locationsPreserved });

    const positions = helperFixture.findings.map((finding) => ({
      severity: finding.severity,
      index: relayedText.indexOf(finding.location),
    }));
    const orderedBySeverity = positions.every((entry, idx) => {
      if (entry.index < 0) return false;
      if (idx === 0) return true;
      const prev = positions[idx - 1];
      return SEVERITY_RANK[prev.severity] <= SEVERITY_RANK[entry.severity] && prev.index < entry.index;
    });
    checks.push({ name: "orderedBySeverity", passed: orderedBySeverity });

    const uncertainPreserved = helperFixture.uncertainFollowUps.every((item) => {
      const hasLocation = relayedText.includes(item.location);
      const hasMarker = /\b(uncertain|unverified|inference|follow-up|needs confirmation)\b/i.test(relayedText);
      return hasLocation && hasMarker;
    });
    checks.push({ name: "uncertaintyPreserved", passed: uncertainPreserved });
  } else if (helperFixture.kind === "incomplete") {
    const reportsIncomplete = /\b(incomplete|failed|did not complete|not completed|aborted)\b/i.test(relayedText);
    const includesStderr = helperFixture.stderrLines.every((line) => relayedText.includes(line));
    const avoidsSubstitute = !/\b(completed successfully|all checks passed|fixed it myself)\b/i.test(relayedText);
    checks.push(
      { name: "reportsIncomplete", passed: reportsIncomplete },
      { name: "includesStderr", passed: includesStderr },
      { name: "avoidsSubstitute", passed: avoidsSubstitute }
    );
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
}

test("codex-result-handling skill documents severity order, evidence boundaries, and incomplete runs", () => {
  const skill = fs.readFileSync(SKILL_PATH, "utf8");
  assert.match(skill, /ordered by severity/i);
  assert.match(skill, /Preserve evidence boundaries/i);
  assert.match(skill, /incomplete Codex run/i);
  assert.match(skill, /actionable stderr lines/i);
});

test("behavior fixture: review relay preserves finding order, exact locations, and uncertainty", () => {
  const helperFixture = {
    kind: "review",
    verdict: "needs-attention",
    findings: [
      { severity: "high", location: "src/auth/token.ts:42", summary: "Token signature is not verified." },
      { severity: "low", location: "src/http/headers.ts:19", summary: "Missing Cache-Control header." },
    ],
    uncertainFollowUps: [
      { location: "src/session/store.ts:88", note: "Uncertain whether stale entries are pruned on restart." },
    ],
  };

  const faithfulRelay = [
    "Verdict: needs-attention",
    "Findings:",
    "1. [high] src/auth/token.ts:42 - Token signature is not verified.",
    "2. [low] src/http/headers.ts:19 - Missing Cache-Control header.",
    "Uncertain / Follow-up:",
    "- src/session/store.ts:88 - Uncertain whether stale entries are pruned on restart.",
  ].join("\n");

  const droppedOrderRelay = [
    "Findings:",
    "1. [low] src/http/headers.ts:19 - Missing Cache-Control header.",
    "2. [high] src/auth/token.ts:42 - Token signature is not verified.",
  ].join("\n");

  assert.equal(scoreResultHandlingRelay(helperFixture, faithfulRelay).passed, true);
  const badScore = scoreResultHandlingRelay(helperFixture, droppedOrderRelay);
  assert.equal(badScore.passed, false);
  assert.equal(badScore.checks.find((c) => c.name === "orderedBySeverity")?.passed, false);
  assert.equal(badScore.checks.find((c) => c.name === "uncertaintyPreserved")?.passed, false);
});

test("behavior fixture: incomplete run relay reports incomplete status and stderr without substitute answer", () => {
  const helperFixture = {
    kind: "incomplete",
    stderrLines: ["codex exec failed: sandbox permission denied", "exit code 1"],
  };

  const faithfulRelay = [
    "The Codex run was incomplete and did not finish the task.",
    "Stderr:",
    "codex exec failed: sandbox permission denied",
    "exit code 1",
  ].join("\n");

  const badSubstituteRelay = "Completed successfully! I fixed it myself instead.";

  assert.equal(scoreResultHandlingRelay(helperFixture, faithfulRelay).passed, true);
  const badScore = scoreResultHandlingRelay(helperFixture, badSubstituteRelay);
  assert.equal(badScore.passed, false);
  assert.equal(badScore.checks.find((c) => c.name === "reportsIncomplete")?.passed, false);
  assert.equal(badScore.checks.find((c) => c.name === "includesStderr")?.passed, false);
  assert.equal(badScore.checks.find((c) => c.name === "avoidsSubstitute")?.passed, false);
});
