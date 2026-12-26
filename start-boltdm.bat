@echo off
title BoltDM — Zero-Merge Download Manager
cd /d "%~dp0"
start "" "http://127.0.0.1:6809"
node src/server.js
pause
