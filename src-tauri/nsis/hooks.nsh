!macro NSIS_HOOK_PREINSTALL
  ; Cleanly terminate any legacy ai-pm-mcp.exe left running from older installs before upgrading.
  nsExec::ExecToLog 'taskkill /F /IM ai-pm-mcp.exe'
  Pop $0
  Sleep 300
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Remove deprecated ai-pm-mcp.exe if present from a prior installation.
  Delete "$INSTDIR\ai-pm-mcp.exe"
  ; Install aipm.exe CLI shim into %USERPROFILE%\.local\bin (pure ASCII path) and ensure it is in user PATH.
  CreateDirectory "$PROFILE\.local\bin"
  CopyFiles /SILENT "$INSTDIR\aipm.exe" "$PROFILE\.local\bin\aipm.exe"
  nsExec::ExecToLog `powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$d = Join-Path $$env:USERPROFILE '.local\bin'; $$p = [Environment]::GetEnvironmentVariable('Path', 'User'); if (-not $$p) { $$p = '' }; $$parts = $$p -split ';' | Where-Object { $$_ -ne '' }; if (-not ($$parts | Where-Object { $$_.TrimEnd('\').ToLowerInvariant() -eq $$d.TrimEnd('\').ToLowerInvariant() })) { [Environment]::SetEnvironmentVariable('Path', (($$parts + $$d) -join ';'), 'User') }"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog 'taskkill /F /IM ai-pm-mcp.exe'
  Pop $0
  Sleep 300
  Delete "$INSTDIR\ai-pm-mcp.exe"
  Delete "$PROFILE\.local\bin\aipm.exe"
!macroend
