use base64::Engine;
use image::{ImageFormat, RgbImage};
use serde::{Deserialize, Serialize};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrWordBox {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrLineBox {
    #[serde(default)]
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub words: Vec<OcrWordBox>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrLayoutResult {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub lines: Vec<OcrLineBox>,
}

/// Extract structured text + line & word bounding boxes from an `RgbImage` offline
/// using Windows 10/11's built-in `Windows.Media.Ocr` engine.
pub fn extract_ocr_layout_windows(img: &RgbImage) -> Result<OcrLayoutResult, String> {
    if img.width() == 0 || img.height() == 0 {
        return Err("Cannot run OCR on an empty image".into());
    }

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp_png = std::env::temp_dir().join(format!(
        "sniptray_ocr_{}_{nanos}.png",
        std::process::id()
    ));
    img.save_with_format(&temp_png, ImageFormat::Png)
        .map_err(|e| format!("Failed writing temporary OCR image: {e}"))?;
    let _guard = TempFileGuard(temp_png.clone());

    let ps_script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRT($op, [Type]$resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait() | Out-Null
  return $task.Result
}

[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) {
  $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
  if ($langs.Count -eq 0) { throw 'No Windows OCR language pack is installed.' }
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langs[0])
}

$file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:SNIPTRAY_OCR_PATH)) ([Windows.Storage.StorageFile])
$stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
try {
  $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

  $lineItems = New-Object System.Collections.ArrayList
  $plainLines = New-Object System.Collections.ArrayList
  foreach ($line in $result.Lines) {
    [void]$plainLines.Add($line.Text)
    $wordItems = New-Object System.Collections.ArrayList
    $minX = [double]::PositiveInfinity
    $minY = [double]::PositiveInfinity
    $maxX = 0.0
    $maxY = 0.0
    foreach ($w in $line.Words) {
      $r = $w.BoundingRect
      if ($r.X -lt $minX) { $minX = $r.X }
      if ($r.Y -lt $minY) { $minY = $r.Y }
      if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
      if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
      [void]$wordItems.Add(@{
        text = [string]$w.Text
        x = [math]::Round([double]$r.X, 1)
        y = [math]::Round([double]$r.Y, 1)
        width = [math]::Round([double]$r.Width, 1)
        height = [math]::Round([double]$r.Height, 1)
      })
    }
    if ([double]::IsInfinity($minX)) { $minX = 0.0; $minY = 0.0 }
    [void]$lineItems.Add(@{
      text = [string]$line.Text
      x = [math]::Round($minX, 1)
      y = [math]::Round($minY, 1)
      width = [math]::Round([math]::Max(1.0, $maxX - $minX), 1)
      height = [math]::Round([math]::Max(1.0, $maxY - $minY), 1)
      words = @($wordItems)
    })
  }

  $payload = @{
    text = ($plainLines -join [Environment]::NewLine)
    lines = @($lineItems)
  }
  [Console]::Out.Write(($payload | ConvertTo-Json -Compress -Depth 6))
} finally {
  if ($stream) { $stream.Dispose() }
}
"#;

    let utf16_bytes: Vec<u8> = ps_script
        .encode_utf16()
        .flat_map(|u| u.to_le_bytes())
        .collect();
    let encoded_cmd = base64::engine::general_purpose::STANDARD.encode(&utf16_bytes);

    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &encoded_cmd,
        ])
        .env("SNIPTRAY_OCR_PATH", &temp_png)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Failed launching Windows OCR: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Windows OCR process exited with an error".into()
        } else {
            format!("Windows OCR error: {stderr}")
        });
    }

    let raw_json = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if raw_json.is_empty() {
        return Ok(OcrLayoutResult {
            text: String::new(),
            lines: Vec::new(),
        });
    }
    serde_json::from_str::<OcrLayoutResult>(&raw_json)
        .map_err(|e| format!("Failed parsing OCR output: {e}"))
}

pub fn extract_text_windows_ocr(img: &RgbImage) -> Result<String, String> {
    Ok(extract_ocr_layout_windows(img)?.text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_ocr_layout_json_cleanly() {
        let sample = r#"{"text":"Hello World","lines":[{"text":"Hello World","x":12.5,"y":20.0,"width":110.0,"height":18.0,"words":[{"text":"Hello","x":12.5,"y":20.0,"width":48.0,"height":18.0}]}]}"#;
        let parsed: OcrLayoutResult = serde_json::from_str(sample).unwrap();
        assert_eq!(parsed.text, "Hello World");
        assert_eq!(parsed.lines.len(), 1);
        assert_eq!(parsed.lines[0].words[0].text, "Hello");
    }

    #[test]
    fn windows_ocr_runs_without_powershell_quote_error() {
        let img = RgbImage::from_pixel(120, 40, image::Rgb([255, 255, 255]));
        let res = extract_ocr_layout_windows(&img).unwrap();
        assert!(res.lines.is_empty());
    }
}
