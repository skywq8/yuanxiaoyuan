Option Explicit
Dim shell, fso, repoDir, nodeExe, cmd
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

repoDir = "d:\MySoftware\23year2_30\yuan-active"
nodeExe = "node"

If fso.FileExists(repoDir & "\tools\sync-gdrive.mjs") Then
  shell.CurrentDirectory = repoDir
  cmd = "cmd /c " & nodeExe & " """ & repoDir & "\tools\sync-gdrive.mjs"" --watch"
  shell.Run cmd, 0, False
End If
