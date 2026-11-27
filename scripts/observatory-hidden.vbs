Option Explicit
Dim shell, files, repo, entry
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
repo = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
shell.CurrentDirectory = repo
entry = files.BuildPath(repo, "scripts\launch.mjs")
shell.Run "node.exe " & Chr(34) & entry & Chr(34), 0, False
