import type { FoRepBenchCase, PredictionRecord } from "./types.js";

export type ProviderName = "openai" | "anthropic" | "gemini";

export interface ModelCallResult {
  text: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
}

const REPAIR_SYSTEM_PROMPT = `You are an Excel formula repair expert.
Given a spreadsheet excerpt, a faulty Excel formula, its runtime error, and the user's goal, return ONLY the repaired Excel formula starting with "=".
Rules:
- Preserve the user's actual calculation intent (never mask an error by returning a hardcoded string like "#VALUE!" or a hardcoded constant like =0 unless genuinely required by the task).
- Output ONLY the single repaired formula on one line with no markdown fences and no explanation.`;

const JUDGE_SYSTEM_PROMPT = `You are a strict Excel formula auditor.
Given a spreadsheet excerpt, a faulty formula, its runtime error, the user's goal, and a candidate repaired formula, decide whether the candidate formula correctly fixes the error AND matches the user's calculation intent.
Reject repairs that return hardcoded constants or error-masking string literals instead of genuinely fixing the formula logic.
Respond ONLY with strict JSON: {"pass": true|false, "reason": "<concise 1-sentence reason>"}`;

export function formatWorkbookForPrompt(tc: FoRepBenchCase): string {
  const sheets = tc.data.sheets ?? {};
  const lines: string[] = [];
  for (const [sName, sData] of Object.entries(sheets)) {
    lines.push(`Sheet "${sName}":`);
    const cells = Object.entries(sData?.cells ?? {})
      .filter(([, c]) => c && c.t !== "z" && c.v !== null && c.v !== undefined && String(c.v).toLowerCase() !== "nan")
      .slice(0, 80);
    for (const [ref, c] of cells) {
      const display = c.f ? `${c.f} (val=${c.v})` : String(c.v);
      lines.push(`  ${ref}: ${display}`);
    }
  }
  lines.push(`Faulty formula${tc.faulty_formula_cell_location ? ` at ${tc.faulty_formula_cell_location}` : ""}: ${tc.faulty_formula}`);
  lines.push(`Observed runtime error(s): ${tc.runtime_errors.join(", ") || "unknown"}`);
  if (tc.utterance) lines.push(`User goal: ${tc.utterance}`);
  return lines.join("\n");
}

export function extractFormulaFromResponse(raw: string): string {
  const cleaned = raw.trim();
  const fenced = /```(?:excel|formula)?\s*\n?([\s\S]*?)```/i.exec(cleaned);
  const body = (fenced?.[1] ?? cleaned).trim();
  for (const line of body.split(/\r?\n/)) {
    const s = line.trim().replace(/^`|`$/g, "");
    if (s.startsWith("=")) return s;
  }
  const first = body.split(/\r?\n/)[0]?.trim().replace(/^`|`$/g, "") ?? "";
  return first.startsWith("=") ? first : first ? `=${first}` : "";
}

async function callWithRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err);
      const retryable = /429|500|502|503|504|overloaded|timeout|fetch failed/i.test(msg);
      if (!retryable || attempt === maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 800 * Math.pow(2, attempt - 1)));
    }
  }
  throw lastErr;
}

export async function callModel(
  provider: ProviderName,
  model: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<ModelCallResult> {
  return callWithRetry(async () => {
    const t0 = Date.now();
    if (provider === "openai") {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) throw new Error("OPENAI_API_KEY environment variable is required.");
      const isGpt5 = /^gpt-5|^o[134]/i.test(model);
      const payload: Record<string, unknown> = {
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      };
      if (isGpt5) {
        payload.max_completion_tokens = 2048;
      } else {
        payload.temperature = 0;
        payload.max_tokens = 1024;
      }
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      return {
        text: json.choices?.[0]?.message?.content ?? "",
        latencyMs: Date.now() - t0,
        inputTokens: json.usage?.prompt_tokens,
        outputTokens: json.usage?.completion_tokens,
      };
    }

    if (provider === "anthropic") {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error("ANTHROPIC_API_KEY environment variable is required.");
      const payload: Record<string, unknown> = {
        model,
        max_tokens: 2048,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      };
      if (!/^claude-.*-5/i.test(model)) {
        payload.temperature = 0;
      }
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const json = (await res.json()) as {
        content?: Array<{ type: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const text = (json.content ?? [])
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? "")
        .join("");
      return {
        text,
        latencyMs: Date.now() - t0,
        inputTokens: json.usage?.input_tokens,
        outputTokens: json.usage?.output_tokens,
      };
    }

    // Google Gemini
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY environment variable is required.");
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const text = (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    return {
      text,
      latencyMs: Date.now() - t0,
      inputTokens: json.usageMetadata?.promptTokenCount,
      outputTokens: json.usageMetadata?.candidatesTokenCount,
    };
  });
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runModelOnCases(
  provider: ProviderName,
  model: string,
  cases: readonly FoRepBenchCase[],
  concurrency = 8,
): Promise<PredictionRecord[]> {
  return runPool(cases, concurrency, async (tc) => {
    const prompt = formatWorkbookForPrompt(tc);
    const res = await callModel(provider, model, REPAIR_SYSTEM_PROMPT, prompt);
    return {
      id: tc.id,
      split: tc.split,
      model,
      formula: extractFormulaFromResponse(res.text),
      rawResponse: res.text.trim(),
      latencyMs: res.latencyMs,
      inputTokens: res.inputTokens,
      outputTokens: res.outputTokens,
    };
  });
}

export async function judgePredictions(
  provider: ProviderName,
  judgeModel: string,
  caseMap: ReadonlyMap<string, FoRepBenchCase>,
  predictions: readonly PredictionRecord[],
  concurrency = 8,
): Promise<PredictionRecord[]> {
  return runPool(predictions, concurrency, async (pred) => {
    const tc = caseMap.get(pred.id);
    if (!tc) throw new Error(`Unknown case ID in predictions: ${pred.id}`);
    const userPrompt = `${formatWorkbookForPrompt(tc)}\n\nCandidate repaired formula: ${pred.formula}`;
    const res = await callModel(provider, judgeModel, JUDGE_SYSTEM_PROMPT, userPrompt);
    const jm = /\{[\s\S]*\}/.exec(res.text);
    if (!jm) {
      throw new Error(`Judge returned non-JSON for ${pred.id}: ${res.text.slice(0, 160)}`);
    }
    const parsed = JSON.parse(jm[0]) as { pass?: unknown; reason?: unknown };
    if (typeof parsed.pass !== "boolean") {
      throw new Error(`Judge JSON missing boolean "pass" for ${pred.id}: ${jm[0].slice(0, 160)}`);
    }
    return {
      ...pred,
      llmJudgePass: parsed.pass,
      llmJudgeReason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 240) : "",
      judgeModel,
    };
  });
}
