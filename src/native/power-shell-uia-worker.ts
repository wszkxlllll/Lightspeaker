import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import type {
  NativeUiaWorker,
  NativeUiaWorkerRequest,
  NativeUiaWorkerRequestOptions,
  NativeUiaWorkerResponse,
} from "./contracts.js";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;

/**
 * The worker is a fixed, ASCII-only PowerShell program. A short static
 * bootstrap is passed as an encoded command; the hash-checked product script
 * and strict JSON request travel once on UTF-8 stdin. User/model strings are
 * never interpolated into PowerShell source or a command line. The script has
 * one entry point and no shell, file, process, desktop-enumeration, or
 * arbitrary-command operation.
 */
export const NATIVE_UIA_POWERSHELL_SCRIPT = String.raw`
$ErrorActionPreference = "Stop"
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-Utf8Json {
  param([object]$Value, [int]$Code = 0)
  $json = $Value | ConvertTo-Json -Compress -Depth 14
  $bytes = $utf8.GetBytes($json)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
  [Environment]::Exit($Code)
}

function Fail {
  param([string]$Code, [string]$Message)
  Write-Utf8Json ([ordered]@{ ok = $false; errorCode = $Code; message = $Message }) 2
}

function Bounded-Text {
  param([object]$Value, [int]$Maximum = 4096)
  if ($null -eq $Value) { return $null }
  $text = ([string]$Value) -replace '[\x00-\x1F\x7F]', ''
  if ([string]::IsNullOrWhiteSpace($text)) { return $null }
  $text = $text.Trim()
  if ($text.Length -gt $Maximum) { return $text.Substring(0, $Maximum) }
  return $text
}

function Sensitive-Name {
  param([string]$Name)
  if ([string]::IsNullOrWhiteSpace($Name)) { return $false }
  return $Name -match '(?i)(password|passwd|passcode|secret|token|credential|authorization|cookie|sessionid|csrf|api[_ -]?key|\u5bc6\u7801|\u53e3\u4ee4|\u4ee4\u724c|\u5bc6\u94a5)'
}

function Read-Rect {
  param([object]$Element)
  try {
    $rect = $Element.Current.BoundingRectangle
    if ($rect.IsEmpty) { return $null }
    return [ordered]@{
      x = [int][Math]::Round($rect.X)
      y = [int][Math]::Round($rect.Y)
      width = [int][Math]::Max(0, [Math]::Round($rect.Width))
      height = [int][Math]::Max(0, [Math]::Round($rect.Height))
    }
  } catch { return $null }
}

function Read-RuntimeId {
  param([object]$Element)
  try {
    $parts = @($Element.GetRuntimeId())
    if ($parts.Count -eq 0) { return $null }
    $value = ($parts -join '.')
    if ($value.Length -gt 1024) { return $null }
    return $value
  } catch { return $null }
}

function Read-Pattern {
  param([object]$Element, [object]$Pattern)
  try { return $Element.GetCurrentPattern($Pattern) } catch { return $null }
}

function Read-Element {
  param([object]$Element, [string]$ParentRuntimeId)
  $runtimeId = Read-RuntimeId $Element
  if ([string]::IsNullOrWhiteSpace($runtimeId)) { return $null }
  try {
    $role = ([string]$Element.Current.ControlType.ProgrammaticName) -replace '^ControlType\.', ''
    $name = Bounded-Text $Element.Current.Name 512
    $password = $false
    try { $password = [bool]$Element.Current.IsPassword } catch { $password = $false }
    $sensitive = $password -or (Sensitive-Name $name)
    $value = $null
    $selectedText = $null
    $valuePattern = Read-Pattern $Element ([System.Windows.Automation.ValuePattern]::Pattern)
    if ($null -ne $valuePattern -and -not $sensitive) {
      try { $value = Bounded-Text $valuePattern.Current.Value 4096 } catch { $value = $null }
    }
    $textPattern = Read-Pattern $Element ([System.Windows.Automation.TextPattern]::Pattern)
    if ($null -ne $textPattern -and -not $sensitive -and ($role -in @('Document', 'Text', 'Edit', 'DataItem'))) {
      try { $value = Bounded-Text $textPattern.DocumentRange.GetText(4096) 4096 } catch { }
      try {
        $selection = @($textPattern.GetSelection())
        if ($selection.Count -gt 0) { $selectedText = Bounded-Text $selection[0].GetText(2048) 2048 }
      } catch { }
    }
    $enabled = $true
    $offscreen = $false
    $focused = $false
    try { $enabled = [bool]$Element.Current.IsEnabled } catch { }
    try { $offscreen = [bool]$Element.Current.IsOffscreen } catch { }
    try { $focused = [bool]$Element.Current.HasKeyboardFocus } catch { }
    $actions = @('read')
    $scrollPattern = Read-Pattern $Element ([System.Windows.Automation.ScrollPattern]::Pattern)
    if ($null -ne $scrollPattern) { $actions += 'scroll' }
    if ($null -ne $textPattern) { $actions += 'selectText' }
    $automationId = $null
    if (-not $sensitive) { try { $automationId = Bounded-Text $Element.Current.AutomationId 256 } catch { } }
    $scroll = $null
    if ($null -ne $scrollPattern) {
      try { $scroll = [ordered]@{ horizontalPercent = [double]$scrollPattern.Current.HorizontalScrollPercent; verticalPercent = [double]$scrollPattern.Current.VerticalScrollPercent } } catch { }
    }
    $result = [ordered]@{
      runtimeId = $runtimeId
      role = $role
      enabled = $enabled
      offscreen = $offscreen
      focused = $focused
      actions = @($actions | Select-Object -Unique)
    }
    if ($null -ne $ParentRuntimeId) { $result.parentRuntimeId = $ParentRuntimeId }
    if ($null -ne $name) { $result.name = $name }
    if ($null -ne $automationId) { $result.automationId = $automationId }
    if ($null -ne $value) { $result.value = $value }
    if ($null -ne $selectedText) { $result.selectedText = $selectedText }
    if ($sensitive) { $result.sensitive = $true }
    $rect = Read-Rect $Element
    if ($null -ne $rect) { $result.rect = $rect }
    if ($null -ne $scroll) { $result.scroll = $scroll }
    return $result
  } catch { return $null }
}

function Read-Request {
  if ($null -eq $global:LightspeakerNativeUiaRequest) { throw 'request_missing' }
  return $global:LightspeakerNativeUiaRequest
}

function Open-Target {
  param([object]$Request)
  if ($null -eq $Request.target -or $null -eq $Request.target.pid -or $null -eq $Request.target.hwnd) { throw 'target_missing' }
  $targetPid = [int]$Request.target.pid
  if ($targetPid -lt 1) { throw 'target_pid_invalid' }
  $hwndNumber = [Int64]$Request.target.hwnd
  if ($hwndNumber -le 0) { throw 'target_hwnd_invalid' }
  $hwnd = [IntPtr]::new($hwndNumber)
  $owner = [uint32]0
  if (-not [LightspeakerNativeUiaWin32]::IsWindow($hwnd)) { throw 'window_not_found' }
  [void][LightspeakerNativeUiaWin32]::GetWindowThreadProcessId($hwnd, [ref]$owner)
  if ([int]$owner -ne $targetPid) { throw 'window_owner_changed' }
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if ($null -eq $root) { throw 'uia_root_unavailable' }
  try { if ([int]$root.Current.ProcessId -ne $targetPid) { throw 'uia_process_changed' } } catch { throw 'uia_root_unavailable' }
  return @{ hwnd = $hwnd; pid = $targetPid; root = $root }
}

function Walk-Elements {
  param([object]$Root, [int]$Limit = 256, [string]$FocusedRuntimeId)
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $queue = New-Object 'System.Collections.Generic.Queue[object]'
  $queue.Enqueue(@{ element = $Root; depth = 0; parent = $null })
  $seen = @{}
  $result = @()
  $complete = $true
  $visited = 0
  while ($queue.Count -gt 0) {
    if ($visited -ge $Limit) { $complete = $false; break }
    $item = $queue.Dequeue()
    $visited++
    if ($item.depth -gt 14) { $complete = $false; continue }
    $parsed = Read-Element $item.element $item.parent
    if ($null -eq $parsed) { continue }
    if ($seen.ContainsKey($parsed.runtimeId)) { continue }
    $seen[$parsed.runtimeId] = $true
    if ($null -eq $FocusedRuntimeId -or $parsed.runtimeId -eq $FocusedRuntimeId) { $result += $parsed }
    try {
      $child = $walker.GetFirstChild($item.element)
      $childCount = 0
      while ($null -ne $child -and $childCount -lt 512) {
        if ($visited + $queue.Count -ge $Limit) { $complete = $false; break }
        $queue.Enqueue(@{ element = $child; depth = $item.depth + 1; parent = $parsed.runtimeId })
        $child = $walker.GetNextSibling($child)
        $childCount++
      }
      if ($childCount -ge 512) { $complete = $false }
    } catch { $complete = $false }
  }
  if ($queue.Count -gt 0) { $complete = $false }
  return @{ elements = @($result); complete = $complete }
}

function Focused-Within {
  param([object]$Root)
  try {
    $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($null -eq $focused) { return $null }
    $rootHandle = $Root.Current.NativeWindowHandle
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $cursor = $focused
    for ($i = 0; $i -lt 16 -and $null -ne $cursor; $i++) {
      if ($cursor.Current.NativeWindowHandle -eq $rootHandle) { return $focused }
      $cursor = $walker.GetParent($cursor)
    }
  } catch { }
  return $null
}

function Observe-Target {
  param([object]$Request, [object]$Target, [string]$QueryOverride)
  $scope = if ([string]$Request.scope -eq 'focused') { 'focused' } else { 'window' }
  $focusedElement = $null
  $focusedRuntimeId = $null
  if ($scope -eq 'focused') {
    $focusedElement = Focused-Within $Target.root
    if ($null -ne $focusedElement) { $focusedRuntimeId = Read-RuntimeId $focusedElement }
  }
  $walk = Walk-Elements $Target.root 256 $focusedRuntimeId
  $all = @($walk.elements)
  $query = $QueryOverride
  if ($null -eq $query -and $null -ne $Request.query) { $query = Bounded-Text $Request.query 256 }
  $candidates = @()
  foreach ($element in $all) {
    $match = $true
    if (-not [string]::IsNullOrWhiteSpace($query)) {
      $needle = ([string]$query).ToLowerInvariant()
      $haystack = (([string]$element.name) + [Environment]::NewLine + ([string]$element.value) + [Environment]::NewLine + ([string]$element.selectedText)).ToLowerInvariant()
      $match = $haystack.Contains($needle)
    }
    if ($match) { $candidates += $element }
  }
  $offset = 0
  $limit = 96
  try { if ($null -ne $Request.offset) { $offset = [Math]::Max(0, [int]$Request.offset) }; if ($null -ne $Request.limit) { $limit = [Math]::Max(1, [Math]::Min(96, [int]$Request.limit)) } } catch { throw 'pagination_invalid' }
  if ($offset -gt 4096) { throw 'pagination_invalid' }
  $selected = @($candidates | Select-Object -Skip $offset -First $limit)
  $lines = @()
  foreach ($element in $selected) {
    if ($null -ne $element.name) { $lines += $element.name }
    if ($null -ne $element.value -and $element.value -ne $element.name) { $lines += $element.value }
    if ($null -ne $element.selectedText) { $lines += $element.selectedText }
  }
  $title = $null
  try { $title = Bounded-Text $Target.root.Current.Name 256 } catch { }
  return [ordered]@{
    operation = 'observe'
    target = [ordered]@{ pid = $Target.pid; hwnd = $Target.hwnd.ToInt64().ToString([Globalization.CultureInfo]::InvariantCulture) }
    title = $title
    text = (($lines -join [Environment]::NewLine) | ForEach-Object { Bounded-Text $_ 16000 })
    textLength = (($lines -join [Environment]::NewLine).Length)
    textComplete = $walk.complete
    elements = $selected
    complete = $walk.complete
    scope = $scope
    query = $query
    offset = $offset
    limit = $limit
    totalCandidateCount = $candidates.Count
    matchingCandidateCount = $candidates.Count
    hasMore = (-not $walk.complete) -or ($offset + $selected.Count -lt $candidates.Count)
    focusedRuntimeId = $focusedRuntimeId
  }
}

function Find-Element {
  param([object]$Root, [string]$RuntimeId)
  if ([string]::IsNullOrWhiteSpace($RuntimeId) -or $RuntimeId.Length -gt 1024) { throw 'runtime_id_invalid' }
  $walk = Walk-Elements $Root 256 $null
  foreach ($element in $walk.elements) {
    if ($element.runtimeId -eq $RuntimeId) {
      $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
      $queue = New-Object 'System.Collections.Generic.Queue[object]'
      $queue.Enqueue($Root)
      $visited = 0
      while ($queue.Count -gt 0 -and $visited -lt 256) {
        $candidate = $queue.Dequeue()
        $visited++
        if ((Read-RuntimeId $candidate) -eq $RuntimeId) { return $candidate }
        try {
          $child = $walker.GetFirstChild($candidate)
          $count = 0
          while ($null -ne $child -and $count -lt 512) {
            if ($visited + $queue.Count -ge 256) { break }
            $queue.Enqueue($child)
            $child = $walker.GetNextSibling($child)
            $count++
          }
        } catch { }
      }
    }
  }
  throw 'runtime_id_not_found'
}

function Confirm-ExpectedElement {
  param([object]$Element, [object]$Expected)
  if ($null -eq $Expected) { return }
  $current = Read-Element $Element $null
  if ($null -eq $current) { throw 'target_fingerprint_changed' }
  if ([string]$current.role -ne [string]$Expected.role) { throw 'target_fingerprint_changed' }
  foreach ($field in @('name', 'value')) {
    $expectedProperty = $Expected.PSObject.Properties[$field]
    if ($null -ne $expectedProperty -and [string]$current.$field -ne [string]$expectedProperty.Value) { throw 'target_fingerprint_changed' }
  }
  if ([bool]$current.enabled -ne [bool]$Expected.enabled -or [bool]$current.offscreen -ne [bool]$Expected.offscreen) { throw 'target_fingerprint_changed' }
}

function Scroll-Target {
  param([object]$Request, [object]$Target)
  $before = Observe-Target $Request $Target $null
  $element = $Target.root
  if ($null -ne $Request.runtimeId) { $element = Find-Element $Target.root ([string]$Request.runtimeId) }
  Confirm-ExpectedElement $element $Request.expected
  $scrolled = $false
  if ($Request.intoView -eq $true -and $null -ne $Request.runtimeId) {
    $itemPattern = Read-Pattern $element ([System.Windows.Automation.ScrollItemPattern]::Pattern)
    if ($null -eq $itemPattern) { throw 'scroll_into_view_unavailable' }
    $itemPattern.ScrollIntoView()
    $scrolled = $true
  } else {
    $pattern = Read-Pattern $element ([System.Windows.Automation.ScrollPattern]::Pattern)
    if ($null -eq $pattern) { throw 'scroll_pattern_unavailable' }
    $horizontal = [System.Windows.Automation.ScrollAmount]::NoAmount
    $vertical = [System.Windows.Automation.ScrollAmount]::NoAmount
    $dx = 0.0; $dy = 0.0
    try { if ($null -ne $Request.deltaX) { $dx = [double]$Request.deltaX }; if ($null -ne $Request.deltaY) { $dy = [double]$Request.deltaY } } catch { throw 'scroll_delta_invalid' }
    if ($dx -gt 0) { $horizontal = [System.Windows.Automation.ScrollAmount]::LargeIncrement } elseif ($dx -lt 0) { $horizontal = [System.Windows.Automation.ScrollAmount]::LargeDecrement }
    if ($dy -gt 0) { $vertical = [System.Windows.Automation.ScrollAmount]::LargeIncrement } elseif ($dy -lt 0) { $vertical = [System.Windows.Automation.ScrollAmount]::LargeDecrement }
    if ($horizontal -eq [System.Windows.Automation.ScrollAmount]::NoAmount -and $vertical -eq [System.Windows.Automation.ScrollAmount]::NoAmount) { throw 'scroll_delta_invalid' }
    $pattern.Scroll($horizontal, $vertical)
    $scrolled = $true
  }
  $after = Observe-Target $Request $Target $null
  return [ordered]@{ operation = 'scroll'; target = [ordered]@{ pid = $Target.pid; hwnd = $Target.hwnd.ToInt64().ToString([Globalization.CultureInfo]::InvariantCulture) }; runtimeId = $Request.runtimeId; before = $before; after = $after; delivered = $scrolled }
}

function Select-Text {
  param([object]$Request, [object]$Target)
  $before = Observe-Target $Request $Target $null
  $element = Find-Element $Target.root ([string]$Request.runtimeId)
  Confirm-ExpectedElement $element $Request.expected
  $pattern = Read-Pattern $element ([System.Windows.Automation.TextPattern]::Pattern)
  if ($null -eq $pattern) { throw 'text_pattern_unavailable' }
  $selected = $null
  if ($null -ne $Request.text -and -not [string]::IsNullOrEmpty([string]$Request.text)) {
    $range = $pattern.DocumentRange.FindText([string]$Request.text, $false, $true)
    if ($null -eq $range) { throw 'text_not_found' }
    $range.Select()
    $selected = $range.GetText(2048)
  } else {
    $ranges = @($pattern.GetSelection())
    if ($ranges.Count -gt 0) { $selected = $ranges[0].GetText(2048) }
  }
  $after = Observe-Target $Request $Target $null
  return [ordered]@{ operation = 'selectText'; target = [ordered]@{ pid = $Target.pid; hwnd = $Target.hwnd.ToInt64().ToString([Globalization.CultureInfo]::InvariantCulture) }; runtimeId = $Request.runtimeId; selectedText = (Bounded-Text $selected 2048); before = $before; after = $after; delivered = $true }
}

try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class LightspeakerNativeUiaWin32 {
  [DllImport("user32.dll", SetLastError=true)] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError=true)] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
}
"@
  $request = Read-Request
  $target = Open-Target $request
  $operation = [string]$request.operation
  if ($operation -eq 'observe') { Write-Utf8Json ([ordered]@{ ok = $true; result = (Observe-Target $request $target $null) }) }
  if ($operation -eq 'scroll') { Write-Utf8Json ([ordered]@{ ok = $true; result = (Scroll-Target $request $target) }) }
  if ($operation -eq 'selectText') { Write-Utf8Json ([ordered]@{ ok = $true; result = (Select-Text $request $target) }) }
  throw 'operation_not_supported'
} catch {
  $message = ([string]$_.Exception.Message)
  if ([string]::IsNullOrWhiteSpace($message)) { $message = 'native_uia_failed' }
  Fail $message $message
}
`;

const NATIVE_UIA_SCRIPT_SHA256 = createHash("sha256").update(NATIVE_UIA_POWERSHELL_SCRIPT, "utf8").digest("hex");

/** Small static launcher; only the hash-checked product script and JSON data arrive on stdin. */
export const NATIVE_UIA_POWERSHELL_BOOTSTRAP = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$expectedScriptHash = '${NATIVE_UIA_SCRIPT_SHA256}'
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$inputText = $reader.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($inputText) -or $inputText.Length -gt 262144) { throw 'native_uia_payload_invalid' }
$payload = $inputText | ConvertFrom-Json
$names = @($payload.PSObject.Properties | ForEach-Object { $_.Name })
if ($names.Count -ne 2 -or $names -notcontains 'script' -or $names -notcontains 'request') { throw 'native_uia_payload_shape_invalid' }
if ($payload.script -isnot [string] -or [string]::IsNullOrWhiteSpace($payload.script)) { throw 'native_uia_script_invalid' }
if ($null -eq $payload.request -or $payload.request -is [System.Array] -or $payload.request -isnot [pscustomobject]) { throw 'native_uia_request_invalid' }
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $digest = $sha.ComputeHash($utf8.GetBytes([string]$payload.script))
} finally {
  $sha.Dispose()
}
$actualScriptHash = ([BitConverter]::ToString($digest) -replace '-', '').ToLowerInvariant()
if ($actualScriptHash -ne $expectedScriptHash) { throw 'native_uia_script_hash_mismatch' }
$global:LightspeakerNativeUiaRequest = $payload.request
& ([ScriptBlock]::Create([string]$payload.script))
`;

export interface PowerShellNativeUiaWorkerOptions {
  readonly powershellPath?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

/** Executes only the fixed worker above; it never accepts a script argument. */
export class PowerShellNativeUiaWorker implements NativeUiaWorker {
  private readonly powershellPath: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private closed = false;
  private readonly children = new Set<ChildProcessWithoutNullStreams>();
  private readonly encodedBootstrap: string;

  public constructor(options: PowerShellNativeUiaWorkerOptions = {}) {
    const systemRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    this.powershellPath = options.powershellPath?.trim() || join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    this.timeoutMs = bounded(options.timeoutMs, 100, 30_000, DEFAULT_TIMEOUT_MS);
    this.maxOutputBytes = bounded(options.maxOutputBytes, 8_192, 8 * 1024 * 1024, DEFAULT_MAX_OUTPUT_BYTES);
    this.encodedBootstrap = Buffer.from(NATIVE_UIA_POWERSHELL_BOOTSTRAP, "utf16le").toString("base64");
  }

  public async request(request: NativeUiaWorkerRequest, options: NativeUiaWorkerRequestOptions = {}): Promise<NativeUiaWorkerResponse> {
    if (this.closed) throw new Error("NATIVE_UIA_WORKER_CLOSED");
    const timeoutMs = bounded(options.timeoutMs, 100, 30_000, this.timeoutMs);
    options.signal?.throwIfAborted();
    if (this.closed) throw new Error("NATIVE_UIA_WORKER_CLOSED");
    const input = Buffer.from(JSON.stringify({ script: NATIVE_UIA_POWERSHELL_SCRIPT, request }), "utf8");
    if (input.length > 262_144) throw new Error("NATIVE_UIA_INPUT_LIMIT");
    const child = spawn(this.powershellPath, ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", this.encodedBootstrap], {
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.children.add(child);
    return new Promise<NativeUiaWorkerResponse>((resolve, reject) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let outputBytes = 0;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abort = (): void => finish(undefined, options.signal?.reason instanceof Error ? options.signal.reason : new Error("NATIVE_UIA_ABORTED"));
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        this.children.delete(child);
      };
      const finish = (value: NativeUiaWorkerResponse | undefined, error?: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error !== undefined) reject(error);
        else if (value === undefined) reject(new Error("NATIVE_UIA_WORKER_EMPTY"));
        else resolve(value);
      };
      const append = (bucket: Buffer[], chunk: Buffer): void => {
        outputBytes += chunk.length;
        if (outputBytes > this.maxOutputBytes) {
          finish(undefined, new Error("NATIVE_UIA_OUTPUT_LIMIT"));
          try { child.kill(); } catch { /* already exited */ }
          return;
        }
        bucket.push(chunk);
      };
      child.stdout.on("data", (chunk: Buffer | string) => append(stdout, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.stderr.on("data", (chunk: Buffer | string) => append(stderr, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.once("error", error => finish(undefined, error));
      child.once("close", code => {
        if (settled) return;
        const output = Buffer.concat(stdout).toString("utf8").trim();
        if (output.length === 0) {
          const detail = Buffer.concat(stderr).toString("utf8").trim().slice(0, 512);
          finish(undefined, new Error(detail || "NATIVE_UIA_WORKER_EXIT_" + String(code ?? "unknown")));
          return;
        }
        try {
          const parsed = JSON.parse(output) as NativeUiaWorkerResponse;
          finish(parsed);
        } catch {
          finish(undefined, new Error("NATIVE_UIA_WORKER_INVALID_JSON"));
        }
      });
      options.signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => {
        finish(undefined, new Error("NATIVE_UIA_WORKER_TIMEOUT"));
        try { child.kill(); } catch { /* already exited */ }
      }, timeoutMs);
      child.stdin.once("error", error => finish(undefined, error));
      child.stdin.end(input);
    });
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const child of this.children) {
      try { child.kill(); } catch { /* already exited */ }
    }
    this.children.clear();
  }
}

function bounded(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError("native worker option is outside its bound");
  return value;
}
