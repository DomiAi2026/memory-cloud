# Memory Cloud connector installer (Windows PowerShell 5.1 + PowerShell 7)
# One-line install:
#   irm https://<host>/install.ps1 | iex
#   iex "& { $(irm https://<host>/install.ps1) } -NoConnect"
# Flags: -ManifestUrl, -FallbackManifestUrls, -CloudUrl, -Dir, -Lang <zh|en>, -NoModifyPath, -NoConnect, -DryRun, -Help

[CmdletBinding()]
param(
  [string]$ManifestUrl = '__MEMCLOUD_MANIFEST_URL__',
  [string]$FallbackManifestUrls = '',
  [string]$CloudUrl = '__MEMCLOUD_CLOUD_URL__',
  [string]$Dir = '',
  [string]$Lang = '',
  [switch]$NoModifyPath,
  [switch]$NoConnect,
  [switch]$DryRun,
  [switch]$Help
)

$script:Product = 'memcloud'
$script:DefaultLang = '__MEMCLOUD_DEFAULT_LANG__'
$script:BakedFallbackManifestUrls = '__MEMCLOUD_FALLBACK_MANIFEST_URLS__'
$script:AllowInsecure = ($env:MEMCLOUD_ALLOW_INSECURE_FETCH -eq '1') -or ($env:MEMHUB_ALLOW_INSECURE_FETCH -eq '1')
$script:ManifestExplicitlyPassed = $PSBoundParameters.ContainsKey('ManifestUrl')
$script:FallbackExplicitlyPassed = $PSBoundParameters.ContainsKey('FallbackManifestUrls')
$script:TrustedOrigins = @{}
$script:ExplicitTrustHosts = @{}
$script:LastPreviousVersionDir = ''
$script:InstallLockHeld = ''
$isLibOnly = ($env:MEMCLOUD_INSTALL_LIB_ONLY -eq '1') -or ($env:MEMHUB_INSTALL_LIB_ONLY -eq '1')
$psCmdVar = Get-Variable -Name 'PSCommandPath' -ErrorAction SilentlyContinue
$script:RunningAsScriptFile = (-not $isLibOnly) -and ($null -ne $psCmdVar) -and (-not [string]::IsNullOrEmpty($psCmdVar.Value))

function Unescape-Text {
  param([Parameter(Mandatory = $true)][string]$Text)
  return [System.Text.RegularExpressions.Regex]::Replace(
    $Text,
    '\\u([0-9a-fA-F]{4})',
    { param($m) [string][char][System.Convert]::ToInt32($m.Groups[1].Value, 16) }
  )
}

function Resolve-InstallLang {
  $raw = ''
  if (-not [string]::IsNullOrWhiteSpace($Lang)) {
    $raw = $Lang.Trim()
  } elseif (-not [string]::IsNullOrWhiteSpace($env:MEMCLOUD_LANG)) {
    $raw = $env:MEMCLOUD_LANG.Trim()
  } elseif ($script:DefaultLang -in @('zh', 'en')) {
    $raw = $script:DefaultLang
  } elseif (-not [string]::IsNullOrWhiteSpace($env:LC_ALL)) {
    $raw = $env:LC_ALL.Trim()
  } elseif (-not [string]::IsNullOrWhiteSpace($env:LANG)) {
    $raw = $env:LANG.Trim()
  } else {
    try {
      $raw = [System.Globalization.CultureInfo]::CurrentUICulture.Name
    } catch {
      $raw = 'en'
    }
  }
  if ($raw -match '^(?i)zh') {
    return 'zh'
  }
  return 'en'
}

function Test-IsZh {
  return (Resolve-InstallLang) -eq 'zh'
}

function Format-I18n {
  param(
    [Parameter(Mandatory = $true)][string]$Zh,
    [Parameter(Mandatory = $true)][string]$En,
    [object[]]$FormatArgs = @()
  )
  $template = if (Test-IsZh) { Unescape-Text $Zh } else { $En }
  if ($FormatArgs.Count -gt 0) {
    return [string]::Format($template, $FormatArgs)
  }
  return $template
}

function Write-Info {
  param([string]$Message = '')
  [Console]::Out.WriteLine($Message)
}

function Write-I18n {
  param(
    [Parameter(Mandatory = $true)][string]$Zh,
    [Parameter(Mandatory = $true)][string]$En,
    [object[]]$FormatArgs = @()
  )
  Write-Info (Format-I18n -Zh $Zh -En $En -FormatArgs $FormatArgs)
}

function Show-StepProgress {
  param(
    [Parameter(Mandatory = $true)][string]$Zh,
    [Parameter(Mandatory = $true)][string]$En,
    [int]$PercentComplete = -1
  )
  try {
    if ([Environment]::UserInteractive -and -not [Console]::IsOutputRedirected) {
      $status = if (Test-IsZh) { Unescape-Text $Zh } else { $En }
      Write-Progress -Id 1 -Activity 'Memory Cloud' -Status $status -PercentComplete $PercentComplete
    }
  } catch {
  }
}

function Complete-StepProgress {
  try {
    if ([Environment]::UserInteractive -and -not [Console]::IsOutputRedirected) {
      Write-Progress -Id 1 -Activity 'Memory Cloud' -Completed
    }
  } catch {
  }
}

function Exit-WithCode {
  param(
    [Parameter(Mandatory = $true)][int]$Code,
    [string]$Message = ''
  )
  if ($Code -eq 0) {
    if ($script:RunningAsScriptFile) {
      exit 0
    }
    throw [System.OperationCanceledException]::new('__MEMCLOUD_SUCCESS__')
  }
  if (-not [string]::IsNullOrEmpty($Message)) {
    [Console]::Error.WriteLine("$($script:Product): $Message")
  }
  $global:LASTEXITCODE = $Code
  if ($script:RunningAsScriptFile) {
    exit $Code
  }
  if ([string]::IsNullOrEmpty($Message)) {
    throw "$($script:Product): exit code $Code"
  }
  throw "$($script:Product): $Message (exit code $Code)"
}

function Format-ServiceFailureDetail {
  param([AllowNull()][object[]]$Output = @())
  if ($null -eq $Output -or $Output.Count -eq 0) {
    return ''
  }
  $raw = (($Output | ForEach-Object { "$_" }) -join "`n").Trim()
  if (-not $raw) {
    return ''
  }
  $startIdx = $raw.IndexOf('{')
  $endIdx = $raw.LastIndexOf('}')
  if ($startIdx -ge 0 -and $endIdx -gt $startIdx) {
    $jsonText = $raw.Substring($startIdx, $endIdx - $startIdx + 1)
    try {
      $parsed = $jsonText | ConvertFrom-Json -ErrorAction Stop
      $code = [string](Get-ObjProp -Obj $parsed -Name 'code')
      $nextStep = [string](Get-ObjProp -Obj $parsed -Name 'next_step')
      $message = [string](Get-ObjProp -Obj $parsed -Name 'message')
      $parts = [System.Collections.Generic.List[string]]::new()
      if (-not [string]::IsNullOrWhiteSpace($code)) {
        $parts.Add(($code -replace '\s+', ' ').Trim())
      }
      $detail = if (-not [string]::IsNullOrWhiteSpace($nextStep)) { $nextStep } else { $message }
      if (-not [string]::IsNullOrWhiteSpace($detail)) {
        $parts.Add(($detail -replace '\s+', ' ').Trim())
      }
      if ($parts.Count -gt 0) {
        return ($parts -join ' - ')
      }
    } catch {
      # Fall back to regex extraction for mangled JSON before plain text.
      $codeMatch = [System.Text.RegularExpressions.Regex]::Match($jsonText, '"code"\s*:\s*"([^"]+)"')
      if ($codeMatch.Success) {
        $nextMatch = [System.Text.RegularExpressions.Regex]::Match($jsonText, '"next_step"\s*:\s*"([^"]*)"')
        $msgMatch = [System.Text.RegularExpressions.Regex]::Match($jsonText, '"message"\s*:\s*"([^"]*)"')
        $detailText = if ($nextMatch.Success -and -not [string]::IsNullOrWhiteSpace($nextMatch.Groups[1].Value)) {
          $nextMatch.Groups[1].Value
        } elseif ($msgMatch.Success -and -not [string]::IsNullOrWhiteSpace($msgMatch.Groups[1].Value)) {
          $msgMatch.Groups[1].Value
        } else {
          ''
        }
        if ($detailText) {
          return "$($codeMatch.Groups[1].Value) - $(($detailText -replace '\s+', ' ').Trim())"
        }
        return $codeMatch.Groups[1].Value
      }
    }
  }
  $collapsed = ($raw -replace '\s+', ' ').Trim()
  if ($collapsed.Length -gt 300) {
    return $collapsed.Substring(0, 297) + '...'
  }
  return $collapsed
}

function Die-I18n {
  param(
    [Parameter(Mandatory = $true)][int]$Code,
    [Parameter(Mandatory = $true)][string]$Zh,
    [Parameter(Mandatory = $true)][string]$En,
    [object[]]$FormatArgs = @()
  )
  $text = Format-I18n -Zh $Zh -En $En -FormatArgs $FormatArgs
  Exit-WithCode -Code $Code -Message $text
}

function Show-Usage {
  if (Test-IsZh) {
    Write-Info (Unescape-Text '\u7528\u6cd5\uff1airm https://<\u7ad9\u70b9>/install.ps1 | iex')
    Write-Info (Unescape-Text '      iex "& { $(irm https://<\u7ad9\u70b9>/install.ps1) } [\u53c2\u6570]"')
    Write-Info ''
    Write-Info (Unescape-Text '  -ManifestUrl <url>           \u6307\u5b9a release manifest')
    Write-Info (Unescape-Text '  -FallbackManifestUrls <csv>  \u6307\u5b9a\u5907\u7528 manifest \u5217\u8868\uff08\u9017\u53f7\u5206\u9694\uff09')
    Write-Info (Unescape-Text '  -CloudUrl <url>              \u6307\u5b9a\u4e91\u7aef\u5730\u5740')
    Write-Info (Unescape-Text '  -Dir <path>                  \u5b89\u88c5\u76ee\u5f55\uff08\u9ed8\u8ba4 %USERPROFILE%\.memcloud\uff0c\u6216 MEMCLOUD_INSTALL_DIR\uff09')
    Write-Info (Unescape-Text '  -Lang <zh|en>                \u8f93\u51fa\u8bed\u8a00\uff08\u9ed8\u8ba4\u8ddf\u968f\u7cfb\u7edf\u73af\u5883\u6216 MEMCLOUD_LANG\uff09')
    Write-Info (Unescape-Text '  -NoModifyPath                \u4e0d\u4fee\u6539\u7528\u6237 PATH \u73af\u5883\u53d8\u91cf')
    Write-Info (Unescape-Text '  -NoConnect                   \u88c5\u5b8c\u4e0d\u8fd0\u884c memcloud connect')
    Write-Info (Unescape-Text '  -DryRun                      \u53ea\u6253\u5370\u8ba1\u5212\uff0c\u4e0d\u4e0b\u8f7d\u4e0d\u5199\u5165')
    Write-Info (Unescape-Text '  -Help                        \u663e\u793a\u5e2e\u52a9')
  } else {
    Write-Info 'Usage: irm https://<host>/install.ps1 | iex'
    Write-Info '       iex "& { $(irm https://<host>/install.ps1) } [options]"'
    Write-Info ''
    Write-Info '  -ManifestUrl <url>           Override release manifest URL'
    Write-Info '  -FallbackManifestUrls <csv>  Comma-separated fallback manifest URLs'
    Write-Info '  -CloudUrl <url>              Override Memory Cloud server URL'
    Write-Info '  -Dir <path>                  Install directory (default %USERPROFILE%\.memcloud, or MEMCLOUD_INSTALL_DIR)'
    Write-Info '  -Lang <zh|en>                Output language (default: MEMCLOUD_LANG or system locale)'
    Write-Info '  -NoModifyPath                Do not modify user PATH environment variable'
    Write-Info '  -NoConnect                   Skip running memcloud connect after install'
    Write-Info '  -DryRun                      Print plan only without downloading or writing'
    Write-Info '  -Help                        Show help'
  }
  Exit-WithCode -Code 0
}

function Enable-ModernTls {
  try {
    $protocols = [Net.SecurityProtocolType]::Tls12
    if ([Enum]::GetNames([Net.SecurityProtocolType]) -contains 'Tls13') {
      $protocols = $protocols -bor [Net.SecurityProtocolType]::Tls13
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor $protocols
  } catch {
    # Ignore on runtimes where SecurityProtocol is managed by the OS
  }
}

function Test-TrustedUrl {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [switch]$AllowFileWhenInsecure
  )
  if ($Url -match '^https://') {
    return
  }
  if ($Url -match '^http://(127\.0\.0\.1|localhost)(:|/|$)') {
    return
  }
  if ($script:AllowInsecure) {
    if ($Url -match '^http://') {
      return
    }
    if ($AllowFileWhenInsecure -and ($Url -match '^file://')) {
      return
    }
  }
  Die-I18n -Code 4 -Zh '\u53ea\u5141\u8bb8 https \u5730\u5740\uff1a{0}' -En 'Only https URLs are allowed: {0}' -FormatArgs @($Url)
}

function Get-OriginKey {
  param([Parameter(Mandatory = $true)][string]$Url)
  if ($Url -match '^file://') {
    return 'file://'
  }
  $uri = [Uri]$Url
  $scheme = $uri.Scheme.ToLowerInvariant()
  $hostLower = $uri.Host.ToLowerInvariant()
  if ($uri.IsDefaultPort) {
    return "${scheme}://${hostLower}"
  }
  return "${scheme}://${hostLower}:$($uri.Port)"
}

function Get-HostLabel {
  param([Parameter(Mandatory = $true)][string]$Url)
  if ($Url -match '^file://') { return 'local-file' }
  try {
    $uri = [Uri]$Url
    if ($uri.IsDefaultPort) { return $uri.Host.ToLowerInvariant() }
    return "$($uri.Host.ToLowerInvariant()):$($uri.Port)"
  } catch {
    return $Url
  }
}

function Test-ForbiddenRawStorageHost {
  param([Parameter(Mandatory = $true)][string]$HostName)
  $h = $HostName.Trim().ToLowerInvariant().TrimEnd('.')
  if (-not $h) { return $false }
  if ($h -eq 'storage.googleapis.com') { return $true }
  $forbiddenSuffixes = @(
    '.r2.cloudflarestorage.com',
    '.r2.dev',
    '.amazonaws.com',
    '.aliyuncs.com',
    '.myqcloud.com',
    '.myhuaweicloud.com',
    '.blob.core.windows.net',
    '.storage.googleapis.com'
  )
  foreach ($suf in $forbiddenSuffixes) {
    if ($h.EndsWith($suf)) { return $true }
  }
  return $false
}

function Test-AllowedTargetUrl {
  param([Parameter(Mandatory = $true)][string]$Url)
  $schemeOk = ($Url -match '^https://') -or ($Url -match '^http://(127\.0\.0\.1|localhost)(:|/|$)')
  if (-not $schemeOk -and $script:AllowInsecure) {
    $schemeOk = ($Url -match '^http://') -or ($Url -match '^file://')
  }
  if (-not $schemeOk) {
    throw (Format-I18n `
      -Zh '\u53ea\u5141\u8bb8 https \u5730\u5740\uff1a{0}' `
      -En 'Only https URLs are allowed: {0}' `
      -FormatArgs @($Url))
  }
  if ($Url -match '^file://') {
    return
  }
  $uri = [Uri]$Url
  $origin = Get-OriginKey -Url $Url
  if ($script:TrustedOrigins.Count -gt 0 -and -not $script:TrustedOrigins.ContainsKey($origin)) {
    throw (Format-I18n `
      -Zh '\u62d2\u7edd\u8bbf\u95ee\u767d\u540d\u5355\u5916\u57df\u540d\uff1a{0}' `
      -En 'Blocked untrusted or cross-origin URL: {0}' `
      -FormatArgs @($Url))
  }
  $hostLower = $uri.Host.ToLowerInvariant()
  if ((Test-ForbiddenRawStorageHost -HostName $hostLower) -and (-not $script:ExplicitTrustHosts.ContainsKey($hostLower))) {
    throw (Format-I18n `
      -Zh '\u62d2\u7edd\u8df3\u8f6c\u81f3\u88f8\u4e91\u5b58\u50a8\u57df\u540d\uff1a{0}' `
      -En 'Blocked bare cloud storage domain: {0}' `
      -FormatArgs @($hostLower))
  }
}

function Resolve-CandidateManifestUrls {
  $candidates = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  $candidates.Add($ManifestUrl.Trim())
  $seen[$ManifestUrl.Trim()] = $true

  $rawFallbacks = ''
  if (-not [string]::IsNullOrWhiteSpace($FallbackManifestUrls)) {
    $rawFallbacks = $FallbackManifestUrls
  } elseif (-not [string]::IsNullOrWhiteSpace($env:MEMCLOUD_FALLBACK_MANIFEST_URLS)) {
    $rawFallbacks = $env:MEMCLOUD_FALLBACK_MANIFEST_URLS
  } elseif (-not $script:ManifestExplicitlyPassed -and -not [string]::IsNullOrWhiteSpace($script:BakedFallbackManifestUrls) -and -not ($script:BakedFallbackManifestUrls -like '__MEMCLOUD_*')) {
    $rawFallbacks = $script:BakedFallbackManifestUrls
  }

  if (-not [string]::IsNullOrWhiteSpace($rawFallbacks)) {
    foreach ($part in ($rawFallbacks -split ',')) {
      $trimmed = $part.Trim()
      if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
      Test-TrustedUrl -Url $trimmed -AllowFileWhenInsecure
      if (-not $seen.ContainsKey($trimmed)) {
        $seen[$trimmed] = $true
        $candidates.Add($trimmed)
      }
    }
  }

  $script:TrustedOrigins = @{}
  $script:ExplicitTrustHosts = @{}
  foreach ($u in $candidates) {
    $script:TrustedOrigins[(Get-OriginKey -Url $u)] = $true
  }
  if ($script:ManifestExplicitlyPassed) {
    try {
      $script:ExplicitTrustHosts[(([Uri]$ManifestUrl).Host.ToLowerInvariant())] = $true
    } catch {
    }
  }
  return $candidates.ToArray()
}

function Test-BakedUrls {
  if ($ManifestUrl -like '__MEMCLOUD_*' -or [string]::IsNullOrWhiteSpace($ManifestUrl)) {
    Die-I18n -Code 2 `
      -Zh '\u5b89\u88c5\u811a\u672c\u7f3a\u5c11 manifest \u5730\u5740\uff1a\u8bf7\u4ece Memory Cloud \u63a7\u5236\u53f0\u590d\u5236\u5b89\u88c5\u547d\u4ee4\uff0c\u6216\u4f20 -ManifestUrl <url>' `
      -En 'Missing manifest URL: copy the install command from Memory Cloud, or pass -ManifestUrl <url>'
  }
  Test-TrustedUrl -Url $ManifestUrl -AllowFileWhenInsecure
  if (-not $NoConnect) {
    if ($CloudUrl -like '__MEMCLOUD_*' -or [string]::IsNullOrWhiteSpace($CloudUrl)) {
      Die-I18n -Code 2 `
        -Zh '\u5b89\u88c5\u811a\u672c\u7f3a\u5c11\u4e91\u7aef\u5730\u5740\uff1a\u8bf7\u4ece Memory Cloud \u63a7\u5236\u53f0\u590d\u5236\u5b89\u88c5\u547d\u4ee4\uff0c\u6216\u4f20 -CloudUrl <url>' `
        -En 'Missing cloud URL: copy the install command from Memory Cloud, or pass -CloudUrl <url>'
    }
    if (-not ($CloudUrl -match '^https://' -or $CloudUrl -match '^http://(127\.0\.0\.1|localhost)(:|/|$)')) {
      Die-I18n -Code 4 -Zh '\u4e91\u7aef\u5730\u5740\u5fc5\u987b\u662f https\uff1a{0}' -En 'Cloud URL must use https: {0}' -FormatArgs @($CloudUrl)
    }
  }
}

function Get-TargetPlatformArch {
  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    Die-I18n -Code 3 `
      -Zh '\u4e0d\u652f\u6301\u7684\u7cfb\u7edf\uff1ainstall.ps1 \u4ec5\u652f\u6301 Windows' `
      -En 'Unsupported OS: install.ps1 supports Windows only'
  }
  $rawArch = ''
  try {
    $rawArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  } catch {
    if (-not [string]::IsNullOrWhiteSpace($env:PROCESSOR_ARCHITEW6432)) {
      $rawArch = $env:PROCESSOR_ARCHITEW6432
    } else {
      $rawArch = $env:PROCESSOR_ARCHITECTURE
    }
  }
  $normalized = "$rawArch".Trim().ToUpperInvariant()
  switch ($normalized) {
    'X64'   { return @{ Platform = 'win32'; Arch = 'x64'; Arm64Emulated = $false } }
    'AMD64' { return @{ Platform = 'win32'; Arch = 'x64'; Arm64Emulated = $false } }
    'ARM64' { return @{ Platform = 'win32'; Arch = 'x64'; Arm64Emulated = $true } }
    default {
      Die-I18n -Code 3 `
        -Zh '\u4e0d\u652f\u6301\u7684\u67b6\u6784\uff1a{0}\uff08\u4ec5\u652f\u6301 64 \u4f4d x64 / ARM64 Prism\uff09' `
        -En 'Unsupported architecture: {0} (only 64-bit x64 / ARM64 via Prism is supported)' `
        -FormatArgs @($rawArch)
    }
  }
}

function Resolve-InstallDir {
  if (-not [string]::IsNullOrWhiteSpace($Dir)) {
    return $Dir
  }
  if (-not [string]::IsNullOrWhiteSpace($env:MEMCLOUD_INSTALL_DIR)) {
    return $env:MEMCLOUD_INSTALL_DIR
  }
  $userProfile = $env:USERPROFILE
  if ([string]::IsNullOrWhiteSpace($userProfile)) {
    $userProfile = [Environment]::GetFolderPath('UserProfile')
  }
  if ([string]::IsNullOrWhiteSpace($userProfile)) {
    Die-I18n -Code 2 -Zh '\u65e0\u6cd5\u786e\u5b9a\u7528\u6237\u4e3b\u76ee\u5f55' -En 'Could not determine user profile directory'
  }
  return (Join-Path $userProfile '.memcloud')
}

function Resolve-ArtifactUrl {
  param(
    [Parameter(Mandatory = $true)][string]$ArtifactUrl,
    [Parameter(Mandatory = $true)][string]$BaseManifestUrl
  )
  if ($ArtifactUrl -match '^(https?|file)://') {
    return $ArtifactUrl
  }
  return ([Uri]::new([Uri]$BaseManifestUrl, $ArtifactUrl)).AbsoluteUri
}

function Get-PositiveIntEnv {
  param([string]$Name, [int]$Default)
  $raw = [Environment]::GetEnvironmentVariable($Name)
  if ([string]::IsNullOrWhiteSpace($raw)) { return $Default }
  $parsed = 0
  if ([int]::TryParse($raw.Trim(), [ref]$parsed) -and $parsed -gt 0) {
    return $parsed
  }
  return $Default
}

function Test-HasEnvProxy {
  foreach ($k in @('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy')) {
    if (-not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($k))) {
      return $true
    }
  }
  return $false
}

function Get-WindowsSystemProxyUrl {
  param([Parameter(Mandatory = $true)][string]$TargetUrl)
  if (Test-HasEnvProxy) { return $null }
  try {
    $uri = [Uri]$TargetUrl
    $sysProxy = [System.Net.WebRequest]::GetSystemWebProxy()
    if ($null -eq $sysProxy) { return $null }
    if ($sysProxy.IsBypassed($uri)) { return $null }
    $proxyUri = $sysProxy.GetProxy($uri)
    if ($null -eq $proxyUri -or $proxyUri.AbsoluteUri -eq $uri.AbsoluteUri) {
      return $null
    }
    if ($proxyUri.Scheme -in @('http', 'https', 'socks5', 'socks4')) {
      return $proxyUri.AbsoluteUri.TrimEnd('/')
    }
  } catch {
    return $null
  }
  return $null
}

function Get-CurlExePath {
  if ($env:MEMCLOUD_FORCE_NATIVE_DOWNLOAD -eq '1') { return $null }
  try {
    $cmd = Get-Command 'curl.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source)) {
      return $cmd.Source
    }
  } catch {
  }
  return $null
}

function Format-ByteSpeed {
  param([double]$BytesPerSec)
  if ($BytesPerSec -ge 1048576) {
    return ('{0:F1} MB/s' -f ($BytesPerSec / 1048576.0))
  }
  if ($BytesPerSec -ge 1024) {
    return ('{0:F0} KB/s' -f ($BytesPerSec / 1024.0))
  }
  return ('{0:F0} B/s' -f $BytesPerSec)
}

function Invoke-NativeStreamDownload {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [int]$TimeoutSec = 1800,
    [switch]$IsFinalSource,
    [switch]$ShowProgress,
    [switch]$ResumeAllowed
  )
  Test-AllowedTargetUrl -Url $Url
  if ($Url -match '^file://') {
    $localPath = ([Uri]$Url).LocalPath
    if (-not (Test-Path -LiteralPath $localPath -PathType Leaf)) {
      throw "File not found: $localPath"
    }
    Copy-Item -LiteralPath $localPath -Destination $OutFile -Force
    return
  }

  Enable-ModernTls
  $connectTimeoutSec = Get-PositiveIntEnv -Name 'MEMCLOUD_CONNECT_TIMEOUT' -Default 15
  $lowSpeedLimit = Get-PositiveIntEnv -Name 'MEMCLOUD_LOW_SPEED_LIMIT' -Default 65536
  $lowSpeedTimeSec = Get-PositiveIntEnv -Name 'MEMCLOUD_LOW_SPEED_TIME' -Default 20
  $finalStallSec = Get-PositiveIntEnv -Name 'MEMCLOUD_FINAL_STALL_TIME' -Default 30
  $stallLimitSec = if ($IsFinalSource) { $finalStallSec } else { $lowSpeedTimeSec }

  $currentUrl = $Url
  for ($hop = 0; $hop -le 3; $hop++) {
    Test-AllowedTargetUrl -Url $currentUrl
    $resumeFrom = [int64]0
    if ($ResumeAllowed -and (Test-Path -LiteralPath $OutFile -PathType Leaf)) {
      $resumeFrom = (Get-Item -LiteralPath $OutFile).Length
    }

    $req = [System.Net.HttpWebRequest]::Create($currentUrl)
    $req.Method = 'GET'
    $req.AllowAutoRedirect = $false
    $req.Timeout = $connectTimeoutSec * 1000
    $req.ReadWriteTimeout = $stallLimitSec * 1000
    $req.UserAgent = 'memcloud-installer/1.0'

    $envProxy = $env:HTTPS_PROXY
    if ([string]::IsNullOrWhiteSpace($envProxy)) { $envProxy = $env:https_proxy }
    if ([string]::IsNullOrWhiteSpace($envProxy)) { $envProxy = $env:HTTP_PROXY }
    if ([string]::IsNullOrWhiteSpace($envProxy)) { $envProxy = $env:http_proxy }
    if (-not [string]::IsNullOrWhiteSpace($envProxy)) {
      try { $req.Proxy = [System.Net.WebProxy]::new($envProxy) } catch { }
    }

    if ($resumeFrom -gt 0) {
      $req.AddRange($resumeFrom)
    }

    $resp = $null
    try {
      try {
        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
      } catch [System.Net.WebException] {
        $errResp = $_.Exception.Response
        if ($null -ne $errResp) {
          $httpErr = [System.Net.HttpWebResponse]$errResp
          $code = [int]$httpErr.StatusCode
          if ($code -in @(301, 302, 303, 307, 308)) {
            $loc = $httpErr.Headers['Location']
            $httpErr.Dispose()
            if ($hop -ge 3 -or [string]::IsNullOrWhiteSpace($loc)) {
              throw "HTTP $code redirect error"
            }
            $currentUrl = ([Uri]::new([Uri]$currentUrl, $loc)).AbsoluteUri
            Test-AllowedTargetUrl -Url $currentUrl
            continue
          }
          if ($code -eq 416 -and $resumeFrom -gt 0) {
            $httpErr.Dispose()
            Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
            throw [System.IO.IOException]::new('RANGE_RESET_416')
          }
          $httpErr.Dispose()
          throw "HTTP $code"
        }
        throw
      }

      $statusCode = [int]$resp.StatusCode
      if ($statusCode -in @(301, 302, 303, 307, 308)) {
        $loc = $resp.Headers['Location']
        $resp.Dispose()
        $resp = $null
        if ($hop -ge 3 -or [string]::IsNullOrWhiteSpace($loc)) {
          throw "HTTP $statusCode redirect error"
        }
        $currentUrl = ([Uri]::new([Uri]$currentUrl, $loc)).AbsoluteUri
        Test-AllowedTargetUrl -Url $currentUrl
        continue
      }

      if ($statusCode -ne 200 -and $statusCode -ne 206) {
        throw "HTTP $statusCode"
      }

      $appendMode = ($resumeFrom -gt 0 -and $statusCode -eq 206)
      if ($resumeFrom -gt 0 -and $statusCode -eq 200) {
        $resumeFrom = 0
        $appendMode = $false
      }

      $contentLen = $resp.ContentLength
      $totalBytes = if ($contentLen -ge 0) { $resumeFrom + $contentLen } else { -1 }
      $fileMode = if ($appendMode) { [System.IO.FileMode]::Append } else { [System.IO.FileMode]::Create }
      $inStream = $resp.GetResponseStream()
      $outStream = [System.IO.File]::Open($OutFile, $fileMode, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      $winStartMs = $sw.ElapsedMilliseconds
      $winBytes = [int64]0
      $lastUiMs = [int64]-1000
      $lastMilestonePct = -1
      $downloaded = $resumeFrom
      $buffer = New-Object byte[] 65536
      $interactive = $ShowProgress -and [Environment]::UserInteractive -and -not [Console]::IsOutputRedirected

      try {
        while ($true) {
          $read = $inStream.Read($buffer, 0, $buffer.Length)
          if ($read -le 0) { break }
          $outStream.Write($buffer, 0, $read)
          $downloaded += $read
          $winBytes += $read
          $elapsedMs = $sw.ElapsedMilliseconds

          if ($elapsedMs -gt ($TimeoutSec * 1000)) {
            throw (Format-I18n -Zh '\u4e0b\u8f7d\u603b\u8017\u65f6\u8d85\u65f6' -En 'Download timed out')
          }

          $winElapsedMs = $elapsedMs - $winStartMs
          if ($winElapsedMs -ge ($stallLimitSec * 1000)) {
            $winRate = ($winBytes * 1000.0) / [Math]::Max(1, $winElapsedMs)
            if ($IsFinalSource) {
              if ($winBytes -le 0) {
                throw (Format-I18n -Zh '\u515c\u5e95\u6e90\u957f\u65f6\u95f4\u65e0\u8fdb\u5c55\u5047\u6b7b' -En 'Final fallback source stalled with zero progress')
              }
            } elseif ($winRate -lt $lowSpeedLimit) {
              throw (Format-I18n `
                -Zh '\u4e0b\u8f7d\u901f\u5ea6\u6301\u7eed\u8fc7\u6162\uff08{0}\uff09' `
                -En 'Download too slow ({0})' `
                -FormatArgs @((Format-ByteSpeed $winRate)))
            }
            $winStartMs = $elapsedMs
            $winBytes = 0
          }

          if ($elapsedMs - $lastUiMs -ge 500) {
            $lastUiMs = $elapsedMs
            $avgSpeed = (($downloaded - $resumeFrom) * 1000.0) / [Math]::Max(1, $elapsedMs)
            $speedText = Format-ByteSpeed $avgSpeed
            if ($interactive) {
              if ($totalBytes -gt 0) {
                $pct = [int][Math]::Min(100, [Math]::Floor(($downloaded * 100.0) / $totalBytes))
                $mbDone = '{0:F1}' -f ($downloaded / 1048576.0)
                $mbTotal = '{0:F1}' -f ($totalBytes / 1048576.0)
                Show-StepProgress `
                  -Zh "\u6b63\u5728\u4e0b\u8f7d ${pct}% (${mbDone} / ${mbTotal} MB, ${speedText})" `
                  -En "Downloading ${pct}% (${mbDone} / ${mbTotal} MB, ${speedText})" `
                  -PercentComplete $pct
              } else {
                $mbDone = '{0:F1}' -f ($downloaded / 1048576.0)
                Show-StepProgress `
                  -Zh "\u6b63\u5728\u4e0b\u8f7d ${mbDone} MB (${speedText})" `
                  -En "Downloading ${mbDone} MB (${speedText})"
              }
            } elseif ($ShowProgress -and $totalBytes -gt 0) {
              $pct = [int][Math]::Min(100, [Math]::Floor(($downloaded * 100.0) / $totalBytes))
              $milestone = [int]([Math]::Floor($pct / 25.0) * 25)
              if ($milestone -gt $lastMilestonePct -and $milestone -gt 0) {
                $lastMilestonePct = $milestone
                Write-Info ("  ... ${milestone}% (${speedText})")
              }
            }
          }
        }
        $outStream.Flush()
      } finally {
        $outStream.Dispose()
        $inStream.Dispose()
        if ($interactive) { Complete-StepProgress }
      }
      return
    } finally {
      if ($null -ne $resp) { $resp.Dispose() }
    }
  }
}

function Invoke-CurlDownload {
  param(
    [Parameter(Mandatory = $true)][string]$CurlExe,
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [int]$TimeoutSec = 1800,
    [switch]$IsFinalSource,
    [switch]$ShowProgress,
    [switch]$ResumeAllowed,
    [string]$SystemProxyUrl = ''
  )
  $connectTimeoutSec = Get-PositiveIntEnv -Name 'MEMCLOUD_CONNECT_TIMEOUT' -Default 15
  $lowSpeedLimit = Get-PositiveIntEnv -Name 'MEMCLOUD_LOW_SPEED_LIMIT' -Default 65536
  $lowSpeedTimeSec = Get-PositiveIntEnv -Name 'MEMCLOUD_LOW_SPEED_TIME' -Default 20
  $finalStallSec = Get-PositiveIntEnv -Name 'MEMCLOUD_FINAL_STALL_TIME' -Default 30

  $currentUrl = $Url
  for ($hop = 0; $hop -le 3; $hop++) {
    Test-AllowedTargetUrl -Url $currentUrl
    $resumeFrom = [int64]0
    if ($ResumeAllowed -and (Test-Path -LiteralPath $OutFile -PathType Leaf)) {
      $resumeFrom = (Get-Item -LiteralPath $OutFile).Length
    }

    $argsList = New-Object System.Collections.Generic.List[string]
    $interactive = $ShowProgress -and [Environment]::UserInteractive -and -not [Console]::IsOutputRedirected
    if (-not $interactive) {
      $argsList.Add('-sS')
    }
    $argsList.Add('--max-redirs')
    $argsList.Add('0')
    $argsList.Add('--connect-timeout')
    $argsList.Add([string]$connectTimeoutSec)
    $argsList.Add('--max-time')
    $argsList.Add([string]$TimeoutSec)
    if (-not $ResumeAllowed) {
      # Manifests are small JSON payloads; rely on connect/max timeout rather than 64 KB/s threshold.
    } elseif ($IsFinalSource) {
      $argsList.Add('--speed-limit')
      $argsList.Add('1')
      $argsList.Add('--speed-time')
      $argsList.Add([string]$finalStallSec)
    } else {
      $argsList.Add('--speed-limit')
      $argsList.Add([string]$lowSpeedLimit)
      $argsList.Add('--speed-time')
      $argsList.Add([string]$lowSpeedTimeSec)
    }
    if ($currentUrl -match '^https://' -and -not $script:AllowInsecure) {
      $argsList.Add('--proto')
      $argsList.Add('=https')
      $argsList.Add('--tlsv1.2')
    }
    if (-not [string]::IsNullOrWhiteSpace($SystemProxyUrl)) {
      $argsList.Add('--proxy')
      $argsList.Add($SystemProxyUrl)
    }
    if ($resumeFrom -gt 0) {
      $argsList.Add('-C')
      $argsList.Add([string]$resumeFrom)
    }
    $argsList.Add('-o')
    $argsList.Add($OutFile)
    $argsList.Add('-w')
    $argsList.Add("%{http_code}`n%{redirect_url}`n")
    $argsList.Add($currentUrl)

    $errFile = "$OutFile.curl.err"
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      if ($interactive) {
        $stdoutLines = & $CurlExe @argsList
      } else {
        $stdoutLines = & $CurlExe @argsList 2> $errFile
      }
      $curlExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevPref
    }

    $errText = ''
    if (Test-Path -LiteralPath $errFile -PathType Leaf) {
      $errText = (Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue)
      Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
    }
    $lines = @($stdoutLines | ForEach-Object { "$_".Trim() } | Where-Object { $_ -ne '' })
    $httpCode = 0
    if ($lines.Count -ge 1) { [void][int]::TryParse($lines[0], [ref]$httpCode) }
    $redirectUrl = if ($lines.Count -ge 2) { $lines[1] } else { '' }

    if ($httpCode -in @(301, 302, 303, 307, 308)) {
      if ($resumeFrom -eq 0 -and (Test-Path -LiteralPath $OutFile)) {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
      }
      if ($hop -ge 3 -or [string]::IsNullOrWhiteSpace($redirectUrl)) {
        throw "HTTP $httpCode redirect error"
      }
      $currentUrl = ([Uri]::new([Uri]$currentUrl, $redirectUrl)).AbsoluteUri
      Test-AllowedTargetUrl -Url $currentUrl
      continue
    }

    if ($httpCode -eq 416 -or $curlExit -eq 33 -or $curlExit -eq 36) {
      if ($resumeFrom -gt 0) {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
        throw [System.IO.IOException]::new("RANGE_RESET_$httpCode")
      }
    }

    if ($curlExit -ne 0) {
      if ($curlExit -eq 28) {
        throw "curl timeout or slow speed (exit 28)"
      }
      $detail = if (-not [string]::IsNullOrWhiteSpace($errText)) { $errText.Trim() } else { "curl exit $curlExit" }
      throw $detail
    }

    if ($httpCode -eq 200 -and $resumeFrom -gt 0) {
      Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
      throw [System.IO.IOException]::new('RANGE_IGNORED_200')
    }
    if ($httpCode -lt 200 -or $httpCode -ge 300) {
      if ($resumeFrom -eq 0 -and (Test-Path -LiteralPath $OutFile)) {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
      }
      throw "HTTP $httpCode"
    }
    return
  }
}

function Invoke-ResilientDownload {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [int]$TimeoutSec = 1800,
    [switch]$IsFinalSource,
    [switch]$ShowProgress,
    [switch]$ResumeAllowed
  )
  try {
    Test-AllowedTargetUrl -Url $Url
  } catch {
    return @{ Ok = $false; Error = $_.Exception.Message }
  }
  $curlExe = Get-CurlExePath
  $sysProxy = if ($null -ne $curlExe -and -not ($Url -match '^file://')) {
    Get-WindowsSystemProxyUrl -TargetUrl $Url
  } else {
    $null
  }
  $useCurl = ($null -ne $curlExe) -and -not ($Url -match '^file://')
  $maxAttempts = if ($ResumeAllowed) { 3 } else { 2 }
  $lastError = ''

  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    if ($attempt -gt 1) {
      if ($ResumeAllowed -and (Test-Path -LiteralPath $OutFile -PathType Leaf) -and ((Get-Item -LiteralPath $OutFile).Length -gt 0)) {
        Write-I18n `
          -Zh '  \u8fde\u63a5\u4e2d\u65ad\uff0c\u6b63\u5728\u65ad\u70b9\u7eed\u4f20\u91cd\u8bd5\uff08\u7b2c {0}/{1} \u6b21\uff09...' `
          -En '  Connection interrupted; resuming download (attempt {0}/{1})...' `
          -FormatArgs @($attempt, $maxAttempts)
      } else {
        Write-I18n `
          -Zh '  \u6b63\u5728\u91cd\u8bd5\u4e0b\u8f7d\uff08\u7b2c {0}/{1} \u6b21\uff09...' `
          -En '  Retrying download (attempt {0}/{1})...' `
          -FormatArgs @($attempt, $maxAttempts)
      }
    }
    try {
      if ($useCurl) {
        Invoke-CurlDownload -CurlExe $curlExe -Url $Url -OutFile $OutFile -TimeoutSec $TimeoutSec -IsFinalSource:$IsFinalSource -ShowProgress:$ShowProgress -ResumeAllowed:$ResumeAllowed -SystemProxyUrl ($sysProxy + '')
      } else {
        Invoke-NativeStreamDownload -Url $Url -OutFile $OutFile -TimeoutSec $TimeoutSec -IsFinalSource:$IsFinalSource -ShowProgress:$ShowProgress -ResumeAllowed:$ResumeAllowed
      }
      return @{ Ok = $true; Error = '' }
    } catch {
      $lastError = $_.Exception.Message
      if ($lastError -like 'RANGE_*') {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
        Write-I18n `
          -Zh '  \u670d\u52a1\u7aef\u4e0d\u652f\u6301\u5206\u6bb5\u7eed\u4f20\uff0c\u5df2\u6e05\u7a7a\u4e34\u65f6\u6587\u4ef6\u4ece\u5934\u91cd\u62c9...' `
          -En '  Server ignored range request; restarting clean download from byte 0...'
        continue
      }
      if ($lastError -match 'Untrusted|cross-origin|cloud storage|Only https|HTTP 404|HTTP 403|HTTP 401') {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
        break
      }
      if (-not $IsFinalSource -and ($lastError -match 'slow speed|too slow|exit 28')) {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
        break
      }
      if ($useCurl -and $sysProxy -and $attempt -eq 1) {
        $useCurl = $false
        $sysProxy = ''
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
        continue
      }
      if (-not $ResumeAllowed) {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
      }
    }
  }
  return @{ Ok = $false; Error = $lastError }
}

function Invoke-SafeFetch {
  param(
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [int]$TimeoutSec = 60
  )
  Test-TrustedUrl -Url $Url -AllowFileWhenInsecure
  if ($Url -match '^file://') {
    $localPath = ([Uri]$Url).LocalPath
    if (-not (Test-Path -LiteralPath $localPath -PathType Leaf)) {
      throw "File not found: $localPath"
    }
    Copy-Item -LiteralPath $localPath -Destination $OutFile -Force
    return
  }
  Enable-ModernTls
  $previousProgress = $ProgressPreference
  $ProgressPreference = 'SilentlyContinue'
  try {
    Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec -OutFile $OutFile | Out-Null
  } finally {
    $ProgressPreference = $previousProgress
  }
}

function Test-ArtifactFile {
  param(
    [Parameter(Mandatory = $true)][string]$ArtifactPath,
    [Parameter(Mandatory = $true)][string]$ExpectedSha,
    [AllowNull()][object]$ExpectedBytes
  )
  if ($null -ne $ExpectedBytes -and "$ExpectedBytes" -ne '') {
    $expectedLen = [int64]$ExpectedBytes
    $actualLen = (Get-Item -LiteralPath $ArtifactPath).Length
    if ($actualLen -ne $expectedLen) {
      Write-I18n `
        -Zh '\u5236\u54c1\u5927\u5c0f\u4e0d\u7b26\uff08\u671f\u671b {0}\uff0c\u5b9e\u9645 {1}\uff09' `
        -En 'Artifact size mismatch (expected {0}, got {1})' `
        -FormatArgs @($expectedLen, $actualLen)
      return $false
    }
  }
  $actualSha = (Get-FileHash -LiteralPath $ArtifactPath -Algorithm SHA256).Hash.ToLowerInvariant()
  $normalizedExpected = $ExpectedSha.Trim().ToLowerInvariant()
  if ($actualSha -ne $normalizedExpected) {
    Write-I18n `
      -Zh 'SHA-256 \u4e0d\u7b26\uff08\u671f\u671b {0}\uff0c\u5b9e\u9645 {1}\uff09' `
      -En 'SHA-256 mismatch (expected {0}, got {1})' `
      -FormatArgs @($normalizedExpected, $actualSha)
    return $false
  }
  return $true
}

function Test-SafeZipEntryName {
  param([Parameter(Mandatory = $true)][string]$EntryName)
  if ([string]::IsNullOrEmpty($EntryName)) { return $false }
  if ($EntryName.IndexOf([char]0) -ge 0) { return $false }
  if ($EntryName.IndexOf(':') -ge 0) { return $false }
  if ($EntryName.StartsWith('/') -or $EntryName.StartsWith('\')) { return $false }
  if ($EntryName -match '^[A-Za-z]:') { return $false }
  if ($EntryName -match '^(\\\\|//)') { return $false }
  $trimmed = $EntryName.TrimEnd('/', '\')
  if ([string]::IsNullOrEmpty($trimmed)) { return $false }
  $segments = $trimmed -split '[/\\]'
  foreach ($seg in $segments) {
    if ($seg -eq '' -or $seg -eq '.' -or $seg -eq '..') {
      return $false
    }
    if ($seg.EndsWith('.') -or $seg.EndsWith(' ')) {
      return $false
    }
    if ($seg -match '^(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$') {
      return $false
    }
  }
  return $true
}

function Expand-ZipSafely {
  param(
    [Parameter(Mandatory = $true)][string]$ZipPath,
    [Parameter(Mandatory = $true)][string]$DestinationDir
  )
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Directory]::CreateDirectory($DestinationDir) | Out-Null
  $resolvedDest = [System.IO.Path]::GetFullPath($DestinationDir)
  if (-not $resolvedDest.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
    $resolvedDestWithSep = $resolvedDest + [System.IO.Path]::DirectorySeparatorChar
  } else {
    $resolvedDestWithSep = $resolvedDest
  }

  $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    foreach ($entry in $zip.Entries) {
      $fullName = $entry.FullName
      if ($fullName.EndsWith('/') -or $fullName.EndsWith('\')) {
        if (-not (Test-SafeZipEntryName -EntryName $fullName)) {
          Die-I18n -Code 10 -Zh '\u538b\u7f29\u5305\u5305\u542b\u4e0d\u5b89\u5168\u8def\u5f84\uff1a{0}' -En 'Archive contains unsafe path: {0}' -FormatArgs @($fullName)
        }
        $dirRel = $fullName.TrimEnd('/', '\') -replace '/', [System.IO.Path]::DirectorySeparatorChar
        $targetDir = [System.IO.Path]::GetFullPath((Join-Path $resolvedDest $dirRel))
        if (-not $targetDir.StartsWith($resolvedDestWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {
          Die-I18n -Code 10 -Zh '\u538b\u7f29\u5305\u8def\u5f84\u8d8a\u754c\uff1a{0}' -En 'Archive path escapes target directory: {0}' -FormatArgs @($fullName)
        }
        [System.IO.Directory]::CreateDirectory($targetDir) | Out-Null
        continue
      }
      if (-not (Test-SafeZipEntryName -EntryName $fullName)) {
        Die-I18n -Code 10 -Zh '\u538b\u7f29\u5305\u5305\u542b\u4e0d\u5b89\u5168\u8def\u5f84\uff1a{0}' -En 'Archive contains unsafe path: {0}' -FormatArgs @($fullName)
      }
      $relPath = $fullName -replace '/', [System.IO.Path]::DirectorySeparatorChar
      $targetPath = [System.IO.Path]::GetFullPath((Join-Path $resolvedDest $relPath))
      if (-not $targetPath.StartsWith($resolvedDestWithSep, [System.StringComparison]::OrdinalIgnoreCase)) {
        Die-I18n -Code 10 -Zh '\u538b\u7f29\u5305\u8def\u5f84\u8d8a\u754c\uff1a{0}' -En 'Archive path escapes target directory: {0}' -FormatArgs @($fullName)
      }
      $parentDir = [System.IO.Path]::GetDirectoryName($targetPath)
      if (-not [string]::IsNullOrEmpty($parentDir)) {
        [System.IO.Directory]::CreateDirectory($parentDir) | Out-Null
      }
      $inStream = $entry.Open()
      try {
        $outStream = [System.IO.File]::Create($targetPath)
        try {
          $inStream.CopyTo($outStream)
        } finally {
          $outStream.Dispose()
        }
      } finally {
        $inStream.Dispose()
      }
    }
  } finally {
    $zip.Dispose()
  }
}

function Set-WindowsPrivateAcl {
  param(
    [Parameter(Mandatory = $true)][string]$TargetPath,
    [switch]$IsDirectory
  )
  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    return
  }
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $userSid = $identity.User
  $systemSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
  if ($IsDirectory) {
    $info = [System.IO.DirectoryInfo]::new($TargetPath)
    $acl = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
    $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    $prop = [System.Security.AccessControl.PropagationFlags]::None
    $userRule = [System.Security.AccessControl.FileSystemAccessRule]::new($userSid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, [System.Security.AccessControl.AccessControlType]::Allow)
    $systemRule = [System.Security.AccessControl.FileSystemAccessRule]::new($systemSid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, [System.Security.AccessControl.AccessControlType]::Allow)
  } else {
    $info = [System.IO.FileInfo]::new($TargetPath)
    $acl = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
    $userRule = [System.Security.AccessControl.FileSystemAccessRule]::new($userSid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)
    $systemRule = [System.Security.AccessControl.FileSystemAccessRule]::new($systemSid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)
  }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
  }
  $acl.AddAccessRule($userRule)
  $acl.AddAccessRule($systemRule)
  $info.SetAccessControl($acl)
  try {
    $ownerAcl = $info.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)
    if ($ownerAcl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $userSid) {
      $ownerAcl.SetOwner($userSid)
      $info.SetAccessControl($ownerAcl)
    }
  } catch {
    # Best-effort owner alignment
  }
}

function Format-BatchEscaped {
  param([Parameter(Mandatory = $true)][string]$Value)
  if ($Value.IndexOfAny([char[]]@('"', "`0", "`r", "`n")) -ge 0) {
    throw "Unsafe character in Windows batch path: $Value"
  }
  return $Value.Replace('%', '%%')
}

function Write-WindowsCliShims {
  param([Parameter(Mandatory = $true)][string]$TargetRoot)
  $resolvedRoot = [System.IO.Path]::GetFullPath($TargetRoot)
  $null = Format-BatchEscaped -Value $resolvedRoot
  $binDir = Join-Path $resolvedRoot 'bin'
  [System.IO.Directory]::CreateDirectory($binDir) | Out-Null
  Set-WindowsPrivateAcl -TargetPath $binDir -IsDirectory

  $currentNode = Join-Path $resolvedRoot 'current\bin\node.exe'
  $currentEntry = Join-Path $resolvedRoot 'current\bin\memcloud.cjs'
  $hasDirectNode = (Test-Path -LiteralPath $currentNode -PathType Leaf) -and (Test-Path -LiteralPath $currentEntry -PathType Leaf)
  $invokeLine = if ($hasDirectNode) {
    '"%~dp0..\current\bin\node.exe" "%~dp0..\current\bin\memcloud.cjs" %*'
  } else {
    'call "%~dp0..\current\bin\memcloud.cmd" %*'
  }

  $shimLines = New-Object System.Collections.Generic.List[string]
  $shimLines.Add('@echo off')
  $shimLines.Add('setlocal')
  if ($resolvedRoot -match '[^\x00-\x7F]') {
    $shimLines.Add('chcp 65001 >nul')
  }
  $shimLines.Add('for %%I in ("%~dp0..") do set "ONE_MEMORY_INSTALL_ROOT=%%~fI"')
  $shimLines.Add($invokeLine)
  $shimLines.Add('exit /b %ERRORLEVEL%')
  $shimLines.Add('')
  $shimContent = [string]::Join("`r`n", $shimLines.ToArray())
  $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
  $shimPath = Join-Path $binDir "$($script:Product).cmd"
  [System.IO.File]::WriteAllText($shimPath, $shimContent, $utf8NoBom)
  Set-WindowsPrivateAcl -TargetPath $shimPath
  $legacyShimPath = Join-Path $binDir 'one-memory.cmd'
  if (Test-Path -LiteralPath $legacyShimPath -PathType Leaf) {
    Remove-Item -LiteralPath $legacyShimPath -Force -ErrorAction SilentlyContinue
  }

  $receiptPath = Join-Path $resolvedRoot 'path-links.json'
  $memcloudCmdPath = [System.IO.Path]::GetFullPath((Join-Path $binDir "$($script:Product).cmd"))
  $targetCmdPath = [System.IO.Path]::GetFullPath((Join-Path $resolvedRoot 'current\bin\memcloud.cmd'))
  $receiptObj = [ordered]@{
    schema_version = 1
    install_root = $resolvedRoot
    links = @(
      [ordered]@{
        path = $memcloudCmdPath
        target = $targetCmdPath
      }
    )
  }
  $receiptJson = ($receiptObj | ConvertTo-Json -Depth 4 -Compress) + "`n"
  [System.IO.File]::WriteAllText($receiptPath, $receiptJson, $utf8NoBom)
  Set-WindowsPrivateAcl -TargetPath $receiptPath

  return $binDir
}

function Resolve-DataDir {
  if (-not [string]::IsNullOrWhiteSpace($env:ONE_MEMORY_DATA_DIR)) {
    return [System.IO.Path]::GetFullPath($env:ONE_MEMORY_DATA_DIR.Trim())
  }
  if (-not [string]::IsNullOrWhiteSpace($env:MEMCLOUD_DATA_DIR)) {
    return [System.IO.Path]::GetFullPath($env:MEMCLOUD_DATA_DIR.Trim())
  }
  $homeDir = $env:USERPROFILE
  if ([string]::IsNullOrWhiteSpace($homeDir)) {
    $homeDir = [Environment]::GetFolderPath('UserProfile')
  }
  $preferred = Join-Path $homeDir '.memcloud-data'
  $legacy = Join-Path $homeDir '.one-memory'
  if (Test-Path -LiteralPath $preferred) { return $preferred }
  if (Test-Path -LiteralPath $legacy) { return $legacy }
  return $preferred
}

function Acquire-InstallLock {
  $dataDir = Resolve-DataDir
  if ([string]::IsNullOrWhiteSpace($dataDir)) { return }
  [System.IO.Directory]::CreateDirectory($dataDir) | Out-Null
  Set-WindowsPrivateAcl -TargetPath $dataDir -IsDirectory
  $lockDir = Join-Path $dataDir 'auto-update.lock'
  $reclaimLock = "$lockDir.reclaim.lock"
  $maxWait = Get-PositiveIntEnv -Name 'MEMCLOUD_INSTALL_LOCK_TIMEOUT' -Default 15
  $waited = 0
  $utf8NoBom = [System.Text.UTF8Encoding]::new($false)

  while ($true) {
    $created = $false
    try {
      New-Item -ItemType Directory -Path $lockDir -ErrorAction Stop | Out-Null
      $created = $true
    } catch {
      $created = $false
    }
    if ($created) {
      # Record ownership immediately so finally block releases even if interrupted.
      $script:InstallLockHeld = $lockDir
      try {
        Set-WindowsPrivateAcl -TargetPath $lockDir -IsDirectory
      } catch {
        # Best-effort ACL tightening on lock dir
      }
      $ownerTmp = Join-Path $lockDir ".owner.$PID.tmp"
      $ownerPath = Join-Path $lockDir 'owner.json'
      $ownerPayload = (@{
        pid = $PID
        created_at = [DateTime]::UtcNow.ToString('o')
      } | ConvertTo-Json -Compress) + "`n"
      try {
        [System.IO.File]::WriteAllText($ownerTmp, $ownerPayload, $utf8NoBom)
        Set-WindowsPrivateAcl -TargetPath $ownerTmp
        Move-Item -LiteralPath $ownerTmp -Destination $ownerPath -Force
      } catch {
        Remove-Item -LiteralPath $ownerTmp -Force -ErrorAction SilentlyContinue
      }
      return
    }

    # Serialize stale-PID lock reclamation behind $lockDir.reclaim.lock (matching upgrade-lock.ts).
    $lockItem = Get-Item -LiteralPath $lockDir -Force -ErrorAction SilentlyContinue
    if ($null -ne $lockItem -and $lockItem.PSIsContainer -and (($lockItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)) {
      $reclaimAcquired = $false
      try {
        New-Item -ItemType Directory -Path $reclaimLock -ErrorAction Stop | Out-Null
        $reclaimAcquired = $true
      } catch {
        $reclaimAcquired = $false
      }
      if ($reclaimAcquired) {
        $reclaimed = $false
        try {
          $ownerPath = Join-Path $lockDir 'owner.json'
          $ownerItem = Get-Item -LiteralPath $ownerPath -Force -ErrorAction SilentlyContinue
          if ($null -ne $ownerItem -and -not $ownerItem.PSIsContainer -and (($ownerItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)) {
            $ownerDoc = (Get-Content -LiteralPath $ownerPath -Raw -Encoding UTF8) | ConvertFrom-Json
            $ownerPidVal = Get-ObjProp -Obj $ownerDoc -Name 'pid'
            if ($null -ne $ownerPidVal -and "$ownerPidVal" -match '^\d+$') {
              $ownerPid = [int]$ownerPidVal
              if ($ownerPid -gt 1) {
                $alive = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
                if ($null -eq $alive) {
                  $staleDir = "$lockDir.stale.$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
                  [System.IO.Directory]::Move($lockDir, $staleDir)
                  Remove-Item -LiteralPath $staleDir -Recurse -Force -ErrorAction SilentlyContinue
                  $reclaimed = $true
                }
              }
            }
          }
        } catch {
          # Ignore parse/race errors and retry normally
        } finally {
          try {
            [System.IO.Directory]::Delete($reclaimLock, $false)
          } catch {
            # Ignore reclaim guard cleanup errors
          }
        }
        if ($reclaimed) { continue }
      }
    }

    if ($waited -ge $maxWait) {
      Die-I18n -Code 12 `
        -Zh '\u53e6\u4e00\u9879\u8fde\u63a5\u5668\u66f4\u65b0\u6216\u5b89\u88c5\u4efb\u52a1\u6b63\u5728\u8fdb\u884c\u4e2d\uff08\u9501\u76ee\u5f55\uff1a{0}\uff09\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5' `
        -En 'Another connector update or install is already in progress (lock: {0}); please retry later' `
        -FormatArgs @($lockDir)
    }
    Start-Sleep -Seconds 1
    $waited += 1
  }
}

function Release-InstallLock {
  if ([string]::IsNullOrWhiteSpace($script:InstallLockHeld)) { return }
  $lockDir = $script:InstallLockHeld
  $script:InstallLockHeld = ''
  try {
    $lockItem = Get-Item -LiteralPath $lockDir -Force -ErrorAction SilentlyContinue
    if ($null -eq $lockItem -or -not $lockItem.PSIsContainer -or (($lockItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
      return
    }
    $ownerPath = Join-Path $lockDir 'owner.json'
    $ownerItem = Get-Item -LiteralPath $ownerPath -Force -ErrorAction SilentlyContinue
    if ($null -ne $ownerItem -and -not $ownerItem.PSIsContainer -and (($ownerItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)) {
      $ownerDoc = (Get-Content -LiteralPath $ownerPath -Raw -Encoding UTF8) | ConvertFrom-Json
      $ownerPidVal = Get-ObjProp -Obj $ownerDoc -Name 'pid'
      if ("$ownerPidVal" -eq "$PID") {
        Remove-Item -LiteralPath $ownerPath -Force -ErrorAction SilentlyContinue
        [System.IO.Directory]::Delete($lockDir, $false)
      }
    } elseif ($null -eq $ownerItem) {
      # Only deletes when empty (e.g. interrupted before writing owner.json).
      [System.IO.Directory]::Delete($lockDir, $false)
    }
  } catch {
    # Best-effort lock release
  }
}

function Remove-JunctionOrDirectory {
  param([Parameter(Mandatory = $true)][string]$PathToRemove)
  # Use Get-Item -Force instead of Test-Path so dangling NTFS junctions in PS 5.1 are detected.
  $item = Get-Item -LiteralPath $PathToRemove -Force -ErrorAction SilentlyContinue
  if ($null -eq $item) { return }
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    [System.IO.Directory]::Delete($PathToRemove, $false)
  } else {
    Remove-Item -LiteralPath $PathToRemove -Recurse -Force
  }
}

function Stop-ExistingInstalledService {
  param([Parameter(Mandatory = $true)][string]$ResolvedRoot)
  foreach ($existingName in @("$($script:Product).cmd", 'one-memory.cmd')) {
    $existingCmd = Join-Path (Join-Path $ResolvedRoot 'bin') $existingName
    if (Test-Path -LiteralPath $existingCmd -PathType Leaf) {
      $prevPref = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        $global:LASTEXITCODE = 0
        & $existingCmd stop *> $null
      } catch {
        # Best-effort stop before switching current junction
      } finally {
        $ErrorActionPreference = $prevPref
      }
      break
    }
  }
}

function Get-CurrentVersionDirName {
  param(
    [Parameter(Mandatory = $true)][string]$ResolvedRoot,
    [Parameter(Mandatory = $true)][string]$VersionsDir
  )
  $currentDir = Join-Path $ResolvedRoot 'current'
  $curItem = Get-Item -LiteralPath $currentDir -Force -ErrorAction SilentlyContinue
  if ($null -eq $curItem) { return '' }
  try {
    if (($curItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) {
      return ''
    }
    $rawTarget = $null
    if ($curItem.PSObject.Properties['Target'] -and $curItem.Target) {
      $rawTarget = @($curItem.Target)[0]
    }
    if ([string]::IsNullOrWhiteSpace([string]$rawTarget)) { return '' }
    # Strip both NT (\??\) and Win32 extended-length (\\?\) prefixes produced by Node/libuv junctions.
    $cleanTarget = ([string]$rawTarget).Trim() -replace '^(\\\?\?\\|\\\\\?\\)', ''
    if ([string]::IsNullOrWhiteSpace($cleanTarget)) { return '' }
    if (-not [System.IO.Path]::IsPathRooted($cleanTarget)) {
      $cleanTarget = Join-Path $ResolvedRoot $cleanTarget
    }
    $resolvedPrev = [System.IO.Path]::GetFullPath($cleanTarget).TrimEnd('\', '/')
    $resolvedVersions = [System.IO.Path]::GetFullPath($VersionsDir).TrimEnd('\', '/')
    $prevParent = [System.IO.Path]::GetDirectoryName($resolvedPrev)
    if ($prevParent -and $prevParent.TrimEnd('\', '/').Equals($resolvedVersions, [System.StringComparison]::OrdinalIgnoreCase)) {
      $candName = [System.IO.Path]::GetFileName($resolvedPrev)
      if ($candName -match '^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$') {
        return $candName
      }
    }
  } catch {
    # Ignore unresolvable junction target
  }
  return ''
}

function Install-RuntimeZip {
  param(
    [Parameter(Mandatory = $true)][string]$ArtifactPath,
    [Parameter(Mandatory = $true)][string]$TargetRoot,
    [string]$ManifestVersion = '',
    [AllowNull()][object]$ManifestBuildNumber = $null,
    [string]$Platform = 'win32',
    [string]$Arch = 'x64'
  )
  $script:LastPreviousVersionDir = ''
  $resolvedRoot = [System.IO.Path]::GetFullPath($TargetRoot)
  [System.IO.Directory]::CreateDirectory($resolvedRoot) | Out-Null
  Set-WindowsPrivateAcl -TargetPath $resolvedRoot -IsDirectory

  $versionsDir = Join-Path $resolvedRoot 'versions'
  [System.IO.Directory]::CreateDirectory($versionsDir) | Out-Null
  Set-WindowsPrivateAcl -TargetPath $versionsDir -IsDirectory

  $staging = Join-Path $resolvedRoot (".staging.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8))")
  if (Test-Path -LiteralPath $staging) {
    Remove-Item -LiteralPath $staging -Recurse -Force
  }
  try {
    # Extract and verify the new artifact BEFORE stopping any existing service,
    # so a corrupt archive or extraction failure never leaves the service dead.
    Expand-ZipSafely -ZipPath $ArtifactPath -DestinationDir $staging
    $payloadSource = $staging
    $directCmd = Join-Path $staging 'bin\memcloud.cmd'
    if (-not (Test-Path -LiteralPath $directCmd -PathType Leaf)) {
      $topEntries = @(Get-ChildItem -LiteralPath $staging -Force)
      if ($topEntries.Count -eq 1 -and $topEntries[0].PSIsContainer) {
        $nested = $topEntries[0].FullName
        if (Test-Path -LiteralPath (Join-Path $nested 'bin\memcloud.cmd') -PathType Leaf) {
          $payloadSource = $nested
        }
      }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $payloadSource 'bin\memcloud.cmd') -PathType Leaf)) {
      Die-I18n -Code 10 `
        -Zh '\u5236\u54c1\u91cc\u6ca1\u6709 bin\memcloud.cmd\uff0c\u4e0d\u662f\u6709\u6548\u7684 Windows runtime' `
        -En 'Archive does not contain bin\memcloud.cmd; not a valid Windows runtime'
    }

    $distVer = $ManifestVersion
    $distBuild = $ManifestBuildNumber
    $distManifestPath = Join-Path $payloadSource 'manifest.json'
    if (Test-Path -LiteralPath $distManifestPath -PathType Leaf) {
      try {
        $distManifest = (Get-Content -LiteralPath $distManifestPath -Raw -Encoding UTF8) | ConvertFrom-Json
        $v = Get-ObjProp -Obj $distManifest -Name 'version'
        $b = Get-ObjProp -Obj $distManifest -Name 'build_number'
        if (-not [string]::IsNullOrWhiteSpace([string]$v)) { $distVer = [string]$v }
        if ($null -ne $b) { $distBuild = $b }
      } catch {
        # Fallback to release-manifest identity
      }
    }
    $safeVer = if (-not [string]::IsNullOrWhiteSpace($distVer)) { ($distVer.Trim() -replace '[^0-9A-Za-z._-]', '_') } else { '0.0.0' }
    if ($safeVer -eq '' -or $safeVer -eq '.' -or $safeVer -eq '..' -or -not ($safeVer -match '^[0-9A-Za-z]')) { $safeVer = '0.0.0' }
    if ($safeVer.Length -gt 64) { $safeVer = $safeVer.Substring(0, 64) }
    $versionId = if ($null -ne $distBuild -and "$distBuild" -match '^\d{1,10}$') {
      "$safeVer-b$distBuild-$Platform-$Arch"
    } else {
      "$safeVer-$Platform-$Arch"
    }
    $versionDir = Join-Path $versionsDir $versionId

    # Record previous healthy version directory before touching `current`.
    $previousDirName = Get-CurrentVersionDirName -ResolvedRoot $resolvedRoot -VersionsDir $versionsDir
    $sameVersionOverwrite = $null -ne (Get-Item -LiteralPath $versionDir -Force -ErrorAction SilentlyContinue)
    $oldVersionDir = Join-Path $versionsDir (".old.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8))")
    $movedOldVersion = $false

    if (-not $sameVersionOverwrite) {
      # Stage the verified new version directory while the existing service is still running.
      Move-Item -LiteralPath $payloadSource -Destination $versionDir -Force
      Set-WindowsPrivateAcl -TargetPath $versionDir -IsDirectory
      Stop-ExistingInstalledService -ResolvedRoot $resolvedRoot
    } else {
      # Same-version reinstall: stop the running service only after extraction & verification succeeded.
      Stop-ExistingInstalledService -ResolvedRoot $resolvedRoot
      $moveLocked = $false
      try {
        Move-Item -LiteralPath $versionDir -Destination $oldVersionDir -Force
        $movedOldVersion = $true
      } catch {
        # An IDE or helper process holds an open handle inside $versionDir.
        # Install into a fresh sibling directory under versions\ and leave the locked dir for deferred GC.
        $moveLocked = $true
      }
      if ($moveLocked) {
        $basePrefix = if ($versionId.Length -gt 110) { $versionId.Substring(0, 110) } else { $versionId }
        $siblingSuffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
        $versionId = "$basePrefix-r$siblingSuffix"
        $versionDir = Join-Path $versionsDir $versionId
        Move-Item -LiteralPath $payloadSource -Destination $versionDir -Force
        Set-WindowsPrivateAcl -TargetPath $versionDir -IsDirectory
      } else {
        try {
          Move-Item -LiteralPath $payloadSource -Destination $versionDir -Force
        } catch {
          if ($movedOldVersion -and (Test-Path -LiteralPath $oldVersionDir) -and -not (Test-Path -LiteralPath $versionDir)) {
            Move-Item -LiteralPath $oldVersionDir -Destination $versionDir -Force
          }
          throw
        }
        Set-WindowsPrivateAcl -TargetPath $versionDir -IsDirectory
        if ($previousDirName.Equals($versionId, [System.StringComparison]::OrdinalIgnoreCase)) {
          $previousDirName = ''
        }
      }
    }

    $currentDir = Join-Path $resolvedRoot 'current'
    $tempJunction = Join-Path $resolvedRoot (".current.tmp.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8))")
    $backupCurrent = Join-Path $resolvedRoot (".current.old.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8))")
    Remove-JunctionOrDirectory -PathToRemove $tempJunction
    Remove-JunctionOrDirectory -PathToRemove $backupCurrent
    New-Item -ItemType Junction -Path $tempJunction -Target $versionDir | Out-Null

    $movedCurrent = $false
    $migratedLegacyDir = ''
    $existingCurItem = Get-Item -LiteralPath $currentDir -Force -ErrorAction SilentlyContinue
    if ($null -ne $existingCurItem) {
      if (($existingCurItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        [System.IO.Directory]::Move($currentDir, $backupCurrent)
        $movedCurrent = $true
      } else {
        # Legacy flat `current` directory: preserve inside `versions/` rather than deleting.
        $legacyId = "legacy-$Platform-$Arch-$PID"
        $legacyDest = Join-Path $versionsDir $legacyId
        if ($null -ne (Get-Item -LiteralPath $legacyDest -Force -ErrorAction SilentlyContinue)) {
          $legacyId = "legacy-$Platform-$Arch-$PID-$([Guid]::NewGuid().ToString('N').Substring(0, 6))"
          $legacyDest = Join-Path $versionsDir $legacyId
        }
        [System.IO.Directory]::Move($currentDir, $legacyDest)
        $migratedLegacyDir = $legacyDest
        $previousDirName = $legacyId
      }
    }
    try {
      [System.IO.Directory]::Move($tempJunction, $currentDir)
    } catch {
      $curAfterErr = Get-Item -LiteralPath $currentDir -Force -ErrorAction SilentlyContinue
      if ($movedCurrent -and ($null -ne (Get-Item -LiteralPath $backupCurrent -Force -ErrorAction SilentlyContinue)) -and ($null -eq $curAfterErr)) {
        [System.IO.Directory]::Move($backupCurrent, $currentDir)
      } elseif (-not [string]::IsNullOrEmpty($migratedLegacyDir) -and (Test-Path -LiteralPath $migratedLegacyDir) -and ($null -eq $curAfterErr)) {
        [System.IO.Directory]::Move($migratedLegacyDir, $currentDir)
      }
      Remove-JunctionOrDirectory -PathToRemove $tempJunction
      throw
    }
    if ($movedCurrent) {
      try {
        # Remove only the old junction reparse point; preserve the previous version directory in `versions/`.
        Remove-JunctionOrDirectory -PathToRemove $backupCurrent
      } catch {
        # Best-effort junction cleanup
      }
    }
    if ($movedOldVersion -and (Test-Path -LiteralPath $oldVersionDir)) {
      # Best-effort cleanup only for same-version overwrite; locked dirs are left for deferred GC.
      Remove-Item -LiteralPath $oldVersionDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (-not [string]::IsNullOrWhiteSpace($previousDirName) -and -not $previousDirName.Equals($versionId, [System.StringComparison]::OrdinalIgnoreCase)) {
      $script:LastPreviousVersionDir = $previousDirName
    }
  } finally {
    if (Test-Path -LiteralPath $staging) {
      Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  $binDir = Write-WindowsCliShims -TargetRoot $resolvedRoot
  return $binDir
}

function Broadcast-EnvironmentChange {
  try {
    if (-not ('Win32.MemcloudEnvNotify' -as [type])) {
      $signature = @'
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(
    IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
    uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@
      Add-Type -MemberDefinition $signature -Name 'MemcloudEnvNotify' -Namespace 'Win32' -ErrorAction Stop | Out-Null
    }
    $result = [UIntPtr]::Zero
    [void][Win32.MemcloudEnvNotify]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
  } catch {
    # Non-fatal if user32 broadcast is unavailable
  }
}

function Add-ToUserPath {
  param([Parameter(Mandatory = $true)][string]$BinDir)
  $normalizedBin = $BinDir.TrimEnd('\', '/')
  if (-not [string]::IsNullOrEmpty($env:Path)) {
    $sessionEntries = @($env:Path -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $inSession = $false
    foreach ($entry in $sessionEntries) {
      if ($entry.Trim().TrimEnd('\', '/').Equals($normalizedBin, [System.StringComparison]::OrdinalIgnoreCase)) {
        $inSession = $true
        break
      }
    }
    if (-not $inSession) {
      $env:Path = "$BinDir;$($env:Path)"
    }
  } else {
    $env:Path = $BinDir
  }

  $regKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  try {
    $rawPath = $regKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $existing = if ($null -eq $rawPath) { '' } else { [string]$rawPath }
    $entries = @($existing -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $alreadyPresent = $false
    foreach ($entry in $entries) {
      if ($entry.Trim().TrimEnd('\', '/').Equals($normalizedBin, [System.StringComparison]::OrdinalIgnoreCase)) {
        $alreadyPresent = $true
        break
      }
    }
    if ($alreadyPresent) {
      Write-I18n -Zh '  PATH \u5df2\u914d\u7f6e\u4e8e HKCU\Environment\Path' -En '  PATH already configured in HKCU\Environment\Path'
      return
    }
    $updated = if ($entries.Count -gt 0) { ($entries + $BinDir) -join ';' } else { $BinDir }
    $regKey.SetValue('Path', $updated, [Microsoft.Win32.RegistryValueKind]::ExpandString)
    Broadcast-EnvironmentChange
    Write-I18n -Zh '  \u5df2\u66f4\u65b0 HKCU\Environment\Path\u5e76\u5e7f\u64ad\u73af\u5883\u53d8\u66f4' -En '  Updated HKCU\Environment\Path and broadcast WM_SETTINGCHANGE'
  } finally {
    $regKey.Dispose()
  }
}

function Get-ObjProp {
  param(
    [AllowNull()][object]$Obj,
    [Parameter(Mandatory = $true)][string]$Name
  )
  if ($null -eq $Obj) { return $null }
  $prop = $Obj.PSObject.Properties[$Name]
  if ($null -eq $prop) { return $null }
  return $prop.Value
}

function Read-ParsedManifest {
  param(
    [Parameter(Mandatory = $true)][string]$ManifestPath,
    [Parameter(Mandatory = $true)][string]$Platform,
    [Parameter(Mandatory = $true)][string]$Arch
  )
  $manifest = (Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8) | ConvertFrom-Json
  $schemaVersion = Get-ObjProp -Obj $manifest -Name 'schema_version'
  if ($schemaVersion -ne 1) {
    $actualSchema = if ($null -ne $schemaVersion -and "$schemaVersion" -ne '') { "$schemaVersion" } else { 'empty' }
    throw (Format-I18n `
      -Zh 'manifest schema_version \u4e0d\u662f 1\uff08\u5b9e\u9645\uff1a{0}\uff09' `
      -En 'manifest schema_version is not 1 (got: {0})' `
      -FormatArgs @($actualSchema))
  }
  $artifact = $null
  $artifactsList = Get-ObjProp -Obj $manifest -Name 'artifacts'
  foreach ($candidate in @($artifactsList)) {
    if (
      (Get-ObjProp -Obj $candidate -Name 'kind') -eq 'runtime' -and
      (Get-ObjProp -Obj $candidate -Name 'platform') -eq $Platform -and
      (Get-ObjProp -Obj $candidate -Name 'arch') -eq $Arch -and
      (Get-ObjProp -Obj $candidate -Name 'format') -eq 'zip'
    ) {
      $artifact = $candidate
      break
    }
  }
  $rawArtifactUrl = [string](Get-ObjProp -Obj $artifact -Name 'url')
  $rawArtifactSha = [string](Get-ObjProp -Obj $artifact -Name 'sha256')
  if ($null -eq $artifact -or [string]::IsNullOrWhiteSpace($rawArtifactUrl) -or [string]::IsNullOrWhiteSpace($rawArtifactSha)) {
    throw (Format-I18n `
      -Zh 'manifest \u91cc\u6ca1\u6709 {0}/{1} \u7684 runtime \u5236\u54c1' `
      -En 'No runtime artifact found in manifest for {0}/{1}' `
      -FormatArgs @($Platform, $Arch))
  }
  return @{
    Manifest = $manifest
    Artifact = $artifact
    RawUrl = $rawArtifactUrl
    Sha256 = $rawArtifactSha
    Bytes = (Get-ObjProp -Obj $artifact -Name 'bytes')
    Filename = [string](Get-ObjProp -Obj $artifact -Name 'filename')
    Version = [string](Get-ObjProp -Obj $manifest -Name 'version')
    BuildNumber = (Get-ObjProp -Obj $manifest -Name 'build_number')
  }
}

function Invoke-Main {
  Set-StrictMode -Version Latest
  $ErrorActionPreference = 'Stop'

  if ($Help) {
    Show-Usage
  }

  Test-BakedUrls
  $candidateManifestUrls = @(Resolve-CandidateManifestUrls)
  $target = Get-TargetPlatformArch
  $platform = $target.Platform
  $arch = $target.Arch
  $rawInstallDir = Resolve-InstallDir
  if ([System.IO.Path]::IsPathRooted($rawInstallDir)) {
    $installDir = [System.IO.Path]::GetFullPath($rawInstallDir)
  } else {
    $installDir = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).ProviderPath $rawInstallDir))
  }

  Write-I18n -Zh 'Memory Cloud \u8fde\u63a5\u5668\u5b89\u88c5\u5668' -En 'Memory Cloud Connector Installer'
  Write-I18n -Zh '  \u7cfb\u7edf    {0}' -En '  OS        {0}' -FormatArgs @($platform)
  Write-I18n -Zh '  \u67b6\u6784    {0}' -En '  Arch      {0}' -FormatArgs @($arch)
  if ($target.Arm64Emulated) {
    Write-I18n `
      -Zh '  \u8bf4\u660e    \u68c0\u6d4b\u5230 Windows ARM64\uff0c\u5c06\u901a\u8fc7 Prism \u8fd0\u884c win32-x64 runtime' `
      -En '  Note      Windows ARM64 detected; using win32-x64 runtime via Prism emulation'
  }
  Write-I18n -Zh '  \u76ee\u5f55    {0}' -En '  Dir       {0}' -FormatArgs @($installDir)
  Write-I18n -Zh '  \u6e05\u5355    {0}' -En '  Manifest  {0}' -FormatArgs @($candidateManifestUrls[0])
  if ($candidateManifestUrls.Count -gt 1) {
    $fbHosts = ($candidateManifestUrls[1..($candidateManifestUrls.Count - 1)] | ForEach-Object { Get-HostLabel $_ }) -join ', '
    Write-I18n -Zh '  \u5907\u7528\u6e90  {0}' -En '  Fallbacks {0}' -FormatArgs @($fbHosts)
  }
  if (-not $NoConnect) {
    Write-I18n -Zh '  \u4e91\u7aef    {0}' -En '  Cloud     {0}' -FormatArgs @($CloudUrl)
  }
  Write-Info ''

  if ($DryRun) {
    Write-I18n -Zh '\uff08-DryRun\uff1a\u4e0d\u4e0b\u8f7d\u3001\u4e0d\u5199\u5165\uff09' -En '(-DryRun: no downloads or writes)'
    Exit-WithCode -Code 0
  }

  $workdir = Join-Path ([System.IO.Path]::GetTempPath()) ("memcloud-install.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8))")
  [System.IO.Directory]::CreateDirectory($workdir) | Out-Null
  try {
    $manifestPath = Join-Path $workdir 'release-manifest.json'
    $activeIdx = -1
    $parsedManifest = $null
    $sourceErrors = New-Object System.Collections.Generic.List[string]

    for ($i = 0; $i -lt $candidateManifestUrls.Count; $i++) {
      $mUrl = $candidateManifestUrls[$i]
      $mHost = Get-HostLabel $mUrl
      $isFinal = ($i -eq ($candidateManifestUrls.Count - 1))
      Write-I18n -Zh '-> \u83b7\u53d6 release manifest\uff08\u6765\u6e90\uff1a{0}\uff09' -En '-> Fetching release manifest (source: {0})' -FormatArgs @($mHost)
      Remove-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue
      $res = Invoke-ResilientDownload -Url $mUrl -OutFile $manifestPath -TimeoutSec 30 -IsFinalSource:$isFinal -ShowProgress:$false -ResumeAllowed:$false
      if (-not $res.Ok) {
        $sourceErrors.Add("${mHost}: manifest $($res.Error)")
        if (-not $isFinal) {
          Write-I18n -Zh '  \u4e3b\u4e0b\u8f7d\u6e90\u4e0d\u53ef\u8fbe\uff0c\u6b63\u5728\u5207\u6362\u5230\u5907\u7528\u4e0b\u8f7d\u6e90...' -En '  Download source unreachable; switching to fallback source...'
        }
        continue
      }
      try {
        $parsedManifest = Read-ParsedManifest -ManifestPath $manifestPath -Platform $platform -Arch $arch
        $activeIdx = $i
        break
      } catch {
        $sourceErrors.Add("${mHost}: $($_.Exception.Message)")
        if (-not $isFinal) {
          Write-I18n -Zh '  \u5f53\u524d\u6e90\u6e05\u5355\u65e0\u6548\uff0c\u6b63\u5728\u5207\u6362\u5230\u5907\u7528\u4e0b\u8f7d\u6e90...' -En '  Manifest invalid from source; switching to fallback source...'
        }
      }
    }

    if ($activeIdx -lt 0 -or $null -eq $parsedManifest) {
      foreach ($errLine in $sourceErrors) {
        [Console]::Error.WriteLine("  - $errLine")
      }
      Die-I18n -Code 6 `
        -Zh 'manifest \u4e0b\u8f7d\u6216\u89e3\u6790\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u7f51\u7edc/\u7cfb\u7edf\u4ee3\u7406\u540e\u91cd\u8bd5' `
        -En 'Failed to fetch or parse manifest from all sources; check network/proxy and retry'
    }

    $artifactTimeoutSec = Get-PositiveIntEnv -Name 'MEMCLOUD_MAX_TIME' -Default 1800
    $artifactDownloaded = $false
    $artifactPath = ''
    $manifestVer = $parsedManifest.Version
    $manifestBuild = $parsedManifest.BuildNumber

    for ($idx = $activeIdx; $idx -lt $candidateManifestUrls.Count; $idx++) {
      $srcManifestUrl = $candidateManifestUrls[$idx]
      $srcHost = Get-HostLabel $srcManifestUrl
      $isFinal = ($idx -eq ($candidateManifestUrls.Count - 1))

      if ($idx -ne $activeIdx) {
        # Never splice partial bytes across different sources.
        if (-not [string]::IsNullOrEmpty($artifactPath) -and (Test-Path -LiteralPath $artifactPath)) {
          Remove-Item -LiteralPath $artifactPath -Force -ErrorAction SilentlyContinue
        }
      }

      $useCandidate = $parsedManifest
      $rawFilename = $useCandidate.Filename
      $artifactName = if (-not [string]::IsNullOrWhiteSpace($rawFilename)) { [System.IO.Path]::GetFileName($rawFilename) } else { "memcloud-runtime-$platform-$arch.zip" }
      $artifactPath = Join-Path $workdir $artifactName

      if ($idx -eq $activeIdx) {
        $artifactUrl = Resolve-ArtifactUrl -ArtifactUrl $useCandidate.RawUrl -BaseManifestUrl $srcManifestUrl
      } else {
        # Version-lock on fallback source first: fetch exact same filename at fallback origin.
        $lockedRel = if (-not ($useCandidate.RawUrl -match '^(https?|file)://')) { $useCandidate.RawUrl } else { $artifactName }
        $artifactUrl = Resolve-ArtifactUrl -ArtifactUrl $lockedRel -BaseManifestUrl $srcManifestUrl
      }

      Write-I18n -Zh '-> \u4e0b\u8f7d {0}\uff08\u6765\u6e90\uff1a{1}\uff09' -En '-> Downloading {0} (source: {1})' -FormatArgs @($artifactName, $srcHost)
      $dlRes = Invoke-ResilientDownload -Url $artifactUrl -OutFile $artifactPath -TimeoutSec $artifactTimeoutSec -IsFinalSource:$isFinal -ShowProgress:$true -ResumeAllowed:$true

      if (-not $dlRes.Ok -and $idx -ne $activeIdx -and $dlRes.Error -match 'HTTP 404') {
        # Fallback origin lacks the locked version filename: re-fetch fallback manifest and verify cleanly.
        Remove-Item -LiteralPath $artifactPath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue
        $fbRes = Invoke-ResilientDownload -Url $srcManifestUrl -OutFile $manifestPath -TimeoutSec 30 -IsFinalSource:$isFinal -ShowProgress:$false -ResumeAllowed:$false
        if ($fbRes.Ok) {
          try {
            $useCandidate = Read-ParsedManifest -ManifestPath $manifestPath -Platform $platform -Arch $arch
            $rawFilename = $useCandidate.Filename
            $artifactName = if (-not [string]::IsNullOrWhiteSpace($rawFilename)) { [System.IO.Path]::GetFileName($rawFilename) } else { "memcloud-runtime-$platform-$arch.zip" }
            $artifactPath = Join-Path $workdir $artifactName
            $artifactUrl = Resolve-ArtifactUrl -ArtifactUrl $useCandidate.RawUrl -BaseManifestUrl $srcManifestUrl
            Write-I18n -Zh '-> \u4ece\u5907\u7528\u6e05\u5355\u4e0b\u8f7d {0}\uff08\u6765\u6e90\uff1a{1}\uff09' -En '-> Downloading {0} from fallback manifest (source: {1})' -FormatArgs @($artifactName, $srcHost)
            $dlRes = Invoke-ResilientDownload -Url $artifactUrl -OutFile $artifactPath -TimeoutSec $artifactTimeoutSec -IsFinalSource:$isFinal -ShowProgress:$true -ResumeAllowed:$true
          } catch {
            $dlRes = @{ Ok = $false; Error = $_.Exception.Message }
          }
        }
      }

      if (-not $dlRes.Ok) {
        Remove-Item -LiteralPath $artifactPath -Force -ErrorAction SilentlyContinue
        $sourceErrors.Add("${srcHost}: $($dlRes.Error)")
        if (-not $isFinal) {
          Write-I18n `
            -Zh '  \u4e3b\u4e0b\u8f7d\u6e90\u4e0d\u53ef\u8fbe\u6216\u901f\u5ea6\u8fc7\u6162\uff0c\u6b63\u5728\u5207\u6362\u5230\u5907\u7528\u4e0b\u8f7d\u6e90...' `
            -En '  Download source unreachable or too slow; switching to fallback source...'
        }
        continue
      }

      Write-I18n -Zh '-> \u6821\u9a8c\u5927\u5c0f\u4e0e SHA-256' -En '-> Verifying size and SHA-256'
      Show-StepProgress -Zh '\u6b63\u5728\u6821\u9a8c\u6587\u4ef6\u5927\u5c0f\u4e0e SHA-256...' -En 'Verifying size and SHA-256...'
      try {
        $verifiedArtifact = Test-ArtifactFile -ArtifactPath $artifactPath -ExpectedSha $useCandidate.Sha256 -ExpectedBytes $useCandidate.Bytes
      } finally {
        Complete-StepProgress
      }
      if ($verifiedArtifact) {
        $manifestVer = $useCandidate.Version
        $manifestBuild = $useCandidate.BuildNumber
        $artifactDownloaded = $true
        break
      }

      Remove-Item -LiteralPath $artifactPath -Force -ErrorAction SilentlyContinue
      $sourceErrors.Add("${srcHost}: SHA-256 or size verification failed")
      if (-not $isFinal) {
        Write-I18n `
          -Zh '  \u5236\u54c1\u6821\u9a8c\u5931\u8d25\uff0c\u6b63\u5728\u5207\u6362\u5230\u5907\u7528\u4e0b\u8f7d\u6e90...' `
          -En '  Artifact verification failed; switching to fallback source...'
      }
    }

    if (-not $artifactDownloaded) {
      foreach ($errLine in $sourceErrors) {
        [Console]::Error.WriteLine("  - $errLine")
      }
      Write-I18n `
        -Zh '\u6392\u67e5\u5efa\u8bae\uff1a1) \u91cd\u65b0\u8fd0\u884c\u5b89\u88c5\u547d\u4ee4\uff1b2) \u68c0\u67e5 Windows \u7cfb\u7edf\u4ee3\u7406\u6216\u9632\u706b\u5899\u8bbe\u7f6e\uff1b3) \u786e\u8ba4\u5b89\u88c5\u76ee\u5f55\u4e0e\u4e34\u65f6\u76ee\u5f55\u78c1\u76d8\u7a7a\u95f4\u5145\u8db3\uff1b4) \u53ef\u76f4\u63a5\u8bbf\u95ee {0} \u79bb\u7ebf\u6838\u9a8c\u4e0b\u8f7d\u3002' `
        -En 'Troubleshooting: 1) Re-run the install command; 2) Check Windows system proxy or firewall; 3) Ensure sufficient disk space; 4) Check direct manifest URL {0}.' `
        -FormatArgs @($candidateManifestUrls[0])
      Die-I18n -Code 6 -Zh '\u5236\u54c1\u4e0b\u8f7d\u6216\u6821\u9a8c\u5931\u8d25\uff08\u5168\u90e8\u4e0b\u8f7d\u6e90\u5747\u4e0d\u53ef\u7528\uff09' -En 'Failed to download or verify artifact from all sources'
    }

    Write-I18n -Zh '-> \u89e3\u5305\u5230 {0}' -En '-> Extracting to {0}' -FormatArgs @($installDir)
    Acquire-InstallLock
    Show-StepProgress -Zh '\u6b63\u5728\u89e3\u538b\u5b89\u88c5\u6587\u4ef6...' -En 'Extracting files...'
    try {
      $binDir = Install-RuntimeZip -ArtifactPath $artifactPath -TargetRoot $installDir -ManifestVersion $manifestVer -ManifestBuildNumber $manifestBuild -Platform $platform -Arch $arch
    } finally {
      Complete-StepProgress
    }
    $resolvedInstallDir = [System.IO.Path]::GetFullPath($installDir)
    $cmdPath = Join-Path $binDir "$($script:Product).cmd"

    if (-not $NoModifyPath) {
      Write-I18n -Zh '-> \u914d\u7f6e\u7528\u6237 PATH' -En '-> Configuring user PATH'
      Add-ToUserPath -BinDir $binDir
    }

    if (Test-Path -LiteralPath $cmdPath -PathType Leaf) {
      $prevRecPref = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        $global:LASTEXITCODE = 0
        if (-not [string]::IsNullOrWhiteSpace($script:LastPreviousVersionDir)) {
          & $cmdPath auto-update record-install --install-root $resolvedInstallDir --previous-dir $script:LastPreviousVersionDir *> $null
        } else {
          & $cmdPath auto-update record-install --install-root $resolvedInstallDir *> $null
        }
      } catch {
        # Best-effort post-install auto-update state update and version report
      } finally {
        $ErrorActionPreference = $prevRecPref
      }
    }

    if (Test-Path -LiteralPath $cmdPath -PathType Leaf) {
      Write-I18n -Zh '-> \u6ce8\u518c\u540e\u53f0\u670d\u52a1\uff08Windows \u8ba1\u5212\u4efb\u52a1\uff09' -En '-> Registering background service (Task Scheduler)'
      $prevPref = $ErrorActionPreference
      $prevOutEnc = [Console]::OutputEncoding
      $ErrorActionPreference = 'Continue'
      Show-StepProgress -Zh '\u6b63\u5728\u542f\u52a8\u540e\u53f0\u670d\u52a1\u5e76\u7b49\u5f85\u5c31\u7eea...' -En 'Starting background service and waiting for ready...'
      try {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        $global:LASTEXITCODE = 0
        $serviceOutput = & $cmdPath service-install --install-root $resolvedInstallDir --yes 2>&1
        if ($LASTEXITCODE -ne 0) {
          $serviceDetail = Format-ServiceFailureDetail -Output $serviceOutput
          if ($serviceDetail) {
            Write-I18n `
              -Zh '  \uff08\u7cfb\u7edf\u5b88\u62a4\u6ce8\u518c\u672a\u5b8c\u6210\uff1a{1}\u3002\u53ef\u624b\u52a8\u8fd0\u884c\uff1a{0} start\uff09' `
              -En '  (Background service registration failed: {1}. Run manually: {0} start)' `
              -FormatArgs @($script:Product, $serviceDetail)
          } else {
            Write-I18n `
              -Zh '  \uff08\u65e0\u53ef\u7528\u4f1a\u8bdd\uff0c\u8df3\u8fc7\u81ea\u52a8\u5b88\u62a4\u3002\u53ef\u624b\u52a8\u8fd0\u884c\uff1a{0} start\uff09' `
              -En '  (No user service session available; skipped auto-start. Run manually: {0} start)' `
              -FormatArgs @($script:Product)
          }
        }
      } catch {
        Write-I18n `
          -Zh '  \uff08\u8df3\u8fc7\u81ea\u52a8\u5b88\u62a4\u6ce8\u518c\uff1b\u53ef\u624b\u52a8\u8fd0\u884c\uff1a{0} start\uff09' `
          -En '  (Skipped auto-start registration; run manually: {0} start)' `
          -FormatArgs @($script:Product)
      } finally {
        [Console]::OutputEncoding = $prevOutEnc
        Complete-StepProgress
        $ErrorActionPreference = $prevPref
      }
    }
    Release-InstallLock

    $hasValidCloudUrl = (-not [string]::IsNullOrWhiteSpace($CloudUrl)) -and (-not ($CloudUrl -like '__MEMCLOUD_*'))
    $connectExample = if ($hasValidCloudUrl) {
      "  & `"$cmdPath`" connect --cloud-url `"$CloudUrl`""
    } else {
      "  & `"$cmdPath`" connect"
    }

    Write-Info ''
    if ($NoConnect) {
      Write-I18n -Zh '\u5b89\u88c5\u5b8c\u6210\u3002\u63a5\u4e0b\u6765\uff1a' -En 'Installation complete. Next step:'
      Write-Info $connectExample
      Write-Info ''
      Exit-WithCode -Code 0
    }

    Write-I18n -Zh '-> \u8fd0\u884c memcloud connect' -En '-> Running memcloud connect'
    $isInteractive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
    if ($isInteractive) {
      $prevLang = $env:MEMCLOUD_LANG
      $prevPref = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        $env:MEMCLOUD_LANG = (Resolve-InstallLang)
        $global:LASTEXITCODE = 0
        & $cmdPath connect --cloud-url $CloudUrl
        $connectCode = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $prevPref
        if ($null -eq $prevLang) {
          Remove-Item Env:MEMCLOUD_LANG -ErrorAction SilentlyContinue
        } else {
          $env:MEMCLOUD_LANG = $prevLang
        }
      }
      if ($connectCode -eq 0) {
        Write-Info ''
        Write-I18n -Zh '\u63a5\u5165\u5b8c\u6210\u3002' -En 'Connected successfully.'
        Exit-WithCode -Code 0
      }
      Write-Info ''
      Write-I18n `
        -Zh 'connect \u5931\u8d25\uff08\u9000\u51fa\u7801 {0}\uff09\u3002\u5b89\u88c5\u672c\u8eab\u5df2\u5b8c\u6210\uff0c\u8fde\u63a5\u6b65\u9aa4\u53ef\u91cd\u8bd5\uff1a' `
        -En 'connect failed (exit code {0}). Installation completed; retry connecting with:' `
        -FormatArgs @($connectCode)
      Write-Info $connectExample
      $connectFailureMessage = Format-I18n `
        -Zh 'connect \u5931\u8d25\uff08\u9000\u51fa\u7801 {0}\uff09\uff0c\u53ef\u624b\u52a8\u91cd\u8bd5\uff1a{1}' `
        -En 'connect failed (exit code {0}). Retry manually with: {1}' `
        -FormatArgs @($connectCode, $connectExample.Trim())
      Exit-WithCode -Code 11 -Message $connectFailureMessage
    } else {
      Write-I18n -Zh '\uff08\u65e0\u4ea4\u4e92\u7ec8\u7aef\uff0c\u8df3\u8fc7\u81ea\u52a8 connect\u3002\u53ef\u76f4\u63a5\u8fd0\u884c\uff1a\uff09' -En '(No interactive terminal; skipped connect. Run manually:)'
      Write-Info $connectExample
      Write-Info ''
      Exit-WithCode -Code 0
    }
  } finally {
    Complete-StepProgress
    Release-InstallLock
    if (Test-Path -LiteralPath $workdir) {
      Remove-Item -LiteralPath $workdir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

if ($env:MEMCLOUD_INSTALL_LIB_ONLY -ne '1' -and $env:MEMHUB_INSTALL_LIB_ONLY -ne '1') {
  try {
    Invoke-Main
  } catch [System.OperationCanceledException] {
    if ($_.Exception.Message -ne '__MEMCLOUD_SUCCESS__') {
      throw
    }
  }
}
