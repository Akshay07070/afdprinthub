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
  'https://cubic-mediumorchid-mule-83.hostingersite.com'
).trim().replace(/\/+$/, '');
const CUSTOMER_URL = `${BACKEND_URL}/qr-print`;
const GITHUB_ORIGIN = (
  process.env.GITHUB_ORIGIN || 'https://akshay07070.github.io'
).trim().replace(/\/+$/, '');
const ALLOWED_ORIGINS = new Set([GITHUB_ORIGIN, BACKEND_URL]);

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'printdesk-data'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const DATA_FILE = path.join(DATA_DIR, 'qr-orders.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'qr-settings.json');
const SHOPS_FILE = path.join(DATA_DIR, 'qr-shops.json');
const PLANS_FILE = path.join(DATA_DIR, 'qr-plans.json');
const UPGRADE_FILE = path.join(DATA_DIR, 'qr-upgrades.json');
const SECRET_FILE = path.join(DATA_DIR, '.runtime-secrets.json');
const INDEX_FILE = path.join(__dirname, 'index.html');

const savedSecrets = fs.existsSync(SECRET_FILE)
  ? JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8'))
  : {};
const ADMIN_KEY = (process.env.ADMIN_KEY || savedSecrets.adminKey || 'd2077f24e8ffbf94fbed2d4b0e40c5b1').trim();
if (!savedSecrets.adminKey) {
  fs.writeFileSync(SECRET_FILE, JSON.stringify({ adminKey: ADMIN_KEY }, null, 2));
}
const ALLOW_REMOTE_ADMIN = process.env.ALLOW_REMOTE_ADMIN !== 'false';

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, d) => {
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(d, null, 2));
  fs.renameSync(`${f}.tmp`, f);
};

const DEFAULT_CF_APP_ID = (process.env.CASHFREE_APP_ID || '').trim();
const DEFAULT_CF_SECRET = (process.env.CASHFREE_SECRET_KEY || '').trim();
const CF_SDK = 'https://sdk.cashfree.com/js/v3/cashfree.js';

if (!fs.existsSync(DATA_FILE)) writeJson(DATA_FILE, []);
if (!fs.existsSync(UPGRADE_FILE)) writeJson(UPGRADE_FILE, []);
if (!fs.existsSync(SETTINGS_FILE)) {
  writeJson(SETTINGS_FILE, {
    shopName: 'AFD Hub Print Center',
    cfEnv: process.env.CASHFREE_ENV || 'SANDBOX',
    cfAppId: process.env.CASHFREE_APP_ID || DEFAULT_CF_APP_ID,
    cfSecret: process.env.CASHFREE_SECRET_KEY || DEFAULT_CF_SECRET,
    rates: { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 },
  });
}
if (!fs.existsSync(PLANS_FILE)) {
  writeJson(PLANS_FILE, [
    { id: 'trial', name: '7-Day Trial', price: 49, days: 7, badge: 'Starter', perks: 'QR Upload, Sound Alert, Cashfree PG' },
    { id: 'starter', name: 'Starter Monthly', price: 199, days: 30, badge: 'Popular', perks: 'Unlimited Orders, Own Cashfree Keys, 1-Click Print' },
    { id: 'pro', name: 'Premium Pro', price: 399, days: 30, badge: 'Premium', perks: 'Priority Alerts, Custom Rates, Branded QR' },
    { id: 'yearly', name: 'Premium Yearly', price: 2999, days: 365, badge: 'Best Value', perks: 'All Premium Features for 12 Months' },
  ]);
}
if (!fs.existsSync(SHOPS_FILE)) {
  const s = readJson(SETTINGS_FILE);
  writeJson(SHOPS_FILE, [
    {
      slug: 'afd-hub',
      shopName: s.shopName || 'AFD Hub Print Center',
      ownerKey: process.env.AFD_OWNER_KEY || 'afd-owner-1001',
      cfAppId: '',
      cfSecret: '',
      cfEnv: '',
      plan: 'yearly',
      isPremium: true,
      active: true,
      expiresAt: new Date(Date.now() + 365 * 86400000).toISOString(),
      rates: s.rates || { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 },
    },
    {
      slug: 'abc',
      shopName: 'abc',
      ownerKey: process.env.ABC_OWNER_KEY || 'abc-123',
      cfAppId: '',
      cfSecret: '',
      cfEnv: '',
      plan: 'trial',
      isPremium: false,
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
const getPlans = () => readJson(PLANS_FILE);
const findPlan = (id) => getPlans().find((p) => p.id === cleanSlug(id)) || getPlans()[0];
const getShop = (slug) => readJson(SHOPS_FILE).find((s) => s.slug === cleanSlug(slug));
const isShopLive = (shop) => Boolean(shop && shop.active && Date.parse(shop.expiresAt || '') > Date.now());

function getCashfreeConfig(shop = null) {
  const s = readJson(SETTINGS_FILE);
  const useShop = Boolean(shop && shop.cfAppId && shop.cfSecret);
  const appId = String(useShop ? shop.cfAppId : (process.env.CASHFREE_APP_ID || s.cfAppId || DEFAULT_CF_APP_ID)).trim();
  const secret = String(useShop ? shop.cfSecret : (process.env.CASHFREE_SECRET_KEY || s.cfSecret || DEFAULT_CF_SECRET)).trim();
  const rawEnv = String(useShop ? (shop.cfEnv || s.cfEnv || 'SANDBOX') : (process.env.CASHFREE_ENV || s.cfEnv || 'SANDBOX')).trim().toUpperCase();
  const env = appId.startsWith('TEST') ? 'SANDBOX' : (rawEnv === 'PROD' ? 'PROD' : 'SANDBOX');
  const api = env === 'PROD' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';
  return { appId, secret, env, api, ready: Boolean(appId && secret), source: useShop ? 'SHOP' : 'PLATFORM' };
}

async function createCfSession({ cfg, orderId, amount, note, customerName, phone, returnUrl }) {
  const res = await fetch(cfg.api + '/orders', {
    method: 'POST',
    headers: {
      'x-client-id': cfg.appId,
      'x-client-secret': cfg.secret,
      'x-api-version': '2023-08-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      order_id: orderId,
      order_amount: Number(Number(amount).toFixed(2)),
      order_currency: 'INR',
      order_note: String(note || 'Print Desk Order').slice(0, 120),
      customer_details: {
        customer_id: 'cust_' + String(orderId).replace(/[^a-zA-Z0-9_-]/g, '').slice(-24),
        customer_name: String(customerName || 'Walk-in').slice(0, 60),
        customer_phone: (phone && String(phone).length === 10) ? String(phone) : '9999999999',
      },
      order_meta: {
        return_url: returnUrl,
        notify_url: 'https://cubic-mediumorchid-mule-83.hostingersite.com/api/qr/webhooks/cashfree',
      },
    }),
  });
  const raw = await res.text();
  let data = {};
  try { data = JSON.parse(raw); } catch { throw new Error("Cashfree non-JSON (" + res.status + ") from " + cfg.api); }
  if (!res.ok || !data.payment_session_id) {
    throw new Error(data.message || ('Cashfree HTTP ' + res.status));
  }
  return data.payment_session_id;
}

async function fetchCfOrderStatus(cfg, orderId) {
  const res = await fetch(cfg.api + '/orders/' + encodeURIComponent(orderId), {
    headers: {
      'x-client-id': cfg.appId,
      'x-client-secret': cfg.secret,
      'x-api-version': '2023-08-01',
    },
  });
  if (!res.ok) return null;
  return res.json();
}

function calcAmount({ colorType, sides, pages, copies }, r) {
  const p = Math.min(500, Math.max(1, parseInt(pages, 10) || 1));
  const c = Math.min(100, Math.max(1, parseInt(copies, 10) || 1));
  const unit = colorType === 'color'
    ? (sides === 'double' ? r.colorDouble : r.colorSingle)
    : (sides === 'double' ? r.bwDouble : r.bwSingle);
  return { pages: p, copies: c, unit, total: Number((p * c * unit).toFixed(2)) };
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
  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Print Desk</title>
<style>
:root{--bg:#f2f6f5;--ink:#10231e;--mut:#526962;--card:#fff;--ln:#d6e2dd;--ac:#0f766e;--ac2:#115e59;--soft:#e6f4f1;--gold:#b45309;--goldbg:#fef3c7}
*{box-sizing:border-box}
body{margin:0;padding:16px 12px 28px;background:radial-gradient(circle at top,#d8f0ea,var(--bg) 55%);font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:var(--ink)}
.wrap{max-width:465px;margin:0 auto;background:var(--card);border:1px solid var(--ln);border-radius:22px;overflow:hidden;box-shadow:0 18px 40px rgba(16,35,30,.09)}
.top{padding:18px 20px;background:linear-gradient(135deg,#0c3531,var(--ac));color:#fff;display:flex;justify-content:space-between;align-items:center;gap:10px}
.top h1{margin:0;font-size:18px}.top p{margin:3px 0 0;font-size:12px;opacity:.88}
.prem-pill{padding:6px 11px;border-radius:999px;background:var(--goldbg);color:var(--gold);text-decoration:none;font-size:11.5px;font-weight:800;white-space:nowrap}
form{padding:18px}
.drop{display:block;border:2px dashed #93bbb0;border-radius:14px;padding:16px;text-align:center;background:var(--soft);cursor:pointer;margin-bottom:12px}
.drop input{display:none}
.lbl{font-size:11.5px;font-weight:700;text-transform:uppercase;color:var(--mut);margin:12px 0 5px;display:block}
.pills,.row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.pill input{display:none}
.pill span{display:block;padding:10px;border:1.5px solid var(--ln);border-radius:11px;text-align:center;font-size:13px;font-weight:700;cursor:pointer}
.pill input:checked+span{border-color:var(--ac);background:var(--soft);color:var(--ac2);box-shadow:inset 0 0 0 1px var(--ac)}
input[type=text],input[type=tel],input[type=number],select{width:100%;padding:10px;border:1.5px solid var(--ln);border-radius:10px;font-size:14px;background:#fff;color:var(--ink)}
.bar{margin-top:14px;padding:12px 14px;border-radius:12px;background:#f0f7f5;border:1px solid var(--ln);display:flex;justify-content:space-between;align-items:center;font-size:13px}
.bar b{font-size:19px;color:var(--ac2)}
.go{width:100%;margin-top:12px;padding:13px;border:0;border-radius:12px;background:var(--ac);color:#fff;font-size:15px;font-weight:800;cursor:pointer}
.err{display:none;margin:0 18px 14px;padding:11px;border-radius:10px;background:#fef2f2;color:#b91c1c;font-size:13px}
.foot{padding:10px 18px 16px;text-align:center;font-size:12px;color:var(--mut)}
.foot a{color:var(--gold);font-weight:800;text-decoration:none}
</style></head><body>
<div class="wrap">
  <div class="top">
    <div><h1 id="shopTitle">AFD Hub Print Center</h1><p>Scan &amp; Upload • Instant Token • Cashfree Online or Cash</p></div>
    <a class="prem-pill" href="/premium">★ Premium</a>
  </div>
  <form id="f" autocomplete="off" novalidate>
    <label class="drop"><strong id="fileName">Tap or drop file (max 20 MB)</strong><div id="fileMeta" style="font-size:12px;color:#526962">PDF, JPG, PNG</div><input id="fileInput" type="file" name="file" accept=".pdf,.jpg,.jpeg,.png" required></label>
    <div class="row"><div><label class="lbl">Name</label><input type="text" name="customerName" maxlength="60" placeholder="Optional"></div><div><label class="lbl">Mobile</label><input type="tel" name="phone" pattern="[0-9]{10}" maxlength="10" placeholder="10 digits"></div></div>
    <span class="lbl">Color</span><div class="pills"><label class="pill"><input type="radio" name="colorType" value="bw" checked><span>Black &amp; White</span></label><label class="pill"><input type="radio" name="colorType" value="color"><span>Color</span></label></div>
    <span class="lbl">Sides</span><div class="pills"><label class="pill"><input type="radio" name="sides" value="single" checked><span>Single Side</span></label><label class="pill"><input type="radio" name="sides" value="double"><span>Double Side</span></label></div>
    <div class="row"><div><label class="lbl">Pages</label><input id="pages" type="number" name="pages" value="1" min="1" max="500" required></div><div><label class="lbl">Copies</label><input id="copies" type="number" name="copies" value="1" min="1" max="100" required></div></div>
    <label class="lbl">Paper</label><select name="paperSize"><option value="A4">A4</option><option value="Legal">Legal</option><option value="Photo">Photo</option></select>
    <span class="lbl">Payment</span><div class="pills"><label class="pill"><input type="radio" name="paymentMethod" value="CASH" checked><span>Cash at Desk</span></label><label class="pill"><input type="radio" name="paymentMethod" value="ONLINE"><span>Pay Online (Cashfree)</span></label></div>
    <div class="bar"><span id="rateInfo">1p × 1c @ ₹2/page</span><b id="totalTxt">₹2.00</b></div>
    <button class="go" id="goBtn" type="submit">Send Print • ₹2.00</button>
  </form>
  <div class="err" id="err"></div>
  <div class="foot">Apni print shop ke liye QR + Cashfree system chahiye? <a href="/premium">Premium Plan dekhein →</a></div>
</div>
<script>
const API=${JSON.stringify(apiBase)};
let rates={bwSingle:2,bwDouble:3,colorSingle:10,colorDouble:18};
const val=(n)=>(document.querySelector('input[name="'+n+'"]:checked')||{}).value;
function sync(){
  const c=val('colorType'),s=val('sides');
  const p=Math.max(1,parseInt(pages.value,10)||1),k=Math.max(1,parseInt(copies.value,10)||1);
  const u=c==='color'?(s==='double'?rates.colorDouble:rates.colorSingle):(s==='double'?rates.bwDouble:rates.bwSingle);
  const t=(p*k*u).toFixed(2);
  rateInfo.textContent=p+'p × '+k+'c @ ₹'+u+'/page';
  totalTxt.textContent='₹'+t;
  goBtn.textContent=(val('paymentMethod')==='ONLINE'?'Pay via Cashfree • ₹':'Send Print • ₹')+t;
}
fileInput.onchange=()=>{const fl=fileInput.files[0];if(!fl)return;fileName.textContent=fl.name;fileMeta.textContent=(fl.size/1024/1024).toFixed(2)+' MB';};
fetch(API+${JSON.stringify(infoPath)}).then(r=>r.json()).then(d=>{if(d.shopName)shopTitle.textContent=d.shopName;if(d.rates)rates=d.rates;sync();}).catch(sync);
f.onchange=sync;f.oninput=sync;
f.onsubmit=async(e)=>{
  e.preventDefault();
  err.style.display='none';
  if(!fileInput.files||!fileInput.files.length){err.textContent='Pehle PDF, JPG ya PNG file select karein.';err.style.display='block';return;}
  goBtn.disabled=true;
  try{
    const r=await fetch(API+${JSON.stringify(orderPath)},{method:'POST',body:new FormData(f)});
    const d=await r.json();
    if(!r.ok||!d.success)throw new Error(d.error||'Order failed');
    location.href=d.payUrl||((API||'')+'/qr-done?orderId='+encodeURIComponent(d.order.id));
  }catch(ex){
    err.textContent=ex.message;
    err.style.display='block';
  }finally{goBtn.disabled=false;sync();}
};
</script></body></html>`;
}

const qrCardHtml = (title, url, qr) => `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media print{.acts{display:none}}</style></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:24px;border-radius:20px;text-align:center;max-width:360px;width:92%;border:2px solid #0f766e"><h2 style="margin:0 0 6px;color:#0f766e">${esc(title)}</h2><p style="margin:0 0 12px;font-size:13px;color:#526962">Scan karke PDF ya Photo print bhejein</p><img src="${qr}" style="width:230px;height:230px"><div class="acts" style="margin-top:12px;display:flex;gap:8px;justify-content:center"><a href="${esc(url)}" target="_blank" style="padding:10px 14px;border-radius:10px;background:#0f766e;color:#fff;font-weight:700;text-decoration:none;font-size:13px">Open Page</a><button onclick="print()" style="padding:10px 14px;border:0;border-radius:10px;background:#10231e;color:#fff;font-weight:700;cursor:pointer;font-size:13px">Print QR</button></div></div></body></html>`;

function saveOrder({ req, shopSlug, shopName, rates, res }) {
  upload.single('file')(req, res, async (upErr) => {
    try {
      if (upErr || !req.file) return res.status(400).json({ success: false, error: upErr?.message || 'File required' });
      const ext = path.extname(req.file.filename).toLowerCase();
      if (!['.pdf', '.jpg', '.jpeg', '.png'].includes(ext) || !validMagic(req.file.path, ext)) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ success: false, error: 'Invalid PDF/JPG/PNG file' });
      }
      const mode = String(req.body.paymentMethod || '').toUpperCase() === 'ONLINE' ? 'ONLINE' : 'CASH';
      const shop = getShop(shopSlug);
      const cfg = getCashfreeConfig(shop);
      if (mode === 'ONLINE' && !cfg.ready) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ success: false, error: 'Cashfree App ID / Secret Key configured nahi hai.' });
      }
      const colorType = req.body.colorType === 'color' ? 'color' : 'bw';
      const sides = req.body.sides === 'double' ? 'double' : 'single';
      const bill = calcAmount({ colorType, sides, pages: req.body.pages, copies: req.body.copies }, rates);
      const order = {
        id: `ORD_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        shopSlug,
        token: String(crypto.randomInt(1000, 10000)),
        customerName: String(req.body.customerName || 'Walk-in').trim().slice(0, 60) || 'Walk-in',
        phone: String(req.body.phone || '').replace(/[^0-9]/g, '').slice(0, 10),
        fileName: req.file.filename,
        originalName: path.basename(req.file.originalname).slice(0, 100),
        colorType, sides,
        paperSize: ['A4', 'Legal', 'Photo'].includes(req.body.paperSize) ? req.body.paperSize : 'A4',
        pages: bill.pages, copies: bill.copies, amount: bill.total,
        paymentMethod: mode,
        paymentStatus: 'PENDING',
        printStatus: 'QUEUED',
        cfEnv: mode === 'ONLINE' ? cfg.env : '',
        paymentSessionId: '',
        cfPaymentId: '',
        createdAt: new Date().toISOString(),
      };
      if (mode === 'ONLINE') {
        order.paymentSessionId = await createCfSession({
          cfg,
          orderId: order.id,
          amount: order.amount,
          note: `${shopName} Token #${order.token}`,
          customerName: order.customerName,
          phone: order.phone,
          returnUrl: `${BACKEND_URL}/qr-done?orderId=${encodeURIComponent(order.id)}`,
        });
      }
      const all = readJson(DATA_FILE);
      all.unshift(order);
      writeJson(DATA_FILE, all);
      return res.status(201).json({
        success: true,
        order,
        payUrl: mode === 'ONLINE' ? `/qr-pay/${encodeURIComponent(order.id)}` : null,
      });
    } catch (e) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(500).json({ success: false, error: e.message || 'Cashfree error' });
    }
  });
}

function activateShopPlan({ slug, shopName, planId, ownerKey }) {
  const plan = findPlan(planId);
  const shops = readJson(SHOPS_FILE);
  let shop = shops.find((x) => x.slug === cleanSlug(slug));
  const baseMs = shop ? Math.max(Date.now(), Date.parse(shop.expiresAt || '') || 0) : Date.now();
  const expiresAt = new Date(baseMs + plan.days * 86400000).toISOString();
  if (shop) {
    shop.shopName = shopName || shop.shopName;
    shop.plan = plan.id;
    shop.isPremium = plan.price >= 399;
    shop.active = true;
    shop.expiresAt = expiresAt;
    if (ownerKey) shop.ownerKey = ownerKey;
  } else {
    shop = {
      slug: cleanSlug(slug),
      shopName: shopName || slug,
      ownerKey: ownerKey || (`key-${crypto.randomBytes(4).toString('hex')}`),
      cfAppId: '',
      cfSecret: '',
      cfEnv: '',
      plan: plan.id,
      isPremium: plan.price >= 399,
      active: true,
      expiresAt,
      rates: { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 },
    };
    shops.unshift(shop);
  }
  writeJson(SHOPS_FILE, shops);
  return { shop, plan };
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

app.post('/api/qr/webhooks/cashfree', express.raw({ type: 'application/json', limit: '256kb' }), (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const ts = String(req.headers['x-webhook-timestamp'] || '');
  const sig = String(req.headers['x-webhook-signature'] || '');
  const payload = JSON.parse(raw || '{}');
  const orderId = String(payload?.data?.order?.order_id || '');
  const status = payload?.data?.payment?.payment_status;
  const isPaid = status === 'SUCCESS' || payload?.type === 'PAYMENT_SUCCESS_WEBHOOK';

  const secrets = new Set([getCashfreeConfig(null).secret]);
  for (const sh of readJson(SHOPS_FILE)) {
    if (sh.cfSecret) secrets.add(sh.cfSecret);
  }
  const verified = [...secrets].some((sec) => {
    if (!sec) return false;
    const expected = crypto.createHmac('sha256', sec).update(ts + raw).digest('base64');
    return safeEq(sig, expected);
  });
  if (!orderId) return res.json({ status: 'ok', test: true });
  if (!verified) return res.status(400).json({ error: 'Invalid Cashfree webhook signature' });

  if (orderId && isPaid) {
    if (orderId.startsWith('UPG_')) {
      const upgs = readJson(UPGRADE_FILE);
      const u = upgs.find((x) => x.id === orderId);
      if (u && u.status !== 'PAID') {
        u.status = 'PAID';
        u.paidAt = new Date().toISOString();
        const out = activateShopPlan({ slug: u.slug, shopName: u.shopName, planId: u.planId, ownerKey: u.ownerKey });
        u.assignedOwnerKey = out.shop.ownerKey;
        writeJson(UPGRADE_FILE, upgs);
      }
    } else {
      const orders = readJson(DATA_FILE);
      const o = orders.find((x) => x.id === orderId);
      if (o) {
        o.paymentStatus = 'PAID';
        o.cfPaymentId = String(payload?.data?.payment?.cf_payment_id || '').slice(0, 64);
        o.paidAt = o.paidAt || new Date().toISOString();
        writeJson(DATA_FILE, orders);
      }
    }
  }
  return res.json({ status: 'ok' });
});

app.use(express.json({ limit: '50kb' }));
const upload = multer({
  storage: multer.diskStorage({
    destination: (_, __, cb) => cb(null, UPLOAD_DIR),
    filename: (_, fl, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(fl.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});

app.get('/favicon.ico', (_, res) => res.status(204).end());
app.get('/', (_, res) => res.redirect(302, '/qr-print'));
app.get(['/qr-print', '/index.html'], (_, res) => { res.setHeader('Cache-Control', 'no-store'); res.type('html').send(customerHtml('')); });
app.get('/api/qr/settings', (_, res) => {
  const s = readJson(SETTINGS_FILE);
  const main = getShop('afd-hub');
  const cfg = getCashfreeConfig(main);
  res.json({ shopName: (main && main.shopName) || s.shopName, rates: (main && main.rates) || s.rates, cashfreeReady: cfg.ready, cfEnv: cfg.env });
});
app.post('/api/qr/orders', (req, res) => {
  const s = readJson(SETTINGS_FILE);
  const main = getShop('afd-hub');
  saveOrder({ req, shopSlug: 'afd-hub', shopName: (main && main.shopName) || s.shopName, rates: (main && main.rates) || s.rates, res });
});
app.get('/api/qr/orders/:id/status', (req, res) => {
  const o = readJson(DATA_FILE).find((x) => x.id === req.params.id);
  if (!o) return res.status(404).end();
  res.json({ paymentStatus: o.paymentStatus, printStatus: o.printStatus });
});

app.get('/qr-pay/:id', (req, res) => {
  const o = readJson(DATA_FILE).find((x) => x.id === req.params.id);
  if (!o || !o.paymentSessionId) return res.status(404).send('Cashfree payment session nahi mila.');
  const mode = o.cfEnv === 'PROD' ? 'production' : 'sandbox';
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cashfree Checkout — ₹${esc(Number(o.amount).toFixed(2))}</title><script src="${CF_SDK}"></script></head><body style="margin:0;padding:16px;background:#f2f6f5;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;color:#10231e"><div style="background:#fff;padding:26px;border-radius:20px;text-align:center;max-width:380px;width:92%;border:1px solid #d6e2dd"><div style="font-size:12px;color:#526962">Cashfree Secure Checkout (${esc(mode.toUpperCase())})</div><h1 style="margin:6px 0;color:#0f766e">#${esc(o.token)}</h1><p style="font-size:20px;margin:4px 0 14px"><b>₹${esc(Number(o.amount).toFixed(2))}</b></p><button id="payBtn" style="width:100%;padding:13px;border:0;border-radius:11px;background:#0f766e;color:#fff;font-size:15px;font-weight:800;cursor:pointer">Pay with Cashfree</button></div><script>const cf=Cashfree({mode:${JSON.stringify(mode)}});const openPay=()=>cf.checkout({paymentSessionId:${JSON.stringify(o.paymentSessionId)},redirectTarget:'_self'});payBtn.onclick=openPay;openPay();</script></body></html>`);
});

app.get('/qr-done', async (req, res) => {
  const qid = String(req.query.orderId || '');
  const list = readJson(DATA_FILE);
  const o = list.find((x) => x.id === qid);
  if (o && o.paymentMethod === 'ONLINE' && o.paymentStatus !== 'PAID') {
    const cfg = getCashfreeConfig(getShop(o.shopSlug || 'afd-hub'));
    const vd = await fetchCfOrderStatus(cfg, qid).catch(() => null);
    if (vd && vd.order_status === 'PAID') {
      o.paymentStatus = 'PAID';
      o.cfPaymentId = String(vd.cf_order_id || '').slice(0, 64);
      o.paidAt = o.paidAt || new Date().toISOString();
      writeJson(DATA_FILE, list);
    }
  }
  const paid = o?.paymentStatus === 'PAID';
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:28px;border-radius:20px;text-align:center;max-width:360px;width:92%"><span style="padding:4px 12px;border-radius:999px;font-size:12px;font-weight:800;background:${paid ? '#dcfce7' : '#fef3c7'};color:${paid ? '#15803d' : '#b45309'}">${esc(o?.paymentMethod || 'CASH')} • ${esc(o?.paymentStatus || 'PENDING')}</span><h1 style="font-size:44px;color:#0f766e;margin:10px 0">#${esc(o?.token || '----')}</h1><p>₹${esc(Number(o?.amount || 0).toFixed(2))}</p><a href="/qr-print" style="display:block;padding:12px;background:#0f766e;color:#fff;border-radius:10px;text-decoration:none;font-weight:800">Send Another Print</a></div></body></html>`);
});

app.get('/premium', (_, res) => {
  const plans = getPlans();
  const cfg = getCashfreeConfig(null);
  const cards = plans.map((p) => (
    `<div class="card ${p.price >= 399 ? 'gold' : ''}"><div><span class="badge">${esc(p.badge || 'Plan')}</span><h3 style="margin:8px 0 4px">${esc(p.name)}</h3><div class="price">₹${esc(p.price)} <small style="font-size:13px;color:#526962">/ ${esc(p.days)} days</small></div><p style="font-size:13px;color:#526962;margin:0">${esc(p.perks || 'QR Upload & Live Alerts')}</p></div><button class="btn" type="button" onclick="pick('${esc(p.id)}')">Choose ${esc(p.name)}</button></div>`
  )).join('');
  const options = plans.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (₹${esc(p.price)})</option>`).join('');
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Premium Plans — Cashfree</title><style>*{box-sizing:border-box}body{margin:0;padding:20px 14px 40px;background:#f2f6f5;font-family:system-ui,sans-serif;color:#10231e}.wrap{max-width:960px;margin:0 auto}.hero{background:linear-gradient(135deg,#0c3531,#0f766e);color:#fff;padding:24px;border-radius:20px;text-align:center}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin-top:16px}.card{background:#fff;border:1.5px solid #d6e2dd;border-radius:18px;padding:18px;display:flex;flex-direction:column;justify-content:space-between}.card.gold{border-color:#d97706;background:#fffbeb}.badge{display:inline-block;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:800;background:#fef3c7;color:#b45309}.price{font-size:28px;font-weight:900;color:#0f766e;margin:8px 0}.box{background:#fff;border:1px solid #d6e2dd;border-radius:18px;padding:18px;margin-top:16px}input,select{width:100%;padding:10px;border:1.5px solid #d6e2dd;border-radius:10px;font-size:14px;margin-top:6px}.btn{width:100%;margin-top:10px;padding:12px;border:0;border-radius:11px;background:#0f766e;color:#fff;font-size:14px;font-weight:800;cursor:pointer}</style></head><body><div class="wrap"><div class="hero"><h1 style="margin:0">★ Print Desk Premium Plans</h1><p style="margin:6px 0 0;opacity:.9">Cashfree se pay karte hi shop turant auto-activate ho jayegi (${esc(cfg.env)})</p></div><div class="grid">${cards}</div><div class="box"><h3 style="margin:0 0 6px">Cashfree Se Plan Buy / Renew Karein</h3><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px;margin-top:8px"><input id="rSlug" placeholder="Shop Slug (e.g. raj-xerox)"><input id="rName" placeholder="Shop Name"><input id="rPhone" placeholder="Mobile (10 digits)"><input id="rKey" placeholder="Owner Key (optional)"><select id="rPlan">${options}</select></div><button class="btn" id="reqBtn" type="button">Pay with Cashfree &amp; Activate</button><div id="rMsg" style="margin-top:8px;font-weight:700;font-size:13px"></div></div></div><script>function pick(id){rPlan.value=id;rSlug.focus();}reqBtn.onclick=async()=>{rMsg.textContent='Creating Cashfree order...';const r=await fetch('/api/premium/checkout',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({slug:rSlug.value,shopName:rName.value,phone:rPhone.value,ownerKey:rKey.value,planId:rPlan.value})});const d=await r.json().catch(()=>({}));if(!r.ok||!d.payUrl){rMsg.style.color='#b91c1c';rMsg.textContent=d.error||'Error';return;}location.href=d.payUrl;};</script></body></html>`);
});

app.post('/api/premium/checkout', async (req, res) => {
  try {
    const slug = cleanSlug(req.body.slug || req.body.shopName);
    const shopName = String(req.body.shopName || '').trim().slice(0, 80);
    const phone = String(req.body.phone || '').replace(/[^0-9]/g, '').slice(0, 10);
    const ownerKey = String(req.body.ownerKey || '').trim().slice(0, 40);
    if (!slug || !shopName) return res.status(400).json({ error: 'Shop Slug aur Shop Name zaroori hai' });
    const plan = findPlan(req.body.planId);
    const cfg = getCashfreeConfig(null);
    const upgId = `UPG_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const paymentSessionId = await createCfSession({
      cfg, orderId: upgId, amount: Math.max(1, Number(plan.price) || 1),
      note: `Plan ${plan.name} for ${slug}`, customerName: shopName, phone,
      returnUrl: `${BACKEND_URL}/premium-done?upgId=${encodeURIComponent(upgId)}`,
    });
    const list = readJson(UPGRADE_FILE);
    list.unshift({ id: upgId, slug, shopName, ownerKey, planId: plan.id, planName: plan.name, price: plan.price, status: 'PENDING', paymentSessionId, cfEnv: cfg.env, createdAt: new Date().toISOString() });
    writeJson(UPGRADE_FILE, list);
    res.status(201).json({ success: true, payUrl: `/premium-pay/${encodeURIComponent(upgId)}` });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Cashfree error' });
  }
});

app.get('/premium-pay/:id', (req, res) => {
  const u = readJson(UPGRADE_FILE).find((x) => x.id === req.params.id);
  if (!u || !u.paymentSessionId) return res.status(404).send('Upgrade session nahi mila.');
  const mode = u.cfEnv === 'PROD' ? 'production' : 'sandbox';
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script src="${CF_SDK}"></script></head><body style="margin:0;padding:16px;background:#f2f6f5;font-family:system-ui;display:grid;place-items:center;min-height:100vh"><div style="background:#fff;padding:26px;border-radius:20px;text-align:center;max-width:380px;width:92%"><h2>${esc(u.planName)}</h2><p>Shop: <b>${esc(u.shopName)}</b> • <b>₹${esc(u.price)}</b></p><button id="pb" style="width:100%;padding:13px;border:0;border-radius:10px;background:#0f766e;color:#fff;font-weight:800">Pay via Cashfree</button></div><script>const cf=Cashfree({mode:${JSON.stringify(mode)}});const go=()=>cf.checkout({paymentSessionId:${JSON.stringify(u.paymentSessionId)},redirectTarget:'_self'});pb.onclick=go;go();</script></body></html>`);
});

app.get('/premium-done', async (req, res) => {
  const id = String(req.query.upgId || '');
  const list = readJson(UPGRADE_FILE);
  const u = list.find((x) => x.id === id);
  if (u && u.status !== 'PAID') {
    const vd = await fetchCfOrderStatus(getCashfreeConfig(null), id).catch(() => null);
    if (vd && vd.order_status === 'PAID') {
      u.status = 'PAID';
      u.paidAt = new Date().toISOString();
      const out = activateShopPlan({ slug: u.slug, shopName: u.shopName, planId: u.planId, ownerKey: u.ownerKey });
      u.assignedOwnerKey = out.shop.ownerKey;
      writeJson(UPGRADE_FILE, list);
    }
  }
  const ok = u?.status === 'PAID';
  const details = ok
    ? `<p>Customer Link: <a href="/s/${esc(u.slug)}">/s/${esc(u.slug)}</a></p><p>Owner Panel: <a href="/shop-admin/${esc(u.slug)}">/shop-admin/${esc(u.slug)}</a></p><p>Owner Key: <code>${esc(u.assignedOwnerKey || u.ownerKey)}</code></p>`
    : '<p>Payment confirm hone ke baad page refresh karein.</p>';
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:system-ui;background:#f2f6f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="background:#fff;padding:28px;border-radius:20px;text-align:center;max-width:420px;width:92%"><h2 style="color:${ok ? '#15803d' : '#b45309'}">${ok ? 'Plan Active Ho Gaya!' : 'Payment Pending'}</h2>${details}<a href="/premium" style="display:inline-block;margin-top:10px;padding:11px 16px;background:#0f766e;color:#fff;border-radius:10px;text-decoration:none;font-weight:700">Back to Plans</a></div></body></html>`);
});

app.get('/shop-qr', async (_, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(qrCardHtml(readJson(SETTINGS_FILE).shopName, CUSTOMER_URL, await QRCode.toDataURL(CUSTOMER_URL, { width: 380, margin: 2 })));
});

app.get('/admin/qr-orders', (_, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin Queue — Cashfree</title><style>*{box-sizing:border-box}body{margin:0;background:#f2f6f5;font-family:system-ui,sans-serif;color:#10231e}header{background:linear-gradient(135deg,#0c3531,#0f766e);color:#fff;padding:14px 18px}.in{max-width:1040px;margin:0 auto;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center}main{max-width:1040px;margin:14px auto;padding:0 14px}.toast{display:none;background:#dcfce7;border:1.5px solid #15803d;color:#14532d;padding:11px 14px;border-radius:12px;font-weight:800;margin-bottom:10px}.box{background:#fff;border:1px solid #d6e2dd;border-radius:14px;padding:14px;margin-bottom:12px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}input,select{width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:9px;background:#fff}.btn{padding:8px 11px;border:0;border-radius:9px;background:#0f766e;color:#fff;font-weight:700;font-size:12.5px;cursor:pointer;text-decoration:none;display:inline-block}.ok{background:#15803d}.dk{background:#1e293b}.bd{background:#b91c1c}.gd{background:#d97706}.gh{background:rgba(255,255,255,.18)}.row{background:#fff;border:1px solid #d6e2dd;border-left:5px solid #0f766e;border-radius:12px;padding:12px;margin-bottom:8px;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center}</style></head><body><header><div class="in"><b>Shop Print Queue (Cashfree)</b><div style="display:flex;gap:6px;flex-wrap:wrap"><input id="kb" type="password" placeholder="Admin Key" style="width:185px"><button class="btn dk" id="cb" type="button">Connect</button><button class="btn gd" id="nb" type="button">🔔 Enable Alerts</button><a class="btn gh" href="${CUSTOMER_URL}" target="_blank">Customer Link</a><a class="btn gh" href="/shop-qr" target="_blank">Counter QR</a><a class="btn gh" href="/super-admin" target="_blank">Super Admin</a></div></div></header><main><div id="toast" class="toast"></div><details class="box" open><summary style="cursor:pointer;font-weight:800">Shop Name, Cashfree PG Keys &amp; Rates</summary><div class="grid" style="margin-top:8px"><input id="sn" placeholder="Shop Name"><select id="ce"><option value="SANDBOX">SANDBOX (Test)</option><option value="PROD">PROD (Live)</option></select><input id="ci" placeholder="Cashfree App ID"><input id="cs" type="password" placeholder="Cashfree Secret Key"><input id="b1" type="number" placeholder="B&W 1"><input id="b2" type="number" placeholder="B&W 2"><input id="c1" type="number" placeholder="Col 1"><input id="c2" type="number" placeholder="Col 2"></div><button class="btn ok" id="sb" type="button" style="margin-top:8px">Save Cashfree &amp; Rates</button> <span id="sm"></span></details><div id="list" class="box">Admin Key daal kar Connect dabayein.</div></main><iframe id="pf" style="display:none"></iframe><script>let seen=new Set(),first=true;const E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const K=()=>{const v=kb.value.trim();if(v)sessionStorage.setItem('ak',v);return v||sessionStorage.getItem('ak')||'';};if(sessionStorage.getItem('ak'))kb.value=sessionStorage.getItem('ak');function beep(){try{const cx=new(window.AudioContext||window.webkitAudioContext)(),os=cx.createOscillator();os.frequency.value=920;os.connect(cx.destination);os.start();os.stop(cx.currentTime+0.22);}catch{}}function notify(o){beep();toast.textContent='🔔 Naya Print Order #'+o.token+' — '+o.customerName+' (₹'+Number(o.amount).toFixed(2)+')';toast.style.display='block';if('Notification'in window&&Notification.permission==='granted'){new Notification('Naya Print Order #'+o.token,{body:o.originalName+' • ₹'+Number(o.amount).toFixed(2)});}}nb.onclick=async()=>{beep();if('Notification'in window)await Notification.requestPermission();nb.textContent='🔔 Alerts On';};async function loadSet(){const r=await fetch('/api/admin/qr/settings',{headers:{'x-admin-key':K()}});if(!r.ok)return;const s=await r.json();sn.value=s.shopName;ce.value=s.cfEnv||'SANDBOX';ci.value=s.cfAppId||'';cs.value='';b1.value=s.rates.bwSingle;b2.value=s.rates.bwDouble;c1.value=s.rates.colorSingle;c2.value=s.rates.colorDouble;}sb.onclick=async()=>{const body={shopName:sn.value.trim(),cfEnv:ce.value,cfAppId:ci.value.trim(),rates:{bwSingle:+b1.value,bwDouble:+b2.value,colorSingle:+c1.value,colorDouble:+c2.value}};if(cs.value.trim())body.cfSecret=cs.value.trim();const r=await fetch('/api/admin/qr/settings',{method:'PUT',headers:{'Content-Type':'application/json','x-admin-key':K()},body:JSON.stringify(body)});sm.textContent=r.ok?'Saved!':'Error';};async function loadOrd(){const k=K();if(!k)return;const r=await fetch('/api/admin/qr/orders',{headers:{'x-admin-key':k}});if(!r.ok){list.textContent='Invalid Key';return;}const rows=await r.json();const fresh=rows.find(o=>!seen.has(o.id));if(!first&&fresh)notify(fresh);seen=new Set(rows.map(o=>o.id));first=false;list.innerHTML=rows.length?'':'No orders';for(const o of rows){const d=document.createElement('div');d.className='row';d.innerHTML='<div><b>#'+E(o.token)+'</b> '+E(o.customerName)+' • ₹'+Number(o.amount).toFixed(2)+' ['+E(o.paymentMethod)+'/'+E(o.paymentStatus)+'] ['+E(o.printStatus)+'] • '+E(o.originalName)+' ('+E(o.shopSlug||'afd-hub')+')</div>';const ac=document.createElement('div');ac.style.cssText='display:flex;gap:5px';const mk=(t,c,fn)=>{const b=document.createElement('button');b.className='btn '+c;b.textContent=t;b.onclick=fn;return b;};ac.append(mk('Print','',()=>pr(o.fileName)),mk(o.paymentStatus==='PAID'?'Unpaid':'Paid','ok',()=>pt(o.id,{paymentStatus:o.paymentStatus==='PAID'?'PENDING':'PAID'})),mk(o.printStatus==='PRINTED'?'Queue':'Printed','dk',()=>pt(o.id,{printStatus:o.printStatus==='PRINTED'?'QUEUED':'PRINTED'})),mk('Del','bd',()=>dl(o.id)));d.appendChild(ac);list.appendChild(d);}}async function pr(n){const r=await fetch('/api/admin/qr/files/'+encodeURIComponent(n),{headers:{'x-admin-key':K()}});if(!r.ok)return;const u=URL.createObjectURL(await r.blob());pf.onload=()=>{try{pf.contentWindow.focus();pf.contentWindow.print();}catch{window.open(u,'_blank');}};pf.src=u;}async function pt(id,b){await fetch('/api/admin/qr/orders/'+encodeURIComponent(id),{method:'PATCH',headers:{'Content-Type':'application/json','x-admin-key':K()},body:JSON.stringify(b)});loadOrd();}async function dl(id){await fetch('/api/admin/qr/orders/'+encodeURIComponent(id),{method:'DELETE',headers:{'x-admin-key':K()}});loadOrd();}cb.onclick=()=>{loadSet();loadOrd();};if(K()){loadSet();loadOrd();}setInterval(()=>{if(K())loadOrd();},3000);</script></body></html>`);
});

app.get('/api/admin/qr/settings', requireAdmin, (_, res) => {
  const s = readJson(SETTINGS_FILE);
  res.json({ shopName: s.shopName, cfEnv: s.cfEnv, cfAppId: s.cfAppId, hasSecret: Boolean(s.cfSecret), rates: s.rates });
});
app.put('/api/admin/qr/settings', requireAdmin, (req, res) => {
  const cur = readJson(SETTINGS_FILE);
  const next = {
    shopName: String(req.body.shopName || cur.shopName).trim().slice(0, 80),
    cfEnv: String(req.body.cfEnv || cur.cfEnv || 'SANDBOX').toUpperCase() === 'PROD' ? 'PROD' : 'SANDBOX',
    cfAppId: String(req.body.cfAppId ?? cur.cfAppId ?? '').trim(),
    cfSecret: String(req.body.cfSecret || cur.cfSecret || '').trim(),
    rates: {
      bwSingle: Math.max(0, Number(req.body?.rates?.bwSingle ?? cur.rates.bwSingle) || 0),
      bwDouble: Math.max(0, Number(req.body?.rates?.bwDouble ?? cur.rates.bwDouble) || 0),
      colorSingle: Math.max(0, Number(req.body?.rates?.colorSingle ?? cur.rates.colorSingle) || 0),
      colorDouble: Math.max(0, Number(req.body?.rates?.colorDouble ?? cur.rates.colorDouble) || 0),
    },
  };
  writeJson(SETTINGS_FILE, next);
  const shops = readJson(SHOPS_FILE);
  const main = shops.find((x) => x.slug === 'afd-hub');
  if (main) { main.shopName = next.shopName; main.rates = next.rates; writeJson(SHOPS_FILE, shops); }
  res.json({ success: true });
});
app.get('/api/admin/qr/orders', requireAdmin, (_, res) => res.json(readJson(DATA_FILE)));
app.get('/api/admin/qr/files/:name', requireAdmin, (req, res) => {
  const fp = path.join(UPLOAD_DIR, path.basename(req.params.name));
  if (!fp.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(fp)) return res.status(404).end();
  res.setHeader('Content-Disposition', `inline; filename="${path.basename(req.params.name)}"`);
  res.sendFile(fp);
});
app.patch('/api/admin/qr/orders/:id', requireAdmin, (req, res) => {
  const list = readJson(DATA_FILE
);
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
  res.type("html").send("<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Super Admin</title><style>*{box-sizing:border-box}body{margin:0;background:#f2f6f5;font-family:system-ui,sans-serif;color:#10231e}header{background:#0f766e;color:#fff;padding:14px 18px;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center}main{max-width:1020px;margin:14px auto;padding:0 14px}.box{background:#fff;border:1px solid #d6e2dd;border-radius:14px;padding:14px;margin-bottom:12px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}input,select{width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:9px;background:#fff}.btn{padding:8px 11px;border:0;border-radius:9px;background:#0f766e;color:#fff;font-weight:700;font-size:12.5px;cursor:pointer;text-decoration:none;display:inline-block}.ok{background:#15803d}.wr{background:#b45309}.bd{background:#b91c1c}.dk{background:#1e293b}.row{display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;padding:10px;border:1px solid #d6e2dd;border-radius:10px;margin-top:8px}</style></head><body><header><b>Super Admin - Plans &amp; Dukandar (Cashfree PG)</b><div style=\"display:flex;gap:6px\"><input id=\"sk\" type=\"password\" placeholder=\"Super Admin Key\" style=\"width:200px\"><button class=\"btn dk\" id=\"lb\" type=\"button\">Connect</button></div></header><main><div class=\"box\"><b>1. Plan Add Karein</b><div class=\"grid\" style=\"margin-top:8px\"><input id=\"pid\" placeholder=\"ID (pro-30)\"><input id=\"pnm\" placeholder=\"Name\"><input id=\"ppr\" type=\"number\" value=\"399\"><input id=\"pdy\" type=\"number\" value=\"30\"></div><button class=\"btn ok\" id=\"sp\" type=\"button\" style=\"margin-top:8px\">Save Plan</button><div id=\"plist\"></div></div><div class=\"box\"><b>2. Naya Dukandar Add Karein</b><div class=\"grid\" style=\"margin-top:8px\"><input id=\"fs\" placeholder=\"Slug (raj-xerox)\"><input id=\"fn\" placeholder=\"Shop Name\"><select id=\"fp\"></select><input id=\"fk\" placeholder=\"Owner Key\"><input id=\"fci\" placeholder=\"Shop CF App ID\"><input id=\"fcs\" type=\"password\" placeholder=\"Shop CF Secret\"></div><button class=\"btn ok\" id=\"cs\" type=\"button\" style=\"margin-top:8px\">Create Shop</button></div><div class=\"box\"><b>3. Dukandar List</b><div id=\"slist\">Connect dabayein.</div></div><div class=\"box\"><b>4. Cashfree Plan Payments</b><div id=\"ulist\">-</div></div></main><script>const E=s=>String(s??\"\").replace(/[&<>\"']/g,c=>({\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",\"\\\"\":\"&quot;\",\"'\":\"&#39;\"}[c]));const K=()=>{const v=sk.value.trim();if(v)sessionStorage.setItem(\"sak\",v);return v||sessionStorage.getItem(\"sak\")||\"\";};if(sessionStorage.getItem(\"sak\"))sk.value=sessionStorage.getItem(\"sak\");async function load(){const h={\"x-super-key\":K()};const pr=await fetch(\"/api/super/plans\",{headers:h});if(!pr.ok){slist.textContent=\"Invalid Key\";return;}const plans=await pr.json();fp.innerHTML=plans.map(p=>\"<option value=\\\"\"+E(p.id)+\"\\\">\"+E(p.name)+\" (Rs \"+E(p.price)+\"/\"+E(p.days)+\"d)</option>\").join(\"\");plist.innerHTML=plans.map(p=>\"<div class=row><span><b>\"+E(p.name)+\"</b> - Rs \"+E(p.price)+\" / \"+E(p.days)+\"d</span><button class=\\\"btn bd\\\" data-dp=\\\"\"+E(p.id)+\"\\\">Del</button></div>\").join(\"\");plist.querySelectorAll(\"[data-dp]\").forEach(b=>b.onclick=()=>dp(b.dataset.dp));const shops=await(await fetch(\"/api/super/shops\",{headers:h})).json();slist.innerHTML=shops.map(s=>\"<div class=row><div><b>\"+E(s.shopName)+\"</b> (<code>\"+E(s.slug)+\"</code>) - \"+E(s.plan)+(s.isPremium?\" PREMIUM\":\"\")+\" - Exp: \"+E(String(s.expiresAt).slice(0,10))+\" - CF: \"+(s.hasCf?\"Shop\":\"Platform\")+\" - Key: <code>\"+E(s.ownerKey)+\"</code></div><div style=display:flex;gap:5px;flex-wrap:wrap><a class=btn target=_blank href=/s/\"+E(s.slug)+\">Customer</a><a class=\\\"btn dk\\\" target=_blank href=/shop-qr/\"+E(s.slug)+\">QR</a><a class=\\\"btn dk\\\" target=_blank href=/shop-admin/\"+E(s.slug)+\">Owner</a><button class=\\\"btn ok\\\" data-pm=\\\"\"+E(s.slug)+\"\\\" data-v=\\\"\"+(!s.isPremium)+\"\\\">\"+(s.isPremium?\"Remove Prem\":\"Make Premium\")+\"</button><button class=\\\"btn wr\\\" data-tg=\\\"\"+E(s.slug)+\"\\\" data-v=\\\"\"+(!s.active)+\"\\\">\"+(s.active?\"Pause\":\"Activate\")+\"</button></div></div>\").join(\"\");slist.querySelectorAll(\"[data-pm]\").forEach(b=>b.onclick=()=>pm(b.dataset.pm,b.dataset.v===\"true\"));slist.querySelectorAll(\"[data-tg]\").forEach(b=>b.onclick=()=>tg(b.dataset.tg,b.dataset.v===\"true\"));const upgs=await(await fetch(\"/api/super/upgrades\",{headers:h})).json();ulist.innerHTML=upgs.length?upgs.map(u=>\"<div class=row><span><b>\"+E(u.shopName)+\"</b> (<code>\"+E(u.slug)+\"</code>) - \"+E(u.planName)+\" - Rs \"+E(u.price)+\" - <b>\"+E(u.status)+\"</b></span></div>\").join(\"\"):\"Abhi koi plan payment nahi hai.\";}sp.onclick=async()=>{await fetch(\"/api/super/plans\",{method:\"POST\",headers:{\"Content-Type\":\"application/json\",\"x-super-key\":K()},body:JSON.stringify({id:pid.value,name:pnm.value,price:ppr.value,days:pdy.value})});load();};async function dp(id){await fetch(\"/api/super/plans/\"+encodeURIComponent(id),{method:\"DELETE\",headers:{\"x-super-key\":K()}});load();}cs.onclick=async()=>{await fetch(\"/api/super/shops\",{method:\"POST\",headers:{\"Content-Type\":\"application/json\",\"x-super-key\":K()},body:JSON.stringify({slug:fs.value,shopName:fn.value,plan:fp.value,ownerKey:fk.value,cfAppId:fci.value,cfSecret:fcs.value})});load();};async function pm(slug,isPremium){await fetch(\"/api/super/shops/\"+encodeURIComponent(slug),{method:\"PATCH\",headers:{\"Content-Type\":\"application/json\",\"x-super-key\":K()},body:JSON.stringify({isPremium})});load();}async function tg(slug,active){await fetch(\"/api/super/shops/\"+encodeURIComponent(slug),{method:\"PATCH\",headers:{\"Content-Type\":\"application/json\",\"x-super-key\":K()},body:JSON.stringify({active})});load();}lb.onclick=load;if(K())load();</script></body></html>");
});
app.get('/api/super/plans', requireAdmin, (_, res) => res.json(getPlans()));
app.post('/api/super/plans', requireAdmin, (req, res) => {
const id = cleanSlug(req.body.id || req.body.name);
const name = String(req.body.name || '').trim().slice(0, 60);
if (!id || !name) return res.status(400).json({ error: 'ID & Name required' });
const list = getPlans();
const item = { id, name, price: Math.max(0, Number(req.body.price) || 0), days: Math.max(1, parseInt(req.body.days, 10) || 30), badge: Number(req.body.price) >= 399 ? 'Premium' : 'Plan', perks: 'QR Upload, Cashfree PG & Live Alerts' };
const idx = list.findIndex((p) => p.id === id);
if (idx >= 0) list[idx] = item; else list.push(item);
writeJson(PLANS_FILE, list);
res.json({ success: true, plan: item });
});
app.delete('/api/super/plans/:id', requireAdmin, (req, res) => {
const list = getPlans().filter((p) => p.id !== cleanSlug(req.params.id));
if (!list.length) return res.status(400).json({ error: 'Keep 1 plan' });
writeJson(PLANS_FILE, list);
res.json({ success: true });});
app.get('/api/super/upgrades', requireAdmin, (_, res) => res.json(readJson(UPGRADE_FILE)));
app.get('/api/super/shops', requireAdmin, (_, res) => {
res.json(readJson(SHOPS_FILE).map((s) => ({
slug: s.slug, shopName: s.shopName, ownerKey: s.ownerKey, plan: s.plan,
isPremium: Boolean(s.isPremium), active: Boolean(s.active), expiresAt: s.expiresAt,
hasCf: Boolean(s.cfAppId && s.cfSecret),
})));
});
app.post('/api/super/shops', requireAdmin, (req, res) => {
const slug = cleanSlug(req.body.slug || req.body.shopName);
const shopName = String(req.body.shopName || '').trim().slice(0, 80);
if (!slug || !shopName) return res.status(400).json({ error: 'Slug & Name required' });
const list = readJson(SHOPS_FILE);
if (list.some((x) => x.slug === slug)) return res.status(409).json({ error: 'Slug exists' });
const p = findPlan(req.body.plan);
const shop = {
slug, shopName,
ownerKey: String(req.body.ownerKey || '').trim() || ('key-' + crypto.randomBytes(4).toString('hex')),
cfAppId: String(req.body.cfAppId || '').trim(),
cfSecret: String(req.body.cfSecret || '').trim(),
cfEnv: String(req.body.cfEnv || '').trim().toUpperCase(),plan: p.id, isPremium: p.price >= 399, active: true,
expiresAt: new Date(Date.now() + p.days * 86400000).toISOString(),
rates: { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 },
};
list.unshift(shop);
writeJson(SHOPS_FILE, list);
res.status(201).json({ success: true, shop });
});
app.patch('/api/super/shops/:slug', requireAdmin, (req, res) => {
const list = readJson(SHOPS_FILE);
const shop = list.find((x) => x.slug === cleanSlug(req.params.slug));
if (!shop) return res.status(404).end();
if (typeof req.body.active === 'boolean') shop.active = req.body.active;
if (typeof req.body.isPremium === 'boolean') shop.isPremium = req.body.isPremium;
writeJson(SHOPS_FILE, list);
res.json({ success: true });
});
app.get('/api/s/:slug/info', (req, res) => {
const shop = getShop(req.params.slug);
if (!shop) return res.status(404).json({ error: 'Shop nahi mili' });
const cfg = getCashfreeConfig(shop);res.json({ shopName: shop.shopName, rates: shop.rates, live: isShopLive(shop), cashfreeReady: cfg.ready, cfEnv: cfg.env });
});
app.post('/api/s/:slug/orders', (req, res) => {
const shop = getShop(req.params.slug);
if (!isShopLive(shop)) return res.status(403).json({ success: false, error: 'Plan paused/expired' });
saveOrder({ req, shopSlug: shop.slug, shopName: shop.shopName, rates: shop.rates, res });
});
app.get('/s/:slug', (req, res) => {
const shop = getShop(req.params.slug);
if (!shop) return res.status(404).send('Shop nahi mili.');
if (!isShopLive(shop)) return res.status(403).send('Plan expired/paused.');
res.setHeader('Cache-Control', 'no-store');
res.type('html').send(customerHtml('', `/api/s/${shop.slug}/info`, `/api/s/${shop.slug}/orders`));
});
app.get('/shop-qr/:slug', async (req, res) => {
const shop = getShop(req.params.slug);
if (!shop) return res.status(404).send('Shop nahi mili.');
const url = `${BACKEND_URL}/s/${shop.slug}`;
res.type('html').send(qrCardHtml(shop.shopName, url, await QRCode.toDataURL(url, { width: 380, margin: 2 })));
});app.get('/api/owner/:slug/orders', requireOwner, (req, res) => res.json(readJson(DATA_FILE).filter((o) => (o.shopSlug || 'afd-hub') === req.shop.slug)));
app.get('/api/owner/:slug/files/:name', requireOwner, (req, res) => {
const fp = path.join(UPLOAD_DIR, path.basename(req.params.name));
if (!fp.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(fp)) return res.status(404).end();
res.sendFile(fp);
});
app.put('/api/owner/:slug/settings', requireOwner, (req, res) => {
const list = readJson(SHOPS_FILE);
const shop = list.find((x) => x.slug === req.shop.slug);
shop.cfAppId = String(req.body.cfAppId ?? shop.cfAppId ?? '').trim();
if (req.body.cfSecret) shop.cfSecret = String(req.body.cfSecret).trim();
shop.cfEnv = String(req.body.cfEnv || shop.cfEnv || 'SANDBOX').toUpperCase() === 'PROD' ? 'PROD' : 'SANDBOX';
writeJson(SHOPS_FILE, list);
res.json({ success: true });
});
app.patch('/api/owner/:slug/orders/:id', requireOwner, (req, res) => {
const list = readJson(DATA_FILE);
const o = list.find((x) => x.id === req.params.id && (x.shopSlug || 'afd-hub') === req.shop.slug);
if (!o) return res.status(404).end();
if (['PENDING', 'PAID'].includes(req.body.paymentStatus)) o.paymentStatus =req.body.paymentStatus;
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
res.type('html').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(shop.shopName)} Owner</title><style>*{box-sizing:border-box}body{margin:0;padding:16px;background:#f2f6f5;font-family:system-ui,sans-serif}.toast{display:none;background:#dcfce7;border:1.5px solid #15803d;color:#14532d;padding:10px 14px;border-radius:11px;font-weight:800;margin-bottom:10px}.btn{padding:8px 11px;border:0;border-radius:9px;background:#0f766e;color:#fff;font-weight:700;cursor:pointer;text-decoration:none;font-size:12.5px}.ok{background:#15803d}.dk{background:#1e293b}.bd{background:#b91c1c}.gd{background:#d97706}.row{background:#fff;padding:12px;border:1px solid #d6e2dd;border-left:5px solid #0f766e;border-radius:12px;margin-top:8px;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center}input,select{padding:8px 10px;border:1px solid #cbd5e1;border-radius:9px;background:#fff}</style></head><body><div style="max-width:960px;margin:0 auto"><h2>${esc(shop.shopName)} <small style="color:#0f766e">(${esc(shop.plan)}${shop.isPremium ? ' • ★ PREMIUM' : ''} • Exp: ${esc(String(shop.expiresAt).slice(0, 10))})</small></h2><div id="toast" class="toast"></div><div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px"><input id="ok" type="password" placeholder="Owner Key"><button class="btn dk" id="cb">Connect</button><button class="btn gd" id="nb">🔔 Enable Alerts</button><select id="ce"><option value="SANDBOX">SANDBOX</option><option value="PROD">PROD</option></select><input id="ci" value="${esc(shop.cfAppId || '')}" placeholder="Cashfree App ID"><input id="cs" type="password" placeholder="Cashfree Secret Key"><button class="btn ok" id="su">Save Cashfree</button><a class="btn" target="_blank" href="/shop-qr/${esc(shop.slug)}">Shop QR</a><a class="btn gd" target="_blank" href="/premium">★ Premium</a></div><div id="out">Owner Key daal kar Connect dabayein.</div></div><iframe id="pf" style="display:none"></iframe><script>let seen=new Set(),first=true;const S=${JSON.stringify(shop.slug)},E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const K=()=>{const v=ok.value.trim();if(v)sessionStorage.setItem('ow_'+S,v);return v||sessionStorage.getItem('ow_'+S)||'';};if(sessionStorage.getItem('ow_'+S))ok.value=sessionStorage.getItem('ow_'+S);ce.value=${JSON.stringify(shop.cfEnv || 'SANDBOX')};function beep(){try{const cx=new(window.AudioContext||window.webkitAudioContext)(),os=cx.createOscillator();os.frequency.value=920;os.connect(cx.destination);os.start();os.stop(cx.currentTime+0.22);}catch{}}function notify(o){beep();toast.textContent='🔔 Naya Print Order #'+o.token+' — '+o.customerName+' (₹'+Number(o.amount).toFixed(2)+')';toast.style.display='block';if('Notification'in window&&Notification.permission==='granted'){new Notification('Naya Print Order #'+o.token,{body:o.originalName+' • ₹'+Number(o.amount).toFixed(2)});}}nb.onclick=async()=>{beep();if('Notification'in window)await Notification.requestPermission();nb.textContent='🔔 Alerts On';};async function load(){const r=await fetch('/api/owner/'+S+'/orders',{headers:{'x-owner-key':K()}});if(!r.ok){out.textContent='Invalid Owner Key';return;}const rows=await r.json();const fresh=rows.find(o=>!seen.has(o.id));if(!first&&fresh)notify(fresh);seen=new Set(rows.map(o=>o.id));first=false;out.innerHTML=rows.length?'':'No orders';for(const o of rows){const d=document.createElement('div');d.className='row';d.innerHTML='<div><b>#'+E(o.token)+'</b> '+E(o.customerName)+' • ₹'+Number(o.amount).toFixed(2)+' ['+E(o.paymentMethod)+'/'+E(o.paymentStatus)+'] ['+E(o.printStatus)+'] • '+E(o.originalName)+'</div>';const ac=document.createElement('div');ac.style.cssText='display:flex;gap:5px';const mk=(t,c,fn)=>{const b=document.createElement('button');b.className='btn '+c;b.textContent=t;b.onclick=fn;return b;};ac.append(mk('Print','',()=>pr(o.fileName)),mk(o.paymentStatus==='PAID'?'Unpaid':'Paid','ok',()=>pt(o.id,{paymentStatus:o.paymentStatus==='PAID'?'PENDING':'PAID'})),mk(o.printStatus==='PRINTED'?'Queue':'Printed','dk',()=>pt(o.id,{printStatus:o.printStatus==='PRINTED'?'QUEUED':'PRINTED'})),mk('Del','bd',()=>dl(o.id)));d.appendChild(ac);out.appendChild(d);}}async function pr(n){const r=await fetch('/api/owner/'+S+'/files/'+encodeURIComponent(n),{headers:{'x-owner-key':K()}});if(!r.ok)return;const u=URL.createObjectURL(await r.blob());pf.onload=()=>{try{pf.contentWindow.focus();pf.contentWindow.print();}catch{window.open(u,'_blank');}};pf.src=u;}async function pt(id,b){await fetch('/api/owner/'+S+'/orders/'+encodeURIComponent(id),{method:'PATCH',headers:{'Content-Type':'application/json','x-owner-key':K()},body:JSON.stringify(b)});load();}async function dl(id){await fetch('/api/owner/'+S+'/orders/'+encodeURIComponent(id),{method:'DELETE',headers:{'x-owner-key':K()}});load();}su.onclick=async()=>{const body={cfEnv:ce.value,cfAppId:ci.value.trim()};if(cs.value.trim())body.cfSecret=cs.value.trim();const r=await fetch('/api/owner/'+S+'/settings',{method:'PUT',headers:{'Content-Type':'application/json','x-owner-key':K()},body:JSON.stringify(body)});alert(r.ok?'Cashfree Keys Saved!':'Error');};cb.onclick=load;if(K())load();setInterval(()=>{if(K())load();},3000);</script></body></html>`);
});
app.listen(PORT, HOST, () => {
  console.log('Customer: ' + CUSTOMER_URL);
  console.log('Premium:  ' + BACKEND_URL + '/premium');
  console.log('Webhook:  ' + BACKEND_URL + '/api/qr/webhooks/cashfree');
  console.log('Admin:    http://127.0.0.1:' + PORT + '/admin/qr-orders (Key: ' + ADMIN_KEY + ')');
  console.log('Super:    http://127.0.0.1:' + PORT + '/super-admin');
});
