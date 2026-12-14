<#
  ocr-page.ps1 - render one PDF page with Windows.Data.Pdf and OCR it with Windows.Media.Ocr.

  Emits EXACTLY ONE line of JSON on stdout. All diagnostics go to stderr.

  Requirements / notes (measured on this host):
    * Works on Windows PowerShell 5.1 (Desktop edition). PowerShell 7 is NOT required.
    * WinRT IAsyncOperation/IAsyncAction are awaited through
      System.WindowsRuntimeSystemExtensions.AsTask + Task.GetAwaiter().GetResult().
    * Windows.Storage.StorageFile.GetFileFromPathAsync is NOT used: it fails with
      E_ACCESSDENIED under this process sandbox, so the PDF is opened as a plain
      FileStream and handed to PdfDocument.LoadFromStreamAsync via
      System.IO.WindowsRuntimeStreamExtensions.AsRandomAccessStream.
    * PdfPage.RenderToStreamAsync multiplies DestinationWidth/DestinationHeight by a
      display-scale factor (1.5 on this host). The script measures that factor from
      its own first render and re-renders if the decoded size misses the DPI target,
      so the reported image.width/height are always the measured bitmap size.
    * The script source is intentionally ASCII-only: Windows PowerShell 5.1 reads
      BOM-less .ps1 files in the ANSI code page, which would corrupt non-ASCII
      literals. Chinese paths must arrive as arguments (CreateProcessW is UTF-16).
#>
[CmdletBinding()]
param(
    [string]$PdfPath,
    [int]$Page = 0,
    [int]$Dpi = 200,
    [string]$Lang = 'zh-Hans-CN',
    [int]$MaxSide = 4000,
    [string]$TempDir,
    [string]$ImageOut,
    [switch]$SkipOcr,
    [switch]$Capabilities
)

$ErrorActionPreference = 'Stop'

$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $script:Utf8 } catch { }

function Write-Diag([string]$Message) {
    try { [Console]::Error.WriteLine("ocr-page: $Message") } catch { }
}

function Emit-Json($Object) {
    $json = $Object | ConvertTo-Json -Compress -Depth 12
    $bytes = $script:Utf8.GetBytes($json + "`n")
    $out = [Console]::OpenStandardOutput()
    $out.Write($bytes, 0, $bytes.Length)
    $out.Flush()
}

function Fail([string]$Stage, [string]$Message) {
    Emit-Json ([ordered]@{ ok = $false; error = $Message; stage = $Stage })
    exit 1
}

$script:SwTotal = [System.Diagnostics.Stopwatch]::StartNew()

# ---------------------------------------------------------------- WinRT bootstrap
function Initialize-WinRT {
    try {
        Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
    } catch {
        throw "Add-Type System.Runtime.WindowsRuntime failed: $($_.Exception.Message)"
    }

    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
            $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        }) | Select-Object -First 1
    if (-not $asTaskGeneric) { throw 'cannot locate AsTask(IAsyncOperation<T>)' }

    $asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
            $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
        }) | Select-Object -First 1
    if (-not $asTaskAction) { throw 'cannot locate AsTask(IAsyncAction)' }

    $script:AsTaskGeneric = $asTaskGeneric
    $script:AsTaskAction = $asTaskAction

    # Preload every WinRT type we touch; PowerShell 5.1 resolves them lazily.
    $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
    $null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime]
    $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapTransform, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    # NOTE: System.IO.WindowsRuntimeStreamExtensions is a plain .NET Framework type
    # supplied by System.Runtime.WindowsRuntime; it must NOT be preloaded as WinRT.
    $null = [System.IO.WindowsRuntimeStreamExtensions]
}

function Await($Operation, [Type]$ResultType) {
    $task = $script:AsTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    $task.GetAwaiter().GetResult()
}

function AwaitAction($Action) {
    $task = $script:AsTaskAction.Invoke($null, @($Action))
    $null = $task.GetAwaiter().GetResult()
}

# ---------------------------------------------------------------- capabilities mode
function Get-EngineForLanguage([string]$Tag) {
    try {
        $language = New-Object Windows.Globalization.Language $Tag
    } catch {
        return $null
    }
    return [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
}

try {
    Initialize-WinRT
} catch {
    if ($Capabilities) {
        Emit-Json ([ordered]@{
                ok = $true; available = $false; languages = @(); engineVersion = $null
                error = "WinRT bootstrap failed: $($_.Exception.Message)"
            })
        exit 0
    }
    Fail 'render' "WinRT bootstrap failed: $($_.Exception.Message)"
}

if ($Capabilities) {
    $tags = @()
    try {
        foreach ($l in @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages)) {
            $tags += [ordered]@{ tag = $l.LanguageTag; displayName = $l.DisplayName; nativeName = $l.NativeName }
        }
    } catch {
        Write-Diag "AvailableRecognizerLanguages failed: $($_.Exception.Message)"
    }
    $maxDim = 0
    try { $maxDim = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension } catch { }
    $osv = [System.Environment]::OSVersion.Version
    Emit-Json ([ordered]@{
            ok             = $true
            available      = ($tags.Count -gt 0)
            languages      = $tags
            maxImageDimension = $maxDim
            engineVersion  = "Windows.Media.Ocr / Windows $($osv.Major).$($osv.Minor).$($osv.Build)"
            powershell     = $PSVersionTable.PSVersion.ToString()
            edition        = $PSVersionTable.PSEdition
        })
    exit 0
}

# ---------------------------------------------------------------- validation
if ([string]::IsNullOrWhiteSpace($PdfPath)) { Fail 'render' 'missing -PdfPath' }
if ($Page -lt 1) { Fail 'render' 'missing or invalid -Page (1-based)' }
if ($Dpi -lt 36 -or $Dpi -gt 1200) { Fail 'render' "invalid -Dpi $Dpi (36..1200)" }
if (-not (Test-Path -LiteralPath $PdfPath -PathType Leaf)) { Fail 'render' "pdf not found: $PdfPath" }

# ---------------------------------------------------------------- OCR engine (stage: lang)
$engine = Get-EngineForLanguage $Lang
if (-not $engine) {
    $avail = ''
    try { $avail = (@([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) | ForEach-Object { $_.LanguageTag }) -join ',' } catch { }
    Fail 'lang' "OCR language '$Lang' is not installed (available: $avail)"
}
$engineMaxDim = 10000
try { $engineMaxDim = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension } catch { }

# ---------------------------------------------------------------- temp dir
$tempRoot = $TempDir
if ([string]::IsNullOrWhiteSpace($tempRoot)) {
    $candidates = @([System.IO.Path]::GetTempPath(), (Join-Path $PSScriptRoot '.ocr-tmp'))
    foreach ($c in $candidates) {
        if ([string]::IsNullOrWhiteSpace($c)) { continue }
        try {
            if (-not (Test-Path -LiteralPath $c)) { New-Item -ItemType Directory -Path $c -Force | Out-Null }
            $probe = Join-Path $c ('probe_' + [guid]::NewGuid().ToString('N') + '.tmp')
            [System.IO.File]::WriteAllText($probe, 'x')
            Remove-Item -LiteralPath $probe -Force
            $tempRoot = $c
            break
        } catch { }
    }
}
if ([string]::IsNullOrWhiteSpace($tempRoot)) { Fail 'render' 'no writable temp directory' }

$workDir = Join-Path $tempRoot ('hkocr_' + [guid]::NewGuid().ToString('N'))
$pngPath = $null
$fileStream = $null
$doc = $null
$pageObj = $null
$renderMs = 0
$ocrMs = 0

try {
    New-Item -ItemType Directory -Path $workDir -Force | Out-Null
    $pngPath = Join-Path $workDir 'page.png'

    # ------------------------------------------------------------ open document (stage: render)
    $renderSw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $fileStream = [System.IO.File]::Open($PdfPath, [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fileStream)
        $doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($ras)) ([Windows.Data.Pdf.PdfDocument])
    } catch {
        $msg = $_.Exception.Message
        if ($_.Exception.InnerException) { $msg = $_.Exception.InnerException.Message }
        Fail 'render' "cannot open pdf: $msg"
    }

    if ($Page -gt $doc.PageCount) {
        Fail 'render' "page $Page out of range (document has $($doc.PageCount) pages)"
    }

    try {
        $pageObj = $doc.GetPage($Page - 1)
    } catch {
        Fail 'render' "GetPage($($Page - 1)) failed: $($_.Exception.Message)"
    }

    # ------------------------------------------------------------ geometry
    $pageDipW = [double]$pageObj.Size.Width
    $pageDipH = [double]$pageObj.Size.Height
    if ($pageDipW -le 0 -or $pageDipH -le 0) { Fail 'render' "page has zero size ($pageDipW x $pageDipH)" }

    $targetW = [int][math]::Round($pageDipW * $Dpi / 96.0)
    $targetH = [int][math]::Round($pageDipH * $Dpi / 96.0)

    # -MaxSide clamps the requested pixel size, preserving aspect ratio.
    $hardMax = [math]::Min([double]$MaxSide, [double]$engineMaxDim)
    $longSide = [math]::Max($targetW, $targetH)
    if ($longSide -gt $hardMax -and $longSide -gt 0) {
        $k = $hardMax / $longSide
        $targetW = [int][math]::Floor($targetW * $k)
        $targetH = [int][math]::Floor($targetH * $k)
        Write-Diag "clamped to MaxSide=$MaxSide -> ${targetW}x${targetH}"
    }
    if ($targetW -lt 16 -or $targetH -lt 16) { Fail 'render' "computed image too small: ${targetW}x${targetH}" }

    # ------------------------------------------------------------ render (stage: render)
    # RenderToStreamAsync scales DestinationWidth/Height by a display factor
    # (1.5 here). Guess 1.5, measure the real factor, re-render if the size missed.
    $guessScale = 1.5
    $actualW = 0; $actualH = 0; $ratio = 1.0
    $attempts = 0
    while ($attempts -lt 2) {
        $attempts++
        $reqW = [int][math]::Round($targetW / $guessScale)
        $reqH = [int][math]::Round($targetH / $guessScale)
        if ($reqW -lt 8) { $reqW = 8 }
        if ($reqH -lt 8) { $reqH = 8 }

        $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
        $opts = New-Object Windows.Data.Pdf.PdfPageRenderOptions
        $opts.DestinationWidth = [uint32]$reqW
        $opts.DestinationHeight = [uint32]$reqH
        try {
            AwaitAction ($pageObj.RenderToStreamAsync($stream, $opts))
        } catch {
            $m = $_.Exception.Message
            if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
            Fail 'render' "RenderToStreamAsync failed: $m"
        }

        try {
            $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        } catch {
            Fail 'render' "BitmapDecoder failed: $($_.Exception.Message)"
        }
        $actualW = [int]$decoder.PixelWidth
        $actualH = [int]$decoder.PixelHeight
        $ratio = ($actualW / [double]$reqW)

        $miss = ([math]::Abs($actualW - $targetW) -gt 2) -or ([math]::Abs($actualH - $targetH) -gt 2)
        if (-not $miss) { break }
        if ($ratio -le 0) { break }
        $guessScale = $ratio
        Write-Diag "render size ${actualW}x${actualH} missed target ${targetW}x${targetH}; retrying with scale $ratio"
        $stream.Dispose()
    }

    # Persist the rendered PNG to the temp dir, then read it back for the JSON size.
    try {
        $stream.Seek(0)
        $readStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
        $outFs = [System.IO.File]::Create($pngPath)
        try { $readStream.CopyTo($outFs) } finally { $outFs.Dispose() }
        $readStream.Dispose()
        $stream.Dispose()
    } catch {
        Fail 'render' "writing temp png failed: $($_.Exception.Message)"
    }
    $renderSw.Stop()
    $renderMs = [int]$renderSw.ElapsedMilliseconds

    if (-not (Test-Path -LiteralPath $pngPath)) { Fail 'render' 'temp png was not written' }
    if ($actualW -gt $engineMaxDim -or $actualH -gt $engineMaxDim) {
        Fail 'ocr' "rendered image ${actualW}x${actualH} exceeds OCR MaxImageDimension $engineMaxDim"
    }

    # Optional persistent copy: the vision branch needs the rendered PNG on disk,
    # while the normal path keeps the temp-only contract (nothing left behind).
    $savedImage = $null
    if (-not [string]::IsNullOrWhiteSpace($ImageOut)) {
        try {
            $outDir = [System.IO.Path]::GetDirectoryName($ImageOut)
            if (-not [string]::IsNullOrWhiteSpace($outDir)) {
                [System.IO.Directory]::CreateDirectory($outDir) | Out-Null
            }
            [System.IO.File]::Copy($pngPath, $ImageOut, $true)
            $savedImage = $ImageOut
        } catch {
            Fail 'render' "writing rendered image failed: $($_.Exception.Message)"
        }
    }

    if ($SkipOcr) {
        $script:SwTotal.Stop()
        Emit-Json ([ordered]@{
            ok         = $true
            page       = $Page
            dpi        = $Dpi
            lang       = $Lang
            image      = [ordered]@{ width = $actualW; height = $actualH; path = $savedImage }
            lines      = @()
            ms         = [ordered]@{ render = $renderMs; ocr = 0; total = [int]$script:SwTotal.ElapsedMilliseconds }
            pageCount  = [int]$doc.PageCount
            skippedOcr = $true
        })
        exit 0
    }

    # ------------------------------------------------------------ OCR (stage: ocr)
    $ocrSw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $imgFs = [System.IO.File]::Open($pngPath, [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $imgRas = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($imgFs)
            $dec2 = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($imgRas)) ([Windows.Graphics.Imaging.BitmapDecoder])
            $bitmap = Await ($dec2.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        } finally {
            $imgFs.Dispose()
        }
        $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    } catch {
        $m = $_.Exception.Message
        if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
        Fail 'ocr' "RecognizeAsync failed: $m"
    }
    $ocrSw.Stop()
    $ocrMs = [int]$ocrSw.ElapsedMilliseconds

    # ------------------------------------------------------------ shape output
    # NOTE: WinRT collections (IVectorView) do not project .Count in PowerShell 5.1,
    # they member-enumerate instead. Always materialise with @(...).
    $linesOut = New-Object System.Collections.ArrayList
    foreach ($line in @($result.Lines)) {
        $wordsOut = New-Object System.Collections.ArrayList
        $minX = [double]::MaxValue; $minY = [double]::MaxValue
        $maxR = [double]::MinValue; $maxB = [double]::MinValue
        $lineWords = @($line.Words)
        foreach ($w in $lineWords) {
            $r = $w.BoundingRect
            $x = [int][math]::Round($r.X); $y = [int][math]::Round($r.Y)
            $ww = [int][math]::Round($r.Width); $wh = [int][math]::Round($r.Height)
            [void]$wordsOut.Add([ordered]@{ text = $w.Text; bbox = @($x, $y, $ww, $wh) })
            if ($r.X -lt $minX) { $minX = $r.X }
            if ($r.Y -lt $minY) { $minY = $r.Y }
            if (($r.X + $r.Width) -gt $maxR) { $maxR = $r.X + $r.Width }
            if (($r.Y + $r.Height) -gt $maxB) { $maxB = $r.Y + $r.Height }
        }
        if ($lineWords.Count -eq 0) { continue }
        $lbx = @([int][math]::Round($minX), [int][math]::Round($minY),
            [int][math]::Round($maxR - $minX), [int][math]::Round($maxB - $minY))
        [void]$linesOut.Add([ordered]@{ text = $line.Text; bbox = $lbx; words = @($wordsOut) })
    }

    $script:SwTotal.Stop()
    $payload = [ordered]@{
        ok    = $true
        page  = $Page
        dpi   = $Dpi
        lang  = $Lang
        image = [ordered]@{ width = $actualW; height = $actualH; path = $savedImage }
        lines = @($linesOut)
        ms    = [ordered]@{ render = $renderMs; ocr = $ocrMs; total = [int]$script:SwTotal.ElapsedMilliseconds }
    }
    $payload.pageDip = @([int][math]::Round($pageDipW), [int][math]::Round($pageDipH))
    $payload.pageCount = [int]$doc.PageCount
    Emit-Json $payload
    exit 0
} catch {
    $m = $_.Exception.Message
    if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
    Fail 'ocr' "unexpected: $m"
} finally {
    # Always remove the rendered image: no temp files are left behind.
    if ($pageObj) { try { $pageObj.Dispose() } catch { } }
    if ($doc) { try { $doc.Dispose() } catch { } }
    if ($fileStream) { try { $fileStream.Dispose() } catch { } }
    if ($workDir -and (Test-Path -LiteralPath $workDir)) {
        try { Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
}
