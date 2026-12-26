import { spawn } from "node:child_process";
import { join } from "node:path";

export interface NativeManagedWindowState {
  readonly found: boolean;
  readonly visible: boolean;
  readonly minimized: boolean;
  readonly foreground: boolean;
}

// Bound Win32 metadata lookup and window activation on a busy host.
const HELPER_TIMEOUT_MS = 5_000;

// This helper receives only the PID of the Edge process that this Host
// spawned, plus the private profile marker for that launch. It never accepts
// a title or arbitrary HWND from a caller. The ownership check is repeated
// inside EnumWindows before any window operation.
const NATIVE_WINDOW_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LightspeakerManagedEdgeWindow {
  public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lparam);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lparam);
  [DllImport("user32.dll", SetLastError=true)] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr GetForegroundWindow();
}
'@
$targetProcessId = [uint32]__LIGHTSPEAKER_TARGET_PID__
$profileMarker = ''
if ('__LIGHTSPEAKER_PROFILE_B64__' -ne '') {
  try {
    $profileMarker = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__LIGHTSPEAKER_PROFILE_B64__'))
  } catch {
    $profileMarker = ''
  }
}

# The launcher can exit, and Windows may reuse its PID. Match the complete
# private profile argument on the browser process, never a title or a prefix.
function Has-OwnedProfileArgument([string]$commandLine, [string]$expectedProfile) {
  if ([string]::IsNullOrWhiteSpace($expectedProfile)) { return $false }
  $dir = [regex]::Escape($expectedProfile)
  return $commandLine -match ('(?:^|\s)(?:"--user-data-dir=' + $dir + '"|--user-data-dir="' + $dir + '"|--user-data-dir=' + $dir + ')(?=\s|$)')
}
$ownedProcessIds = [System.Collections.Generic.HashSet[uint32]]::new()
$filter = "Name='msedge.exe' OR Name='msedge_proxy.exe' OR Name='chrome.exe'"
foreach ($process in Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId,CommandLine) {
  $line = [string]$process.CommandLine
  if ($line -match '(?:^|\s)--type=' -or -not (Has-OwnedProfileArgument $line $profileMarker)) { continue }
  [void]$ownedProcessIds.Add([uint32]$process.ProcessId)
}
if ($targetProcessId -eq 0 -or $ownedProcessIds.Count -ne 1) {
  [pscustomobject]@{ found = $false; visible = $false; minimized = $false; foreground = $false } | ConvertTo-Json -Compress
  exit 0
}
$targetWindows = [System.Collections.Generic.List[System.IntPtr]]::new()
$callback = [LightspeakerManagedEdgeWindow+EnumWindowsProc]{
  param([IntPtr]$hwnd, [IntPtr]$lparam)
  $owner = [uint32]0
  [void][LightspeakerManagedEdgeWindow]::GetWindowThreadProcessId($hwnd, [ref]$owner)
  if ($ownedProcessIds.Contains($owner) -and [LightspeakerManagedEdgeWindow]::IsWindow($hwnd) -and ([LightspeakerManagedEdgeWindow]::IsWindowVisible($hwnd) -or [LightspeakerManagedEdgeWindow]::IsIconic($hwnd))) {
    [void]$targetWindows.Add($hwnd)
  }
  return $true
}
[void][LightspeakerManagedEdgeWindow]::EnumWindows($callback, [IntPtr]::Zero)
if ($targetWindows.Count -ne 1) {
  [pscustomobject]@{ found = $false; visible = $false; minimized = $false; foreground = $false } | ConvertTo-Json -Compress
  exit 0
}
$targetWindow = $targetWindows[0]
[void][LightspeakerManagedEdgeWindow]::ShowWindowAsync($targetWindow, 9)
[void][LightspeakerManagedEdgeWindow]::SetForegroundWindow($targetWindow)
Start-Sleep -Milliseconds 75
$foreground = [LightspeakerManagedEdgeWindow]::GetForegroundWindow()
[pscustomobject]@{
  found = $true
  visible = [LightspeakerManagedEdgeWindow]::IsWindowVisible($targetWindow)
  minimized = [LightspeakerManagedEdgeWindow]::IsIconic($targetWindow)
  foreground = ($foreground -eq $targetWindow)
} | ConvertTo-Json -Compress
`;

function powershellPath(): string {
  const systemRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
  return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function parseNativeManagedWindowState(output: string): NativeManagedWindowState | undefined {
  try {
    const value = JSON.parse(output.trim()) as Record<string, unknown>;
    if (typeof value.found !== "boolean" || typeof value.visible !== "boolean" || typeof value.minimized !== "boolean" || typeof value.foreground !== "boolean") return undefined;
    return { found: value.found, visible: value.visible, minimized: value.minimized, foreground: value.foreground };
  } catch {
    return undefined;
  }
}

function encodeProfileMarker(profileRoot: string | undefined): string {
  if (profileRoot === undefined || profileRoot.length === 0) return "";
  return Buffer.from(profileRoot, "utf8").toString("base64");
}

/**
 * Restore only the top-level window of the browser using this launch's
 * private profile. Native focus can be
 * refused by Windows (for example while another application owns the
 * foreground lock), so this is best effort and never makes the browser task
 * fail.
 */
export function buildNativeManagedWindowScript(processId: number, profileRoot?: string): string {
  return NATIVE_WINDOW_SCRIPT
    .replace("__LIGHTSPEAKER_TARGET_PID__", String(processId))
    .replaceAll("__LIGHTSPEAKER_PROFILE_B64__", encodeProfileMarker(profileRoot));
}

export async function showOwnedManagedEdgeWindow(processId: number, signal?: AbortSignal, profileRoot?: string): Promise<NativeManagedWindowState | undefined> {
  if (process.platform !== "win32" || !Number.isSafeInteger(processId) || processId < 1 || processId > 0xffffffff) return undefined;
  signal?.throwIfAborted();
  const script = buildNativeManagedWindowScript(processId, profileRoot);
  const child = spawn(powershellPath(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    windowsHide: true,
    shell: false,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  const abort = (): void => { if (child.exitCode === null) child.kill(); };
  if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill();
        resolve(null);
      }, HELPER_TIMEOUT_MS);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
    });
    if (code !== 0) return undefined;
    return parseNativeManagedWindowState(output);
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
