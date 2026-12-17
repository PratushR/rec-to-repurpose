@echo off
rem Builds the two Windows helpers with the C# compiler that ships in every Windows. Run: npm run helpers
setlocal
set FW=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319
set MD=%WINDIR%\System32\WinMetadata
cd /d "%~dp0"
if not exist bin mkdir bin
"%FW%\csc.exe" -nologo -optimize -out:bin\mic-users.exe mic-users.cs || exit /b 1
"%FW%\csc.exe" -nologo -optimize -out:bin\cam-users.exe cam-users.cs || exit /b 1
"%FW%\csc.exe" -nologo -optimize -out:bin\cam-share.exe -r:%MD%\Windows.Foundation.winmd -r:%MD%\Windows.Media.winmd -r:%MD%\Windows.Storage.winmd -r:%MD%\Windows.Devices.winmd -r:%MD%\Windows.Graphics.winmd -r:%MD%\Windows.UI.winmd -r:%FW%\System.Runtime.WindowsRuntime.dll -r:%FW%\System.Runtime.dll -r:%FW%\System.Runtime.InteropServices.WindowsRuntime.dll cam-share.cs || exit /b 1
echo helpers built
