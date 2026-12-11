@echo off
setlocal
 title V11 Disparador de E-mail - Backend
cd /d "%~dp0backend"

where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js nao foi encontrado.
  echo Instale o Node.js 22 ou superior e tente novamente.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Preparando o backend pela primeira vez...
  call npm.cmd install
  if errorlevel 1 goto :erro
)

if not exist "dist\server.js" (
  echo Compilando o backend pela primeira vez...
  call npm.cmd run build
  if errorlevel 1 goto :erro
)

echo.
echo Backend iniciado em http://localhost:3000
 echo Mantenha esta janela aberta enquanto usar o disparador.
echo Para encerrar, pressione Ctrl+C.
echo.
call npm.cmd start
if errorlevel 1 goto :erro
exit /b 0

:erro
echo.
echo O backend nao conseguiu iniciar. Leia a mensagem acima.
pause
exit /b 1
