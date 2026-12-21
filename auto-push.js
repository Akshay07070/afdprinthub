const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const ROOT = __dirname;
const WATCH_FILES = ['index.html', 'server.js', '.gitignore'];
let timer = null;
let pushing = false;

function runGitPush(changedFile) {
  if (pushing) return;
  pushing = true;

  const msg = `Auto update ${changedFile} (${new Date().toISOString()})`;
  const cmd = `git add index.html server.js .gitignore && git diff --cached --quiet || (git commit -m "${msg}" && git push origin main)`;

  exec(cmd, { cwd: ROOT }, (err, stdout, stderr) => {
    pushing = false;
    if (err) {
      console.error('Git push error:', stderr || err.message);
      return;
    }
    if (stdout.trim()) console.log(stdout.trim());
    console.log(`GitHub par push ho gaya: ${changedFile}`);
  });
}

for (const file of WATCH_FILES) {
  const fullPath = path.join(ROOT, file);
  if (!fs.existsSync(fullPath)) continue;

  fs.watch(fullPath, () => {
    clearTimeout(timer);
    timer = setTimeout(() => runGitPush(file), 3000);
  });
}

console.log('Auto-push chalu hai (watching: index.html, server.js, .gitignore)...');
