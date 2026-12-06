# Sekiro Browser Edition — Zero-Dependency Native Windows Screen & Window Frame Streamer
# Uses built-in .NET System.Drawing + Win32 GDI/Desktop capture to stream live JPEG frames
# of sekiro.exe to stdout as length-prefixed binary packets (or multipart MJPEG) without
# requiring external downloads if FFmpeg is not installed.

param(
    [int]$Width = 1280,
    [int]$Height = 720,
    [int]$Fps = 30,
    [int]$Quality = 75
)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$screenBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$srcW = $screenBounds.Width
$srcH = $screenBounds.Height

$bmp = New-Object System.Drawing.Bitmap($Width, $Height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
$graphics = [System.Drawing.Graphics]::FromImage($bmp)
$graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
$graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighSpeed
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::None

$jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
$encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$Quality)

$stdout = [Console]::OpenStandardOutput()
$ms = New-Object System.IO.MemoryStream
$frameIntervalMs = [Math]::Max(15, [int](1000 / $Fps))
$sw = New-Object System.Diagnostics.Stopwatch

while ($true) {
    $sw.Restart()
    try {
        # Capture directly from desktop framebuffer into scaled target bitmap
        $srcBmp = New-Object System.Drawing.Bitmap($srcW, $srcH, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
        $srcG = [System.Drawing.Graphics]::FromImage($srcBmp)
        $srcG.CopyFromScreen(0, 0, 0, 0, $srcBmp.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
        $graphics.DrawImage($srcBmp, 0, 0, $Width, $Height)
        $srcG.Dispose()
        $srcBmp.Dispose()

        $ms.SetLength(0)
        $bmp.Save($ms, $jpegCodec, $encParams)
        $bytes = $ms.ToArray()

        $header = [System.Text.Encoding]::ASCII.GetBytes("--sekiroframe`r`nContent-Type: image/jpeg`r`nContent-Length: $($bytes.Length)`r`n`r`n")
        $stdout.Write($header, 0, $header.Length)
        $stdout.Write($bytes, 0, $bytes.Length)
        $stdout.Write([System.Text.Encoding]::ASCII.GetBytes("`r`n"), 0, 2)
        $stdout.Flush()
    } catch {
        Start-Sleep -Milliseconds 100
    }

    $elapsed = $sw.ElapsedMilliseconds
    $sleep = $frameIntervalMs - $elapsed
    if ($sleep -gt 1) {
        Start-Sleep -Milliseconds $sleep
    }
}
