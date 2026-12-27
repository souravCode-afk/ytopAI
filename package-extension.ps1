$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$manifestPath = Join-Path $projectRoot "manifest.json"
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$packageFiles = @(
  "manifest.json",
  "background.js",
  "caption-reader.js",
  "page-transcript.js",
  "chapter-generator.js",
  "content.js",
  "popup.html",
  "popup.js",
  "popup.css",
  "styles.css"
)

foreach ($relativePath in $packageFiles) {
  if (-not (Test-Path -LiteralPath (Join-Path $projectRoot $relativePath) -PathType Leaf)) {
    throw "Required extension file is missing: $relativePath"
  }
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$releaseDirectory = Join-Path $projectRoot "release"
New-Item -ItemType Directory -Path $releaseDirectory -Force | Out-Null
$zipPath = Join-Path $releaseDirectory "ytopAI-$($manifest.version).zip"
if (Test-Path -LiteralPath $zipPath) {
  Remove-Item -LiteralPath $zipPath -Force
}

$archive = [System.IO.Compression.ZipFile]::Open(
  $zipPath,
  [System.IO.Compression.ZipArchiveMode]::Create
)
try {
  foreach ($relativePath in $packageFiles | Where-Object { $_ -ne "manifest.json" }) {
    $sourcePath = Join-Path $projectRoot $relativePath
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $archive,
      $sourcePath,
      $relativePath,
      [System.IO.Compression.CompressionLevel]::Optimal
    ) | Out-Null
  }

  $manifestEntry = $archive.CreateEntry("manifest.json", [System.IO.Compression.CompressionLevel]::Optimal)
  $manifestStream = $manifestEntry.Open()
  try {
    $manifestWriter = [System.IO.StreamWriter]::new($manifestStream, [System.Text.UTF8Encoding]::new($false))
    try {
      $manifestWriter.Write(($manifest | ConvertTo-Json -Depth 20))
    } finally {
      $manifestWriter.Dispose()
    }
  } finally {
    $manifestStream.Dispose()
  }

  $iconsPath = Join-Path $projectRoot "icons"
  foreach ($icon in Get-ChildItem -LiteralPath $iconsPath -File) {
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $archive,
      $icon.FullName,
      "icons/$($icon.Name)",
      [System.IO.Compression.CompressionLevel]::Optimal
    ) | Out-Null
  }
} finally {
  $archive.Dispose()
}

Write-Output "Created $zipPath"
