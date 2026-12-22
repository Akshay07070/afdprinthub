const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const BACKEND_URL = (process.env.SITE_BASE_URL || 'https://hostingersite.com').trim().replace(/\/+$/, '');
const GITHUB_ORIGIN = (process.env.GITHUB_ORIGIN || 'https://github.io').trim().replace(/\/+$/, '');
const ALLOWED_ORIGINS = new Set([GITHUB_ORIGIN, BACKEND_URL]);

const CF_ID = (process.env.CASHFREE_APP_ID || '').trim();
const CF_SECRET = (process.env.CASHFREE_SECRET_KEY || '').trim();
const CF_ENV = String(process.env.CASHFREE_ENV || 'SANDBOX').trim().toUpperCase() === 'PROD' ? 'PROD' : 'SANDBOX';
const CF_API = CF_ENV === 'PROD' ? 'https://cashfree.com' : 'https://cashfree.com';
const CF_SDK = 'https://cashfree.com';
const HAS_CF = Boolean(CF_ID && CF_SECRET);

const INDEX_FILE = path.join(__dirname, 'index.html');
const UPLOAD_DIR = path.join(__dirname, 'uploads', 'qr-prints');
const DATA_FILE = path.join(__dirname, 'qr-orders.json');
const SETTINGS_FILE = path.join(__dirname, 'qr-settings.json');
const ADMIN_KEY = (process.env.ADMIN_KEY || 'd2077f24e8ffbf94fbed2d4b0e40c5b1').trim();
const ALLOW_REMOTE_ADMIN = process.env.ALLOW_REMOTE_ADMIN !== 'false';

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '[]');
if (!fs.existsSync(SETTINGS_FILE)) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
    shopName: 'AFD Hub Print Center',
    rates: { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 },
  }, null, 2));
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, d) => {
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(d, null, 2));
  fs.renameSync(`${f}.tmp`, f);
};
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const safeEq = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};
const baseUrlOf = (req) => process.env.SITE_BASE_URL
  ? BACKEND_URL
  : `${String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0]}://${String(req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${PORT}`).split(',')[0]}`.replace(/\/+$/, '');

function calcAmount({ colorType, sides, pages, copies }, r) {
  const p = Math.min(500, Math.max(1, parseInt(pages, 10) || 1));
  const c = Math.min(100, Math.max(1, parseInt(copies, 10) || 1));
  const unit = colorType === 'color'
    ? (sides === 'double' ? r.colorDouble : r.colorSingle)
    : (sides === 'double' ? r.bwDouble : r.bwSingle);
  return { pages: p, copies: c, unit, total: Number((p * c * unit).toFixed(2)) };
}

function validMagic(filePath, ext) {
  const fd = fs.openSync(filePath, 'r');
  const b = Buffer.alloc(8);
  const n = fs.readSync(fd, b, 0, 8, 0);
  fs.closeSync(fd);
  if (n < 4) return false;
  if (ext === '.pdf') return b.subarray(0, 4).toString('ascii') === '%PDF';
  if (ext === '.jpg' || ext === '.jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return ext === '.png' && n >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}

function markPaid(orderId, payId) {
  const list = readJson(DATA_FILE);
  const o = list.find((x) => x.id === orderId);
  if (!o) return null;
  o.paymentStatus = 'PAID';
  if (payId) o.cfPaymentId = String(payId).slice(0, 64);
  o.paidAt = o.paidAt || new Date().toISOString();
  writeJson(DATA_FILE, list);
  return o;
}

function requireAdmin(req, res, next) {
  const remote = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
  if (!ALLOW_REMOTE_ADMIN && remote) return res.status(403).json({ error: 'Remote admin disabled' });
  if (!safeEq(String(req.headers['x-admin-key'] || '').trim(), ADMIN_KEY)) {
    return res.status(401).json({ error: 'Invalid Admin Key' });
  }
  next();
}

function customerHtml(apiBase = '') {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Print Desk</title>
<style>
:root{--bg:#f2f6f5;--ink:#10231e;--mut:#526962;--card:#fff;--ln:#d6e2dd;--ac:#0f766e;--ac2:#115e59;--soft:#e6f4f1}
*{box-sizing:border-box}
body{margin:0;padding:18px 12px 28px;background:radial-gradient(circle at top,#d8f0ea,var(--bg) 55%);font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:var(--ink)}
.wrap{max-width:470px;margin:0 auto;background:var(--card);border:1px solid var(--ln);border-radius:22px;overflow:hidden;box-shadow:0 18px 40px rgba(16,35,30,.09)}
.top{padding:20px;background:linear-gradient(135deg,#0c3531,var(--ac));color:#fff;display:flex;align-items:center;gap:12px}
.logo{width:42px;height:42px;border-radius:13px;background:rgba(255,255,255,.16);display:grid;place-items:center;flex:none}
.top h1{margin:0;font-size:18px;letter-spacing:-.01em}.top p{margin:3px 0 0;font-size:12px;opacity:.88}
form{padding:18px}
.drop{display:block;border:2px dashed #93bbb0;border-radius:15px;padding:18px 14px;text-align:center;background:var(--soft);cursor:pointer;margin-bottom:14px;transition:.15s}
.drop.drag{border-color:var(--ac);background:#d5efe8}
.drop strong{display:block;font-size:14px;margin-top:6px;word-break:break-word}.drop span{font-size:12px;color:var(--mut)}
.drop input{display:none}
.lbl{font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--mut);margin:13px 0 6px;display:block}
.pills{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.pill input{display:none}
.pill span{display:block;padding:11px 10px;border:1.5px solid var(--ln);border-radius:12px;text-align:center;font-size:13px;font-weight:700;cursor:pointer;transition:.15s}
.pill input:checked+span{border-color:var(--ac);background:var(--soft);color:var(--ac2);box-shadow:inset 0 0 0 1px var(--ac)}
.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
input[type=text],input[type=tel],input[type=number],select{width:100%;padding:10px 12px;border:1.5px solid var(--ln);border-radius:11px;font-size:14px;background:#fff;color:var(--ink)}
input:focus,select:focus{outline:none;border-color:var(--ac)}
.bar{margin-top:15px;padding:13px 14px;border-radius:13px;background:#f0f7f5;border:1px solid var(--ln);display:flex;justify-content:space-between;align-items:center;font-size:13px}
.bar b{font-size:20px;color:var(--ac2)}
.go{width:100%;margin-top:12px;padding:14px;border:0;border-radius:13px;background:var(--ac);color:#fff;font-size:15px;font-weight:800;cursor:pointer}
.go:hover{background:var(--ac2)}.go:disabled{opacity:.6;cursor:wait}
.err{display:none;margin:0 18px 18px;padding:11px 12px;border-radius:11px;background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;font-size:13px}
.foot{padding:11px 18px 16px;text-align:center;font-size:11.5px;color:var(--mut)}
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="logo"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg></div>
    <div><h1 id="shopTitle">AFD Hub Print Center</h1><p>Upload document • Instant token • Cash or Online</p></div>
  </div>
  <form id="f" autocomplete="off">
    <label class="drop" id="drop">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#0f766e" stroke-width="2"><path d="M12 16V4m0 0-4 4m4-4 4 4"/><path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
      <strong id="fileName">Tap or drop PDF / JPG / PNG</strong>
      <span id="fileMeta">Max size 20 MB</span>
      <input id="fileInput" type="file" name="file" accept=".pdf,.jpg,.jpeg,.png" required>
    </label>
    <div class="row">
      <div><label class="lbl">Name (optional)</label><input type="text" name="customerName" maxlength="60" placeholder="Your name"></div>
      <div><label class="lbl">Mobile (10 digits)</label><input type="tel" name="phone" pattern="[0-9]{10}" maxlength="10" placeholder="9876543210"></div>
    </div>
    <span class="lbl">Print Color</span>
    <div class="pills">
      <label class="pill"><input type="radio" name="colorType" value="bw" checked><span>Black &amp; White</span></label>
      <label class="pill"><input type="radio" name="colorType" value="color"><span>Color Print</span></label>
    </div>
    <span class="lbl">Sides</span>
    <div class="pills">
      <label class="pill"><input type="radio" name="sides" value="single" checked><span>Single Side</span></label>
      <label class="pill"><input type="radio" name="sides" value="double"><span>Double Side</span></label>
    </div>
    <div class="row">
      <div><label class="lbl">Pages</label><input id="pages" type="number" name="pages" value="1" min="1" max="500" required></div>
      <div><label class="lbl">Copies</label><input id="copies" type="number" name="copies" value="1" min="1" max="100" required></div>
    </div>
    <label class="lbl">Paper Size</label>
    <select name="paperSize"><option value="A4">A4</option><option value="Legal">Legal</option><option value="Photo">Photo</option></select>
    <span class="lbl">Payment Option</span>
    <div class="pills">
      <label class="pill"><input type="radio" name="paymentMethod" value="CASH" checked><span>Cash at Desk</span></label>
      <label class="pill"><input type="radio" name="paymentMethod" value="ONLINE"><span>Online Pay</span></label>
    </div>
    <div class="bar"><span id="rateInfo">1p × 1c @ ₹2/page</span><b id="totalTxt">₹2.00</b></div>
    <button class="go" id="goBtn" type="submit">Send Print • ₹2.00</button>
  </form>
  <div class="err" id="err"></div>
  <div class="foot">Files auto-delete after printing • Show token at counter</div>
</div>
<script>
const API = ${JSON.stringify(apiBase)};
let rates = { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 };
const val = (n) => (document.querySelector('input[name="' + n + '"]:checked') || {}).value;
function sync() {
  const c = val('colorType'), s = val('sides');
  const p = Math.min(500, Math.max(1, parseInt(pages.value, 10) || 1));
  const k = Math.min(100, Math.max(1, parseInt(copies.value, 10) || 1));
  const u = c === 'color' ? (s === 'double' ? rates.colorDouble : rates.colorSingle) : (s === 'double' ? rates.bwDouble : rates.bwSingle);
  const t = (p * k * u).toFixed(2);
  rateInfo.textContent = p + 'p × ' + k + 'c @ ₹' + u + '/page';
  totalTxt.textContent = '₹' + t;
  goBtn.textContent = (val('paymentMethod') === 'ONLINE' ? 'Pay & Send • ₹' : 'Send Print • ₹') + t;
}
function showFile(fl) {
  if (!fl) return;
  fileName.textContent = fl.name;
  fileMeta.textContent = (fl.size / 1024 / 1024).toFixed(2) + ' MB selected';
}
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('drag'); };
drop.ondragleave = () => drop.classList.remove('drag');
drop.ondrop = (e) => {
  e.preventDefault();
  drop.classList.remove('drag');
  if (e.dataTransfer.files.length) {
    fileInput.files = e.dataTransfer.files;
    showFile(e.dataTransfer.files[0]);
  }
};
fileInput.onchange = () => showFile(fileInput.files[0]);
fetch(API + '/api/qr/settings').then((r) => r.json()).then((d) => {
  if (d.shopName) shopTitle.textContent = d.shopName;
  if (d.rates) rates = d.rates;
  sync();
}).catch(sync);
f.onchange = sync; f.oninput = sync;
f.onsubmit = async (e) => {
  e.preventDefault();
  err.style.display = 'none';
  goBtn.disabled = true;
  goBtn.textContent = 'Uploading...';
  try {
    const r = await fetch(API + '/api/qr/orders', { method: 'POST', body: new FormData(f) });
    const d = await r.json();
    if (!r.ok || !d.success) throw new Error(d.error || 'Order failed');
    location.href = d.checkoutUrl || ((API || '') + '/qr-done?orderId=' + encodeURIComponent(d.order.id));
  } catch (ex) {
    err.textContent = ex.message;
    err.style.display = 'block';
  } finally { goBtn.disabled = false; sync(); }
};
</script>
</body>
</html>`;
}

function adminHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin Print Queue</title>
<style>
:root{--bg:#f2f6f5;--ink:#10231e;--mut:#526962;--card:#fff;--ln:#d6e2dd;--ac:#0f766e;--ac2:#115e59;--soft:#e6f4f1;--warn:#b45309;--warnbg:#fef3c7;--ok:#15803d;--okbg:#dcfce7;--bad:#b91c1c;--badbg:#fee2e2}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:var(--ink)}
header{background:linear-gradient(135deg,#0c3531,var(--ac));color:#fff;padding:16px 18px}
.head-in{max-width:1040px;margin:0 auto;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
header h1{margin:0;font-size:19px}header p{margin:2px 0 0;font-size:12px;opacity:.86}
.auth{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.auth input{padding:9px 11px;border-radius:10px;border:1px solid rgba(255,255,255,.28);background:rgba(255,255,255,.14);color:#fff;min-width:210px;font-size:13px}
.auth input::placeholder{color:rgba(255,255,255,.78)}
.btn{padding:9px 13px;border:0;border-radius:10px;font-size:13px;font-weight:700;cursor:pointer;background:var(--ac);color:#fff;text-decoration:none;display:inline-flex;align-items:center;gap:5px}
.btn.light{background:#fff;color:var(--ac2)}.btn.ghost{background:rgba(255,255,255,.16);color:#fff}
.btn.ok{background:var(--ok)}.btn.dark{background:#1e293b}.btn.bad{background:var(--bad)}
main{max-width:1040px;margin:16px auto;padding:0 14px 36px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:14px}
.stat{background:var(--card);border:1px solid var(--ln);border-radius:15px;padding:13px 15px}
.stat span{font-size:11.5px;color:var(--mut);font-weight:700;text-transform:uppercase}.stat b{display:block;font-size:24px;margin-top:3px;color:var(--ac2)}
.panel{background:var(--card);border:1px solid var(--ln);border-radius:16px;padding:14px;margin-bottom:14px}
.panel summary{cursor:pointer;font-weight:800;font-size:14px}
.sgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:12px}
.sgrid label{display:block;font-size:11.5px;font-weight:700;color:var(--mut);margin-bottom:4px}
.sgrid input{width:100%;padding:9px 10px;border:1.5px solid var(--ln);border-radius:10px;font-size:13.5px}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin-bottom:12px}
.tabs{display:flex;gap:6px;flex-wrap:wrap}
.tab{padding:7px 12px;border:1.5px solid var(--ln);border-radius:999px;background:#fff;color:var(--mut);font-size:12.5px;font-weight:700;cursor:pointer}
.tab.on{background:var(--ac);border-color:var(--ac);color:#fff}
.search{padding:8px 11px;border:1.5px solid var(--ln);border-radius:10px;min-width:210px;font-size:13px;background:#fff}
.list{display:grid;gap:10px}
.card{background:var(--card);border:1px solid var(--ln);border-left:5px solid var(--ln);border-radius:15px;padding:14px;display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:center}
.card.queued{border-left-color:var(--ac)}
.tok{font-size:20px;font-weight:900;color:var(--ac2);margin-right:8px}
.badge{display:inline-block;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:800;margin-left:4px}
.b-paid{background:var(--okbg);color:var(--ok)}.b-pend{background:var(--warnbg);color:var(--warn)}.b-q{background:var(--soft);color:var(--ac2)}.b-done{background:#e2e8f0;color:#334155}
.meta{font-size:13px;color:var(--mut);margin-top:5px}.acts{display:flex;flex-wrap:wrap;gap:6px}
.empty{background:var(--card);border:1px dashed var(--ln);border-radius:15px;padding:28px;text-align:center;color:var(--mut);font-size:14px}
.msg{font-size:12.5px;font-weight:700;margin-left:8px}
</style>
</head>
<body>
<header>
  <div class="head-in">
    <div><h1>Shop Print Queue</h1><p>Live auto-refresh (4s) • Direct Dukandar UPI Active</p></div>
    <div class="auth">
      <input id="keyBox" type="password" placeholder="Paste Admin Key" autocomplete="off">
      <button class="btn light" id="connBtn" type="button">Connect</button>
      <a class="btn ghost" href="/shop-qr" target="_blank">Counter QR</a>
    </div>
  </div>
</header>
<main>
  <div class="stats">
    <div class="stat"><span>Total Orders</span><b id="stTotal">0</b></div>
    <div class="stat"><span>Queued Prints</span><b id="stQueue">0</b></div>
    <div class="stat"><span>Paid Orders</span><b id="stPaid">0</b></div>
    <div class="stat"><span>Paid Revenue</span><b id="stRev">₹0</b></div>
  </div>
  <details class="panel">
    <summary>Shop Name, Dukandar UPI ID &amp; Print Rate Settings</summary>
    <div class="sgrid">
      <div><label>Shop Name</label><input id="sName"></div><div><label>Dukandar UPI ID</label><input id="sUpi" placeholder="shopname@okaxis"></div>
      <div><label>B&amp;W Single (₹)</label><input id="sBw1" type="number" min="0" step="0.5"></div>
      <div><label>B&amp;W Double (₹)</label><input id="sBw2" type="number" min="0" step="0.5"></div>
      <div><label>Color Single (₹)</label><input id="sCol1" type="number" min="0" step="0.5"></div>
      <div><label>Color Double (₹)</label><input id="sCol2" type="number" min="0" step="0.5"></div>
    </div>
    <div style="margin-top:12px">
      <button class="btn ok" id="saveSetBtn" type="button">Save Settings</button>
      <span class="msg" id="setMsg"></span>
    </div>
  </details>
  <div class="toolbar">
    <div class="tabs" id="tabs">
      <button class="tab on" data-f="ALL" type="button">All</button>
      <button class="tab" data-f="QUEUED" type="button">Queued</button>
      <button class="tab" data-f="PENDING" type="button">Unpaid</button>
      <button class="tab" data-f="PRINTED" type="button">Printed</button>
    </div>
    <input class="search" id="searchBox" placeholder="Search token, name, file...">
  </div>
  <div class="list" id="list"><div class="empty">Admin Key daal kar <b>Connect</b> dabayein.</div></div>
</main>
<iframe id="pFrame" style="position:fixed;right:0;bottom:0;width:0;height:0;border:0"></iframe>
<script>
let orders = [], filter = 'ALL', seen = new Set(), first = true;
const E = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const K = () => {
  const v = keyBox.value.trim();
  if (v) sessionStorage.setItem('afdAdminKey', v);
  return v || sessionStorage.getItem('afdAdminKey') || '';
};
const old = sessionStorage.getItem('afdAdminKey');
if (old) keyBox.value = old;
function beep() {
  try {
    const cx = new (window.AudioContext || window.webkitAudioContext)();
    const os = cx.createOscillator();
    os.frequency.value = 880;
    os.connect(cx.destination);
    os.start();
    os.stop(cx.currentTime + 0.16);
  } catch {}
}
async function loadSettings() {
  const k = K();
  if (!k) return;
  const r = await fetch('/api/admin/qr/settings', { headers: { 'x-admin-key': k } });
  if (!r.ok) return;
  const s = await r.json();
  sName.value = s.shopName || ''; sUpi.value = s.upiId || '';
  sBw1.value = s.rates?.bwSingle ?? 2;
  sBw2.value = s.rates?.bwDouble ?? 3;
  sCol1.value = s.rates?.colorSingle ?? 10;
  sCol2.value = s.rates?.colorDouble ?? 18;
}
saveSetBtn.onclick = async () => {
  const r = await fetch('/api/admin/qr/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-key': K() },
    body: JSON.stringify({
      shopName: sName.value.trim(), upiId: sUpi.value.trim(),
      rates: { bwSingle: +sBw1.value, bwDouble: +sBw2.value, colorSingle: +sCol1.value, colorDouble: +sCol2.value },
    }),
  });
  setMsg.style.color = r.ok ? '#15803d' : '#b91c1c';
  setMsg.textContent = r.ok ? 'Saved!' : 'Save failed (Admin Key check karein)';
};
function render() {
  const q = searchBox.value.trim().toLowerCase();
  const paidOrders = orders.filter((o) => o.paymentStatus === 'PAID');
  stTotal.textContent = orders.length;
  stQueue.textContent = orders.filter((o) => o.printStatus === 'QUEUED').length;
  stPaid.textContent = paidOrders.length;
  stRev.textContent = '₹' + paidOrders.reduce((s, o) => s + Number(o.amount || 0), 0).toFixed(0);
  const rows = orders.filter((o) => {
    if (filter === 'QUEUED' && o.printStatus !== 'QUEUED') return false;
    if (filter === 'PENDING' && o.paymentStatus === 'PAID') return false;
    if (filter === 'PRINTED' && o.printStatus !== 'PRINTED') return false;
    return !q || (o.token + ' ' + o.customerName + ' ' + o.originalName + ' ' + (o.phone || '')).toLowerCase().includes(q);
  });
  if (!rows.length) {
    list.innerHTML = '<div class="empty">Is filter me koi order nahi hai.</div>';
    return;
  }
  list.innerHTML = '';
  for (const o of rows) {
    const el = document.createElement('div');
    el.className = 'card' + (o.printStatus === 'QUEUED' ? ' queued' : '');
    const payCls = o.paymentStatus === 'PAID' ? 'b-paid' : 'b-pend';
    const prCls = o.printStatus === 'PRINTED' ? 'b-done' : 'b-q';
    el.innerHTML =
      '<div><div><span class="tok">#' + E(o.token) + '</span><b>' + E(o.customerName) + '</b>' +
      (o.phone ? ' (' + E(o.phone) + ')' : '') +
      '<span class="badge ' + payCls + '">' + E(o.paymentMethod) + ' • ' + E(o.paymentStatus) + '</span>' +
      '<span class="badge ' + prCls + '">' + E(o.printStatus) + '</span></div>' +
      '<div class="meta"><b>₹' + Number(o.amount).toFixed(2) + '</b> • ' + E(o.originalName) + ' • ' +
      E(o.colorType.toUpperCase()) + ', ' + E(o.sides) + ', ' + E(o.paperSize) + ', ' +
      E(o.pages) + 'p × ' + E(o.copies) + 'c</div></div>';
    const acts = document.createElement('div');
    acts.className = 'acts';
    const mk = (t, c, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn ' + c;
      b.textContent = t;
      b.onclick = fn;
      return b;
    };
    acts.append(
      mk('Print File', '', () => printFile(o.fileName)),
      mk(o.paymentStatus === 'PAID' ? 'Unpaid' : 'Mark Paid', 'ok', () => patchOrder(o.id, { paymentStatus: o.paymentStatus === 'PAID' ? 'PENDING' : 'PAID' })),
      mk(o.printStatus === 'PRINTED' ? 'Re-Queue' : 'Mark Printed', 'dark', () => patchOrder(o.id, { printStatus: o.printStatus === 'PRINTED' ? 'QUEUED' : 'PRINTED' })),
      mk('Delete', 'bad', () => delOrder(o.id))
    );
    el.appendChild(acts);
    list.appendChild(el);
  }
}
async function loadOrders() {
  const k = K();
  if (!k) return;
  const r = await fetch('/api/admin/qr/orders', { headers: { 'x-admin-key': k } });
  if (!r.ok) {
    sessionStorage.removeItem('afdAdminKey');
    list.innerHTML = '<div class="empty" style="color:#b91c1c"><b>Invalid Admin Key (401)</b> — sahi key paste karke Connect dabayein.</div>';
    return;
  }
  const data = await r.json();
  const ids = new Set(data.map((o) => o.id));
  if (!first && data.some((o) => !seen.has(o.id))) beep();
  seen = ids;
  first = false;
  orders = data;
  render();
}
async function printFile(name) {
  const r = await fetch('/api/admin/qr/files/' + encodeURIComponent(name), { headers: { 'x-admin-key': K() } });
  if (!r.ok) return alert('File open karne ke liye valid Admin Key chahiye.');
  const u = URL.createObjectURL(await r.blob());
  pFrame.onload = () => {
    try { pFrame.contentWindow.focus(); pFrame.contentWindow.print(); }
    catch { window.open(u, '_blank'); }
  };
  pFrame.src = u;
}
async function patchOrder(id, body) {
  await fetch('/api/admin/qr/orders/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-admin-key': K() },
    body: JSON.stringify(body),
  });
  loadOrders();
}
async function delOrder(id) {
  await fetch('/api/admin/qr/orders/' + encodeURIComponent(id), {
    method: 'DELETE',
    headers: { 'x-admin-key': K() },
  });
  loadOrders();
}
tabs.onclick = (e) => {
  const b = e.target.closest('.tab');
  if (!b) return;
  document.querySelectorAll('.tab').forEach((x) => x.classList.remove('on'));
  b.classList.add('on');
  filter = b.dataset.f;
  render();
};
searchBox.oninput = render;
connBtn.onclick = () => { loadSettings(); loadOrders(); };
if (K()) { loadSettings(); loadOrders(); }
setInterval(() => { if (K()) loadOrders(); }, 4000);
</script>
</body>
</html>`;
}

try { fs.writeFileSync(INDEX_FILE, customerHtml(BACKEND_URL), 'utf8'); } catch {}

app.use((_, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use('/api/qr', (req, res, next) => {
  const o = String(req.headers.origin || '');
  if (ALLOWED_ORIGINS.has(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.post('/api/qr/webhooks/cashfree', express.raw({ type: 'application/json', limit: '250kb' }), (req, res) => {
  if (!CF_SECRET) return res.status(503).json({ error: 'CASHFREE_SECRET_KEY missing' });
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const sig = String(req.headers['x-webhook-signature'] || '');
  const exp = crypto.createHmac('sha256', CF_SECRET).update(String(req.headers['x-webhook-timestamp'] || '') + raw).digest('base64');
  if (!safeEq(sig, exp)) return res.status(400).json({ error: 'Bad signature' });
  const p = JSON.parse(raw || '{}');
  if (p?.data?.payment?.payment_status === 'SUCCESS' || p?.type === 'PAYMENT_SUCCESS_WEBHOOK') {
    markPaid(p?.data?.order?.order_id, p?.data?.payment?.cf_payment_id);
  }
  res.json({ status: 'ok' });
});

app.use(express.json({ limit: '50kb' }));
const upload = multer({
  storage: multer.diskStorage({
    destination: (_, __, cb) => cb(null, UPLOAD_DIR),
    filename: (_, fl, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(fl.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});

app.get('/', (_, res) => res.redirect(302, '/qr-print'));
app.get(['/qr-print', '/index.html'], (_, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(customerHtml(''));
});
app.get('/api/qr/settings', (_, res) => {
  const s = readJson(SETTINGS_FILE);
  res.json({ shopName: s.shopName, rates: s.rates, gatewayReady: HAS_CF });
});

app.post('/api/qr/orders', (req, res) => {
  upload.single('file')(req, res, (upErr) => {
    try {
      if (upErr || !req.file) {
        return res.status(400).json({ success: false, error: upErr?.message || 'File required' });
      }
      const ext = path.extname(req.file.filename).toLowerCase();
      if (!['.pdf', '.jpg', '.jpeg', '.png'].includes(ext) || !validMagic(req.file.path, ext)) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ success: false, error: 'Invalid PDF/JPG/PNG file' });
      }
      const s = readJson(SETTINGS_FILE);
      const upiId = String(s.upiId || '').trim();
      const mode = String(req.body.paymentMethod || '').toUpperCase() === 'ONLINE' ? 'ONLINE' : 'CASH';
      if (mode === 'ONLINE' && !/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(upiId)) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ success: false, error: 'Pehle Admin panel me Dukandar UPI ID save karein.' });
      }
      const colorType = req.body.colorType === 'color' ? 'color' : 'bw';
      const sides = req.body.sides === 'double' ? 'double' : 'single';
      const bill = calcAmount({ colorType, sides, pages: req.body.pages, copies: req.body.copies }, s.rates);
      const phone = String(req.body.phone || '').replace(/[^0-9]/g, '').slice(0, 10);
      const order = {
        id: `ORD_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        token: String(crypto.randomInt(1000, 10000)),
        customerName: String(req.body.customerName || 'Walk-in').trim().slice(0, 60) || 'Walk-in',
        phone,
        fileName: req.file.filename,
        originalName: path.basename(req.file.originalname).slice(0, 100),
        colorType,
        sides,
        paperSize: ['A4', 'Legal', 'Photo'].includes(req.body.paperSize) ? req.body.paperSize : 'A4',
        pages: bill.pages,
        copies: bill.copies,
        amount: bill.total,
        upiId: mode === 'ONLINE' ? upiId : '',
        paymentMethod: mode,
        paymentStatus: 'PENDING',
        printStatus: 'QUEUED',
        createdAt: new Date().toISOString(),
      };
      const all = readJson(DATA_FILE);
      all.unshift(order);
      writeJson(DATA_FILE, all);
      const base = baseUrlOf(req);
      const checkoutUrl = mode === 'ONLINE' ? `${base}/qr-pay/${encodeURIComponent(order.id)}` : null;
      return res.status(201).json({ success: true, order, checkoutUrl });
    } catch (e) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(500).json({ success: false, error: e.message || 'Server error' });
    }
  });
});

app.get('/qr-pay/:id', async (req, res) => {
  const o = readJson(DATA_FILE).find((x) => x.id === req.params.id);
  if (!o) return res.status(404).send('Order not found'); const upi = readJson(SETTINGS_FILE).upiId || o.upiId || ''; const q = 'pa=' + encodeURIComponent(upi) + '&pn=' + encodeURIComponent(readJson(SETTINGS_FILE).shopName || 'Print Shop') + '&tn=' + encodeURIComponent('Token ' + o.token) + '&am=' + Number(o.amount).toFixed(2) + '&cu=INR'; const upiUrl = 'upi://pay?' + q; const qrImg = await QRCode.toDataURL(upiUrl, { width: 240, margin: 2 }); return res.type('html').send('<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:24px;border-radius:20px;text-align:center;max-width:380px;width:92%"><h2>Token #' + esc(o.token) + '</h2><p><b>?' + Number(o.amount).toFixed(2) + '</b></p><img src="' + qrImg + '" style="width:210px;height:210px"><p style="font-size:13px">UPI: <b>' + esc(upi) + '</b></p><a href="' + esc(upiUrl) + '" style="display:block;padding:12px;background:#0f766e;color:#fff;border-radius:10px;text-decoration:none;font-weight:800;margin-top:8px">Pay via PhonePe / GPay / Paytm</a><a href="/qr-done?orderId=' + encodeURIComponent(o.id) + '" style="display:block;padding:11px;background:#10231e;color:#fff;border-radius:10px;text-decoration:none;font-weight:700;margin-top:8px">Payment Done</a></div></body></html>');
  const mode = CF_ENV === 'SANDBOX' ? 'sandbox' : 'production';
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script src="${CF_SDK}"></script></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:28px;border-radius:18px;text-align:center;max-width:380px;width:92%"><h2 style="margin:0 0 8px">Token #${esc(o.token)}</h2><p style="font-size:18px;margin:0 0 16px"><b>₹${esc(Number(o.amount).toFixed(2))}</b></p><button id="b" style="width:100%;padding:13px;border:0;border-radius:11px;background:#0f766e;color:#fff;font-size:15px;font-weight:800;cursor:pointer">Open Payment</button></div><script>const cf=Cashfree({mode:${JSON.stringify(mode)}});const go=()=>cf.checkout({paymentSessionId:${JSON.stringify(o.paymentSessionId)},redirectTarget:'_self'});b.onclick=go;go();</script></body></html>`);
});

app.get('/qr-done', async (req, res) => {
  let o = readJson(DATA_FILE).find((x) => x.id === String(req.query.orderId || ''));
  if (o && o.paymentMethod === 'ONLINE' && o.paymentStatus !== 'PAID' && HAS_CF) {
    try {
      const r = await fetch(`${CF_API}/orders/${encodeURIComponent(o.id)}`, {
        headers: { 'x-client-id': CF_ID, 'x-client-secret': CF_SECRET, 'x-api-version': '2023-08-01' },
      });
      const d = await r.json();
      if (d?.order_status === 'PAID') o = markPaid(o.id, d.cf_order_id) || o;
    } catch {}
  }
  const paid = o?.paymentStatus === 'PAID';
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:28px;border-radius:20px;text-align:center;max-width:380px;width:92%;box-shadow:0 16px 36px rgba(16,35,30,.08)"><span style="display:inline-block;padding:4px 12px;border-radius:999px;font-size:12px;font-weight:800;background:${paid ? '#dcfce7' : '#fef3c7'};color:${paid ? '#15803d' : '#b45309'}">${esc(o?.paymentMethod || 'CASH')} • ${esc(o?.paymentStatus || 'PENDING')}</span><h1 style="font-size:44px;color:#0f766e;margin:10px 0 4px">#${esc(o?.token || '----')}</h1><p style="margin:0 0 18px;color:#526962">Amount: <b>₹${esc(Number(o?.amount || 0).toFixed(2))}</b></p><a href="/qr-print" style="display:block;padding:13px;background:#0f766e;color:#fff;border-radius:12px;text-decoration:none;font-weight:800">Send Another Print</a></div></body></html>`);
});

app.get('/shop-qr', async (req, res) => {
  const rawBase = baseUrlOf(req); const publicBase = /127\.0\.0\.1|localhost/i.test(rawBase) ? BACKEND_URL : rawBase; const url = `${publicBase}/qr-print`;
  const qr = await QRCode.toDataURL(url, { width: 380, margin: 2 });
  const s = readJson(SETTINGS_FILE);
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media print{button,.u{display:none}}</style></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:26px;border-radius:22px;text-align:center;max-width:380px;width:92%;border:2px solid #0f766e"><h2 style="margin:0 0 6px;color:#0f766e">${esc(s.shopName)}</h2><p style="margin:0 0 12px;font-size:13px;color:#526962">Scan to upload PDF or Photo</p><img src="${qr}" style="width:240px;height:240px"><p class="u" style="font-size:11px;color:#526962;word-break:break-all">${esc(url)}</p><button onclick="print()" style="margin-top:10px;padding:11px 18px;border:0;border-radius:10px;background:#0f766e;color:#fff;font-weight:700;cursor:pointer">Print Counter QR</button></div></body></html>`);
});

app.get('/admin/qr-orders', (_, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(adminHtml());
});
app.get('/api/admin/qr/settings', requireAdmin, (_, res) => res.json(readJson(SETTINGS_FILE)));
app.put('/api/admin/qr/settings', requireAdmin, (req, res) => {
  const cur = readJson(SETTINGS_FILE);
  const next = {
    shopName: String(req.body.shopName || cur.shopName).trim().slice(0, 80), upiId: String(req.body.upiId ?? cur.upiId ?? '').trim().slice(0, 100),
    rates: {
      bwSingle: Math.min(1000, Math.max(0, Number(req.body?.rates?.bwSingle ?? cur.rates.bwSingle) || 0)),
      bwDouble: Math.min(1000, Math.max(0, Number(req.body?.rates?.bwDouble ?? cur.rates.bwDouble) || 0)),
      colorSingle: Math.min(1000, Math.max(0, Number(req.body?.rates?.colorSingle ?? cur.rates.colorSingle) || 0)),
      colorDouble: Math.min(1000, Math.max(0, Number(req.body?.rates?.colorDouble ?? cur.rates.colorDouble) || 0)),
    },
  };
  writeJson(SETTINGS_FILE, next);
  res.json({ success: true, settings: next });
});
app.get('/api/admin/qr/orders', requireAdmin, (_, res) => res.json(readJson(DATA_FILE).map(({ paymentSessionId: _h, ...o }) => o)));
app.get('/api/admin/qr/files/:name', requireAdmin, (req, res) => {
  const fp = path.join(UPLOAD_DIR, path.basename(req.params.name));
  if (!fp.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(fp)) return res.status(404).end();
  res.setHeader('Content-Disposition', `inline; filename="${path.basename(req.params.name)}"`);
  res.sendFile(fp);
});
app.patch('/api/admin/qr/orders/:id', requireAdmin, (req, res) => {
  const list = readJson(DATA_FILE);
  const o = list.find((x) => x.id === req.params.id);
  if (!o) return res.status(404).end();
  if (['PENDING', 'PAID'].includes(req.body.paymentStatus)) o.paymentStatus = req.body.paymentStatus;
  if (['QUEUED', 'PRINTED'].includes(req.body.printStatus)) o.printStatus = req.body.printStatus;
  writeJson(DATA_FILE, list);
  res.json({ success: true });
});
app.delete('/api/admin/qr/orders/:id', requireAdmin, (req, res) => {
  const list = readJson(DATA_FILE);
  const i = list.findIndex((x) => x.id === req.params.id);
  if (i === -1) return res.status(404).end();
  const [rem] = list.splice(i, 1);
  const fp = path.join(UPLOAD_DIR, path.basename(rem.fileName || ''));
  if (fs.existsSync(fp)) fs.unlinkSync(fp);
  writeJson(DATA_FILE, list);
  res.json({ success: true });
});

app.listen(PORT, HOST, () => {
  console.log(`Customer: http://127.0.0.1:${PORT}/qr-print`);
  console.log(`Admin:    http://127.0.0.1:${PORT}/admin/qr-orders (Key: ${ADMIN_KEY})`);
  console.log(`Cashfree: ${HAS_CF ? CF_ENV : 'KEYS MISSING'}`);
});
