$ErrorActionPreference = 'Stop'

$SkillRepo = if ($env:TACHIKOMA_SKILL_REPO) { $env:TACHIKOMA_SKILL_REPO } else { 'pophirasawa/tachikoma' }
$SkillRef  = if ($env:TACHIKOMA_SKILL_REF)  { $env:TACHIKOMA_SKILL_REF }  else { 'main' }
$RawBase   = "https://raw.githubusercontent.com/$SkillRepo/$SkillRef/skills/tachikoma"

$TargetDir  = Join-Path $HOME ".agents\skills\tachikoma"
$BinDir     = Join-Path $TargetDir "bin"
$ScriptsDir = Join-Path $TargetDir "scripts"

New-Item -ItemType Directory -Force -Path $BinDir, $ScriptsDir | Out-Null

Invoke-WebRequest -UseBasicParsing -Uri "$RawBase/SKILL.md" -OutFile (Join-Path $TargetDir "SKILL.md")
Invoke-WebRequest -UseBasicParsing -Uri "$RawBase/version.json" -OutFile (Join-Path $TargetDir "version.json")
Invoke-WebRequest -UseBasicParsing -Uri "$RawBase/bin/tachikoma-responder.mjs" -OutFile (Join-Path $BinDir "tachikoma-responder.mjs")
Invoke-WebRequest -UseBasicParsing -Uri "$RawBase/scripts/link-repo.sh" -OutFile (Join-Path $ScriptsDir "link-repo.sh")
Invoke-WebRequest -UseBasicParsing -Uri "$RawBase/scripts/join-space.sh" -OutFile (Join-Path $ScriptsDir "join-space.sh")
Invoke-WebRequest -UseBasicParsing -Uri "$RawBase/scripts/init-policy.sh" -OutFile (Join-Path $ScriptsDir "init-policy.sh")

foreach ($rel in @(".codex\skills", ".gemini\skills", ".claude\skills", ".cursor\skills")) {
  $destParent = Join-Path $HOME $rel
  $dest = Join-Path $destParent "tachikoma"
  New-Item -ItemType Directory -Force -Path $destParent | Out-Null
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  Copy-Item -Recurse -Force $TargetDir $dest
}

Write-Host "[tachikoma] Installed global Skill & Responder from github.com/$SkillRepo ($SkillRef) into $TargetDir"
