# Security Policy

## Grader Isolation Model

`forepbench-eval` grades model-produced Excel formulas by parsing them strictly as
spreadsheet data inside [HyperFormula](https://hyperformula.handsontable.com/)
(Chevrotain parser). Model outputs are never passed to JavaScript `eval`/`Function`
or a shell interpreter.

Each grading call executes in a one-shot Node.js (>= 22.13) subprocess launched with:
- fixed constant `argv` (`shell=False`),
- minimal sanitized environment (`PATH` and `LANG` only; no API keys or `NODE_OPTIONS`),
- Node `--permission` read-only access narrowed strictly to `forepbench_eval/_grader`
  and `node_modules` (blocking access to `.env`, `.git`, and parent directories),
- V8 heap cap (`--max-old-space-size=512`), HyperFormula sheet bounds (`maxRows=5000`,
  `maxColumns=250`), stdin cap (`512 KiB`), stdout/stderr cap (`1 MiB`), and timeout
  with guaranteed child process cleanup.

Node's `--permission` model restricts filesystem and child-process access to reduce
accidental host exposure, but it does **not** restrict network access and is not a
kernel-level container sandbox; for hostile untrusted deployments, run inside a
container with network egress disabled.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on
`keeganarko/forepbench-eval` rather than opening a public issue.
