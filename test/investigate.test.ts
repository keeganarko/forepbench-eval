import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { loadSplit } from "../src/dataset.js";
import { prepareCase } from "../src/grader.js";
import { investigate, isolate, mainSuite } from "../src/investigate.js";

test("replay the eight saved runs and compare every probe with the public record", () => {
  const files = mainSuite();
  const actual = investigate(files);
  assert.equal(files.length, 8);
  assert.equal(actual.records, 712);
  assert.equal(actual.disagreements, 9);
  assert.equal(actual.distinctTasks, 3);
  assert.deepEqual(actual, JSON.parse(fs.readFileSync("docs/investigation.json", "utf8")));
  for (const finding of actual.findings) {
    assert.equal(finding.baseline.outcome, "match");
    assert.equal(finding.verdict, "unresolved");
    assert.equal(new Set(finding.evidence.map(p => p.after)).size, 2);
    for (const p of finding.evidence) {
      assert.equal(p.cell, finding.isolatedCell);
      assert.equal(p.outcome, "different");
      assert.notEqual(p.before, p.after);
    }
  }
  assert.throws(() => investigate([]), /No prediction files/);
  assert.throws(() => investigate([files[0]!, files[0]!]), /duplicate run/);
});

test("replaying the real reference as its own control never changes the original workbook", () => {
  const tc = loadSplit("data", "synthetic")[43]!;
  const original = structuredClone(prepareCase(tc).workbook.baseMatrices);
  const result = isolate(tc, tc.correct_formula);
  assert.equal(result.isolatedCell, null);
  assert.equal(result.evidence.length, 0);
  assert.ok(result.attempts.length > 0);
  assert.ok(result.attempts.every(p => p.outcome === "match"));
  assert.deepEqual(prepareCase(tc).workbook.baseMatrices, original);
});
