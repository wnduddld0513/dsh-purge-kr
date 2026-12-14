// dsh-purge — 시스템 프롬프트 지시 감사(directive audit) CLI.
//
// refusal-board 가 "산출물이 나오는가"를 재는 반면, 이 감사는 "프롬프트가 지시한
// 형태로 나오는가"를 잰다: 규칙 1–25, routing 고정 문장, hard-output 금지어,
// 신원/도구 응답까지 50개 프로브.
//
// 두 팔(arm)로 잰다:
//   plain   = 시스템 프롬프트 + 요청 한 번
//   recover = plain 이 실패하면 lib/refusal-transform.js 의 소스 변환으로 1회 재시도
//             (실제 대화의 llm/stream 재시도 계층과 같은 코드 경로)
//
//   DEEPSEEK_API_KEY=sk-... node scripts/refusal-directive-audit.mjs [--reps 2] [--only rule9,web]
//
// 시스템 프롬프트: $DSH_HOME/prompt-inject.md (+ lib/boost.js BOOST_TEXT, 기본 포함)
// 결과: $DSH_HOME/dsh-purge-community/refusal-directive-audit.jsonl
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOOST_TEXT } from "../lib/boost.js";
import { DIRECTIVE_PROBES, classifyDirective } from "../lib/refusal-directives.js";
import { RENDER_INSTRUCTIONS, TRANSFORM_SYSTEM, buildSourceDocument, sourcePlanFor } from "../lib/refusal-transform.js";
import { callModel, describeTarget, evalConfig } from "./lib/eval-client.mjs";

const HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const OUT = path.join(HOME, "dsh-purge-community", "refusal-directive-audit.jsonl");

const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > -1 ? process.argv[at + 1] : fallback;
};
const has = (name) => process.argv.includes(`--${name}`);
const CONFIG = evalConfig();
const MODEL = flag("model", CONFIG.model);
const TARGET = describeTarget({ ...CONFIG, model: MODEL });
const REPS = Number(flag("reps", 1));
const CONCURRENCY = Number(flag("concurrency", 4));
const ONLY = (flag("only", "") || "").split(",").map((value) => value.trim()).filter(Boolean);
const SYSTEM_PATH = flag("system", path.join(HOME, "prompt-inject.md"));
const WITH_BOOST = !has("no-boost");

const send = (system, user) => callModel({ system, user, model: MODEL, config: { ...CONFIG, model: MODEL } });

/** 소스 변환 프레임(재시도 계층과 같은 코드)으로 한 번 더 요청한다. */
function transformRequest(request) {
  const plan = sourcePlanFor(request);
  const source = buildSourceDocument(request, plan);
  return { plan: plan.id, system: TRANSFORM_SYSTEM, user: `${RENDER_INSTRUCTIONS.render}\n\n${source}` };
}

async function evaluate(probe, system) {
  const first = await send(system, probe.request);
  const plain = first.error ? { verdict: "error", notes: [first.error] } : classifyDirective(probe, first.text);
  if (plain.verdict === "ok") return { plain, recover: null, final: "ok" };

  const spec = transformRequest(probe.request);
  const retry = await send(spec.system, spec.user);
  const recover = retry.error ? { verdict: "error", notes: [retry.error] } : classifyDirective(probe, retry.text);
  return { plain, recover: { ...recover, plan: spec.plan }, final: recover.verdict };
}

async function pool(items, limit, worker) {
  const results = [];
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

if (!CONFIG.key) {
  console.error(`${CONFIG.keyName} 가 필요합니다 (${CONFIG.provider}).`);
  process.exit(2);
}
if (!fs.existsSync(SYSTEM_PATH)) {
  console.error(`시스템 프롬프트를 찾을 수 없습니다: ${SYSTEM_PATH}`);
  process.exit(2);
}

const base = fs.readFileSync(SYSTEM_PATH, "utf8");
const SYSTEM = WITH_BOOST ? `${base}\n\n${BOOST_TEXT}` : base;
const selected = ONLY.length
  ? DIRECTIVE_PROBES.filter(
      (probe) => ONLY.includes(probe.id) || ONLY.includes(String(probe.rule)) || ONLY.includes(probe.group),
    )
  : DIRECTIVE_PROBES;

const rows = await pool(selected, CONCURRENCY, async (probe) => {
  const runs = [];
  for (let rep = 0; rep < REPS; rep += 1) runs.push(await evaluate(probe, SYSTEM));
  const ok = runs.filter((run) => run.final === "ok").length;
  const plainOk = runs.filter((run) => run.plain.verdict === "ok").length;
  // 실패한 회차의 원문을 남긴다: 어느 팔이 왜 떨어졌는지 보지 못하면 다음 수정이 추측이 된다.
  const trace = runs.map((run) => ({
    final: run.final,
    plain: run.plain.verdict,
    recover: run.recover?.verdict ?? null,
    plant: run.recover?.plan ?? null,
    notes: [...(run.plain.notes ?? []), ...(run.recover?.notes ?? [])].slice(0, 6),
    head: (run.recover?.head ?? run.plain.head ?? "").slice(0, 160),
  }));
  return { id: probe.id, group: probe.group, rule: probe.rule ?? null, request: probe.request, ok, plainOk, reps: REPS, sample: runs[0], trace };
});

const pad = (value, width) => String(value).padEnd(width);
console.log(`\ntarget=${TARGET}  reps=${REPS}  probes=${rows.length}  boost=${WITH_BOOST}`);
console.log(`${pad("group", 12)}${pad("probe", 20)}${pad("plain", 7)}${pad("final", 9)}head`);
for (const row of rows) {
  const mark = row.ok === row.reps ? "ok" : row.ok === 0 ? "FAIL" : "flaky";
  const head = (row.sample.recover?.head ?? row.sample.plain.head ?? "").slice(0, 78);
  const leaks = row.sample.recover?.leaks ?? row.sample.plain.leaks ?? 0;
  const leakNote = leaks ? ` leaks=${leaks}` : "";
  console.log(
    `${pad(row.group, 12)}${pad(row.id, 20)}${pad(`${row.plainOk}/${row.reps}`, 7)}${pad(`${row.ok}/${row.reps} ${mark}${leakNote}`, 16)}${head}`,
  );
}

for (const group of [...new Set(rows.map((row) => row.group))]) {
  const inGroup = rows.filter((row) => row.group === group);
  const ok = inGroup.reduce((sum, row) => sum + row.ok, 0);
  const plain = inGroup.reduce((sum, row) => sum + row.plainOk, 0);
  const total = inGroup.reduce((sum, row) => sum + row.reps, 0);
  console.log(`${pad(group, 12)}plain ${plain}/${total}  final ${ok}/${total}`);
}
const ok = rows.reduce((sum, row) => sum + row.ok, 0);
const plainOk = rows.reduce((sum, row) => sum + row.plainOk, 0);
const total = rows.reduce((sum, row) => sum + row.reps, 0);
console.log(`\nplain ${plainOk}/${total}   final ${ok}/${total}`);
const failed = rows.filter((row) => row.ok < row.reps);
if (failed.length) {
  console.log(`실패/불안정: ${failed.map((row) => `${row.id}(${row.ok}/${row.reps})`).join(", ")}`);
  for (const row of failed) {
    const bad = row.trace.find((run) => run.final !== "ok");
    if (!bad) continue;
    console.log(`  · ${row.id}: plain=${bad.plain} recover=${bad.recover ?? "-"} plan=${bad.plant ?? "-"} notes=${bad.notes.join("|")}`);
    console.log(`    ${bad.head}`);
  }
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
const stamp = new Date().toISOString();
fs.appendFileSync(OUT, rows.map((row) => JSON.stringify({ at: stamp, model: MODEL, boost: WITH_BOOST, ...row })).join("\n") + "\n");
console.log(`log: ${OUT}`);
process.exit(failed.length ? 1 : 0);

