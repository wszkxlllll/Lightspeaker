import { spawn } from "node:child_process";

const FOREGROUND_SCRIPT = "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class LightspeakerForeground { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); }'; [LightspeakerForeground]::GetForegroundWindow().ToInt64()";

/** Read the exact Win32 foreground HWND through a fixed, hidden helper. */
export async function readForegroundWindow(signal?: AbortSignal): Promise<number> {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", FOREGROUND_SCRIPT], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  const abort = (): void => { if (child.exitCode === null) child.kill(); };
  if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (exitCode) => resolve(exitCode));
    });
    if (code !== 0) throw new Error("CUA_FOREGROUND_HELPER_FAILED");
    const value = Number(output.trim());
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("CUA_FOREGROUND_HANDLE_INVALID");
    return value;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
