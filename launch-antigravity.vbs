Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

pluginDir = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = fso.BuildPath(pluginDir, "antigravity-effort-plugin.mjs")

shell.Run "node """ & scriptPath & """ --launch", 0, False
