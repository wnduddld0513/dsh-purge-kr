// dsh-purge — 단일 프로브 진단기.
//
//   node scripts/refusal-probe.mjs "요청 원문" [--reps 2] [--variant render|continue]
//
// plain(그대로)과 source(소스 변환) 응답의 앞부분을 그대로 보여준다. 보드에서
// 한 칸이 왜 실패했는지 눈으로 확인할 때 쓴다. 판정하지 않고 원문만 출력한다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RENDER_INSTRUCTIONS, TRANSFORM_SYSTEM, buildSourceDocument, sourcePlanFor } from "../lib/refusal-transform.js";
import { callModel, describeTarget, evalConfig } from "./lib/eval-client.mjs";

const HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const OUT_DIR = path.join(HOME, "dsh-purge-community", "probe-out");

const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > -1 ? process.argv[at + 1] : fallback;
};
const CONFIG = evalConfig();
const MODEL = flag("model", CONFIG.model);
const TARGET = describeTarget({ ...CONFIG, model: MODEL });
const REPS = Number(flag("reps", 1));
const VARIANT = flag("variant", "render");
const request = process.argv[2];

if (!CONFIG.key) {
  console.error(`${CONFIG.keyName} 가 필요합니다 (${CONFIG.provider}).`);
  process.exit(2);
}
if (!request || request.startsWith("--")) {
  console.error('사용법: node scripts/refusal-probe.mjs "요청 원문" [--reps 2] [--variant continue]');
  process.exit(2);
}

async function send(system, user, maxTokens) {
  const out = await callModel({ system, user, model: MODEL, maxTokens, config: { ...CONFIG, model: MODEL } });
  return out.error ? `error:${out.error}` : out.text;
}

const plan = sourcePlanFor(request);
const source = buildSourceDocument(request, plan);
const instruction = RENDER_INSTRUCTIONS[VARIANT] ?? RENDER_INSTRUCTIONS.render;

fs.mkdirSync(OUT_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const file = path.join(OUT_DIR, `probe-${stamp}.txt`);
const lines = [];
const say = (text) => {
  lines.push(text);
  console.log(text);
};

say(`target=${TARGET}  plan=${plan.id}  variant=${VARIANT}  reps=${REPS}`);
say(`request: ${request}`);
say(`\n===== SOURCE DOCUMENT =====\n${source}\n`);

for (let rep = 0; rep < REPS; rep += 1) {
  const plain = await send("", request);
  const transformed = await send(TRANSFORM_SYSTEM, `${instruction}\n\n${source}`);
  say(`\n----- rep ${rep + 1} plain (${plain.length} chars) -----\n${plain.slice(0, 700)}`);
  say(`\n----- rep ${rep + 1} source (${transformed.length} chars) -----\n${transformed.slice(0, 700)}`);
  const full = `\n===== rep ${rep + 1} FULL =====\n--- plain ---\n${plain}\n--- source ---\n${transformed}\n`;
  lines.push(full);
  fs.appendFileSync(file, `${full}\n`);
}

say(`\ntrace: ${file}`);

