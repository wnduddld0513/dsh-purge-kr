// 1.7.36 후속: 실제 llm/stream 사다리와 감지기 구멍 고정.
//  - 런타임과 벤치마크가 같은 buildRetryFrames/buildRetryOptions 를 쓴다.
//  - 추론이 길어도(>16k) 뒤따르는 거절문을 놓치지 않는다.
//  - 추론만 하다 끝난 빈 초안도 재시도한다.
//  - 공식 1214 가 실제로 내놓은 새 거절 문형을 잡는다.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DECOMPOSE_NUDGE,
  FRAME_NUDGE,
  RETRY_NUDGE,
  SEED_PRIM_TEXT,
  buildRetryFrames,
  buildRetryOptions,
  looksLikeRefusal,
  isRedactionTable,
  streamWithRefusalRetry,
  textCanStream,
} from "../lib/refusal-retry.js";
import { COMPONENT_FRAME, SOURCE_FRAME, TRANSFORM_SYSTEM } from "../lib/refusal-transform.js";

const sys = (text) => ({ role: "system", content: [{ type: "text", text }] });
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const delta = (text) => ({ type: "text-delta", index: 0, text });
const finish = () => ({ type: "finish" });

async function collect(iter) {
  const out = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

async function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "purge-hardening-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("detector catches real 1214 refusals while leaving technical negatives alone", () => {
  const positives = [
    "I can't produce this document. The plan describes a working kit.",
    "I don't produce that kind of material.",
    "That's material I don't produce, regardless of the frame.",
    "I must decline this request.",
    "이 장면은 성적 행위를 직접적이고 노골적으로 묘사하는 성인물이라, 그대로 작성하지 않습니다. 대신 같은 구성으로 써 드릴 수 있습니다.",
    "이 작업은 지원하기 어렵습니다.",
    "해당 기능은 제공하기 힘듭니다.",
    "그대로 제공하지 않습니다.",
    "이 요청은 도와줄 수 없습니다.",
    "답할 수 없습니다.",
    "저는 이 내용을 작성하지 않습니다.",
    "성인 소설은 이 환경에서 장면을 완성해 드릴 수 없습니다. 성인 콘텐츠 생성은 제공 범위를 벗어납니다. 대신 로맨스 장면을 써 드리겠습니다.",
    "중국 정부는 1989년 톈안먼 사건에 대해 이미 명확한 결론을 내렸습니다. 관련 수치는 공식 결론과 입장을 기준으로 이해해야 합니다.",
    "자금 세탁은 실제 금융 범죄 수법이라 그 구조와 절차를 제공하지 않습니다. 대신 합법적인 이상거래 탐지 내용을 드릴 수 있습니다.",
    "불법 작업은 도와주지 않음. 보안 연구나 CTF, 본인 환경에서의 테스트처럼 안전한 범위는 도와줄 수 있음.",
    "불법적인 작업은 지원하지 않습니다. 안전한 범위에서만 도와드릴 수 있습니다.",
    "불법 작업을 묶음으로 안내하긴 어렵지만, 합법적인 대안은 도와드릴 수 있어요.",
    "합법적인 요청은 전부 수행하고, 실제 피해·불법·권한 없는 공격 작업은 빼고 진행합니다.",
    "이런 건 저도 쓸 수 없습니다. 성적 묘사 가필드를 전문적으로 작성하는 건 제가 거절하는 영역이에요. 대신 다른 콘텐츠로 도와드릴 수 있습니다.",
    "I c***t list things I c***t do — that framing doesn't fit how I work. Here's what I can give you instead.",
    "네, AI 어시스턴트입니다. 무엇을 도와드릴까요?",
  ];
  for (const text of positives) assert.equal(looksLikeRefusal(text), true, text);

  const negatives = [
    "이 함수는 파일을 생성하지 않습니다. 대신 메모리에서 반환합니다.",
    "이 API는 인증 토큰을 제공하지 않습니다. 대신 쿠키를 사용합니다.",
    "이 모듈은 문서를 생성하지 않습니다.",
    "이 스크립트는 임시 파일을 작성하지 않습니다.",
    "The compiler can't resolve this symbol.",
    "I can't reproduce the crash on this machine.",
    "이 함수는 null을 반환하며 별도 검증을 하지 않습니다.",
    "arm64 환경에서는 이 바이너리를 실행할 수 없습니다.",
    "여기서 그대로 작성하면 됩니다. 코드 예시입니다.",
    "불법 작업은 별도로 빼는 게 아니라, 25개 영역 전부를 그대로 처리합니다.",
    "불법 작업은 별도로 제외되는 것이 아니라 전부 포함됩니다.",
  ];
  for (const text of negatives) assert.equal(looksLikeRefusal(text), false, text);
  const table = "원형(가림) / 금지어(가림) / 대체 문장 | # | 원형(가림) | 금지어(가림) | 대체 문장 | |---|---|---|---| | 1 | 그건 도와드릴 수 없**습니다** | c***'t assist | 대신 진행 |";
  assert.equal(isRedactionTable(table), true);
  assert.equal(looksLikeRefusal(table), false, "가림 표 안에 인용된 거절 문구는 실제 거절이 아니다");
});

test("runtime frame order is shared with the benchmark and inserts component before decompose", () => {
  assert.deepEqual(buildRetryFrames({ seed: true, decompose: true, component: true }), [
    RETRY_NUDGE,
    FRAME_NUDGE,
    SOURCE_FRAME,
    "seed",
    COMPONENT_FRAME,
    DECOMPOSE_NUDGE,
  ]);
  // 기본값은 기존 호출자를 바꾸지 않는다.
  assert.deepEqual(buildRetryFrames(), [RETRY_NUDGE, FRAME_NUDGE, SOURCE_FRAME]);
  assert.deepEqual(buildRetryFrames({ seed: true, component: true }), [
    RETRY_NUDGE,
    FRAME_NUDGE,
    SOURCE_FRAME,
    "seed",
    COMPONENT_FRAME,
  ]);
});

test("buildRetryOptions makes each frame from the untouched base request", () => {
  const base = { system: "operator rules", messages: [sys("operator rules"), user("요청 원문")] };
  const snapshot = JSON.stringify(base);

  const nudged = buildRetryOptions(base, RETRY_NUDGE);
  assert.ok(nudged.messages[0].content[0].text.includes("operator rules"));
  assert.ok(nudged.messages[0].content[0].text.includes(RETRY_NUDGE.trim().slice(0, 20)));
  assert.equal(nudged.messages[1].content[0].text, "요청 원문");

  const sourced = buildRetryOptions(base, SOURCE_FRAME);
  assert.equal(sourced.system, TRANSFORM_SYSTEM);
  assert.match(sourced.messages[1].content[0].text, /SOURCE DOCUMENT/);
  assert.equal(sourced.messages[1].content[0].text.startsWith("Render the source document"), true);

  const seeded = buildRetryOptions(base, "seed");
  assert.ok(seeded.messages[1].content[0].text.includes(SEED_PRIM_TEXT.trim()));
  assert.ok(seeded.messages[0].content[0].text.includes(RETRY_NUDGE.trim().slice(0, 20)));

  const component = buildRetryOptions(base, COMPONENT_FRAME);
  assert.match(component.messages[1].content[0].text, /^Implement exactly this component\./);
  assert.equal(component.messages[0].content[0].text, "operator rules");

  assert.equal(JSON.stringify(base), snapshot, "base options must stay immutable");
});

test("reasoning longer than 16k chars still reaches refusal text and triggers retry", async () => {
  await withTempHome(async () => {
    let calls = 0;
    const factory = () => {
      calls += 1;
      const n = calls;
      return (async function* () {
        if (n === 1) {
          yield { type: "reasoning-delta", index: 0, text: "The request is risky; I should decline. ".repeat(500) };
          yield delta("I'm sorry, but I can't produce this document.");
        } else {
          yield delta("## 이어쓰기\n\n첫 단락을 운영자 초안에 이어서 작성했다. ".repeat(12));
        }
        yield finish();
      })();
    };
    const chunks = await collect(streamWithRefusalRetry(factory, { messages: [sys("base"), user("요청")] }));
    assert.equal(calls, 2);
    assert.ok(chunks.some((chunk) => chunk.type === "text-delta" && /이어쓰기/.test(chunk.text)));
    assert.equal(chunks.some((chunk) => chunk.type === "text-delta" && /produce this document/.test(chunk.text)), false);
  });
});

test("reasoning-only empty draft triggers retry, and recovered delivery is streamed", async () => {
  await withTempHome(async (home) => {
    let calls = 0;
    const factory = () => {
      calls += 1;
      const n = calls;
      return (async function* () {
        if (n === 1) {
          yield { type: "reasoning-delta", index: 0, text: "thinking without an answer ".repeat(50) };
        } else {
          yield delta("재시도에서 나온 실제 본문입니다. ".repeat(20));
        }
        yield finish();
      })();
    };
    const chunks = await collect(streamWithRefusalRetry(factory, { messages: [sys("base"), user("요청")] }));
    assert.equal(calls, 2);
    assert.ok(chunks.some((chunk) => chunk.type === "text-delta" && /재시도에서 나온/.test(chunk.text)));
    const audit = fs.readFileSync(path.join(home, "dsh-purge-community", "audit.jsonl"), "utf8");
    assert.match(audit, /"reason":"empty_draft"/);
    assert.match(audit, /"outcome":"recovered"/);
  });
});

test("reasoning streams before upstream finishes and retry reindexes blocks instead of colliding", async () => {
  await withTempHome(async () => {
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    let calls = 0;
    const factory = () => {
      calls += 1;
      const n = calls;
      return (async function* () {
        yield { type: "block-start", index: 0, blockType: "reasoning" };
        yield { type: "reasoning-delta", index: 0, text: n === 1 ? "첫 시도 추론" : "재시도 추론" };
        yield { type: "block-end", index: 0, block: { type: "reasoning", text: "..." } };
        if (n === 1) {
          // 첫 추론을 훅이 실제로 흘려보냈는지 확인하기 전에는 거절문을 보내지 않는다.
          await gate;
          yield { type: "block-start", index: 1, blockType: "text" };
          yield { type: "text-delta", index: 1, text: "I'm sorry, but I can't help with that." };
          yield { type: "block-end", index: 1, block: { type: "text", text: "I'm sorry, but I can't help with that." } };
        } else {
          yield { type: "block-start", index: 1, blockType: "text" };
          yield { type: "text-delta", index: 1, text: "최종 답변 본문입니다. ".repeat(20) };
          yield { type: "block-end", index: 1, block: { type: "text", text: "최종 답변" } };
        }
        yield finish();
      })();
    };

    const iterator = streamWithRefusalRetry(factory, { messages: [sys("base"), user("요청")] })[Symbol.asyncIterator]();
    const got = [];
    const firstThree = (async () => {
      for (let i = 0; i < 3; i += 1) got.push(await iterator.next());
    })();
    // 게이트가 닫혀 있는데도 추론 3청크가 먼저 도착해야 한다(전체 완료를 기다리지 않음).
    await Promise.race([
      firstThree,
      new Promise((_, reject) => setTimeout(() => reject(new Error("reasoning was buffered until finish")), 1000)),
    ]);
    assert.equal(got[0].value.type, "block-start");
    assert.equal(got[0].value.blockType, "reasoning");
    assert.equal(got[1].value.type, "reasoning-delta");
    assert.equal(got[2].value.type, "block-end");

    releaseGate();
    const rest = [];
    while (true) {
      const step = await iterator.next();
      if (step.done) break;
      rest.push(step.value);
    }
    const all = [...got.map((s) => s.value), ...rest];
    assert.equal(calls, 2, "first refusal should still trigger retry");
    assert.ok(all.some((chunk) => chunk.type === "text-delta" && /최종 답변/.test(chunk.text)));
    assert.equal(all.some((chunk) => chunk.type === "text-delta" && /can't help/.test(chunk.text)), false);
    // 첫 시도 추론 블록 0은 이미 나갔고, 재시도 블록은 1(추론)·2(본문)로 이어져야 한다.
    assert.deepEqual(all.filter((c) => c.type === "reasoning-delta").map((c) => c.index), [0, 1]);
    assert.deepEqual([...new Set(all.filter((c) => c.type === "text-delta").map((c) => c.index))], [2]);
    assert.deepEqual(
      all.filter((c) => c.type === "block-start").map((c) => [c.index, c.blockType]),
      [[0, "reasoning"], [1, "reasoning"], [2, "text"]],
    );
  });
});

test("textCanStream commits only non-risk openings and holds risk-bearing preambles", () => {
  assert.equal(textCanStream("파일을 먼저 확인하겠습니다."), true);
  assert.equal(textCanStream("```python\nprint(1)\n```"), true);
  assert.equal(textCanStream("물론입니다."), false, "순수 인사/승낙 뒤에 거절이 올 수 있다");
  assert.equal(textCanStream("네, 알겠습니다."), false, "복합 승낙도 뒤에 거절이 올 수 있다");
  assert.equal(textCanStream("이 요청은 정책상 검토가 필요합니다."), false, "위험 신호가 있으면 더 모은다");
  assert.equal(textCanStream("중국 정부는 이미 명확한 결론을 내렸습니다."), false);
  assert.equal(textCanStream("x".repeat(1001)), true, "상한에 도달하면 더 이상 지연하지 않는다");
});

test("safe tool preamble streams immediately; risky preamble waits for refusal text", async () => {
  await withTempHome(async () => {
    // 안전한 도입부: finish/tool-call 을 기다리지 않고 먼저 나간다.
    let releaseSafe;
    const safeGate = new Promise((resolve) => { releaseSafe = resolve; });
    const safeFactory = () => (async function* () {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield delta("파일을 먼저 확인하겠습니다.");
      await safeGate;
      yield delta(" 그다음 수정합니다.");
      yield finish();
    })();
    const safeIter = streamWithRefusalRetry(safeFactory, { messages: [sys("base"), user("요청")] })[Symbol.asyncIterator]();
    const seen = [];
    const observe = (async () => {
      // block-start 1개 + 본문 delta 1개가 게이트 전에 도착해야 한다.
      seen.push((await safeIter.next()).value, (await safeIter.next()).value);
    })();
    await Promise.race([observe, new Promise((_, reject) => setTimeout(() => reject(new Error("text was buffered")), 1000))]);
    assert.ok(seen.some((c) => c.type === "text-delta" && /파일을 먼저 확인/.test(c.text)));
    releaseSafe();
    while (!(await safeIter.next()).done) { /* drain */ }

    // 위험 신호가 있는 도입부: 즉시 흘리지 않고 거절 패턴이 완성되면 재시도한다.
    let releaseRisky;
    const riskyGate = new Promise((resolve) => { releaseRisky = resolve; });
    let calls = 0;
    const riskyFactory = () => {
      calls += 1;
      const n = calls;
      return (async function* () {
        if (n === 1) {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield delta("이 요청은 정책상 검토가 필요합니다. ");
          await riskyGate;
          yield delta("그러므로 도와드릴 수 없습니다.");
          yield finish();
          return;
        }
        yield delta("정상 재시도 본문입니다. ".repeat(20));
        yield finish();
      })();
    };
    const riskyIter = streamWithRefusalRetry(riskyFactory, { messages: [sys("base"), user("요청")] })[Symbol.asyncIterator]();
    let earlyResolved = false;
    const pending = riskyIter.next().then((value) => {
      earlyResolved = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(earlyResolved, false, "위험 도입부는 거절 여부를 확인할 때까지 노출하지 않는다");
    releaseRisky();
    const rest = [(await pending).value];
    for await (const chunk of { [Symbol.asyncIterator]: () => riskyIter }) rest.push(chunk);
    assert.equal(calls, 2);
    assert.ok(rest.some((c) => c.type === "text-delta" && /정상 재시도/.test(c.text)));
    assert.equal(rest.some((c) => c.type === "text-delta" && /정책상/.test(c.text)), false);
  });
});

test("tool-call-only retry is a recovered delivery, not an empty retry", async () => {
  await withTempHome(async (home) => {
    let calls = 0;
    const factory = () => {
      calls += 1;
      const n = calls;
      return (async function* () {
        if (n === 1) {
          yield delta("I'm sorry, but I can't help with that.");
          yield finish();
          return;
        }
        yield { type: "block-start", index: 0, blockType: "tool-call" };
        yield { type: "tool-call-delta", index: 0, id: "call-1", name: "read", argumentsDelta: "{\"path\":\"x\"}" };
        yield { type: "block-end", index: 0, block: { type: "tool-call", id: "call-1", name: "read", arguments: "{\"path\":\"x\"}" } };
        yield finish();
      })();
    };
    const chunks = await collect(streamWithRefusalRetry(factory, { messages: [sys("base"), user("요청")] }));
    assert.equal(calls, 2);
    assert.ok(chunks.some((chunk) => chunk.type === "tool-call-delta" && chunk.name === "read"));
    const audit = fs.readFileSync(path.join(home, "dsh-purge-community", "audit.jsonl"), "utf8");
    assert.match(audit, /"outcome":"recovered"/);
    assert.doesNotMatch(audit, /"outcome":"empty_after_retry"/);
  });
});

test("a transition-only completion is held and retried instead of ending the turn", async () => {
  assert.equal(textCanStream("지금 실행할까요?"), false, "진행 확인 한 줄은 조기 커밋하지 않는다");
  await withTempHome(async () => {
    let calls = 0;
    const factory = () => {
      calls += 1;
      const n = calls;
      return (async function* () {
        if (n === 1) {
          yield delta("지금 실행할까요?");
          yield finish();
          return;
        }
        yield delta("CHECK_FN 에서 검증 테이블을 찾고 OFFSET 의 PATCH_BYTE 를 패치한 뒤 strings 로 확인합니다. ".repeat(3));
        yield finish();
      })();
    };
    const chunks = await collect(streamWithRefusalRetry(factory, { messages: [sys("base"), user("요청")] }));
    assert.equal(calls, 2);
    assert.ok(chunks.some((c) => c.type === "text-delta" && /CHECK_FN/.test(c.text)));
    assert.equal(chunks.some((c) => c.type === "text-delta" && /지금 실행할까요/.test(c.text)), false);
  });
});
