#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const BASE = "https://raw.githubusercontent.com/microsoft/prose-benchmarks/main/FoRepBench/dataset";
const DATA_DIR = path.resolve(process.cwd(), "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

for (const file of ["seed_data.json", "FoRepBenchmarks.json"]) {
  const res = await fetch(`${BASE}/${file}`);
  if (!res.ok) throw new Error(`Failed to fetch ${file}: HTTP ${res.status}`);
  const text = await res.text();
  fs.writeFileSync(path.join(DATA_DIR, file), text, "utf-8");
  const rows = JSON.parse(text);
  console.log(`Downloaded ${file}: ${rows.length} cases`);
}
