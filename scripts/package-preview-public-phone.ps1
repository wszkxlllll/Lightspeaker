function Write-DailyPublicPhoneScript([string]$Path) {
  $text = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
  $marker = '$ErrorActionPreference = ''Stop'''
  $entry = $marker + [Environment]::NewLine + '$env:LIGHTSPEAKER_OPENAI_KEY_NAME = ''OPENAI_API_KEY3''' + [Environment]::NewLine + '$env:LIGHTSPEAKER_PUBLIC_WEB_DIRECT_FALLBACK = ''1'''
  $text = $text.Replace($marker, $entry)
  [IO.File]::WriteAllText($Path, $text, [Text.UTF8Encoding]::new($true))
}
