@echo off
pushd "%~dp0"
git --version >nul 2>&1
if errorlevel 1 (
    echo Git is not installed on this system.
    echo Install it from https://git-scm.com/downloads
    goto end
)

if not exist .git (
    echo This Multihog installation is not a Git clone.
    goto end
)

git rev-parse --symbolic-full-name @{upstream} 2>nul | findstr /b /l "refs/remotes/origin/" >nul
if errorlevel 1 (
    echo Check out a Multihog branch that tracks origin before updating.
    goto end
)

git pull --ff-only origin
if errorlevel 1 (
    echo Could not fast-forward the Multihog installation. Review the Git output above before updating.
    goto end
)

set NODE_ENV=production
call npm install --no-save --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts
node server.js %*
:end
pause
popd
