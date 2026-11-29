import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("数字上升的参考串受限额，实际路线只覆盖一半。", async () => {
  const { records } = await readInput();
  assert.equal(records.reading[3].cap,true);
  assert.equal(records.late[0].cap,false);
  assert.equal(records.clean[1].actualCoverage,0.5);
});
