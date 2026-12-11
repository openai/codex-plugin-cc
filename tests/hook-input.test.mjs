import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";

import { readHookInput } from "../plugins/codex/scripts/lib/fs.mjs";

test("hook input waits for EOF and decodes UTF-8 across chunks", async () => {
  const input = new PassThrough();
  const result = readHookInput(input);
  const bytes = Buffer.from('{"session_id":"тест"}');
  const split = bytes.indexOf(Buffer.from("т")) + 1;
  input.write(bytes.subarray(0, split));
  input.end(bytes.subarray(split));
  assert.deepEqual(await result, { session_id: "тест" });
});

test("blank input keeps the empty event and malformed JSON fails", async () => {
  assert.deepEqual(await readHookInput(Readable.from(["  \n"])), {});
  await assert.rejects(readHookInput(Readable.from(["{"])), SyntaxError);
});
