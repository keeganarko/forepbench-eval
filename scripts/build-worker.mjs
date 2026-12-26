#!/usr/bin/env node
/**
 * Compiles the MIT-licensed TypeScript grader worker subset (src/types.ts,
 * src/grader.ts, src/perturbation.ts, src/counterfactual.ts, src/worker.ts)
 * into forepbench_eval/_grader/ as clean, readable ESM JavaScript.
 * HyperFormula stays external in node_modules.
 *
 * Pass --check in CI to verify zero drift between src/ and forepbench_eval/_grader/.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, "forepbench_eval", "_grader");
const CHECK_MODE = process.argv.includes("--check");
const FILES = ["types.js", "grader.js", "perturbation.js", "counterfactual.js", "worker.js"];

function compileInto(dir) {
  const tscBin = path.join(ROOT, "node_modules", ".bin", "tsc");
  execFileSync(
    tscBin,
    [
      "--target",
      "ES2023",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--strict",
      "--noUncheckedIndexedAccess",
      "--esModuleInterop",
      "--skipLibCheck",
      "--declaration",
      "false",
      "--sourceMap",
      "false",
      "--outDir",
      dir,
      path.join(ROOT, "src", "types.ts"),
      path.join(ROOT, "src", "grader.ts"),
      path.join(ROOT, "src", "perturbation.ts"),
      path.join(ROOT, "src", "counterfactual.ts"),
      path.join(ROOT, "src", "worker.ts"),
    ],
    { stdio: "inherit" },
  );
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ type: "module" }, null, 2) + "\n",
    "utf-8",
  );
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "forepbench-worker-"));
try {
  compileInto(tmpDir);
  const expectedFiles = [...FILES, "package.json"];

  if (CHECK_MODE) {
    for (const f of expectedFiles) {
      const actualPath = path.join(OUT_DIR, f);
      if (!fs.existsSync(actualPath)) {
        throw new Error(`Missing built worker file: ${actualPath}. Run "npm run build-worker".`);
      }
      const expected = fs.readFileSync(path.join(tmpDir, f), "utf-8");
      const actual = fs.readFileSync(actualPath, "utf-8");
      if (expected !== actual) {
        throw new Error(`Worker file out of sync with src/: ${actualPath}. Run "npm run build-worker".`);
      }
    }
    console.log("forepbench_eval/_grader/ is in sync with src/ TypeScript sources.");
  } else {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    for (const f of expectedFiles) {
      fs.copyFileSync(path.join(tmpDir, f), path.join(OUT_DIR, f));
    }
    console.log(`Built ${expectedFiles.length} MIT worker files into forepbench_eval/_grader/`);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
