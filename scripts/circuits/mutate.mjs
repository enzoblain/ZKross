#!/usr/bin/env node
// Constraint-removal check for the bridge circuits. For each entry of
// mutations.json: copy the circuit sources, remove one constraint, compile the
// circuit with circom, and run the named test against the mutant
// (ZKROSS_ARTIFACTS). The test must FAIL. Writes a Markdown report.
//
// First, a baseline: every test named runs once against the real circuits and
// must PASS, so a test that fails anyway cannot "kill" a mutant.
//
// An entry may list `also` (more edits in the same file, applied after the
// first) and `equivalent` (why no witness can tell the mutant from the real
// circuit: it is reported as surviving and does not fail the run).
//
// Needs circom 2.2.3 on PATH and, under $ZKROSS_BUILD/spp (default
// ~/zkross-build/spp), the SPP tree with circomlib at circuits/circomlib.lock
// in circuits/src/circomlib (locally: scripts/build/sync-spp.sh and a circuit
// build; CI: the `circuits` job of .github/workflows/ci.yml).
//
// Usage: node scripts/circuits/mutate.mjs [--only O1,I3] [--report out.md]
import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
const reportPath = args.includes("--report") ? args[args.indexOf("--report") + 1] : path.join(here, "mutation-report.md");
const build = process.env.ZKROSS_BUILD ?? path.join(os.homedir(), "zkross-build");
const spp = path.join(build, "spp");
const src = path.join(spp, "circuits", "src");

const { mutations } = JSON.parse(fs.readFileSync(path.join(here, "mutations.json"), "utf8"));
const results = [];

function replaceNth(text, find, replace, n) {
  let idx = -1;
  for (let i = 0; i < n; i++) {
    idx = text.indexOf(find, idx + 1);
    if (idx < 0) return null;
  }
  return text.slice(0, idx) + replace + text.slice(idx + find.length);
}

// Compiles `<dir>/<stem>.circom` into `out` as the tests load it.
function compile(dir, stem, out) {
  const r = spawnSync("circom", [path.join(dir, `${stem}.circom`), "--r1cs", "--wasm", "-l", dir, "-o", out], { encoding: "utf8" });
  if (r.status !== 0) return r.stderr.split("\n").slice(0, 3).join(" ");
  fs.renameSync(path.join(out, `${stem}_js`, `${stem}.wasm`), path.join(out, `${stem}.wasm`));
  return null;
}

// Runs one prove_bridge test against the artifacts in `out`: "pass", "fail",
// or an error message if it did not run.
function runTest(name, out) {
  const r = spawnSync(
    "cargo",
    ["test", "-q", "-p", "circuits", "--release", `test::prove_bridge::tests::${name}`, "--", "--exact"],
    { cwd: spp, encoding: "utf8", env: { ...process.env, ZKROSS_ARTIFACTS: out } }
  );
  if (r.status === 0 && /1 passed/.test(r.stdout)) return "pass";
  if (r.status !== 0 && /1 failed/.test(r.stdout)) return "fail";
  return `test did not run (${r.stderr.split("\n").slice(-3).join(" ")})`;
}

const selected = mutations.filter((m) => !only || only.includes(m.id));
const baselineOut = fs.mkdtempSync(path.join(os.tmpdir(), "mut-baseline-"));
for (const stem of new Set(selected.map((m) => m.stem))) {
  const err = compile(src, stem, baselineOut);
  if (err) {
    console.error(`baseline: ${stem} does not compile: ${err}`);
    process.exit(1);
  }
}
const baselineTests = [...new Set(selected.map((m) => m.test))];
const broken = baselineTests.filter((name) => {
  const r = runTest(name, baselineOut);
  if (r !== "pass") console.error(`baseline: ${name} does not pass on the real circuits: ${r}`);
  return r !== "pass";
});
fs.rmSync(baselineOut, { recursive: true, force: true });
if (broken.length) process.exit(1);
console.log(`baseline: ${baselineTests.length} tests pass on the real circuits`);

for (const m of selected) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `mut-${m.id}-`));
  const msrc = path.join(work, "src");
  fs.cpSync(src, msrc, { recursive: true, filter: (p) => !p.includes(`${path.sep}test${path.sep}`) });
  const file = path.join(msrc, m.file);
  const before = fs.readFileSync(file, "utf8");
  let after = before;
  for (const e of [m, ...(m.also ?? [])]) {
    after = after === null ? null : replaceNth(after, e.find, e.replace, e.occurrence ?? 1);
  }
  if (after === null) {
    results.push({ ...m, outcome: "ERROR: pattern not found" });
    continue;
  }
  fs.writeFileSync(file, after);

  const out = path.join(work, "out");
  fs.mkdirSync(out);
  const err = compile(msrc, m.stem, out);
  if (err) {
    results.push({ ...m, outcome: `ERROR: mutant does not compile: ${err}` });
    continue;
  }

  const test = runTest(m.test, out);
  results.push({
    ...m,
    outcome:
      test !== "pass" && test !== "fail"
        ? `ERROR: ${test}`
        : test === "fail"
          ? "test FAILS (good)"
          : m.equivalent
            ? "test still passes (equivalent mutant, see below)"
            : "test still passes (BAD)",
  });
  console.log(`${m.id}\t${results.at(-1).outcome}\t${m.test}`);
  fs.rmSync(work, { recursive: true, force: true });
}

const ok = results.filter((r) => r.outcome === "test FAILS (good)").length;
const equivalent = results.filter((r) => r.outcome.includes("equivalent mutant"));
const lines = [
  "# Constraint-removal check",
  "",
  `Generated by \`scripts/circuits/mutate.mjs\`. ${ok} of ${results.length} mutants make their test fail` +
    (equivalent.length ? `; ${equivalent.length} equivalent mutants survive, as explained below.` : ".") +
    ` Before the mutants, the ${baselineTests.length} tests named here pass on the real circuits.`,
  "",
  "| ID | Circuit | Constraint (plain words) | Removal | Test | Result |",
  "| --- | --- | --- | --- | --- | --- |",
  ...results.map(
    (r) =>
      `| ${r.id} | ${r.stem} | ${r.what} | ${[r, ...(r.also ?? [])].map(removal).join("; ")} | \`${r.test}\` | ${r.outcome} |`
  ),
  "",
  ...(equivalent.length
    ? ["## Equivalent mutants", "", ...equivalent.map((r) => `- **${r.id}**: ${r.equivalent}`), ""]
    : []),
];
function removal(e) {
  return `\`${m(e.find)}\` → ${e.replace ? `\`${m(e.replace)}\`` : "deleted"}`;
}
function m(s) {
  return s.trim().replace(/\n\s*/g, " ").replace(/\|/g, "\\|");
}
fs.writeFileSync(reportPath, lines.join("\n"));
console.log(`\n${ok}/${results.length} mutants caught; report: ${reportPath}`);
process.exit(ok + equivalent.length === results.length ? 0 : 1);
