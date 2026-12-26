#!/usr/bin/env node
/**
 * Deterministically generates assets/results.svg and the compact 6-column summary table
 * inside README.md directly from committed results/*.jsonl traces.
 * Pass --check in CI to fail if README.md or assets/results.svg drifts from results/*.jsonl.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSplit } from "../dist/src/dataset.js";
import { gradeRepairWithPerturbations } from "../dist/src/perturbation.js";
import { cohensKappa } from "../dist/src/stats.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");
const RESULTS_DIR = path.join(ROOT, "results");
const README_PATH = path.join(ROOT, "README.md");
const SVG_PATH = path.join(ROOT, "assets", "results.svg");

const MODELS = [
  { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash" },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
  { id: "gpt-4.1", label: "GPT-4.1" },
  { id: "gpt-4.1-mini", label: "GPT-4.1 mini" },
];

function loadCaseMap() {
  const map = new Map();
  for (const c of [...loadSplit(DATA_DIR, "seed"), ...loadSplit(DATA_DIR, "synthetic")]) {
    map.set(c.id, c);
  }
  return map;
}

function summarizeFile(filePath, caseMap) {
  const lines = fs.readFileSync(filePath, "utf-8").split(/\r?\n/).filter((l) => l.trim());
  const rows = lines.map((l) => JSON.parse(l));
  let staticMatch = 0;
  let cfMatch = 0;
  let overturned = 0;
  let scorable = 0;
  const judgeBool = [];
  const cfBool = [];

  for (const r of rows) {
    const c = caseMap.get(r.id);
    if (!c) throw new Error(`Unknown case id ${r.id} in ${filePath}`);
    const g = gradeRepairWithPerturbations(c, r.formula);
    if (g.status !== "scorable") continue;
    scorable++;
    if (g.executionMatch) staticMatch++;
    if (g.counterfactualMatch) cfMatch++;
    if (g.perturbation?.overturnedSingleStateMatch) overturned++;
    if (typeof r.llmJudgePass === "boolean") {
      judgeBool.push(r.llmJudgePass);
      cfBool.push(g.counterfactualMatch);
    }
  }
  const kappa = judgeBool.length > 0 ? cohensKappa(judgeBool, cfBool).kappa : null;
  return {
    n: scorable,
    staticMatch,
    staticPct: (100 * staticMatch) / scorable,
    cfMatch,
    cfPct: (100 * cfMatch) / scorable,
    overturned,
    kappa,
  };
}

function renderSvg(summaryByModel) {
  const W = 820;
  const H = 342;
  const left = 160;
  const right = 748;
  const plotW = right - left;
  const top = 84;
  const rowGap = 56;
  const barH = 17;

  const gridTicks = [0, 20, 40, 60, 80];
  const gridLines = gridTicks
    .map((t) => {
      const x = left + (t / 80) * plotW;
      return `
    <line x1="${x.toFixed(1)}" y1="${top - 10}" x2="${x.toFixed(1)}" y2="${top + rowGap * 4 - 10}" stroke="#e6ebf2" stroke-width="1"/>
    <text x="${x.toFixed(1)}" y="${top + rowGap * 4 + 8}" text-anchor="middle" font-size="11" fill="#64748b">${t}%</text>`;
    })
    .join("");

  const bars = MODELS.map((m, idx) => {
    const s = summaryByModel[m.id];
    const y0 = top + idx * rowGap;
    const synW = (s.synthetic.cfPct / 80) * plotW;
    const seedW = (s.seed.cfPct / 80) * plotW;
    return `
    <text x="${left - 14}" y="${y0 + 14}" text-anchor="end" font-size="13" font-weight="600" fill="#0f172a">${m.label}</text>
    <text x="${left - 14}" y="${y0 + 30}" text-anchor="end" font-size="11" fill="#64748b">judge κ = ${s.synthetic.kappa.toFixed(2)} / ${s.seed.kappa.toFixed(2)}</text>
    <rect x="${left}" y="${y0}" width="${synW.toFixed(1)}" height="${barH}" rx="3" fill="#2563eb"/>
    <text x="${(left + synW + 7).toFixed(1)}" y="${y0 + 12.5}" font-size="11.5" font-weight="600" fill="#1e3a8a">${s.synthetic.cfPct.toFixed(1)}%</text>
    <rect x="${left}" y="${y0 + barH + 4}" width="${seedW.toFixed(1)}" height="${barH}" rx="3" fill="#0f766e"/>
    <text x="${(left + seedW + 7).toFixed(1)}" y="${y0 + barH + 16.5}" font-size="11.5" font-weight="600" fill="#115e59">${s.seed.cfPct.toFixed(1)}%</text>`;
  }).join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="FoRepBench counterfactual execution match across 4 models on synthetic versus real MrExcel seeds">
  <rect width="${W}" height="${H}" rx="10" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>
  <g font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif">
    <text x="24" y="31" font-size="15" font-weight="700" fill="#0f172a">FoRepBench Counterfactual Exact Match</text>
    <text x="24" y="50" font-size="11.5" fill="#64748b">712 traced runs from results/*.jsonl (blind judge κ shown as synthetic / seed)</text>

    <rect x="572" y="21" width="11" height="11" rx="2" fill="#2563eb"/>
    <text x="588" y="30.5" font-size="11.5" fill="#334155">Synthetic (n=150)</text>
    <rect x="698" y="21" width="11" height="11" rx="2" fill="#0f766e"/>
    <text x="714" y="30.5" font-size="11.5" fill="#334155">Real seeds (n=28)</text>
    ${gridLines}
    ${bars}
  </g>
</svg>
`;
}

function renderTable(summaryByModel) {
  const header = [
    "| Model | Split | Static | Counterfactual | Overturned | Judge κ |",
    "|---|---|---:|---:|---:|---:|",
  ];
  const rows = [];
  for (const split of ["seed", "synthetic"]) {
    const ordered = [...MODELS].sort((a, b) => summaryByModel[b.id][split].cfPct - summaryByModel[a.id][split].cfPct);
    for (const m of ordered) {
      const s = summaryByModel[m.id][split];
      const spLabel = split === "seed" ? `seed (${s.n})` : `synth (${s.n})`;
      rows.push(
        `| ${m.label} | ${spLabel} | ${s.staticPct.toFixed(1)}% | **${s.cfPct.toFixed(1)}%** | ${s.overturned} | ${s.kappa.toFixed(2)} |`,
      );
    }
  }
  return [...header, ...rows].join("\n");
}

function main() {
  const checkOnly = process.argv.includes("--check");
  const caseMap = loadCaseMap();
  const summaryByModel = {};

  for (const m of MODELS) {
    summaryByModel[m.id] = {
      seed: summarizeFile(path.join(RESULTS_DIR, `${m.id}_seed.jsonl`), caseMap),
      synthetic: summarizeFile(path.join(RESULTS_DIR, `${m.id}_synthetic.jsonl`), caseMap),
    };
  }

  const svg = renderSvg(summaryByModel);
  const table = renderTable(summaryByModel);
  const readme = fs.readFileSync(README_PATH, "utf-8");
  const blockRe = /<!-- RESULTS:START -->[\s\S]*?<!-- RESULTS:END -->/;
  if (!blockRe.test(readme)) {
    throw new Error("README.md missing <!-- RESULTS:START --> ... <!-- RESULTS:END --> markers");
  }
  const updatedReadme = readme.replace(
    blockRe,
    `<!-- RESULTS:START -->\n![FoRepBench results chart](./assets/results.svg)\n\n${table}\n<!-- RESULTS:END -->`,
  );

  if (checkOnly) {
    const existingSvg = fs.existsSync(SVG_PATH) ? fs.readFileSync(SVG_PATH, "utf-8") : "";
    if (existingSvg !== svg || readme !== updatedReadme) {
      console.error("README.md or assets/results.svg is out of sync with results/*.jsonl. Run: node scripts/render-results.mjs");
      process.exit(1);
    }
    console.log("OK: README.md and assets/results.svg match results/*.jsonl.");
    return;
  }

  fs.mkdirSync(path.dirname(SVG_PATH), { recursive: true });
  fs.writeFileSync(SVG_PATH, svg, "utf-8");
  fs.writeFileSync(README_PATH, updatedReadme, "utf-8");
  console.log("Updated assets/results.svg and README.md from results/*.jsonl.");
}

main();
