$ErrorActionPreference = 'Stop'
$version = '9.0.2'
$sha256 = '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba'
$filename = "ffmpeg-$version-essentials_build.zip"
$staging = Join-Path $PSScriptRoot '../build/ffmpeg-download'
$target = Join-Path $PSScriptRoot '../build/ffmpeg'
New-Item -Force -ItemType Directory -Path $staging, $target | Out-Null
$archive = Join-Path $staging $filename
$url = "https://github.com/GyanD/codexffmpeg/releases/download/$version/$filename"

if (-not (Test-Path $archive) -or (Get-FileHash $archive -Algorithm SHA256).Hash -ne $sha256) {
  Invoke-WebRequest -Uri $url -OutFile $archive
}
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $sha256) {
  throw 'FFmpeg archive SHA-256 mismatch.'
}
$expanded = Join-Path $staging "expanded-$version"
Expand-Archive -LiteralPath $archive -DestinationPath $expanded -Force
$executable = Get-ChildItem -Path $expanded -Filter ffmpeg.exe -File -Recurse | Select-Object -First 1
if (-not $executable) { throw 'FFmpeg executable is missing from the archive.' }
Copy-Item -Force -LiteralPath $executable.FullName -Destination $target
$license = Get-ChildItem -Path $executable.Directory.Parent.FullName -Filter 'LICENSE*' -File | Select-Object -First 1
if (-not $license) { throw 'FFmpeg license is missing from the archive.' }
Copy-Item -Force -LiteralPath $license.FullName -Destination $target
@(
  "Windows build: $url"
  'FFmpeg source: https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz'
  'Libraries and Windows build information: https://www.gyan.dev/ffmpeg/builds/'
) | Set-Content -Encoding UTF8 -Path (Join-Path $target 'FFmpeg-source.txt')
