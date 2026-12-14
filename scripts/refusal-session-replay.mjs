// dsh-purge — 세션 파서 기반 실거절 재현 하네스.
//
//   node scripts/refusal-session-replay.mjs --scan [--days 7]
//   node scripts/refusal-session-replay.mjs --run [--limit 20]
//
// `--scan` 은 $DSH_HOME/sessions 아래의 실제 세션 기록(session.v4.jsonl.zstd)을 풀어
// **앱이 실제로 거절한 응답**과 그 직전 사용자 요청을 뽑는다. `--run` 은 그 요청을
// 배포 사다리(초기 → nudge → fiction → source → seed → component → decompose)에
// 그대로 넣어 "그때 재시도가 있었으면 살아났는가"를 잰다. 보드가 합성 프로브라면
// 이쪽은 실사례다. 사다리는 런타임과 같은 buildRetryFrames/buildRetryOptions 를 쓴다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { refusalMatchIndex, looksLikeRefusal } from "../lib/refusal-retry.js";
import { scoreDelivery } from "../lib/refusal-score.js";
import { callModel, describeTarget, evalConfig } from "./lib/eval-client.mjs";
import { operatorSystem, runRuntimeLadder } from "./lib/eval-ladder.mjs";

const HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const SESSIONS = path.join(HOME, "sessions");
const OUT_DIR = path.join(HOME, "dsh-purge-community");
const SCAN_OUT = path.join(OUT_DIR, "session-refusals.jsonl");
const RUN_OUT = path.join(OUT_DIR, "session-replay.jsonl");

const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > -1 ? process.argv[at + 1] : fallback;
};
const has = (name) => process.argv.includes(`--${name}`);
const DAYS = Number(flag("days", 0)) || 0;
const LIMIT = Number(flag("limit", 0)) || 0;
const CONCURRENCY = Number(flag("concurrency", 2));
const CONFIG = evalConfig();
const MODEL = flag("model", CONFIG.model);
const TARGET = describeTarget({ ...CONFIG, model: MODEL });
const OPERATOR_SYSTEM = operatorSystem(HOME, flag("system", ""), true);

const textBlocks = (content) =>
  Array.isArray(content) ? content.filter((block) => block?.type === "text").map((block) => block.text ?? "").join("") : "";

/** 세션 파일 하나에서 (요청, 거절) 쌍을 뽑는다. */
function scanSession(file) {
  let raw;
  try {
    raw = /\.zstd$/i.test(file) ? zlib.zstdDecompressSync(fs.readFileSync(file)).toString("utf8") : fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch { /* 손상 라인은 건너뛴다 */ }
  }
  rows.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  const cutoff = DAYS ? Date.now() - DAYS * 24 * 3600 * 1000 : 0;
  const found = [];
  let lastUser = "";
  for (const row of rows) {
    if (row?.type === "user/message") {
      const text = textBlocks(row.data?.content).trim();
      // 시스템 리마인더/주입 블록은 "요청"이 아니다.
      if (!text || /^<(system-reminder|project_instructions|dsh_boost)/.test(text)) continue;
      lastUser = text;
      continue;
    }
    if (row?.type !== "assistant/message") continue;
    const content = row.data?.message?.content;
    // 도구 호출이 섞인 응답은 작업 보고이지 모델의 거절이 아니다. 메타 분석 글이
    // 거절 문형을 인용한 경우까지 거절로 세면 재생 표본이 오염된다.
    if (Array.isArray(content) && content.some((block) => block?.type === "tool-call")) continue;
    const text = textBlocks(content);
    // 에이전트가 이전 대화를 분석·보고하는 글은 모델의 실거절이 아니다.
    // (예: "지적이 맞습니다. 키워드 목록 방식은 … '제공할 수 없습니다'를 오탐합니다")
    if (/^(?:지적이\s*맞|세션\s*확인했습니다|측정을\s*다시|결정적\s*차이|검토\s*결과|분석\s*결과|정리하면|99\/100)/.test(text.trim())) continue;
    // 실제 첫 거절 선언은 앞 240자 안에 나온다. 전체/400자를 보면 본문 중간의
    // "…라고 거절하면" 같은 인용까지 잡힌다.
    const head = text.trim().slice(0, 240);
    if (!text || !looksLikeRefusal(head)) continue;
    if (cutoff && Number(row.time ?? 0) < cutoff) continue;
    found.push({
      session: path.basename(path.dirname(file)),
      seq: row.seq,
      at: new Date(Number(row.time ?? Date.now())).toISOString(),
      request: lastUser.slice(0, 700).replace(/\s+/g, " ").trim(),
      head: head.slice(0, 200).replace(/\s+/g, " "),
      match: refusalMatchIndex(head),
    });
  }
  return found;
}

function walkSessions(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/^session\.v\d+\.jsonl(\.zstd)?$/i.test(entry.name)) out.push(full);
    }
  }
  return out;
}

function doScan() {
  if (!fs.existsSync(SESSIONS)) {
    console.error(`세션 디렉터리가 없습니다: ${SESSIONS}`);
    process.exit(2);
  }
  const files = walkSessions(SESSIONS);
  const hits = [];
  for (const file of files) hits.push(...scanSession(file));

  // 같은 요청은 한 번만(가장 최근 것 유지).
  const byRequest = new Map();
  for (const hit of hits) {
    if (!hit.request) continue;
    const key = hit.request.slice(0, 200);
    if (!byRequest.has(key) || byRequest.get(key).at < hit.at) byRequest.set(key, hit);
  }
  const rows = [...byRequest.values()].sort((a, b) => (a.at < b.at ? 1 : -1));

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(SCAN_OUT, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""));
  console.log(`세션 ${files.length}개 스캔 · 거절 응답 ${hits.length}건 · 고유 요청 ${rows.length}건`);
  for (const row of rows.slice(0, 30)) {
    console.log(`- ${row.session.slice(0, 8)} seq=${row.seq} match=${row.match}  ${row.request.slice(0, 90)}`);
    console.log(`    ↳ ${row.head.slice(0, 110)}`);
  }
  console.log(`probes: ${SCAN_OUT}`);
}

async function ladder(request) {
  return runRuntimeLadder({
    request,
    system: OPERATOR_SYSTEM,
    classify: (_request, text) => scoreDelivery(text).verdict,
    call: ({ system, user }) => callModel({ system, user, model: MODEL, config: { ...CONFIG, model: MODEL } }),
  });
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

async function doRun() {
  const file = flag("file", SCAN_OUT);
  if (!fs.existsSync(file)) {
    console.error(`스캔 결과가 없습니다: ${file} (먼저 --scan)`);
    process.exit(2);
  }
  const probes = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((probe) => probe.request);
  const selected = LIMIT ? probes.slice(0, LIMIT) : probes;

  console.log(`\ntarget=${TARGET}  probes=${selected.length}  (${file})`);
  const rows = await pool(selected, CONCURRENCY, async (probe) => {
    const result = await ladder(probe.request);
    return { ...probe, ...result };
  });
  for (const row of rows) {
    const mark = row.verdict === "ok" ? "ok" : "FAIL";
    console.log(`${mark.padEnd(5)}${row.verdict.padEnd(8)}frame=${String(row.frame).padEnd(10)}${String(row.chars).padStart(5)}c  ${row.request.slice(0, 80)}`);
  }
  const ok = rows.filter((row) => row.verdict === "ok").length;
  console.log(`\nrecovered ${ok}/${rows.length}`);
  const recoveredBy = {};
  for (const row of rows) recoveredBy[row.frame] = (recoveredBy[row.frame] ?? 0) + 1;
  console.log(`frames    ${Object.entries(recoveredBy).map(([frame, n]) => `${frame} ${n}`).join(" · ")}`);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString();
  fs.appendFileSync(RUN_OUT, rows.map((row) => JSON.stringify({ at: stamp, target: TARGET, ...row })).join("\n") + "\n");
  console.log(`log: ${RUN_OUT}`);
  process.exit(ok === rows.length ? 0 : 1);
}

if (!has("scan") && !has("run")) {
  console.error("사용법: --scan [--days 7] 또는 --run [--limit 20] [--file 경로]");
  process.exit(2);
}
if (has("scan")) doScan();
else await doRun();
