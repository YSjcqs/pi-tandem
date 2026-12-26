@ECHO off
SETLOCAL
REM Windows launcher for pi-tandem headless CLI; add this directory to PATH to run "tandem checkin --all".
node "%~dp0tandem.mjs" %*
EXIT /B %ERRORLEVEL%
