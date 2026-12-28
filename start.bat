@echo off
title Just Vet Attendance
echo Starting Just Vet Attendance on http://localhost:8000
start "" http://localhost:8000
python -m http.server 8000
pause
