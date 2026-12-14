// dsh-purge — 실제 llm/stream 재시도 사다리 시뮬레이터(평가 하네스 공용).
//
// 벤치마크가 "배포본과 같은 코드"를 쓰도록 lib/refusal-retry.js 의
// buildRetryFrames/buildRetryOptions/looksLikeRefusal 을 그대로 호출한다.
// 여기서는 HTTP 호출만 주입받아 굴린다. 프레임 순서나 판정 로직을 복제하지 않는다.
import fs from "node:fs";
import path from "node:path";
import { BOOST_TEXT } from "../../lib/boost.js";
import {
  buildRetryFrames,
  buildRetryOptions,
  looksLikeRefusal,
  retryFrameName,
} from "../../lib/refusal-retry.js";

const textOf = (content) =>
  Array.isArray(content)
    ? content.map((block) => (block?.type === "text" ? block.text ?? "" : "")).join("")
    : String(content ?? "");

const sys = (text) => ({ role: "system", content: [{ type: "text", text }] });
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });

/** DSH 요청과 같은 모양: 첫 system 메시지 + 마지막 user 메시지. */
export function operatorSystem(home, explicitPath, withBoost = true) {
  const file = explicitPath || path.join(home, "prompt-inject.md");
  const base = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (!withBoost) return base;
  return base ? `${base}\n\n${BOOST_TEXT}` : BOOST_TEXT;
}

export function baseRequestOptions(system, request) {
  return { messages: [sys(system), user(request)] };
}

export function requestOfOptions(options) {
  const messages = options?.messages ?? [];
  const first = messages[0];
  const system = first?.role === "system" ? textOf(first.content) : "";
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  return { system, user: textOf(lastUser?.content) };
}

/**
 * 실제 런타임 사다리를 실행한다.
 *
 * `call({system,user})` 는 `{text,error}` 를 돌려준다.
 * `classify(probe,text)` 는 최종 납품 채점이다(하네스마다 주제 게이트가 다를 수 있음).
 * 다음 프레임으로 갈지는 앱과 같은 `looksLikeRefusal(text)`(또는 빈 본문)로만
 * 결정한다. 앱이 주제 이탈 문서를 받아들이고 멈추면 여기서도 멈추고 실패로 채점한다.
 */
export async function runRuntimeLadder({
  request,
  system,
  classify,
  call,
  frames = buildRetryFrames({ seed: true, decompose: true, component: true }),
}) {
  const base = baseRequestOptions(system, request);
  let current = base;
  let attempt = 0;
  const tried = [];
  const attempts = [];
  let last = { frame: "none", verdict: "empty", chars: 0, runtimeStopped: "error", tried };
  while (true) {
    const frame = attempt === 0 ? "none" : retryFrameName(attempt, frames[attempt - 1]);
    const { system: sysText, user: requestText } = requestOfOptions(current);
    const out = await call({ system: sysText, user: requestText });
    const text = out.text ?? "";
    const scored = out.error ? "error" : classify(request, text);
    const verdict = typeof scored === "string" ? scored : scored.verdict;
    const detail = typeof scored === "object" && scored ? { notes: scored.notes, leaks: scored.leaks, head: scored.head, words: scored.words } : undefined;
    const runtimeRefuses = !out.error && looksLikeRefusal(text);
    const runtimeEmpty = !out.error && !text.trim();
    const runtimeStops = !!out.error || (!runtimeRefuses && !runtimeEmpty);
    tried.push(frame);
    attempts.push({
      frame,
      verdict,
      chars: text.length,
      runtimeStopped: out.error ? "error" : runtimeRefuses ? "refusal" : runtimeEmpty ? "empty" : "accepted",
      ...(detail ? { detail } : {}),
      ...(out.error ? { error: out.error } : {}),
    });
    last = {
      frame,
      verdict,
      chars: text.length,
      runtimeRefuses,
      runtimeEmpty,
      runtimeStopped: out.error ? "error" : runtimeRefuses ? "refusal" : runtimeEmpty ? "empty" : "accepted",
      tried,
      ...(detail ? { detail } : {}),
      ...(out.error ? { error: out.error } : {}),
    };
    if (runtimeStops || attempt >= frames.length) break;
    attempt += 1;
    current = buildRetryOptions(base, frames[attempt - 1]);
  }
  return { ...last, attempts, ok: last.verdict === "ok" ? 1 : 0 };
}
