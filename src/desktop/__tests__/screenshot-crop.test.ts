import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { CONFIRMATION_IMAGE_LONG_EDGE, CONFIRMATION_IMAGE_MAX_BYTES, resizeScreenshot } from "../screenshot-crop.js";

test("confirmation image rejects unsupported or malformed sources without exposing an image", async () => {
  assert.equal(await resizeScreenshot({ mediaType: "image/webp", dataBase64: "AA==", width: 1_200, height: 800 }), undefined);
  const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  assert.equal(await resizeScreenshot({ mediaType: "image/png", dataBase64: `${tinyPng}!`, width: 1, height: 1 }), undefined);
});

test("confirmation image resizes the bound frame proportionally within the byte cap", async (context) => {
  if (process.platform !== "win32") {
    context.skip("Windows System.Drawing is the production portable codec");
    return;
  }
  const source = await makePngBase64();
  const image = await resizeScreenshot({
    mediaType: "image/png",
    dataBase64: source,
    width: 1_200,
    height: 800,
  });
  assert.ok(image);
  assert.equal(image.mediaType, "image/jpeg");
  assert.equal(image.width, CONFIRMATION_IMAGE_LONG_EDGE);
  assert.equal(image.height, 533);
  assert.ok(Buffer.from(image.dataBase64, "base64").byteLength <= CONFIRMATION_IMAGE_MAX_BYTES);
});

function makePngBase64(): Promise<string> {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Drawing',
    '$bitmap = New-Object System.Drawing.Bitmap(1200, 800)',
    '$graphics = [System.Drawing.Graphics]::FromImage($bitmap)',
    '$graphics.Clear([System.Drawing.Color]::LightBlue)',
    '$stream = New-Object System.IO.MemoryStream',
    '$bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)',
    '[Console]::Out.Write([Convert]::ToBase64String($stream.ToArray()))',
    '$stream.Dispose()',
    '$graphics.Dispose()',
    '$bitmap.Dispose()',
  ].join("; ");
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(output.trim()) : reject(new Error(`PowerShell exited ${code}`)));
  });
}
