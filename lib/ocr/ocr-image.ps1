<#
  ocr-image.ps1 - OCR a single raster image with Windows.Media.Ocr.

  Same contract as ocr-page.ps1: exactly one line of JSON on stdout, diagnostics on
  stderr. Used for single-page screenshots and as the OCR half of a future
  "image -> vision model" path.

  Differences from ocr-page.ps1:
    * No PDF is opened; the image is decoded straight from disk.
    * "ms.render" reports the decode time (there is nothing to render).
    * Oversized images are downscaled with BitmapTransform before OCR so that
      neither -MaxSide nor OcrEngine.MaxImageDimension is exceeded.

  The source is ASCII-only on purpose (Windows PowerShell 5.1 reads BOM-less .ps1
  files in the ANSI code page).
#>
[CmdletBinding()]
param(
    [string]$ImagePath,
    [string]$Lang = 'zh-Hans-CN',
    [int]$MaxSide = 4000
)

$ErrorActionPreference = 'Stop'

$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $script:Utf8 } catch { }

function Write-Diag([string]$Message) {
    try { [Console]::Error.WriteLine("ocr-image: $Message") } catch { }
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

try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
} catch {
    Fail 'render' "Add-Type System.Runtime.WindowsRuntime failed: $($_.Exception.Message)"
}

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    }) | Select-Object -First 1
if (-not $asTaskGeneric) { Fail 'render' 'cannot locate AsTask(IAsyncOperation<T>)' }

function Await($Operation, [Type]$ResultType) {
    $task = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    $task.GetAwaiter().GetResult()
}

try {
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapTransform, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapInterpolationMode, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.ExifOrientationMode, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.ColorManagementMode, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
    $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [System.IO.WindowsRuntimeStreamExtensions]
} catch {
    Fail 'render' "WinRT type preload failed: $($_.Exception.Message)"
}

# ---------------------------------------------------------------- validation
if ([string]::IsNullOrWhiteSpace($ImagePath)) { Fail 'render' 'missing -ImagePath' }
if (-not (Test-Path -LiteralPath $ImagePath -PathType Leaf)) { Fail 'render' "image not found: $ImagePath" }

$engine = $null
try {
    $language = New-Object Windows.Globalization.Language $Lang
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
} catch {
    Fail 'lang' "cannot create OCR engine for '$Lang': $($_.Exception.Message)"
}
if (-not $engine) {
    $avail = ''
    try { $avail = (@([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) | ForEach-Object { $_.LanguageTag }) -join ',' } catch { }
    Fail 'lang' "OCR language '$Lang' is not installed (available: $avail)"
}

$engineMaxDim = 10000
try { $engineMaxDim = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension } catch { }
$hardMax = [int][math]::Min([double]$MaxSide, [double]$engineMaxDim)

$fileStream = $null
$renderMs = 0
$ocrMs = 0
try {
    # ------------------------------------------------------------ decode (stage: render)
    $decSw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $fileStream = [System.IO.File]::Open($ImagePath, [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fileStream)
        $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
    } catch {
        $m = $_.Exception.Message
        if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
        Fail 'render' "cannot decode image: $m"
    }
    $origW = [int]$decoder.PixelWidth
    $origH = [int]$decoder.PixelHeight
    if ($origW -le 0 -or $origH -le 0) { Fail 'render' "image has zero size ($origW x $origH)" }

    $longSide = [math]::Max($origW, $origH)
    $finalW = $origW
    $finalH = $origH
    if ($longSide -gt $hardMax) {
        $k = $hardMax / [double]$longSide
        $finalW = [int][math]::Max(16, [math]::Floor($origW * $k))
        $finalH = [int][math]::Max(16, [math]::Floor($origH * $k))
        Write-Diag "downscaling ${origW}x${origH} -> ${finalW}x${finalH} (limit $hardMax)"
    }

    try {
        if ($finalW -ne $origW -or $finalH -ne $origH) {
            $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
            $transform.ScaledWidth = [uint32]$finalW
            $transform.ScaledHeight = [uint32]$finalH
            $transform.InterpolationMode = [Windows.Graphics.Imaging.BitmapInterpolationMode]::Fant
            $bitmap = Await ($decoder.GetSoftwareBitmapAsync(
                    [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
                    [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied,
                    $transform,
                    [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation,
                    [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
        } else {
            $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        }
    } catch {
        $m = $_.Exception.Message
        if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
        Fail 'render' "GetSoftwareBitmapAsync failed: $m"
    }
    $decSw.Stop()
    $renderMs = [int]$decSw.ElapsedMilliseconds

    # ------------------------------------------------------------ OCR (stage: ocr)
    $ocrSw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    } catch {
        $m = $_.Exception.Message
        if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
        Fail 'ocr' "RecognizeAsync failed: $m"
    }
    $ocrSw.Stop()
    $ocrMs = [int]$ocrSw.ElapsedMilliseconds

    # ------------------------------------------------------------ shape output
    # WinRT IVectorView does not project .Count under PowerShell 5.1; use @().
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
    Emit-Json ([ordered]@{
            ok          = $true
            page        = $null
            dpi         = $null
            lang        = $Lang
            image       = [ordered]@{
                width      = [int]$bitmap.PixelWidth
                height     = [int]$bitmap.PixelHeight
                path       = $ImagePath
                sourceWidth  = $origW
                sourceHeight = $origH
            }
            lines       = @($linesOut)
            ms          = [ordered]@{ render = $renderMs; ocr = $ocrMs; total = [int]$script:SwTotal.ElapsedMilliseconds }
        })
    exit 0
} catch {
    $m = $_.Exception.Message
    if ($_.Exception.InnerException) { $m = $_.Exception.InnerException.Message }
    Fail 'ocr' "unexpected: $m"
} finally {
    if ($fileStream) { try { $fileStream.Dispose() } catch { } }
}
