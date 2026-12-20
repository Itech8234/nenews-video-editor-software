# Generates build/icon.png and build/icon.ico for the desktop package.
Add-Type -AssemblyName System.Drawing

function New-RoundedPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function New-IconBitmap([int]$size, [string]$outFile) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

  $pad = $size * 0.03
  $inner = $size - ($pad * 2)
  $rad = $size * 0.19

  $path = New-RoundedPath $pad $pad $inner $inner $rad
  $rect = New-Object System.Drawing.RectangleF $pad, $pad, $inner, $inner
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $rect,
    [System.Drawing.Color]::FromArgb(255, 255, 61, 51),
    [System.Drawing.Color]::FromArgb(255, 128, 3, 0),
    55.0
  )
  $g.FillPath($brush, $path)

  $shine = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $rect,
    [System.Drawing.Color]::FromArgb(70, 255, 255, 255),
    [System.Drawing.Color]::FromArgb(0, 255, 255, 255),
    90.0
  )
  $g.FillPath($shine, $path)

  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(70, 255, 255, 255)), ([float]($size * 0.008))
  $g.DrawPath($pen, $path)

  $fontSize = [float]($size * 0.44)
  $font = New-Object System.Drawing.Font "Arial Black", $fontSize, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
  $fmt = New-Object System.Drawing.StringFormat
  $fmt.Alignment = [System.Drawing.StringAlignment]::Center
  $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
  $textRect = New-Object System.Drawing.RectangleF 0, (-$size * 0.02), $size, $size

  $shadow = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(90, 0, 0, 0))
  $g.DrawString("NE", $font, $shadow, $textRect, $fmt)

  $white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
  $g.DrawString("NE", $font, $white, (New-Object System.Drawing.RectangleF 0, 0, $size, $size), $fmt)

  $gold = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 255, 204, 0))
  $barW = $size * 0.34
  $g.FillRectangle($gold, [float](($size - $barW) / 2), [float]($size * 0.76), [float]$barW, [float]($size * 0.035))

  $g.Dispose()
  $bmp.Save($outFile, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

$root = Split-Path -Parent $PSScriptRoot
$build = Join-Path $root 'build'
New-Item -ItemType Directory -Force -Path $build | Out-Null

New-IconBitmap 512 (Join-Path $build 'icon.png')
Write-Host "wrote build/icon.png"

# Build an .ico containing 16/32/48/64/128/256 PNG frames.
$tmp = Join-Path $env:TEMP ("nelab-ico-" + [guid]::NewGuid().ToString())
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$sizes = @(16, 32, 48, 64, 128, 256)
foreach ($s in $sizes) { New-IconBitmap $s (Join-Path $tmp "$s.png") }

$frames = @()
foreach ($s in $sizes) {
  $bytes = [System.IO.File]::ReadAllBytes((Join-Path $tmp "$s.png"))
  $frames += [pscustomobject]@{ Size = $s; Bytes = $bytes }
}

$icoPath = Join-Path $build 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter $fs
$bw.Write([int16]0)
$bw.Write([int16]1)
$bw.Write([int16]$frames.Count)
$offset = 6 + (16 * $frames.Count)
foreach ($f in $frames) {
  $dim = if ($f.Size -ge 256) { 0 } else { $f.Size }
  $bw.Write([byte]$dim)
  $bw.Write([byte]$dim)
  $bw.Write([byte]0)
  $bw.Write([byte]0)
  $bw.Write([int16]1)
  $bw.Write([int16]32)
  $bw.Write([int]($f.Bytes.Length))
  $bw.Write([int]$offset)
  $offset += $f.Bytes.Length
}
foreach ($f in $frames) { $bw.Write($f.Bytes) }
$bw.Flush(); $bw.Close(); $fs.Close()

Remove-Item -Recurse -Force $tmp
Write-Host "wrote build/icon.ico"
