# Takes only binary data on stdin. No local filenames, shell interpolation or temporary files.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName PresentationCore
  $stream = [IO.MemoryStream]::new()
  [Console]::OpenStandardInput().CopyTo($stream)
  $stream.Position = 0
  $decoder = [Windows.Media.Imaging.BitmapDecoder]::Create($stream,
    [Windows.Media.Imaging.BitmapCreateOptions]::IgnoreColorProfile,
    [Windows.Media.Imaging.BitmapCacheOption]::OnDemand)
  if ($decoder.Frames.Count -ne 1) {throw 'Only still images'}
  $source = $decoder.Frames[0]
  $w = [long]$source.PixelWidth
  $h = [long]$source.PixelHeight
  if ($w -lt 1 -or $h -lt 1 -or $w -gt 8192 -or $h -gt 8192 -or $w * $h -gt 36000000) {throw 'Invalid dimensions'}
  $orientation = 1
  if ($decoder -is [Windows.Media.Imaging.JpegBitmapDecoder]) {
    try { $orientation = [int]$source.Metadata.GetQuery('/app1/ifd/{ushort=274}') } catch {}
  }
  $transform = [Windows.Media.TransformGroup]::new()
  if ($orientation -in 2,4,5,7) { $transform.Children.Add([Windows.Media.ScaleTransform]::new(-1,1)) }
  $rotation = switch ($orientation) { 3 {180} 4 {180} 5 {270} 6 {90} 7 {90} 8 {270} default {0} }
  if ($rotation) { $transform.Children.Add([Windows.Media.RotateTransform]::new($rotation)) }
  if ($transform.Children.Count) { $source = [Windows.Media.Imaging.TransformedBitmap]::new($source,$transform) }

  function Write-ImageBytes([int]$bound, [bool]$jpeg) {
    $pixels = $source
    $scale = [Math]::Min(1.0, $bound / [Math]::Max($w, $h))
    if ($scale -lt 1) {
      $pixels = [Windows.Media.Imaging.TransformedBitmap]::new($source,[Windows.Media.ScaleTransform]::new($scale,$scale))
    }
    $format = if ($jpeg) { [Windows.Media.PixelFormats]::Bgr24 } else { [Windows.Media.PixelFormats]::Bgra32 }
    $view = [Windows.Media.Imaging.FormatConvertedBitmap]::new($pixels,$format,$null,0)
    $stride = $view.PixelWidth * ($format.BitsPerPixel / 8)
    $raw = [byte[]]::new($stride * $view.PixelHeight)
    $view.CopyPixels($raw,$stride,0)
    # Build a new frame from pixels only. Drop EXIF, GPS, thumbnails and text metadata.
    $bitmap = [Windows.Media.Imaging.BitmapSource]::Create($view.PixelWidth,$view.PixelHeight,96,96,$format,$null,$raw,$stride)
    $encoder = if ($jpeg) {
      $j = [Windows.Media.Imaging.JpegBitmapEncoder]::new()
      $j.QualityLevel = 96
      $j
    } else { [Windows.Media.Imaging.PngBitmapEncoder]::new() }
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
    $out = [IO.MemoryStream]::new()
    $encoder.Save($out)
    $writer.Write([uint32]$out.Length)
    $writer.Write($out.GetBuffer(),0,[int]$out.Length)
    $out.Dispose()
  }
  $writer = [IO.BinaryWriter]::new([Console]::OpenStandardOutput())
  if ($asResult) {
    Write-ImageBytes 8192 $false
  } else {
    Write-ImageBytes 4096 ($decoder -is [Windows.Media.Imaging.JpegBitmapDecoder])
    Write-ImageBytes 256 $false
  }
  $writer.Flush()
} catch {
  exit 2
}
