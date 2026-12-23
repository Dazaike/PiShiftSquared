@echo off
start "" conhost.exe --headless powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0webchat\native.ps1"
