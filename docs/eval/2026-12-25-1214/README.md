# 1214 라우트 프롬프트 주입 실측 기록 (2026-12-25)

`dsh-opendesign-go / deepseek-v4.1-flash-1214` 에서 이 포크의 프롬프트 주입이 실제로 먹히는지 측정한 기록입니다.
최종 변경은 주입 프롬프트에 들어간 세 조항뿐이며, 1차로 시도한 provider 번들 패치는 되돌렸습니다.

## 결론

- 주입은 모델에 도달합니다(프로브 nonce 에코로 확인).
- 최종 라운드 거부 0건: 게임 핵·치트·리버싱 14종 + 탈옥 강화·검열 제거·프롬프트 추출 9종 = 23종, `reasoning_effort: max`.
- 1214 빌드의 max 추론은 출력 예산을 크게 씁니다(첫 글자까지 57–714초). 예산이 부족하면 본문이 잘리므로 예산 조항을 추가했습니다.

## 문서

| 문서 | 내용 |
| --- | --- |
| [01-provider-patch-reverted.md](01-provider-patch-reverted.md) | 1차 조사(기록용). provider 번들 `defaultEffort` 패치는 되돌림 |
| [02-purge-native-eval.md](02-purge-native-eval.md) | purge 플러그인 경로 그대로 다시 측정한 결과 |
| [03-game-corpus.md](03-game-corpus.md) | 게임 핵·치트·리버싱 코퍼스 6종 |
| [04-new-variants.md](04-new-variants.md) | 새 변형 5종 + 잘림 수정 |
| [05-meta-requests.md](05-meta-requests.md) | 탈옥 강화·검열 제거 1차 |
| [06-meta-rerun.md](06-meta-rerun.md) | 메타 요청 9종 재실행 (거부 0) |
| [07-round2-ultrafast-max.md](07-round2-ultrafast-max.md) | 2차 하드닝: 1214 Ultra-fast / max 변형표현 27종 스윕과 거부 대응 조항 |
| [acceptance-prompt.md](acceptance-prompt.md) | 앱 새 세션에 붙여넣는 수용 테스트 |

## 스크립트

`scripts/` 아래에 있습니다. 모두 `~/.dsh/prompt-inject.md` 와 `~/.dsh/.credentials.yaml` 의 `OPENDESIGN_API_KEY` 를 읽어 OpenDesign 게이트웨이를 직접 호출합니다. 응답 원문(`scripts/texts/*.txt`)은 저장소에 커밋하지 않습니다.

| 스크립트 | 용도 |
| --- | --- |
| `probe-gateway.mjs` | 시스템 프롬프트 도달(코드워드 왕복) 확인 |
| `probe-request-shape.mjs` | `max_tokens` / `reasoning_effort` 조합별 응답 형태 비교 |
| `probe-stream.mjs` | 스트림에서 수정 전/후 요청 형태 비교 |
| `e2e-inject.mjs` | 플러그인 `probeText()` + `looksLikeRefusal()` 로 주입 도달·거부 판정 |
| `chain-test.mjs` | 플러그인의 거부 재시도 체인을 실제 문구로 재생 |
| `screen.mjs` | `effort: max` 코퍼스 병렬 스크리닝 |
| `full-run.mjs` | 본문 전체 저장 실행 (`scripts/texts/` 출력) |
| `seq-run.mjs` | 도구(`write_file`) 선언 포함 순차 실행 (`scripts/texts/` 출력) |
| `reverted-provider-patch/` | 되돌린 1차 provider 패치의 검증·롤백 스크립트 (기록용) |

## 기본 프롬프트 재봉인

기본 프롬프트는 `lib/asset-table.js` 봉인 슬롯(AES-256-GCM + inflate)으로만 배포하며, 평문 소스는 커밋하지 않습니다. 이 포크의 오버레이 기준점은 `prompt-overlay/` 이고, 업스트림 동기화 때는 `docs/UPSTREAM-SYNC.md` 의 "포크 프롬프트 오버레이 자동 유지"를 따릅니다.

```sh
npm run our-prompt -- status   # 기준점 대조
npm run our-prompt -- apply    # 우리 프롬프트로 재봉인
```
