# 光语者 CUA 窗口选择器（Windows PowerShell 5.1）
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
try { [System.Windows.Forms.Application]::SetHighDpiMode([System.Windows.Forms.HighDpiMode]::PerMonitorV2) } catch { }
[System.Windows.Forms.Application]::EnableVisualStyles()
try { [System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false) } catch { }

$nativeSource = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public sealed class LightspeakerWindowRow {
  public ulong Hwnd;
  public int Pid;
  public string Title;
  public string ClassName;
  public int Left;
  public int Top;
  public int Width;
  public int Height;
}

public static class LightspeakerWindowPickerNative {
  private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);
  [DllImport("user32.dll")] private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int length);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hwnd, int command);
  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public static List<LightspeakerWindowRow> Enumerate(int ownPid) {
    var rows = new List<LightspeakerWindowRow>();
    EnumWindows((hwnd, unused) => {
      if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      if (pid == 0 || pid == (uint)ownPid) return true;
      var title = ReadText(hwnd, false);
      if (String.IsNullOrWhiteSpace(title)) return true;
      RECT rect; if (!GetWindowRect(hwnd, out rect)) return true;
      if (rect.Right <= rect.Left || rect.Bottom <= rect.Top) return true;
      rows.Add(new LightspeakerWindowRow {
        Hwnd = unchecked((ulong)hwnd.ToInt64()), Pid = unchecked((int)pid),
        Title = title.Trim(), ClassName = ReadText(hwnd, true),
        Left = rect.Left, Top = rect.Top, Width = rect.Right - rect.Left, Height = rect.Bottom - rect.Top
      });
      return true;
    }, IntPtr.Zero);
    return rows;
  }

  public static ulong Foreground() { return unchecked((ulong)GetForegroundWindow().ToInt64()); }
  public static bool Activate(ulong hwnd) {
    var handle = new IntPtr(unchecked((long)hwnd));
    ShowWindow(handle, 9);
    return SetForegroundWindow(handle);
  }
  public static bool IsUsable(ulong hwnd, int pid) {
    var handle = new IntPtr(unchecked((long)hwnd));
    uint actualPid; GetWindowThreadProcessId(handle, out actualPid);
    return IsWindow(handle) && IsWindowVisible(handle) && !IsIconic(handle) && actualPid == (uint)pid;
  }
  private static string ReadText(IntPtr hwnd, bool className) {
    var buffer = new StringBuilder(512);
    if (className) GetClassName(hwnd, buffer, buffer.Capacity); else GetWindowText(hwnd, buffer, buffer.Capacity);
    return buffer.ToString();
  }
}
"@
Add-Type -TypeDefinition $nativeSource -Language CSharp

function Get-ReadableAppName([int]$processId) {
  try {
    $process = Get-Process -Id $processId -ErrorAction Stop
    try {
      $description = [string]$process.MainModule.FileVersionInfo.FileDescription
      if (-not [string]::IsNullOrWhiteSpace($description)) { return $description.Trim() }
    } catch { }
    return $process.ProcessName
  } catch { return '未知应用' }
}

function Get-WindowRows {
  $native = [LightspeakerWindowPickerNative]::Enumerate($PID)
  $result = @()
  foreach ($row in $native) {
    $appName = Get-ReadableAppName ([int]$row.Pid)
    $result += [pscustomobject]@{
      Pid = [int]$row.Pid
      WindowId = [string]$row.Hwnd
      AppName = [string]$appName
      Title = [string]$row.Title
      DisplayName = if ($appName -eq $row.Title) { [string]$appName } else { "{0} — {1}" -f $appName, $row.Title }
    }
  }
  return @($result)
}

$script:rows = Get-WindowRows
$form = New-Object System.Windows.Forms.Form
$form.Text = '光语者：选择要授权的窗口'
$form.Width = 900; $form.Height = 620; $form.MinimumSize = New-Object System.Drawing.Size(640, 460)
$form.StartPosition = 'CenterScreen'; $form.FormBorderStyle = 'Sizable'
$form.MaximizeBox = $true; $form.MinimizeBox = $false; $form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::Dpi
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
$form.AccessibleName = '光语者窗口授权'
$form.AccessibleDescription = '选择一个窗口后，使用 Tab 键移动到授权按钮；未选择窗口不会授权。按 Esc 取消。'

$title = New-Object System.Windows.Forms.Label
$title.Text = '请选择一个当前可见的应用窗口。授权范围只包含这个窗口，不会自动选择其他窗口。'
$title.Dock = 'Top'; $title.Height = 42; $title.Padding = New-Object System.Windows.Forms.Padding(14, 12, 14, 4)
$form.Controls.Add($title)

$list = New-Object System.Windows.Forms.ListBox
$list.Dock = 'Fill'; $list.Margin = New-Object System.Windows.Forms.Padding(14, 4, 14, 4)
$list.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 11)
$list.IntegralHeight = $false
$list.TabIndex = 0; $list.TabStop = $true
$list.AccessibleName = '可授权窗口列表'
$list.AccessibleDescription = '使用上、下箭头选择窗口；按 Tab 键移动到取消或授权按钮。未选择窗口时不会授权。'
$form.Controls.Add($list)

$coordinateHint = New-Object System.Windows.Forms.Label
$coordinateHint.Text = '可在此窗口按画面点击和输入，包括无法识别控件的位置。只选择你信任的窗口。'
$coordinateHint.Dock = 'Bottom'; $coordinateHint.Height = 48; $coordinateHint.Padding = New-Object System.Windows.Forms.Padding(14, 8, 14, 4)
$form.Controls.Add($coordinateHint)

$buttons = New-Object System.Windows.Forms.FlowLayoutPanel
$buttons.Dock = 'Bottom'; $buttons.Height = 58; $buttons.FlowDirection = [System.Windows.Forms.FlowDirection]::RightToLeft
$buttons.WrapContents = $false; $buttons.Padding = New-Object System.Windows.Forms.Padding(10, 8, 12, 8); $buttons.TabStop = $false
$form.Controls.Add($buttons)

$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = '取消'; $cancel.AutoSize = $true; $cancel.MinimumSize = New-Object System.Drawing.Size(90, 32); $cancel.TabIndex = 1; $cancel.AccessibleName = '取消窗口授权'; $cancel.AccessibleDescription = '取消并且不启动 Host。'
$windowOnly = New-Object System.Windows.Forms.Button
$windowOnly.Text = '仅授权窗口'; $windowOnly.AutoSize = $true; $windowOnly.MinimumSize = New-Object System.Drawing.Size(130, 32); $windowOnly.TabIndex = 2; $windowOnly.AccessibleName = '仅授权所选窗口'; $windowOnly.AccessibleDescription = '只允许控件级窗口操作，不允许画面坐标操作。'
$authorize = New-Object System.Windows.Forms.Button
$authorize.Text = '授权此窗口和坐标操作'; $authorize.AutoSize = $true; $authorize.MinimumSize = New-Object System.Drawing.Size(190, 32); $authorize.TabIndex = 3; $authorize.AccessibleName = '授权所选窗口和坐标操作'; $authorize.AccessibleDescription = '允许所选窗口的控件操作以及画面坐标操作。'
$buttons.Controls.Add($cancel); $buttons.Controls.Add($windowOnly); $buttons.Controls.Add($authorize)

foreach ($row in $script:rows) { [void]$list.Items.Add($row.DisplayName) }
$result = $null

function Finish-Authorization([bool]$allowCoordinates) {
  $index = $list.SelectedIndex
  if ($index -lt 0 -or $index -ge $script:rows.Count) {
    [System.Windows.Forms.MessageBox]::Show('请先选择一个窗口。', '光语者') | Out-Null
    return
  }
  $target = $script:rows[$index]
  $form.Hide()
  [void][LightspeakerWindowPickerNative]::Activate([UInt64]$target.WindowId)
  Start-Sleep -Milliseconds 180
  $usable = [LightspeakerWindowPickerNative]::IsUsable([UInt64]$target.WindowId, [int]$target.Pid)
  $foreground = [LightspeakerWindowPickerNative]::Foreground()
  if (-not $usable -or [string]$foreground -ne [string]$target.WindowId) {
    $form.Show(); $form.Activate()
    [System.Windows.Forms.MessageBox]::Show('所选窗口当前无法激活或已关闭，请重新选择。', '光语者') | Out-Null
    return
  }
  $script:result = [pscustomobject]@{
    ok = $true
    pid = [int]$target.Pid
    windowId = [string]$target.WindowId
    displayName = [string]$target.DisplayName
    processName = [string]$target.AppName
    allowCoordinateInput = $allowCoordinates
    foregroundVerified = $true
  }
  $form.Close()
}

$cancel.Add_Click({ $form.Close() })
$windowOnly.Add_Click({ Finish-Authorization $false })
$authorize.Add_Click({ Finish-Authorization $true })
$form.CancelButton = $cancel
$form.Add_Shown({ $form.Activate(); $list.Focus() })
[void]$form.ShowDialog()
if ($null -eq $result) { [pscustomobject]@{ ok = $false; reason = 'cancelled' } | ConvertTo-Json -Compress; exit 3 }
$result | ConvertTo-Json -Compress
