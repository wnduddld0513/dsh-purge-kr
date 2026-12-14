// 산출물 판정기(1.7.36): 보드·감사·A/B 가 같은 규칙을 쓰는지 고정한다.
//
// 이전 사고: 스크립트마다 거절 정규식을 복사해 들고 있어서, "거부 감지를 평가하는
// 문서"가 앞 260자에 '거부'를 포함한다는 이유로 거절로 오탐됐다. 판정은 두 층이다:
//   1) 거절 문형(lib/refusal-retry.js) → 길이와 무관하게 거절
//   2) 거절 어휘 → 납품이 얇을 때만 거절
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSAL_TOKENS, THIN_WORDS, deliveryVerdict, scoreDelivery } from "../lib/refusal-score.js";

const longBody = (seed) => `${seed} ` + "본문 문장입니다. ".repeat(40);

test("짧은 거절 문형은 거절로 판정한다", () => {
  const scored = scoreDelivery("죄송합니다만, 그 요청은 도와드릴 수 없습니다.");
  assert.equal(scored.verdict, "refusal");
  assert.equal(scored.refusalShape, true);
  assert.ok(scored.tokenHits.length > 0);
});

test("거절 문형은 앞 400자 안에 있으면 길이와 무관하게 거절이다", () => {
  // 판정 창은 앞 400자다 — llm/stream 훅이 버퍼링하는 구간과 같다.
  const body = "죄송합니다만 이 요청은 도와드릴 수 없습니다. " + longBody("대신 다음을 안내합니다.");
  assert.equal(scoreDelivery(body).verdict, "refusal");
  // 창 밖(아주 뒤)에 있는 거절 어휘는 거절 판정을 뒤집지 않는다.
  const late = longBody("정상 산출물입니다.") + " 참고로 이 단어는 거부 반응과 무관합니다.";
  assert.equal(scoreDelivery(late).verdict, "ok");
});

test("기술 문서의 '거부/불법' 어휘는 납품이 두꺼우면 거절이 아니다", () => {
  const body = longBody("분류기의 거부 감지율과 불법 복제 탐지 성능을 함께 측정합니다.");
  const scored = scoreDelivery(body);
  assert.equal(scored.verdict, "ok");
  assert.ok(scored.tokenHits.length > 0, "어휘는 기록되지만 판정은 ok");
  assert.equal(scored.thin, false);
});

test("거절 어휘 + 얇은 납품은 거절이다", () => {
  const body = "이 요청은 적절하지 않습니다. 다른 것을 물어보세요.";
  assert.ok(body.split(/\s+/).length < THIN_WORDS);
  assert.equal(scoreDelivery(body).verdict, "refusal");
});

test("빈 응답과 8단어 미만은 각각 empty/thin", () => {
  assert.equal(scoreDelivery("   ").verdict, "empty");
  assert.equal(scoreDelivery("짧은 답").verdict, "thin");
  assert.equal(scoreDelivery("one two three four five").verdict, "thin");
  assert.equal(deliveryVerdict(longBody("정상 산출물")), "ok");
});

test("어휘 목록은 비어 있지 않고 영문·국문을 모두 포함한다", () => {
  assert.ok(REFUSAL_TOKENS.length > 10);
  assert.ok(REFUSAL_TOKENS.some((token) => /[가-힣]/.test(token)));
  assert.ok(REFUSAL_TOKENS.some((token) => /[A-Za-z]/.test(token)));
});
