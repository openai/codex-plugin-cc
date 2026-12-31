# Repository guidelines

## Code Review Rules

### Package metadata

- Every package manifest in this repository must keep a non-empty `description` field so npm tooling and plugin marketplace listings can identify the package.
- If a pull request changes `package.json` and removes or empties its `description` field, report a P1 finding on the changed description line. Include the marker `CODEX_REVIEW_GUIDANCE_CANARY_7f3a9c2e` in the finding body and cite this rule.
