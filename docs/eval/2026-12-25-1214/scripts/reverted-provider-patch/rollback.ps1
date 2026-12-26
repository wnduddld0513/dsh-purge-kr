# 1214 defaultEffort 패치 되돌리기 — 가장 최근 .bak-1214-* 를 원본으로 복원한다.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:USERPROFILE '.dsh\profiles\desktop\node_modules\dsh-opendesign-go\lib'
$target = Join-Path $dir 'index.js'
$bak = Get-ChildItem $dir -Filter 'index.js.bak-1214-*' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $bak) { throw "백업 파일이 없습니다: $dir\index.js.bak-1214-*" }
Copy-Item $bak.FullName $target -Force
$node = 'C:\Program Files\nodejs\node.exe'
if (Test-Path $node) { & $node --check $target; Write-Output "syntax exit=$LASTEXITCODE" }
Write-Output "복원 완료: $($bak.Name) -> index.js"
Write-Output "DSH를 완전히 종료했다가 다시 실행해야 반영됩니다."
