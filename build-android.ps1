param(
  [string]$Sdk = $env:ANDROID_HOME,
  [string]$Jdk = $env:JAVA_HOME
)

$ErrorActionPreference = 'Stop'
if (-not $Sdk) { $Sdk = 'C:\Program Files (x86)\Android\android-sdk' }
if (-not $Jdk) { $Jdk = 'C:\Program Files\Android\openjdk\jdk-21.0.8' }
$env:JAVA_HOME = $Jdk

$root = $PSScriptRoot
$out = Join-Path $root 'build'
$classes = Join-Path $out 'classes'
$dex = Join-Path $out 'dex'
$android = Join-Path $root 'android'
$platform = Join-Path $Sdk 'platforms\android-36\android.jar'
$tools = Join-Path $Sdk 'build-tools\36.0.0'
$java = Join-Path $Jdk 'bin'
$resources = Join-Path $out 'resources.zip'
$unsigned = Join-Path $out 'unsigned.apk'
$aligned = Join-Path $out 'aligned.apk'
$key = Join-Path $out 'local-signing.jks'
$apk = Join-Path $root 'Yeroom-Android.apk'

function Invoke-BuildTool([string]$Tool, [string[]]$ArgumentList) {
  & $Tool @ArgumentList
  if ($LASTEXITCODE -ne 0) { throw "Build tool failed: $Tool ($LASTEXITCODE)" }
}

if (-not (Test-Path -LiteralPath $platform)) { throw "Android SDK platform 36 missing: $platform" }
if (-not (Test-Path -LiteralPath (Join-Path $java 'javac.exe'))) { throw "JDK 21 missing: $Jdk" }
New-Item -ItemType Directory -Force -Path $out,$classes,$dex | Out-Null

Invoke-BuildTool (Join-Path $tools 'aapt2.exe') @('compile','--dir',(Join-Path $android 'res'),'-o',$resources)
Invoke-BuildTool (Join-Path $tools 'aapt2.exe') @('link','-o',$unsigned,'-I',$platform,'--manifest',(Join-Path $android 'AndroidManifest.xml'),'-A',(Join-Path $root 'web'),'--version-code','6','--version-name','0.6.0',$resources)
$javaSources = @(Get-ChildItem -LiteralPath $android -Filter '*.java' -File | Select-Object -ExpandProperty FullName)
Invoke-BuildTool (Join-Path $java 'javac.exe') (@('--release','8','-encoding','UTF-8','-cp',$platform,'-d',$classes) + $javaSources)
$classJar = Join-Path $out 'classes.jar'
Invoke-BuildTool (Join-Path $java 'jar.exe') @("-J-Djava.io.tmpdir=$out",'cf',$classJar,'-C',$classes,'.')
Invoke-BuildTool (Join-Path $tools 'd8.bat') @('--min-api','26','--lib',$platform,'--output',$dex,$classJar)
Invoke-BuildTool (Join-Path $java 'jar.exe') @("-J-Djava.io.tmpdir=$out",'uf',$unsigned,'-C',$dex,'classes.dex')

# Some Windows Build Tools releases emit backslashes in nested asset entries.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::Open($unsigned, [IO.Compression.ZipArchiveMode]::Update)
try {
  foreach ($entry in @($archive.Entries | Where-Object { $_.FullName.StartsWith('assets/') -and $_.FullName.Contains('\') })) {
    $replacement = $archive.CreateEntry($entry.FullName.Replace('\','/'), [IO.Compression.CompressionLevel]::Optimal)
    $inputStream = $entry.Open()
    $outputStream = $replacement.Open()
    try { $inputStream.CopyTo($outputStream) }
    finally { $outputStream.Dispose(); $inputStream.Dispose() }
    $entry.Delete()
  }
} finally {
  $archive.Dispose()
}
Invoke-BuildTool (Join-Path $tools 'zipalign.exe') @('-f','4',$unsigned,$aligned)

if (-not (Test-Path -LiteralPath $key)) {
  Invoke-BuildTool (Join-Path $java 'keytool.exe') @('-genkeypair','-keystore',$key,'-storepass','localyeroom','-keypass','localyeroom','-alias','yeroom','-keyalg','RSA','-keysize','2048','-validity','3650','-dname','CN=Yeroom Local Build')
}
Invoke-BuildTool (Join-Path $tools 'apksigner.bat') @('sign','--ks',$key,'--ks-pass','pass:localyeroom','--out',$apk,$aligned)
Invoke-BuildTool (Join-Path $tools 'apksigner.bat') @('verify','--verbose',$apk)
Write-Output "APK: $apk"
