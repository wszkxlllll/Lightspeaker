import { spawn } from "node:child_process";
import { join } from "node:path";

export interface NativeManagedWindowState {
  readonly found: boolean;
  readonly visible: boolean;
  readonly minimized: boolean;
  readonly foreground: boolean;
}

const HELPER_TIMEOUT_MS = 2_000;

// This helper receives only the PID of the Edge process that this Host
// spawned.  It never accepts a title, path, or arbitrary HWND from a caller.
// The PID check is repeated inside EnumWindows before any window operation.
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
$targetWindows = [System.Collections.Generic.List[System.IntPtr]]::new()
$callback = [LightspeakerManagedEdgeWindow+EnumWindowsProc]{
  param([IntPtr]$hwnd, [IntPtr]$lparam)
  $owner = [uint32]0
  [void][LightspeakerManagedEdgeWindow]::GetWindowThreadProcessId($hwnd, [ref]$owner)
  if ($owner -eq $targetProcessId -and [LightspeakerManagedEdgeWindow]::IsWindow($hwnd) -and ([LightspeakerManagedEdgeWindow]::IsWindowVisible($hwnd) -or [LightspeakerManagedEdgeWindow]::IsIconic($hwnd))) {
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

/**
 * Restore and foreground only the top-level window owned by one spawned Edge
 * process.  Native focus can be refused by Windows (for example while another
 * application owns the foreground lock), so this is best effort and never
 * makes the browser task fail.
 */
export async function showOwnedManagedEdgeWindow(processId: number, signal?: AbortSignal): Promise<NativeManagedWindowState | undefined> {
  if (process.platform !== "win32" || !Number.isSafeInteger(processId) || processId < 1 || processId > 0xffffffff) return undefined;
  signal?.throwIfAborted();
  const script = NATIVE_WINDOW_SCRIPT.replace("__LIGHTSPEAKER_TARGET_PID__", String(processId));
  const child = spawn(powershellPath(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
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
