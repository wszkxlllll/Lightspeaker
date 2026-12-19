#!/usr/bin/env node

/**
 * Prepare a persistent, listenable Chinese task recording for the live voice
 * acceptance.  Windows SAPI is used only for synthesis; no browser, Host,
 * socket, or model is started here.  The generated file is deliberately
 * validated as mono PCM16/16 kHz before it is handed to Edge fake media.
 */
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

const args = parseArgs(process.argv.slice(2));
const defaultOutputDir = "E:/Lightspeaker-Acceptance-20261219/spoken-live-20261219-louvre";
const outputDir = path.resolve(String(args["output-dir"] ?? defaultOutputDir));
const outputPath = path.join(outputDir, String(args.output ?? "louvre-regular-closure-day.wav"));
const textPath = path.join(outputDir, String(args["text-file"] ?? "louvre-task.txt"));
const metadataPath = path.join(outputDir, String(args.metadata ?? "synthesis.json"));
const defaultText = "请在卢浮宫官方网站只读查找页面列出的常规闭馆日，并说明依据，给出实际查到的官网来源。不要查询当天临时安排，也不要访问其他网站。";
const inputText = String(args.text ?? (await readOptionalUtf8(args["text-file-input"])) ?? defaultText).trim();
if (!inputText) fail("任务文本不能为空。");
if (path.extname(outputPath).toLocaleLowerCase() !== ".wav") fail("输出必须是 .wav 文件。");

await mkdir(outputDir, { recursive: true });
await writeFile(textPath, `${inputText}\n`, { encoding: "utf8" });

const stageRoot = await mkdtemp(path.join(tmpdir(), "lightspeaker-live-synthesize-"));
const stageText = path.join(stageRoot, "task.txt");
const stageWav = path.join(stageRoot, "speech.wav");
await writeFile(stageText, `${inputText}\n`, { encoding: "utf8" });

try {
  const powershell = await runSapi(stageText, stageWav);
  const wav = await inspectWav(stageWav);
  await writeFile(outputPath, await readFile(stageWav));
  const metadata = {
    schemaVersion: 1,
    status: "prepared",
    synthesis: "Windows SAPI Microsoft Huihui Desktop",
    output: outputPath,
    taskTextFile: textPath,
    taskTextSha256: createHash("sha256").update(inputText, "utf8").digest("hex"),
    taskTextLength: inputText.length,
    wav,
    powershellExitCode: powershell.exitCode,
    generatedAt: new Date().toISOString(),
  };
  await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8" });
  console.log(JSON.stringify({ ok: true, output: outputPath, metadata: metadataPath, wav }));
} finally {
  await rm(stageRoot, { recursive: true, force: true });
}

async function runSapi(taskFile, wavFile) {
  const command = [
    "Add-Type -AssemblyName System.Speech;",
    "$text = [IO.File]::ReadAllText('", escapePowerShell(taskFile), "', [Text.UTF8Encoding]::new($false));",
    "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer;",
    "$voice = $synth.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Name -eq 'Microsoft Huihui Desktop' } | Select-Object -First 1;",
    "if ($null -eq $voice) { throw 'Microsoft Huihui Desktop is not installed.' };",
    "$synth.SelectVoice($voice.VoiceInfo.Name);",
    "$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono);",
    "$synth.SetOutputToWaveFile('", escapePowerShell(wavFile), "', $format);",
    "$synth.Speak($text);",
    "$synth.Dispose();",
  ].join("");
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  const result = await new Promise((resolvePromise, reject) => {
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolvePromise({ exitCode: code, signal, stdout, stderr }));
  });
  if (result.exitCode !== 0) {
    const detail = cleanProcessMessage(result.stderr || result.stdout);
    fail(`Windows 语音合成失败（退出码 ${result.exitCode ?? "unknown"}）：${detail}`);
  }
  if (!(await isFile(wavFile))) fail("Windows 语音合成没有生成 WAV 文件。");
  return result;
}

async function inspectWav(file) {
  const bytes = await readFile(file);
  if (bytes.length < 44 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") fail("合成输出不是 RIFF/WAVE 文件。");
  let offset = 12;
  let format;
  let dataBytes;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > bytes.length) fail("WAV 块长度超过文件边界。");
    if (id === "fmt " && size >= 16) {
      format = {
        audioFormat: bytes.readUInt16LE(body),
        channels: bytes.readUInt16LE(body + 2),
        sampleRate: bytes.readUInt32LE(body + 4),
        bitsPerSample: bytes.readUInt16LE(body + 14),
      };
    } else if (id === "data") dataBytes = size;
    offset = body + size + (size % 2);
  }
  if (!format || dataBytes === undefined) fail("WAV 缺少 fmt 或 data 块。");
  if (format.audioFormat !== 1 || format.channels !== 1 || format.sampleRate !== 16_000 || format.bitsPerSample !== 16) {
    fail(`WAV 格式不符合要求：${JSON.stringify(format)}`);
  }
  if (dataBytes < format.sampleRate * 2) fail("WAV 太短，未形成可听的语音任务。");
  return { ...format, dataBytes, durationMs: Math.round(dataBytes / (format.sampleRate * format.channels * (format.bitsPerSample / 8)) * 1_000), fileBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function readOptionalUtf8(file) {
  if (file === undefined) return undefined;
  return readFile(path.resolve(String(file)), "utf8");
}

async function isFile(file) {
  try { return (await stat(file)).isFile(); } catch { return false; }
}

function escapePowerShell(value) { return String(value).replaceAll("'", "''"); }
function cleanProcessMessage(value) { return String(value).replace(/\r?\n/gu, " ").replace(/#<\s*CLIXML[\s\S]*$/u, "").trim().slice(0, 600) || "no diagnostic"; }
function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`未知参数 ${item}`);
    const key = item.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) { result[key] = next; index += 1; }
    else result[key] = true;
  }
  return result;
}
function fail(message) { throw new Error(`live-synthesize: ${message}`); }
