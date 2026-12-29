@echo off
setlocal
node "%~dp0host.mjs" --uninstall
echo Dual Ring Monitor launch flag removed. You may now delete "%~dp0".
