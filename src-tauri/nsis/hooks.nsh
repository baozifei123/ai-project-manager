!macro NSIS_HOOK_PREINSTALL
  ; Release file locks held by MCP server child processes (spawned by T3 Code / Claude Code / AGY)
  ; so overwriting ai-pm-mcp.exe never prompts "Error opening file for writing".
  nsExec::ExecToLog 'taskkill /F /IM ai-pm-mcp.exe'
  Pop $0
  Sleep 300
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog 'taskkill /F /IM ai-pm-mcp.exe'
  Pop $0
  Sleep 300
!macroend
