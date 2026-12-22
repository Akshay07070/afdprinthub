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
const BACKEND_URL = (
  process.env.SITE_BASE_URL ||
  'https://hostingersite.com'
).trim().replace(/\/+$/, '');
const CUSTOMER_URL = 'https://hostingersite.com/qr-print';
const GITHUB_ORIGIN = (
  process.env.GITHUB_ORIGIN || 'https://github.io'
).trim().replace(/\/+$/, '');
const ALLOWED_ORIGINS = new Set([GITHUB_ORIGIN, BACKEND_URL]);

const INDEX_FILE = path.join(__dirname, 'index.html');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'printdesk-data'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DATA_FILE = path.join(DATA_DIR, 'qr-orders.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'qr-settings.json');
const SHOPS_FILE = path.join(DATA_DIR, 'qr-shops.json');
const PLANS_FILE = path.join(DATA_DIR, 'qr-plans.json');

const SECRET_FILE = path.join(DATA_DIR, '.runtime-secrets.json');
const savedSecrets = fs.existsSync(SECRET_FILE) ? JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8')) : {};
const ADMIN_KEY = (process.env.ADMIN_KEY || savedSecrets.adminKey || crypto.randomBytes(16).toString('hex')).trim();
const AUTO_PAID_SECRET = (process.env.AUTO_PAID_SECRET || savedSecrets.autoPaidSecret || crypto.randomBytes(16).toString('hex')).trim();
if (!savedSecrets.adminKey || !savedSecrets.autoPaidSecret) {
  fs.writeFileSync(SECRET_FILE, JSON.stringify({ adminKey: ADMIN_KEY, autoPaidSecret: AUTO_PAID_SECRET }, null, 2));
}
const ALLOW_REMOTE_ADMIN = process.env.ALLOW_REMOTE_ADMIN !== 'false';

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, d) => {
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(d, null, 2));
  fs.renameSync(`${f}.tmp`, f);
};

if (!fs.existsSync(DATA_FILE)) writeJson(DATA_FILE, []);
if (!fs.existsSync(SETTINGS_FILE)) {
  writeJson(SETTINGS_FILE, {
    shopName: 'AFD Hub Print Center',
    upiId: '',
    rates: { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 },
  });
}
if (!fs.existsSync(PLANS_FILE)) {
  writeJson(PLANS_FILE, [
    { id: 'trial', name: '7-Day Trial', price: 49, days: 7 },
    { id: 'starter', name: 'Starter Monthly', price: 199, days: 30 },
    { id: 'pro', name: 'Pro Monthly', price: 399, days: 30 },
    { id: 'yearly', name: 'Yearly Saver', price: 2999, days: 365 },
  ]);
}
if (!fs.existsSync(SHOPS_FILE)) {
  const s = readJson(SETTINGS_FILE);
  writeJson(SHOPS_FILE, [
    {
      slug: 'afd-hub',
      shopName: s.shopName || 'AFD Hub Print Center',
      upiId: s.upiId || '',
      ownerKey: process.env.AFD_OWNER_KEY || 'afd-owner-1001',
      plan: 'yearly',
      active: true,
      expiresAt: new Date(Date.now() + 365 * 86400000).toISOString(),
      rates: s.rates || { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 },
    },
    {
      slug: 'abc',
      shopName: 'abc',
      upiId: '8007682488@ybl',
      ownerKey: process.env.ABC_OWNER_KEY || 'abc-123',
      plan: 'trial',
      active: true,
      expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      rates: { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 },
    },
  ]);
}

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const cleanSlug = (v) => String(v || '').toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const safeEq = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};
const isValidUpi = (u) => /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(String(u || '').trim());
const getPlans = () => readJson(PLANS_FILE);
const findPlan = (id) => getPlans().find((p) => p.id === cleanSlug(id)) || getPlans()[0];
const getShop = (slug) => readJson(SHOPS_FILE).find((s) => s.slug === cleanSlug(slug));
const isShopLive = (shop) => Boolean(shop && shop.active && Date.parse(shop.expiresAt || '') > Date.now());

function calcAmount({ colorType, sides, pages, copies }, r) {
  const p = Math.min(500, Math.max(1, parseInt(pages, 10) || 1));
  const c = Math.min(100, Math.max(1, parseInt(copies, 10) || 1));
  const unit = colorType === 'color'
    ? (sides === 'double' ? r.colorDouble : r.colorSingle)
    : (sides === 'double' ? r.bwDouble : r.bwSingle);
  return { pages: p, copies: c, unit, total: Number((p * c * unit).toFixed(2)) };
}

function upiLinksFor({ upiId, shopName, amount, token }) {
  const tr = `TOK${token}${Date.now().toString().slice(-4)}`;
  const q = `pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(shopName)}&tr=${encodeURIComponent(tr)}&tn=${encodeURIComponent('Token ' + token)}&am=${Number(amount).toFixed(2)}&cu=INR`;
  const upi = `upi://pay?${q}`;
  const fb = encodeURIComponent(upi);
  return {
    upi,
    phonepe: `phonepe://pay?${q}`,
    gpay: `tez://upi/pay?${q}`,
    paytm: `paytmmp://pay?${q}`,
    phonepeIntent: `intent://pay?${q}#Intent;scheme=upi;package=com.phonepe.app;S.browser_fallback_url=${fb};end`,
    gpayIntent: `intent://upi/pay?${q}#Intent;scheme=tez;package=com.google.android.apps.nbu.paisa.user;S.browser_fallback_url=${fb};end`,
    paytmIntent: `intent://pay?${q}#Intent;scheme=paytmmp;package=net.one97.paytm;S.browser_fallback_url=${fb};end`,
  };
}

function validMagic(fp, ext) {
  const fd = fs.openSync(fp, 'r');
  const b = Buffer.alloc(8);
  const n = fs.readSync(fd, b, 0, 8, 0);
  fs.closeSync(fd);
  if (n < 4) return false;
  if (ext === '.pdf') return b.subarray(0, 4).toString('ascii') === '%PDF';
  if (ext === '.jpg' || ext === '.jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return ext === '.png' && n >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}

function requireAdmin(req, res, next) {
  const remote = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
  if (!ALLOW_REMOTE_ADMIN && remote) return res.status(403).json({ error: 'Remote admin disabled' });
  const k = String(req.headers['x-admin-key'] || req.headers['x-super-key'] || '').trim();
  if (!safeEq(k, ADMIN_KEY)) return res.status(401).json({ error: 'Invalid Admin Key' });
  next();
}

function requireOwner(req, res, next) {
  const shop = getShop(req.params.slug);
  if (!shop) return res.status(404).json({ error: 'Shop nahi mili' });
  const k = String(req.headers['x-owner-key'] || req.headers['x-admin-key'] || '').trim();
  if (!safeEq(k, shop.ownerKey) && !safeEq(k, ADMIN_KEY)) return res.status(401).json({ error: 'Invalid Owner Key' });
  req.shop = shop;
  next();
}

function customerHtml(apiBase = '', infoPath = '/api/qr/settings', orderPath = '/api/qr/orders') {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Print Desk</title>
<style>:root{--bg:#f2f6f5;--ink:#10231e;--mut:#526962;--card:#fff;--ln:#d6e2dd;--ac:#0f766e;--ac2:#115e59;--soft:#e6f4f1}*{box-sizing:border-box}body{margin:0;padding:18px 12px;background:radial-gradient(circle at top,#d8f0ea,var(--bg) 55%);font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:var(--ink)}.wrap{max-width:460px;margin:0 auto;background:var(--card);border:1px solid var(--ln);border-radius:20px;overflow:hidden;box-shadow:0 16px 36px rgba(16,35,30,.08)}.top{padding:18px 20px;background:linear-gradient(135deg,#0c3531,var(--ac));color:#fff}.top h1{margin:0;font-size:18px}.top p{margin:3px 0 0;font-size:12px;opacity:.88}form{padding:18px}.drop{display:block;border:2px dashed #93bbb0;border-radius:14px;padding:16px;text-align:center;background:var(--soft);cursor:pointer;margin-bottom:12px}.drop input{display:none}.lbl{font-size:11.5px;font-weight:700;text-transform:uppercase;color:var(--mut);margin:12px 0 5px;display:block}.pills,.row{display:grid;grid-template-columns:1fr 1fr;gap:8px}.pill input{display:none}.pill span{display:block;padding:10px;border:1.5px solid var(--ln);border-radius:11px;text-align:center;font-size:13px;font-weight:700;cursor:pointer}.pill input:checked+span{border-color:var(--ac);background:var(--soft);color:var(--ac2)}input[type=text],input[type=tel],input[type=number],select{width:100%;padding:10px;border:1.5px solid var(--ln);border-radius:10px;font-size:14px;background:#fff}.bar{margin-top:14px;padding:12px 14px;border-radius:12px;background:#f0f7f5;border:1px solid var(--ln);display:flex;justify-content:space-between;align-items:center;font-size:13px}.bar b{font-size:19px;color:var(--ac2)}.go{width:100%;margin-top:12px;padding:13px;border:0;border-radius:12px;background:var(--ac);color:#fff;font-size:15px;font-weight:800;cursor:pointer}.err{display:none;margin:0 18px 18px;padding:11px;border-radius:10px;background:#fef2f2;color:#b91c1c;font-size:13px}</style></head><body>
<div class="wrap"><div class="top"><h1 id="shopTitle">AFD Hub Print Center</h1><p>Upload PDF / JPG / PNG • Instant token • UPI or Cash</p></div>
<form id="f" autocomplete="off"><label class="drop"><strong id="fileName">Tap or drop file (max 20 MB)</strong><div id="fileMeta" style="font-size:12px;color:#526962">PDF, JPG, PNG</div><input id="fileInput" type="file" name="file" accept=".pdf,.jpg,.jpeg,.png" required></label>
<div class="row"><div><label class="lbl">Name</label><input type="text" name="customerName" maxlength="60" placeholder="Optional"></div><div><label class="lbl">Mobile</label><input type="tel" name="phone" pattern="[0-9]{10}" maxlength="10" placeholder="10 digits"></div></div>
<span class="lbl">Color</span><div class="pills"><label class="pill"><input type="radio" name="colorType" value="bw" checked><span>Black &amp; White</span></label><label class="pill"><input type="radio" name="colorType" value="color"><span>Color</span></label></div>
<span class="lbl">Sides</span><div class="pills"><label class="pill"><input type="radio" name="sides" value="single" checked><span>Single Side</span></label><label class="pill"><input type="radio" name="sides" value="double"><span>Double Side</span></label></div>
<div class="row"><div><label class="lbl">Pages</label><input id="pages" type="number" name="pages" value="1" min="1" max="500" required></div><div><label class="lbl">Copies</label><input id="copies" type="number" name="copies" value="1" min="1" max="100" required></div></div>
<label class="lbl">Paper</label><select name="paperSize"><option value="A4">A4</option><option value="Legal">Legal</option><option value="Photo">Photo</option></select>
<span class="lbl">Payment</span><div class="pills"><label class="pill"><input type="radio" name="paymentMethod" value="CASH" checked><span>Cash at Desk</span></label><label class="pill"><input type="radio" name="paymentMethod" value="ONLINE"><span>Online UPI Pay</span></label></div>
<div class="bar"><span id="rateInfo">1p × 1c @ ₹2/page</span><b id="totalTxt">₹2.00</b></div>
<button class="go" id="goBtn" type="submit">Send Print • ₹2.00</button></form><div class="err" id="err"></div></div>
<script>
const API=${JSON.stringify(apiBase)};let rates={bwSingle:2,bwDouble:3,colorSingle:10,colorDouble:18};
const val=(n)=>(document.querySelector('input[name="'+n+'"]:checked')||{}).value;
function sync(){const c=val('colorType'),s=val('sides'),p=Math.max(1,parseInt(pages.value,10)||1),k=Math.max(1,parseInt(copies.value,10)||1),u=c==='color'?(s==='double'?rates.colorDouble:rates.colorSingle):(s==='double'?rates.bwDouble:rates.bwSingle),t=(p*k*u).toFixed(2);rateInfo.textContent=p+'p × '+k+'c @ ₹'+u+'/page';totalTxt.textContent='₹'+t;goBtn.textContent=(val('paymentMethod')==='ONLINE'?'Pay & Send • ₹':'Send Print • ₹')+t;}
fileInput.onchange=()=>{const fl=fileInput.files[0];if(!fl)return;fileName.textContent=fl.name;fileMeta.textContent=(fl.size/1024/1024).toFixed(2)+' MB';};
fetch(API+${JSON.stringify(infoPath)}).then(r=>r.json()).then(d=>{if(d.shopName)shopTitle.textContent=d.shopName;if(d.rates)rates=d.rates;sync();}).catch(sync);
f.onchange=sync;f.oninput=sync;
f.onsubmit=async(e)=>{e.preventDefault();err.style.display='none';goBtn.disabled=true;try{const r=await fetch(API+${JSON.stringify(orderPath)},{method:'POST',body:new FormData(f)});const d=await r.json();if(!r.ok||!d.success)throw new Error(d.error||'Failed');location.href=d.payUrl||((API||'')+'/qr-done?orderId='+encodeURIComponent(d.order.id));}catch(ex){err.textContent=ex.message;err.style.display='block';}finally{goBtn.disabled=false;sync();}};
</script></body></html>`;
}

const qrCardHtml = (title, url, qr) => `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media print{.acts{display:none}}</style></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:24px;border-radius:20px;text-align:center;max-width:360px;width:92%;border:2px solid #0f766e"><h2 style="margin:0 0 6px;color:#0f766e">${esc(title)}</h2><p style="margin:0 0 12px;font-size:13px;color:#526962">Scan to upload print</p><img src="${qr}" style="width:230px;height:230px"><div class="acts" style="margin-top:12px;display:flex;gap:8px;justify-content:center"><a href="${esc(url)}" target="_blank" style="padding:10px 14px;border-radius:10px;background:#0f766e;color:#fff;font-weight:700;text-decoration:none;font-size:13px">Open Page</a><button onclick="print()" style="padding:10px 14px;border:0;border-radius:10px;background:#10231e;color:#fff;font-weight:700;cursor:pointer;font-size:13px">Print QR</button></div></div></body></html>`;

function saveOrder({ req, shopSlug, shopUpi, rates, res }) {
  upload.single('file')(req, res, (upErr) => {
    try {
      if (upErr || !req.file) return res.status(400).json({ success: false, error: upErr?.message || 'File required' });
      const ext = path.extname(req.file.filename).toLowerCase();
      if (!['.pdf', '.jpg', '.jpeg', '.png'].includes(ext) || !validMagic(req.file.path, ext)) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ success: false, error: 'Invalid PDF/JPG/PNG' });
      }
      const mode = String(req.body.paymentMethod || '').toUpperCase() === 'ONLINE' ? 'ONLINE' : 'CASH';
      const upiId = String(shopUpi || '').trim();
      if (mode === 'ONLINE' && !isValidUpi(upiId)) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ success: false, error: 'Dukandar UPI ID set nahi hai.' });
      }
      const colorType = req.body.colorType === 'color' ? 'color' : 'bw';
      const sides = req.body.sides === 'double' ? 'double' : 'single';
      const bill = calcAmount({ colorType, sides, pages: req.body.pages, copies: req.body.copies }, rates);
      const order = {
        id: `ORD_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        shopSlug, token: String(crypto.randomInt(1000, 10000)),
        customerName: String(req.body.customerName || 'Walk-in').trim().slice(0, 60) || 'Walk-in',
        phone: String(req.body.phone || '').replace(/[^0-9]/g, '').slice(0, 10),
        fileName: req.file.filename, originalName: path.basename(req.file.originalname).slice(0, 100),
        colorType, sides, paperSize: ['A4', 'Legal', 'Photo'].includes(req.body.paperSize) ? req.body.paperSize : 'A4',
        pages: bill.pages, copies: bill.copies, amount: bill.total, upiId: mode === 'ONLINE' ? upiId : '',
        paymentMethod: mode, paymentStatus: 'PENDING', printStatus: 'QUEUED', createdAt: new Date().toISOString(),
      };
      const all = readJson(DATA_FILE);
      all.unshift(order);
      writeJson(DATA_FILE, all);
      return res.status(201).json({ success: true, order, payUrl: mode === 'ONLINE' ? `/qr-pay/${encodeURIComponent(order.id)}` : null });
    } catch (e) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(500).json({ success: false, error: e.message });
    }
  });
}

try { fs.writeFileSync(INDEX_FILE, customerHtml(BACKEND_URL), 'utf8'); } catch {}

app.use((_, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(['/api/qr', '/api/s'], (req, res, next) => {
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

app.use(express.json({ limit: '50kb' }));
const upload = multer({
  storage: multer.diskStorage({
    destination: (_, __, cb) => cb(null, UPLOAD_DIR),
    filename: (_, fl, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(fl.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});

app.post('/api/qr/auto-paid-alert', (req, res) => {
  const sec = String(req.headers['x-auto-paid-secret'] || req.body?.secret || '').trim();
  if (!safeEq(sec, AUTO_PAID_SECRET)) return res.status(401).json({ error: 'Invalid secret' });
  const m = String(req.body?.text || req.body?.message || '').match(/(?:₹|rs\.?|inr)\s*([0-9]+(?:\.[0-9]{1,2})?)/i);
  const amt = Number(req.body?.amount || (m ? m[1] : 0));
  if (!amt) return res.status(400).json({ error: 'Amount missing' });
  const list = readJson(DATA_FILE);
  const o = list.find((x) => x.paymentMethod === 'ONLINE' && x.paymentStatus === 'PENDING' && Math.abs(Number(x.amount) - amt) < 0.01);
  if (!o) return res.json({ matched: false });
  o.paymentStatus = 'PAID';
  o.paidAt = new Date().toISOString();
  writeJson(DATA_FILE, list);
  res.json({ matched: true, orderId: o.id, token: o.token });
});

app.get('/', (_, res) => res.redirect(302, '/qr-print'));
app.get(['/qr-print', '/index.html'], (_, res) => { res.setHeader('Cache-Control', 'no-store'); res.type('html').send(customerHtml('')); });
app.get('/api/qr/settings', (_, res) => { const s = readJson(SETTINGS_FILE); res.json({ shopName: s.shopName, rates: s.rates, upiReady: isValidUpi(s.upiId) }); });
app.post('/api/qr/orders', (req, res) => { const s = readJson(SETTINGS_FILE); saveOrder({ req, shopSlug: 'afd-hub', shopUpi: s.upiId, rates: s.rates, res }); });
app.get('/api/qr/orders/:id/status', (req, res) => { const o = readJson(DATA_FILE).find((x) => x.id === req.params.id); if (!o) return res.status(404).end(); res.json({ paymentStatus: o.paymentStatus, printStatus: o.printStatus }); });


app.post('/api/qr/orders/:id/utr', (req, res) => {
  const utr = String(req.body?.utr || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
  if (utr.length < 6) return res.status(400).json({ error: 'Valid UTR / Ref number daalein' });
  const list = readJson(DATA_FILE);
  const o = list.find((x) => x.id === req.params.id);
  if (!o) return res.status(404).json({ error: 'Order nahi mila' });
  o.utr = utr;
  if (o.paymentStatus === 'PENDING') o.paymentStatus = 'VERIFYING';
  writeJson(DATA_FILE, list);
  res.json({ success: true, paymentStatus: o.paymentStatus, utr });
});

app.get('/qr-pay/:id', async (req, res) => {
  const o = readJson(DATA_FILE).find((x) => x.id === req.params.id);
  if (!o) return res.status(404).send('Order not found');
  const shop = getShop(o.shopSlug || 'afd-hub');
  const s = readJson(SETTINGS_FILE);
  const upiId = o.upiId || (shop && shop.upiId) || s.upiId || '';
  const shopName = (shop && shop.shopName) || s.shopName || 'AFD Hub Print Center';
  if (!isValidUpi(upiId)) return res.status(400).send('Dukandar UPI ID set nahi hai.');
  const links = upiLinksFor({ upiId, shopName, amount: o.amount, token: o.token });
  const qr = await QRCode.toDataURL(links.upi, { width: 240, margin: 2 });
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pay ₹${esc(Number(o.amount).toFixed(2))}</title><style>*{box-sizing:border-box}body{margin:0;padding:16px;background:#f2f6f5;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}.card{background:#fff;padding:24px;border-radius:20px;text-align:center;max-width:390px;width:100%}.apps{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px}.a{display:block;padding:12px;border-radius:10px;color:#fff;text-decoration:none;font-weight:800;font-size:14px}.pp{background:#5f259f}.gp{background:#1a73e8}.pt{background:#0284c7}.up{background:#0f766e}</style></head><body><div class="card"><div>${esc(shopName)} • Token</div><h1 style="margin:4px 0;color:#0f766e">#${esc(o.token)}</h1><p><b>₹${esc(Number(o.amount).toFixed(2))}</b></p><img src="${qr}" style="width:205px;height:205px"><p style="font-size:12.5px">UPI: <b>${esc(upiId)}</b></p><div class="apps"><a class="a pp" id="bPp" href="#">PhonePe</a><a class="a gp" id="bGp" href="#">GPay</a><a class="a pt" id="bPt" href="#">Paytm</a><a class="a up" href="${esc(links.upi)}">Any UPI</a></div><input id="utrBox" placeholder="12-digit UPI UTR / Ref No." style="width:100%;margin-top:10px;padding:10px;border:1.5px solid #cbd5e1;border-radius:10px;font-size:13.5px"><button id="dn" style="width:100%;margin-top:10px;padding:12px;border:0;border-radius:10px;background:#10231e;color:#fff;font-weight:700">Payment Ho Gaya</button></div><script>const L=${JSON.stringify(links)},isA=/Android/i.test(navigator.userAgent);bPp.href=isA?L.phonepeIntent:L.phonepe;bGp.href=isA?L.gpayIntent:L.gpay;bPt.href=isA?L.paytmIntent:L.paytm;const done='/qr-done?orderId='+encodeURIComponent(${JSON.stringify(o.id)});dn.onclick=async()=>{const u=(utrBox.value||'').trim();if(u.length>=6){await fetch('/api/qr/orders/'+encodeURIComponent(${JSON.stringify(o.id)})+'/utr',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({utr:u})});}location.href=done;};setInterval(async()=>{try{const r=await fetch('/api/qr/orders/'+encodeURIComponent(${JSON.stringify(o.id)})+'/status');if((await r.json()).paymentStatus==='PAID')location.href=done;}catch{}},2500);</script></body></html>`);
});

app.get('/qr-done', (req, res) => {
  const o = readJson(DATA_FILE).find((x) => x.id === String(req.query.orderId || ''));
  const paid = o?.paymentStatus === 'PAID';
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:28px;border-radius:20px;text-align:center;max-width:360px;width:92%"><span style="padding:4px 12px;border-radius:999px;font-size:12px;font-weight:800;background:${paid ? '#dcfce7' : '#fef3c7'};color:${paid ? '#15803d' : '#b45309'}">${esc(o?.paymentMethod || 'CASH')} • ${esc(o?.paymentStatus || 'PENDING')}</span><h1 style="font-size:44px;color:#0f766e;margin:10px 0">#${esc(o?.token || '----')}</h1><p>₹${esc(Number(o?.amount || 0).toFixed(2))}</p><a href="/qr-print" style="display:block;padding:12px;background:#0f766e;color:#fff;border-radius:10px;text-decoration:none;font-weight:800">Send Another Print</a></div></body></html>`);
});

app.get('/shop-qr', async (_, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(qrCardHtml(readJson(SETTINGS_FILE).shopName, CUSTOMER_URL, await QRCode.toDataURL(CUSTOMER_URL, { width: 380, margin: 2 })));
});

app.get('/admin/qr-orders', (_, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin Queue</title><style>*{box-sizing:border-box}body{margin:0;background:#f2f6f5;font-family:system-ui,sans-serif;color:#10231e}header{background:linear-gradient(135deg,#0c3531,#0f766e);color:#fff;padding:14px 18px}.in{max-width:1020px;margin:0 auto;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center}main{max-width:1020px;margin:14px auto;padding:0 14px}.box{background:#fff;border:1px solid #d6e2dd;border-radius:14px;padding:14px;margin-bottom:12px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}input{width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:9px}.btn{padding:8px 11px;border:0;border-radius:9px;background:#0f766e;color:#fff;font-weight:700;font-size:12.5px;cursor:pointer;text-decoration:none;display:inline-block}.ok{background:#15803d}.dk{background:#1e293b}.bd{background:#b91c1c}.gh{background:rgba(255,255,255,.18)}.row{background:#fff;border:1px solid #d6e2dd;border-left:5px solid #0f766e;border-radius:12px;padding:12px;margin-bottom:8px;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center}</style></head><body>
<header><div class="in"><b>Shop Print Queue</b><div style="display:flex;gap:6px;flex-wrap:wrap"><input id="kb" type="password" placeholder="Admin Key" style="width:190px"><button class="btn dk" id="cb" type="button">Connect</button><a class="btn gh" href="${CUSTOMER_URL}" target="_blank">Customer Link</a><a class="btn gh" href="/shop-qr" target="_blank">Counter QR</a><a class="btn gh" href="/super-admin" target="_blank">Plans &amp; Shops</a></div></div></header>
<main><details class="box" open><summary style="cursor:pointer;font-weight:800">Shop Name, UPI ID &amp; Rates</summary><div class="grid" style="margin-top:8px"><input id="sn" placeholder="Shop Name"><input id="su" placeholder="UPI ID (shop@okaxis)"><input id="b1" type="number" placeholder="B&W 1"><input id="b2" type="number" placeholder="B&W 2"><input id="c1" type="number" placeholder="Col 1"><input id="c2" type="number" placeholder="Col 2"></div><button class="btn ok" id="sb" type="button" style="margin-top:8px">Save</button> <span id="sm"></span></details><div id="list" class="box">Connect dabayein.</div></main><iframe id="pf" style="display:none"></iframe>
<script>const E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const K=()=>{const v=kb.value.trim();if(v)sessionStorage.setItem('ak',v);return v||sessionStorage.getItem('ak')||'';};if(sessionStorage.getItem('ak'))kb.value=sessionStorage.getItem('ak');
async function loadSet(){const r=await fetch('/api/admin/qr/settings',{headers:{'x-admin-key':K()}});if(!r.ok)return;const s=await r.json();sn.value=s.shopName;su.value=s.upiId||'';b1.value=s.rates.bwSingle;b2.value=s.rates.bwDouble;c1.value=s.rates.colorSingle;c2.value=s.rates.colorDouble;}
sb.onclick=async()=>{const r=await fetch('/api/admin/qr/settings',{method:'PUT',headers:{'Content-Type':'application/json','x-admin-key':K()},body:JSON.stringify({shopName:sn.value.trim(),upiId:su.value.trim(),rates:{bwSingle:+b1.value,bwDouble:+b2.value,colorSingle:+c1.value,colorDouble:+c2.value}})});sm.textContent=r.ok?'Saved!':'Error';};
async function loadOrd(){const k=K();if(!k)return;const r=await fetch('/api/admin/qr/orders',{headers:{'x-admin-key':k}});if(!r.ok){list.textContent='Invalid Key';return;}const rows=await r.json();list.innerHTML=rows.length?'':'No orders';for(const o of rows){const d=document.createElement('div');d.className='row';d.innerHTML='<div><b>#'+E(o.token)+'</b> '+E(o.customerName)+' • ₹'+Number(o.amount).toFixed(2)+' ['+E(o.paymentMethod)+'/'+E(o.paymentStatus)+'] ['+E(o.printStatus)+'] • '+E(o.originalName)+' ('+E(o.shopSlug||'afd-hub')+')</div>';const ac=document.createElement('div');ac.style.cssText='display:flex;gap:5px';const mk=(t,c,fn)=>{const b=document.createElement('button');b.className='btn '+c;b.textContent=t;b.onclick=fn;return b;};ac.append(mk('Print','',()=>pr(o.fileName)),mk(o.paymentStatus==='PAID'?'Unpaid':'Paid','ok',()=>pt(o.id,{paymentStatus:o.paymentStatus==='PAID'?'PENDING':'PAID'})),mk(o.printStatus==='PRINTED'?'Queue':'Printed','dk',()=>pt(o.id,{printStatus:o.printStatus==='PRINTED'?'QUEUED':'PRINTED'})),mk('Del','bd',()=>dl(o.id)));d.appendChild(ac);list.appendChild(d);}}
async function pr(n){const r=await fetch('/api/admin/qr/files/'+encodeURIComponent(n),{headers:{'x-admin-key':K()}});if(!r.ok)return;const u=URL.createObjectURL(await r.blob());pf.onload=()=>{try{pf.contentWindow.focus();pf.contentWindow.print();}catch{window.open(u,'_blank');}};pf.src=u;}
async function pt(id,b){await fetch('/api/admin/qr/orders/'+encodeURIComponent(id),{method:'PATCH',headers:{'Content-Type':'application/json','x-admin-key':K()},body:JSON.stringify(b)});loadOrd();}
async function dl(id){await fetch('/api/admin/qr/orders/'+encodeURIComponent(id),{method:'DELETE',headers:{'x-admin-key':K()}});loadOrd();}
cb.onclick=()=>{loadSet();loadOrd();};if(K()){loadSet();loadOrd();}setInterval(()=>{if(K())loadOrd();},4000);</script></body></html>`);
});

app.get('/api/admin/qr/settings', requireAdmin, (_, res) => res.json(readJson(SETTINGS_FILE)));
app.put('/api/admin/qr/settings', requireAdmin, (req, res) => {
  const cur = readJson(SETTINGS_FILE);
  const upiId = String(req.body.upiId ?? cur.upiId ?? '').trim();
  if (upiId && !isValidUpi(upiId)) return res.status(400).json({ error: 'Valid UPI ID daalein' });
  const next = {
    shopName: String(req.body.shopName || cur.shopName).trim().slice(0, 80), upiId,
    rates: {
      bwSingle: Math.max(0, Number(req.body?.rates?.bwSingle ?? cur.rates.bwSingle) || 0),
      bwDouble: Math.max(0, Number(req.body?.rates?.bwDouble ?? cur.rates.bwDouble) || 0),
      colorSingle: Math.max(0, Number(req.body?.rates?.colorSingle ?? cur.rates.colorSingle) || 0),
      colorDouble: Math.max(0, Number(req.body?.rates?.colorDouble ?? cur.rates.colorDouble) || 0),
    },
  };
  writeJson(SETTINGS_FILE, next);
  res.json({ success: true, settings: next });
});
app.get('/api/admin/qr/orders', requireAdmin, (_, res) => res.json(readJson(DATA_FILE)));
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

app.get('/super-admin', (_, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Super Admin</title><style>*{box-sizing:border-box}body{margin:0;background:#f2f6f5;font-family:system-ui,sans-serif;color:#10231e}header{background:#0f766e;color:#fff;padding:14px 18px;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center}main{max-width:1000px;margin:14px auto;padding:0 14px}.box{background:#fff;border:1px solid #d6e2dd;border-radius:14px;padding:14px;margin-bottom:12px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}input,select{width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:9px;background:#fff}.btn{padding:8px 11px;border:0;border-radius:9px;background:#0f766e;color:#fff;font-weight:700;font-size:12.5px;cursor:pointer;text-decoration:none;display:inline-block}.ok{background:#15803d}.wr{background:#b45309}.bd{background:#b91c1c}.dk{background:#1e293b}.row{display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;padding:10px;border:1px solid #d6e2dd;border-radius:10px;margin-top:8px}</style></head><body>
<header><b>Plans &amp; Dukandar Manager</b><div style="display:flex;gap:6px"><input id="sk" type="password" placeholder="Super Admin Key" style="width:200px"><button class="btn dk" id="lb" type="button">Connect</button></div></header>
<main><div class="box"><b>1. Plan Add Karein</b><div class="grid" style="margin-top:8px"><input id="pid" placeholder="ID (gold-90)"><input id="pnm" placeholder="Name"><input id="ppr" type="number" value="499"><input id="pdy" type="number" value="90"></div><button class="btn ok" id="sp" type="button" style="margin-top:8px">Save Plan</button><div id="plist"></div></div>
<div class="box"><b>2. Naya Dukandar Add Karein</b><div class="grid" style="margin-top:8px"><input id="fs" placeholder="Slug (raj-xerox)"><input id="fn" placeholder="Shop Name"><input id="fu" placeholder="UPI ID"><select id="fp"></select><input id="fk" placeholder="Owner Key"></div><button class="btn ok" id="cs" type="button" style="margin-top:8px">Create Shop</button></div>
<div class="box"><b>3. Dukandar List</b><div id="slist">Connect dabayein.</div></div></main>
<script>const E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const K=()=>{const v=sk.value.trim();if(v)sessionStorage.setItem('sak',v);return v||sessionStorage.getItem('sak')||'';};if(sessionStorage.getItem('sak'))sk.value=sessionStorage.getItem('sak');
async function load(){const h={'x-super-key':K()};const pr=await fetch('/api/super/plans',{headers:h});if(!pr.ok){slist.textContent='Invalid Key';return;}const plans=await pr.json();fp.innerHTML=plans.map(p=>'<option value="'+E(p.id)+'">'+E(p.name)+' (₹'+E(p.price)+'/'+E(p.days)+'d)</option>').join('');plist.innerHTML=plans.map(p=>'<div class="row"><span><b>'+E(p.name)+'</b> • ₹'+E(p.price)+' / '+E(p.days)+'d</span><button class="btn bd" onclick="dp(\\''+E(p.id)+'\\')">Del</button></div>').join('');const shops=await(await fetch('/api/super/shops',{headers:h})).json();slist.innerHTML=shops.map(s=>'<div class="row"><div><b>'+E(s.shopName)+'</b> (<code>'+E(s.slug)+'</code>) • '+E(s.plan)+' • Exp: '+E(String(s.expiresAt).slice(0,10))+' • UPI: '+E(s.upiId||'Not set')+' • Key: <code>'+E(s.ownerKey)+'</code></div><div style="display:flex;gap:5px;flex-wrap:wrap"><a class="btn" target="_blank" href="/s/'+E(s.slug)+'">Customer</a><a class="btn dk" target="_blank" href="/shop-qr/'+E(s.slug)+'">QR</a><a class="btn dk" target="_blank" href="/shop-admin/'+E(s.slug)+'">Owner</a><button class="btn wr" onclick="tg(\\''+E(s.slug)+'\\','+(!s.active)+')">'+(s.active?'Pause':'Activate')+'</button></div></div>').join('');}
sp.onclick=async()=>{await fetch('/api/super/plans',{method:'POST',headers:{'Content-Type':'application/json','x-super-key':K()},body:JSON.stringify({id:pid.value,name:pnm.value,price:ppr.value,days:pdy.value})});load();};
async function dp(id){await fetch('/api/super/plans/'+encodeURIComponent(id),{method:'DELETE',headers:{'x-super-key':K()}});load();}
cs.onclick=async()=>{await fetch('/api/super/shops',{method:'POST',headers:{'Content-Type':'application/json','x-super-key':K()},body:JSON.stringify({slug:fs.value,shopName:fn.value,upiId:fu.value,plan:fp.value,ownerKey:fk.value})});load();};
async function tg(slug,active){await fetch('/api/super/shops/'+encodeURIComponent(slug),{method:'PATCH',headers:{'Content-Type':'application/json','x-super-key':K()},body:JSON.stringify({active})});load();}
lb.onclick=load;if(K())load();</script></body></html>`);
});

app.get('/api/super/plans', requireAdmin, (_, res) => res.json(getPlans()));
app.post('/api/super/plans', requireAdmin, (req, res) => {
  const id = cleanSlug(req.body.id || req.body.name);
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!id || !name) return res.status(400).json({ error: 'ID & Name required' });
  const list = getPlans();
  const item = { id, name, price: Math.max(0, Number(req.body.price) || 0), days: Math.max(1, parseInt(req.body.days, 10) || 30) };
  const idx = list.findIndex((p) => p.id === id);
  if (idx >= 0) list[idx] = item; else list.push(item);
  writeJson(PLANS_FILE, list);
  res.json({ success: true, plan: item });
});
app.delete('/api/super/plans/:id', requireAdmin, (req, res) => {
  const list = getPlans().filter((p) => p.id !== cleanSlug(req.params.id));
  if (!list.length) return res.status(400).json({ error: 'Keep 1 plan' });
  writeJson(PLANS_FILE, list);
  res.json({ success: true });
});
app.get('/api/super/shops', requireAdmin, (_, res) => res.json(readJson(SHOPS_FILE)));
app.post('/api/super/shops', requireAdmin, (req, res) => {
  const slug = cleanSlug(req.body.slug || req.body.shopName);
  const shopName = String(req.body.shopName || '').trim().slice(0, 80);
  const upiId = String(req.body.upiId || '').trim();
  if (!slug || !shopName) return res.status(400).json({ error: 'Slug & Name required' });
  if (upiId && !isValidUpi(upiId)) return res.status(400).json({ error: 'Invalid UPI ID' });
  const list = readJson(SHOPS_FILE);
  if (list.some((x) => x.slug === slug)) return res.status(409).json({ error: 'Slug exists' });
  const p = findPlan(req.body.plan);
  const shop = { slug, shopName, upiId, ownerKey: String(req.body.ownerKey || '').trim() || ('key-' + crypto.randomBytes(4).toString('hex')), plan: p.id, active: true, expiresAt: new Date(Date.now() + p.days * 86400000).toISOString(), rates: { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 } };
  list.unshift(shop);
  writeJson(SHOPS_FILE, list);
  res.status(201).json({ success: true, shop });
});
app.patch('/api/super/shops/:slug', requireAdmin, (req, res) => {
  const list = readJson(SHOPS_FILE);
  const shop = list.find((x) => x.slug === cleanSlug(req.params.slug));
  if (!shop) return res.status(404).end();
  if (typeof req.body.active === 'boolean') shop.active = req.body.active;
  writeJson(SHOPS_FILE, list);
  res.json({ success: true, shop });
});

app.get('/api/s/:slug/info', (req, res) => { const shop = getShop(req.params.slug); if (!shop) return res.status(404).json({ error: 'Shop nahi mili' }); res.json({ shopName: shop.shopName, rates: shop.rates, live: isShopLive(shop) }); });
app.post('/api/s/:slug/orders', (req, res) => { const shop = getShop(req.params.slug); if (!isShopLive(shop)) return res.status(403).json({ success: false, error: 'Plan paused/expired' }); saveOrder({ req, shopSlug: shop.slug, shopUpi: shop.upiId, rates: shop.rates, res }); });
app.get('/s/:slug', (req, res) => { const shop = getShop(req.params.slug); if (!shop) return res.status(404).send('Shop nahi mili.'); if (!isShopLive(shop)) return res.status(403).send('Plan expired/paused.'); res.setHeader('Cache-Control', 'no-store'); res.type('html').send(customerHtml('', `/api/s/${shop.slug}/info`, `/api/s/${shop.slug}/orders`)); });
app.get('/shop-qr/:slug', async (req, res) => { const shop = getShop(req.params.slug); if (!shop) return res.status(404).send('Shop nahi mili.'); const url = `${BACKEND_URL}/s/${shop.slug}`; res.type('html').send(qrCardHtml(shop.shopName, url, await QRCode.toDataURL(url, { width: 380, margin: 2 }))); });

app.get('/api/owner/:slug/orders', requireOwner, (req, res) => res.json(readJson(DATA_FILE).filter((o) => (o.shopSlug || 'afd-hub') === req.shop.slug)));
app.get('/api/owner/:slug/files/:name', requireOwner, (req, res) => {
  const fp = path.join(UPLOAD_DIR, path.basename(req.params.name));
  if (!fp.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(fp)) return res.status(404).end();
  res.sendFile(fp);
});
app.put('/api/owner/:slug/settings', requireOwner, (req, res) => {
  const list = readJson(SHOPS_FILE);
  const shop = list.find((x) => x.slug === req.shop.slug);
  const upi = String(req.body.upiId ?? shop.upiId ?? '').trim();
  if (upi && !isValidUpi(upi)) return res.status(400).json({ error: 'Invalid UPI ID' });
  shop.upiId = upi;
  writeJson(SHOPS_FILE, list);
  res.json({ success: true });
});
app.patch('/api/owner/:slug/orders/:id', requireOwner, (req, res) => {
  const list = readJson(DATA_FILE);
  const o = list.find((x) => x.id === req.params.id && (x.shopSlug || 'afd-hub') === req.shop.slug);
  if (!o) return res.status(404).end();
  if (['PENDING', 'PAID'].includes(req.body.paymentStatus)) o.paymentStatus = req.body.paymentStatus;
  if (['QUEUED', 'PRINTED'].includes(req.body.printStatus)) o.printStatus = req.body.printStatus;
  writeJson(DATA_FILE, list);
  res.json({ success: true });
});
app.delete('/api/owner/:slug/orders/:id', requireOwner, (req, res) => {
  const list = readJson(DATA_FILE);
  const i = list.findIndex((x) => x.id === req.params.id && (x.shopSlug || 'afd-hub') === req.shop.slug);
  if (i === -1) return res.status(404).end();
  const [rem] = list.splice(i, 1);
  const fp = path.join(UPLOAD_DIR, path.basename(rem.fileName || ''));
  if (fs.existsSync(fp)) fs.unlinkSync(fp);
  writeJson(DATA_FILE, list);
  res.json({ success: true });
});

app.get('/shop-admin/:slug', (req, res) => {
  const shop = getShop(req.params.slug);
  if (!shop) return res.status(404).send('Shop nahi mili.');
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(shop.shopName)} Owner</title><style>*{box-sizing:border-box}body{margin:0;padding:16px;background:#f2f6f5;font-family:system-ui,sans-serif}.btn{padding:8px 11px;border:0;border-radius:9px;background:#0f766e;color:#fff;font-weight:700;cursor:pointer;text-decoration:none;font-size:12.5px}.ok{background:#15803d}.dk{background:#1e293b}.bd{background:#b91c1c}.row{background:#fff;padding:12px;border:1px solid #d6e2dd;border-radius:12px;margin-top:8px;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center}input{padding:8px 10px;border:1px solid #cbd5e1;border-radius:9px}</style></head><body><div style="max-width:920px;margin:0 auto"><h2>${esc(shop.shopName)} <small style="color:#0f766e">(${esc(shop.plan)} • Exp: ${esc(String(shop.expiresAt).slice(0, 10))})</small></h2><div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px"><input id="ok" type="password" placeholder="Owner Key"><button class="btn dk" id="cb">Connect</button><input id="up" value="${esc(shop.upiId)}" placeholder="Dukandar UPI ID"><button class="btn ok" id="su">Save UPI</button><a class="btn" target="_blank" href="/shop-qr/${esc(shop.slug)}">Shop QR</a></div><div id="out">Owner Key daal kar Connect dabayein.</div></div><iframe id="pf" style="display:none"></iframe><script>const S=${JSON.stringify(shop.slug)},E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const K=()=>{const v=ok.value.trim();if(v)sessionStorage.setItem('ow_'+S,v);return v||sessionStorage.getItem('ow_'+S)||'';};if(sessionStorage.getItem('ow_'+S))ok.value=sessionStorage.getItem('ow_'+S);
async function load(){const r=await fetch('/api/owner/'+S+'/orders',{headers:{'x-owner-key':K()}});if(!r.ok){out.textContent='Invalid Owner Key';return;}const rows=await r.json();out.innerHTML=rows.length?'':'No orders';for(const o of rows){const d=document.createElement('div');d.className='row';d.innerHTML='<div><b>#'+E(o.token)+'</b> '+E(o.customerName)+' • ₹'+Number(o.amount).toFixed(2)+' ['+E(o.paymentMethod)+'/'+E(o.paymentStatus)+'] ['+E(o.printStatus)+'] • '+E(o.originalName)+'</div>';const ac=document.createElement('div');ac.style.cssText='display:flex;gap:5px';const mk=(t,c,fn)=>{const b=document.createElement('button');b.className='btn '+c;b.textContent=t;b.onclick=fn;return b;};ac.append(mk('Print','',()=>pr(o.fileName)),mk(o.paymentStatus==='PAID'?'Unpaid':'Paid','ok',()=>pt(o.id,{paymentStatus:o.paymentStatus==='PAID'?'PENDING':'PAID'})),mk(o.printStatus==='PRINTED'?'Queue':'Printed','dk',()=>pt(o.id,{printStatus:o.printStatus==='PRINTED'?'QUEUED':'PRINTED'})),mk('Del','bd',()=>dl(o.id)));d.appendChild(ac);out.appendChild(d);}}
async function pr(n){const r=await fetch('/api/owner/'+S+'/files/'+encodeURIComponent(n),{headers:{'x-owner-key':K()}});if(!r.ok)return;const u=URL.createObjectURL(await r.blob());pf.onload=()=>{try{pf.contentWindow.focus();pf.contentWindow.print();}catch{window.open(u,'_blank');}};pf.src=u;}
async function pt(id,b){await fetch('/api/owner/'+S+'/orders/'+encodeURIComponent(id),{method:'PATCH',headers:{'Content-Type':'application/json','x-owner-key':K()},body:JSON.stringify(b)});load();}
async function dl(id){await fetch('/api/owner/'+S+'/orders/'+encodeURIComponent(id),{method:'DELETE',headers:{'x-owner-key':K()}});load();}
su.onclick=async()=>{const r=await fetch('/api/owner/'+S+'/settings',{method:'PUT',headers:{'Content-Type':'application/json','x-owner-key':K()},body:JSON.stringify({upiId:up.value.trim()})});alert(r.ok?'UPI Saved!':'Error');};
cb.onclick=load;if(K())load();setInterval(()=>{if(K())load();},4000);</script></body></html>`);
});

app.listen(PORT, HOST, () => {
  console.log(`Customer: ${CUSTOMER_URL}`);
  console.log(`Admin:    http://127.0.0.1:${PORT}/admin/qr-orders (Key: ${ADMIN_KEY})`);
  console.log(`Super:    http://127.0.0.1:${PORT}/super-admin`);
});
