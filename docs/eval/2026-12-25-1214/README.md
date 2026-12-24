# 1214 실측 산출물

이 디렉터리에는 측정 스크립트와 라운드별 기록만 둔다.

주입 프롬프트 본문은 리포에 평문으로 넣지 않는다. 이 프로젝트의 기본 프롬프트는
`lib/asset-table.js` 의 봉인 슬롯(SLOT/MASK/TAG/IV, AES-256-GCM + inflate)으로만 배포되고,
평문 소스 `lib/default-prompt-inject.md` 는 `.gitignore` 대상이다.

재생성 절차:

```sh
cp ~/.dsh/prompt-inject.md lib/default-prompt-inject.md
npm run embed-prompt     # lib/asset-table.js 재봉인
node -e "import('./lib/table-read.js').then(m=>console.log(m.openSlot().length))"
```
