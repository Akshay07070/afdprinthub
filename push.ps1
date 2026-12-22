param([string]$msg = "Update Print Desk")
node --check server.js
if ($LASTEXITCODE -ne 0) {
  Write-Host "Syntax error! Push roka gaya." -ForegroundColor Red
  exit 1
}
git add .gitignore server.js index.html package.json package-lock.json
git status -s
git commit -m $msg
git push origin main
Write-Host "Pushed! Hostinger 1-2 min me auto-deploy kar dega." -ForegroundColor Green
