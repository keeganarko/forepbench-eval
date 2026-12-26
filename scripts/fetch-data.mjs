#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const UPSTREAM_COMMIT = "48b16515821e8b9d9964f1264678e998592161ef";
const BASE = `https://raw.githubusercontent.com/microsoft/prose-benchmarks/${UPSTREAM_COMMIT}/FoRepBench/dataset`;
const EXPECTED_SHA256 = {
  "seed_data.json": "95adec20d879a05c0f97dcfdb8ff70f6bb50ba0320487f2debe7e853ff22ada1",
  "FoRepBenchmarks.json": "7dc32841e8b243653a2325b38fd651415ce00257780815d1785d25ac41fb28fb",
};

const DATA_DIR = path.resolve(process.cwd(), "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

for (const [file, expectedSha] of Object.entries(EXPECTED_SHA256)) {
  const res = await fetch(`${BASE}/${file}`);
  if (!res.ok) throw new Error(`Failed to fetch ${file}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(
      `SHA-256 mismatch for ${file}: expected ${expectedSha}, got ${actualSha}`,
    );
  }
  const dest = path.join(DATA_DIR, file);
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
  const rows = JSON.parse(buf.toString("utf-8"));
  console.log(`Downloaded ${file}: ${rows.length} cases (sha256=${actualSha.slice(0, 12)})`);
}
