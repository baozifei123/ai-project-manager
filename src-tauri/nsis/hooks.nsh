!macro NSIS_HOOK_PREINSTALL
  ; Release file locks held by MCP server child processes (spawned by T3 Code / Claude Code / AGY)
  ; so overwriting ai-pm-mcp.exe never prompts "Error opening file for writing".
  nsExec::ExecToLog 'taskkill /F /IM ai-pm-mcp.exe'
  Pop $0
  Sleep 300
!macroend

!macro NSIS_HOOK_POSTINSTALL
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
  Delete "$PROFILE\.local\bin\aipm.exe"
!macroend
