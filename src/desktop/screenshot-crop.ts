import { spawn } from "node:child_process";

/** The only image representation exposed by the approval-image endpoint. */
export interface ConfirmationImage {
  readonly mediaType: "image/jpeg";
  readonly dataBase64: string;
  readonly width: number;
  readonly height: number;
}

/** Alias used by private local evidence sinks that also need a small image. */
export type ResizedScreenshot = ConfirmationImage;

export const CONFIRMATION_IMAGE_LONG_EDGE = 800;
export const CONFIRMATION_IMAGE_MAX_BYTES = 1_200_000;

const MAX_SOURCE_BASE64_LENGTH = 32 * 1024 * 1024;
const MAX_PROCESS_OUTPUT_LENGTH = 2_500_000;
const RESIZE_TIMEOUT_MS = 4_000;

/**
 * Resize an already captured, task-bound screenshot proportionally in memory.
 * Windows' existing System.Drawing codec is used through a short-lived
 * process; no source or derived image is written to disk.
 */
export function resizeScreenshot(
  input: {
    readonly mediaType: string;
    readonly dataBase64: string;
    readonly width: number;
    readonly height: number;
    readonly maxLongEdge?: number;
    readonly maxBytes?: number;
  },
  signal?: AbortSignal,
): Promise<ResizedScreenshot | undefined> {
  const maxLongEdge = input.maxLongEdge ?? CONFIRMATION_IMAGE_LONG_EDGE;
  const maxBytes = input.maxBytes ?? CONFIRMATION_IMAGE_MAX_BYTES;
  if (process.platform !== "win32") return Promise.resolve(undefined);
  if (input.mediaType !== "image/png" && input.mediaType !== "image/jpeg") return Promise.resolve(undefined);
  if (!validDimension(input.width) || !validDimension(input.height)) return Promise.resolve(undefined);
  if (!Number.isSafeInteger(maxLongEdge) || maxLongEdge < 720 || maxLongEdge > 900) return Promise.resolve(undefined);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 200_000 || maxBytes > 1_500_000) return Promise.resolve(undefined);
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(input.dataBase64) || input.dataBase64.length === 0 || input.dataBase64.length > MAX_SOURCE_BASE64_LENGTH) return Promise.resolve(undefined);
  if (signal?.aborted === true) return Promise.resolve(undefined);

  return new Promise<ResizedScreenshot | undefined>((resolve) => {
    let child: ReturnType<typeof spawn> | undefined;
    let settled = false;
    let stdout = "";
    const timer = setTimeout(() => {
      child?.kill();
      finish(undefined);
    }, RESIZE_TIMEOUT_MS);
    timer.unref?.();
    const abort = () => {
      child?.kill();
      finish(undefined);
    };
    const finish = (value: ResizedScreenshot | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(value);
    };

    try {
      child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", POWERSHELL_RESIZE_SCRIPT], {
        windowsHide: true,
        env: {
          ...process.env,
          LIGHTSPEAKER_CONFIRM_LONG_EDGE: String(maxLongEdge),
          LIGHTSPEAKER_CONFIRM_MAX_BYTES: String(maxBytes),
        },
        stdio: ["pipe", "pipe", "ignore"],
      });
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (settled) return;
        stdout += chunk;
        if (stdout.length > MAX_PROCESS_OUTPUT_LENGTH) {
          child?.kill();
          finish(undefined);
        }
      });
      child.once("error", () => finish(undefined));
      child.once("close", (code) => {
        if (code !== 0 || settled) return finish(undefined);
        finish(parseResizedScreenshot(stdout, maxBytes));
      });
      child.stdin?.once("error", () => finish(undefined));
      child.stdin?.end(input.dataBase64, "utf8");
    } catch {
      finish(undefined);
    }
  });
}

function parseResizedScreenshot(value: string, maxBytes: number): ResizedScreenshot | undefined {
  try {
    const parsed = JSON.parse(value.trim()) as Record<string, unknown>;
    const dataBase64 = typeof parsed.dataBase64 === "string" ? parsed.dataBase64 : undefined;
    const width = parsed.width;
    const height = parsed.height;
    if (parsed.mediaType !== "image/jpeg" || dataBase64 === undefined || !/^[A-Za-z0-9+/]*={0,2}$/u.test(dataBase64) || dataBase64.length === 0) return undefined;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || (width as number) <= 0 || (height as number) <= 0) return undefined;
    if (Math.ceil(dataBase64.length * 3 / 4) > maxBytes) return undefined;
    return { mediaType: "image/jpeg", dataBase64, width: width as number, height: height as number };
  } catch {
    return undefined;
  }
}

function validDimension(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= 32_768;
}

const POWERSHELL_RESIZE_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Drawing',
  '$sourceStream = $null',
  '$source = $null',
  '$resized = $null',
  '$graphics = $null',
  'try {',
  '  $encoded = [Console]::In.ReadToEnd().Trim()',
  '  if ([string]::IsNullOrWhiteSpace($encoded)) { throw "empty-image" }',
  '  $bytes = [Convert]::FromBase64String($encoded)',
  '  $sourceStream = New-Object System.IO.MemoryStream(, $bytes)',
  '  $source = [System.Drawing.Bitmap]::FromStream($sourceStream)',
  '  $maxLongEdge = [int]$env:LIGHTSPEAKER_CONFIRM_LONG_EDGE',
  '  $maxBytes = [int64]$env:LIGHTSPEAKER_CONFIRM_MAX_BYTES',
  '  $scale = [Math]::Min(1.0, $maxLongEdge / [double][Math]::Max($source.Width, $source.Height))',
  '  $width = [Math]::Max(1, [int][Math]::Floor($source.Width * $scale))',
  '  $height = [Math]::Max(1, [int][Math]::Floor($source.Height * $scale))',
  '  $resized = New-Object System.Drawing.Bitmap($width, $height)',
  '  $graphics = [System.Drawing.Graphics]::FromImage($resized)',
  '  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
  '  $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
  '  $graphics.DrawImage($source, 0, 0, $width, $height)',
  '  $graphics.Dispose()',
  '  $graphics = $null',
  '  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1',
  '  if ($null -eq $codec) { throw "jpeg-codec-unavailable" }',
  '  $result = $null',
  '  foreach ($quality in @(78, 68, 58, 48, 38)) {',
  '    $stream = New-Object System.IO.MemoryStream',
  '    $parameters = New-Object System.Drawing.Imaging.EncoderParameters(1)',
  '    $parameter = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [int64]$quality)',
  '    $parameters.Param[0] = $parameter',
  '    $resized.Save($stream, $codec, $parameters)',
  '    $candidate = $stream.ToArray()',
  '    $parameter.Dispose()',
  '    $parameters.Dispose()',
  '    $stream.Dispose()',
  '    if ($candidate.Length -le $maxBytes) { $result = $candidate; break }',
  '  }',
  '  if ($null -eq $result) { throw "jpeg-size-limit" }',
  '  $output = [ordered]@{ mediaType = "image/jpeg"; width = $resized.Width; height = $resized.Height; dataBase64 = [Convert]::ToBase64String($result) }',
  '  [Console]::Out.Write(($output | ConvertTo-Json -Compress))',
  '} finally {',
  '  if ($null -ne $graphics) { $graphics.Dispose() }',
  '  if ($null -ne $resized) { $resized.Dispose() }',
  '  if ($null -ne $source) { $source.Dispose() }',
  '  if ($null -ne $sourceStream) { $sourceStream.Dispose() }',
  '}',
].join("\n");
