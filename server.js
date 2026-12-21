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
const ENV_SITE_URL = (process.env.SITE_BASE_URL || '')
  .trim()
  .replace(/\/+$/, '')
  .replace(/^https?:\/\/0\.0\.0\.0(?=[:/]|$)/i, 'http://127.0.0.1');

const UPLOAD_DIR = path.join(__dirname, 'uploads', 'qr-prints');
const DATA_FILE = path.join(__dirname, 'qr-orders.json');
const SETTINGS_FILE = path.join(__dirname, 'qr-settings.json');
const ADMIN_KEY =
  (process.env.ADMIN_KEY || '').trim() || crypto.randomBytes(16).toString('hex');
const AUTO_PAID_SECRET =
  (process.env.AUTO_PAID_SECRET || '').trim() || crypto.randomBytes(16).toString('hex');
const ALLOW_REMOTE_ADMIN = process.env.ALLOW_REMOTE_ADMIN === 'true';
const FILE_TTL_MS = 24 * 60 * 60 * 1000;
const AUTO_MATCH_WINDOW_MS = 15 * 60 * 1000;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

if (!fs.existsSync(DATA_FILE)) {
  fs.writeFileSync(DATA_FILE, JSON.stringify([], null, 2));
}

if (!fs.existsSync(SETTINGS_FILE)) {
  fs.writeFileSync(
    SETTINGS_FILE,
    JSON.stringify(
      {
        shopName: 'AFD Hub Print Center',
        upiId: 'yourshop@upi',
        rates: {
          bwSingle: 2,
          bwDouble: 3,
          colorSingle: 10,
          colorDouble: 18,
        },
      },
      null,
      2
    )
  );
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, data) => {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
};

function getBaseUrl(req) {
  if (ENV_SITE_URL) return ENV_SITE_URL;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${PORT}`)
    .split(',')[0]
    .trim()
    .replace(/^0\.0\.0\.0(?=[:]|$)/i, '127.0.0.1');
  return `${proto}://${host}`.replace(/\/+$/, '');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isLocalShopPc(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) {
    return false;
  }
  const addr = req.socket.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const ip = getClientIp(req);
    const entry = hits.get(ip);
    if (!entry || now > entry.resetAt) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      return res.status(429).json({
        success: false,
        error: 'Bahut zyada requests aa gayi hain. Thodi der baad try karein.',
      });
    }
    next();
  };
}

const adminFailTracker = new Map();

function requireAdminPage(req, res, next) {
  if (!ALLOW_REMOTE_ADMIN && !isLocalShopPc(req)) {
    return res
      .status(403)
      .send('Access denied: Hostinger Environment Variables me ALLOW_REMOTE_ADMIN=true set karein.');
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!ALLOW_REMOTE_ADMIN && !isLocalShopPc(req)) {
    return res.status(403).json({ error: 'Remote admin disabled hai.' });
  }

  const ip = getClientIp(req);
  const now = Date.now();
  const state = adminFailTracker.get(ip);
  if (!isLocalShopPc(req) && state && state.blockedUntil > now) {
    return res.status(429).json({ error: '15 minute ke liye blocked (galat Admin Key).' });
  }

  const key = String(req.headers['x-admin-key'] || '').trim();
  if (!safeEqual(key, ADMIN_KEY)) {
    if (!isLocalShopPc(req)) {
      const count = state && now <= state.windowEnd ? state.count + 1 : 1;
      adminFailTracker.set(ip, {
        count,
        windowEnd: now + 15 * 60 * 1000,
        blockedUntil: count >= 5 ? now + 15 * 60 * 1000 : 0,
      });
    }
    return res.status(401).json({ error: 'Unauthorized admin key' });
  }

  adminFailTracker.delete(ip);
  next();
}

function hasValidMagicBytes(filePath, ext) {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(8);
  const bytesRead = fs.readSync(fd, buf, 0, 8, 0);
  fs.closeSync(fd);
  if (bytesRead < 4) return false;

  if (ext === '.pdf') return buf.subarray(0, 4).toString('ascii') === '%PDF';
  if (ext === '.jpg' || ext === '.jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === '.png') {
    return (
      bytesRead >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  return false;
}

function cleanupExpiredOrders() {
  const cutoff = Date.now() - FILE_TTL_MS;
  const orders = readJson(DATA_FILE);
  const kept = [];

  for (const order of orders) {
    const createdMs = Date.parse(order.createdAt || '') || 0;
    if (createdMs && createdMs < cutoff) {
      const safeBase = path.basename(order.fileName || '');
      const fullPath = path.join(UPLOAD_DIR, safeBase);
      if (safeBase && fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
    } else {
      kept.push(order);
    }
  }

  if (kept.length !== orders.length) writeJson(DATA_FILE, kept);
}

setInterval(cleanupExpiredOrders, 60 * 60 * 1000).unref();
cleanupExpiredOrders();

function parseAmountFromNotification(body) {
  if (body.amount !== undefined && body.amount !== null && body.amount !== '') {
    const n = Number(String(body.amount).replace(/,/g, '').trim());
    if (Number.isFinite(n) && n > 0) return Number(n.toFixed(2));
  }
  const text = String(body.text || body.message || body.notification || '');
  const match = text.match(/(?:₹|rs\.?|inr)\s*([0-9]+(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?)/i);
  if (!match) return null;
  const parsed = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? Number(parsed.toFixed(2)) : null;
}

function parseTokenFromNotification(body) {
  if (body.token) {
    const clean = String(body.token).replace(/[^0-9]/g, '');
    if (clean.length === 4) return clean;
  }
  const text = String(body.text || body.message || body.notification || '');
  const m = text.match(/token\s*#?\s*([0-9]{4})/i);
  return m ? m[1] : '';
}

function assignUniquePayableAmount(baseAmount, existingOrders) {
  const cutoff = Date.now() - AUTO_MATCH_WINDOW_MS;
  const activeAmounts = new Set(
    existingOrders
      .filter(
        (o) =>
          o.paymentMethod === 'ONLINE' &&
          o.paymentStatus === 'PENDING' &&
          (Date.parse(o.createdAt || '') || 0) >= cutoff
      )
      .map((o) => Number(o.amount).toFixed(2))
  );

  for (let paise = 0; paise <= 99; paise += 1) {
    const candidate = Number((baseAmount + paise / 100).toFixed(2));
    if (!activeAmounts.has(candidate.toFixed(2))) {
      return candidate;
    }
  }
  return baseAmount;
}

function calculateAmount({ colorType, sides, pages, copies }, rates) {
  const safePages = Math.min(500, Math.max(1, parseInt(pages, 10) || 1));
  const safeCopies = Math.min(100, Math.max(1, parseInt(copies, 10) || 1));
  let perPage = rates.bwSingle;

  if (colorType === 'bw' && sides === 'double') perPage = rates.bwDouble;
  if (colorType === 'color' && sides === 'single') perPage = rates.colorSingle;
  if (colorType === 'color' && sides === 'double') perPage = rates.colorDouble;

  return Number((safePages * safeCopies * perPage).toFixed(2));
}

function buildDirectUpiLinks({ upiId, shopName, amount, token, returnUrl }) {
  const base =
    `pa=${encodeURIComponent(upiId)}` +
    `&pn=${encodeURIComponent(shopName)}` +
    `&am=${Number(amount).toFixed(2)}` +
    `&cu=INR` +
    `&tn=${encodeURIComponent(`Token ${token}`)}`;
  const withReturn = returnUrl ? `${base}&url=${encodeURIComponent(returnUrl)}` : base;
  return {
    upiLink: `upi://pay?${withReturn}`,
    phonePeLink: `phonepe://pay?${withReturn}`,
    gpayLink: `tez://upi/pay?${withReturn}`,
    paytmLink: `paytmmp://pay?${withReturn}`,
  };
}

app.use((_, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'"
  );
  next();
});

app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: true, limit: '50kb' }));

const uploadLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 15 });
const alertLimiter = createRateLimiter({ windowMs: 5 * 60 * 1000, max: 60 });

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOAD_DIR),
  filename: (_, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  fileFilter: (_, file, cb) => {
    const allowedExt = ['.pdf', '.jpg', '.jpeg', '.png'];
    const allowedMime = ['application/pdf', 'image/jpeg', 'image/png'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedExt.includes(ext) && allowedMime.includes(file.mimetype)) {
      return cb(null, true);
    }
    cb(new Error('Sirf valid PDF, JPG, JPEG, aur PNG files allowed hain.'));
  },
});

// Zero-fee direct bank UPI auto-PAID webhook (called by shop Android MacroDroid/Tasker)
app.post('/api/qr/auto-paid-alert', alertLimiter, (req, res) => {
  const secret = String(req.headers['x-auto-paid-secret'] || req.body?.secret || '').trim();
  if (!safeEqual(secret, AUTO_PAID_SECRET)) {
    return res.status(401).json({ error: 'Invalid auto-paid secret' });
  }

  const receivedAmount = parseAmountFromNotification(req.body || {});
  const tokenHint = parseTokenFromNotification(req.body || {});
  if (!receivedAmount && !tokenHint) {
    return res.status(400).json({ error: 'Notification me amount ya token nahi mila.' });
  }

  const cutoff = Date.now() - AUTO_MATCH_WINDOW_MS;
  const orders = readJson(DATA_FILE);

  let matched = null;
  if (tokenHint) {
    matched = orders.find(
      (o) =>
        o.paymentMethod === 'ONLINE' &&
        o.paymentStatus === 'PENDING' &&
        o.token === tokenHint
    );
  }
  if (!matched && receivedAmount) {
    matched = orders.find(
      (o) =>
        o.paymentMethod === 'ONLINE' &&
        o.paymentStatus === 'PENDING' &&
        (Date.parse(o.createdAt || '') || 0) >= cutoff &&
        Math.abs(Number(o.amount) - receivedAmount) < 0.005
    );
  }

  if (!matched) {
    return res.json({ matched: false });
  }

  matched.paymentStatus = 'PAID';
  matched.paidAt = new Date().toISOString();
  writeJson(DATA_FILE, orders);
  return res.json({ matched: true, orderId: matched.id, token: matched.token, amount: matched.amount });
});

function renderCustomerHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Scan &amp; Print Upload</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: 'Segoe UI', Arial, sans-serif; max-width: 460px; margin: 14px auto; padding: 12px; background: #f1f5f9; color: #0f172a; }
    .card { background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 12px 28px rgba(15,23,42,.1); }
    .head { background: linear-gradient(135deg, #0f172a, #1d4ed8); color: #fff; padding: 18px; }
    .head h2 { margin: 0; font-size: 20px; }
    .head p { margin: 4px 0 0; font-size: 12.5px; color: #dbeafe; }
    form { padding: 16px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    label { display: block; margin-top: 8px; font-weight: 700; font-size: 12.5px; }
    input, select, button { width: 100%; padding: 10px; margin-top: 4px; border-radius: 8px; border: 1px solid #cbd5e1; font-size: 14px; }
    button { background: #1d4ed8; color: #fff; border: none; font-weight: 700; margin-top: 14px; cursor: pointer; font-size: 15px; }
    button:disabled { background: #93c5fd; cursor: not-allowed; }
    .box { margin: 0 16px 16px; padding: 14px; background: #eff6ff; border-radius: 10px; display: none; text-align: center; }
    .token { font-size: 32px; font-weight: 800; color: #1d4ed8; margin: 4px 0; }
    .err { background: #fef2f2; color: #b91c1c; }
    .upi-apps { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 12px; }
    .app-btn { display: block; padding: 11px 10px; border-radius: 8px; color: #fff; text-decoration: none; font-weight: 700; font-size: 14px; }
    .phonepe { background: #5f259f; }
    .gpay { background: #1a73e8; }
    .paytm { background: #00baf2; color: #0f172a; }
    .anyupi { background: #16a34a; }
    .redirect-note { font-size: 12.5px; color: #166534; font-weight: 600; margin: 10px 0 0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="head">
      <h2 id="shopTitle">Scan &amp; Print Upload</h2>
      <p>Direct Bank UPI (0% Charge) • PhonePe • GPay • Paytm</p>
    </div>
    <form id="printForm" autocomplete="off">
      <label>1. File Chunein (PDF / JPG / PNG, max 20 MB)</label>
      <input type="file" name="file" accept=".pdf,.jpg,.jpeg,.png" required />
      <div class="grid">
        <div><label>Naam (optional)</label><input name="customerName" maxlength="60" placeholder="Apna naam" /></div>
        <div><label>Mobile (optional)</label><input name="phone" type="tel" pattern="[0-9]{10}" maxlength="10" placeholder="10-digit number" /></div>
      </div>
      <div class="grid">
        <div><label>Print Type</label><select name="colorType" id="colorType"><option value="bw">Black &amp; White</option><option value="color">Color</option></select></div>
        <div><label>Sides</label><select name="sides" id="sides"><option value="single">Single Side</option><option value="double">Double Side</option></select></div>
      </div>
      <div class="grid">
        <div><label>Pages</label><input type="number" name="pages" id="pages" value="1" min="1" max="500" required /></div>
        <div><label>Copies</label><input type="number" name="copies" id="copies" value="1" min="1" max="100" required /></div>
      </div>
      <div class="grid">
        <div><label>Paper Size</label><select name="paperSize"><option value="A4">A4</option><option value="Legal">Legal</option><option value="Photo">Photo</option></select></div>
        <div><label>Payment</label><select name="paymentMethod"><option value="CASH">Cash at Counter</option><option value="ONLINE">Pay Online (Direct UPI)</option></select></div>
      </div>
      <button type="submit" id="submitBtn">Send Print (₹2)</button>
    </form>
    <div id="result" class="box"></div>
  </div>
  <script>
    let rates = { bwSingle: 2, bwDouble: 3, colorSingle: 10, colorDouble: 18 };
    let pollTimer = null;
    let redirecting = false;
    const btn = document.getElementById('submitBtn');
    const box = document.getElementById('result');

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function updateTotal() {
      const color = document.getElementById('colorType').value;
      const sides = document.getElementById('sides').value;
      const pages = Math.min(500, Math.max(1, parseInt(document.getElementById('pages').value, 10) || 1));
      const copies = Math.min(100, Math.max(1, parseInt(document.getElementById('copies').value, 10) || 1));
      let perPage = rates.bwSingle;
      if (color === 'bw' && sides === 'double') perPage = rates.bwDouble;
      if (color === 'color' && sides === 'single') perPage = rates.colorSingle;
      if (color === 'color' && sides === 'double') perPage = rates.colorDouble;
      btn.textContent = 'Send Print (₹' + (pages * copies * perPage) + ')';
    }

    function triggerRedirect(targetUrl, label) {
      if (redirecting || !targetUrl) return;
      redirecting = true;
      if (pollTimer) clearInterval(pollTimer);
      const note = document.getElementById('redirectNote');
      if (note) note.textContent = label + ' Redirecting...';
      setTimeout(() => { location.href = targetUrl; }, 800);
    }

    fetch('/api/qr/settings')
      .then((r) => r.json())
      .then((s) => {
        if (s && s.shopName) document.getElementById('shopTitle').textContent = s.shopName;
        if (s && s.rates) rates = s.rates;
        updateTotal();
      })
      .catch(() => updateTotal());

    ['colorType', 'sides', 'pages', 'copies'].forEach((id) => {
      document.getElementById(id).addEventListener('input', updateTotal);
      document.getElementById(id).addEventListener('change', updateTotal);
    });

    document.getElementById('printForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (pollTimer) clearInterval(pollTimer);
      redirecting = false;
      btn.disabled = true;
      btn.textContent = 'Sending...';
      box.className = 'box';
      box.style.display = 'none';

      try {
        const res = await fetch('/api/qr/orders', { method: 'POST', body: new FormData(e.target) });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Order submit nahi hua.');

        const doneUrl = '/qr-done?orderId=' + encodeURIComponent(data.order.id);
        const amtText = Number(data.order.amount).toFixed(2);

        let html = '<div style="font-size:12.5px;color:#475569;">Counter par yeh Token batayein</div>';
        html += '<div class="token">#' + esc(data.order.token) + '</div>';
        html += '<p style="margin:6px 0;">Exact Amount: <b>₹' + esc(amtText) + '</b> (' + esc(data.order.paymentMethod) + ')</p>';

        if (data.upiQrDataUrl && data.upiLinks) {
          html += '<img src="' + data.upiQrDataUrl + '" width="190" style="border-radius:8px;background:#fff;padding:6px;" />';
          html += '<div class="upi-apps">';
          html += '<a class="app-btn phonepe" href="' + esc(data.upiLinks.phonePeLink) + '">PhonePe</a>';
          html += '<a class="app-btn gpay" href="' + esc(data.upiLinks.gpayLink) + '">GPay</a>';
          html += '<a class="app-btn paytm" href="' + esc(data.upiLinks.paytmLink) + '">Paytm</a>';
          html += '<a class="app-btn anyupi" href="' + esc(data.upiLinks.upiLink) + '">Other UPI</a>';
          html += '</div>';
          html += '<p id="redirectNote" class="redirect-note">Exact ₹' + esc(amtText) + ' pay karein — alert aate hi auto PAID aur redirect hoga.</p>';
        } else {
          html += '<p id="redirectNote" class="redirect-note">Order confirmed! Redirecting...</p>';
        }

        box.innerHTML = html;
        box.style.display = 'block';
        box.scrollIntoView({ behavior: 'smooth' });

        if (data.upiLinks) {
          pollTimer = setInterval(async () => {
            try {
              const sRes = await fetch('/api/qr/orders/' + encodeURIComponent(data.order.id) + '/status');
              if (!sRes.ok) return;
              const sData = await sRes.json();
              if (sData.paymentStatus === 'PAID') {
                triggerRedirect(doneUrl, 'Payment received (PAID)!');
              }
            } catch {}
          }, 2000);
        } else {
          triggerRedirect(doneUrl, 'Order confirmed!');
        }
      } catch (err) {
        box.className = 'box err';
        box.innerHTML = '<b>Error:</b> ' + esc(err.message);
        box.style.display = 'block';
      } finally {
        btn.disabled = false;
        updateTotal();
      }
    });
  </script>
</body>
</html>`;
}

app.get('/', (_, res) => res.redirect(302, '/qr-print'));

app.get('/qr-print', (_, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(renderCustomerHtml());
});

app.get('/qr-done', (req, res) => {
  const orderId = String(req.query.orderId || '');
  const found = orderId ? readJson(DATA_FILE).find((o) => o.id === orderId) : null;
  const token = found ? found.token : '----';
  const amount = found ? Number(found.amount).toFixed(2) : '0.00';
  const method = found && found.paymentMethod === 'ONLINE' ? 'DIRECT UPI (0% FEE)' : 'CASH';
  const statusLabel = found ? found.paymentStatus : 'PENDING';
  const settings = readJson(SETTINGS_FILE);

  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Order Confirmed — Token #${escapeHtml(token)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: 'Segoe UI', Arial, sans-serif; min-height: 100vh; margin: 0; padding: 16px; display: flex; align-items: center; justify-content: center; background: #f1f5f9; color: #0f172a; }
    .card { width: 100%; max-width: 420px; background: #fff; border-radius: 18px; padding: 26px 20px; text-align: center; box-shadow: 0 14px 32px rgba(15,23,42,.12); }
    .tick { width: 58px; height: 58px; margin: 0 auto 10px; border-radius: 50%; background: #dcfce7; color: #15803d; display: flex; align-items: center; justify-content: center; font-size: 30px; font-weight: 800; }
    .token { font-size: 40px; font-weight: 900; color: #1d4ed8; margin: 6px 0; }
    .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 12px; font-weight: 800; background: ${statusLabel === 'PAID' ? '#dcfce7' : '#fef3c7'}; color: ${statusLabel === 'PAID' ? '#166534' : '#92400e'}; margin-bottom: 10px; }
    .meta { font-size: 14px; color: #334155; margin: 6px 0 18px; }
    .btn { display: inline-block; width: 100%; padding: 12px; border-radius: 10px; background: #1d4ed8; color: #fff; text-decoration: none; font-weight: 700; font-size: 15px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="tick">&#10003;</div>
    <h2 style="margin:0;">${escapeHtml(settings.shopName)}</h2>
    <p style="margin:4px 0 8px;color:#15803d;font-weight:700;">Order Received Successfully</p>
    <div class="badge">PAYMENT: ${escapeHtml(statusLabel)}</div>
    <div style="font-size:12px;color:#64748b;">Counter par yeh Token Number dikhayein</div>
    <div class="token">#${escapeHtml(token)}</div>
    <div class="meta">Amount: <b>₹${escapeHtml(amount)}</b> • ${escapeHtml(method)}</div>
    <a class="btn" href="/qr-print">Naya Print Bhejein</a>
  </div>
</body>
</html>`);
});

app.get('/robots.txt', (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.type('text/plain; charset=utf-8').send(
    [
      'User-agent: *',
      'Allow: /',
      'Disallow: /admin/',
      'Disallow: /api/admin/',
      'Disallow: /qr-done',
      'Content-Signal: search=yes, ai-input=yes, ai-train=no',
      `Sitemap: ${baseUrl}/sitemap.xml`,
      '',
    ].join('\n')
  );
});

app.get('/llms.txt', (req, res) => {
  const baseUrl = getBaseUrl(req);
  const s = readJson(SETTINGS_FILE);
  res.type('text/plain; charset=utf-8').send(
    [
      `# ${s.shopName}`,
      '',
      'Self-service QR scan and print upload portal supporting PDF, JPG, and PNG files (up to 20 MB) with Cash at Counter and Direct Bank UPI (PhonePe, GPay, Paytm) payments.',
      '',
      '## Key Pages',
      `- [Scan & Print Upload](${baseUrl}/qr-print): Upload documents, choose print options, calculate cost, and receive a 4-digit token.`,
      '',
      '## Print Rates (INR per page)',
      `- Black & White Single Side: Rs ${s.rates.bwSingle}`,
      `- Black & White Double Side: Rs ${s.rates.bwDouble}`,
      `- Color Single Side: Rs ${s.rates.colorSingle}`,
      `- Color Double Side: Rs ${s.rates.colorDouble}`,
      '',
    ].join('\n')
  );
});

app.get('/sitemap.xml', (req, res) => {
  const baseUrl = getBaseUrl(req);
  const today = new Date().toISOString().slice(0, 10);
  const xmlns = 'http://' + 'www.sitemaps.org/schemas/sitemap/0.9';
  res.type('application/xml; charset=utf-8').send(
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<urlset xmlns="${xmlns}">`,
      '  <url>',
      `    <loc>${escapeHtml(`${baseUrl}/qr-print`)}</loc>`,
      `    <lastmod>${today}</lastmod>`,
      '    <changefreq>weekly</changefreq>',
      '    <priority>1.0</priority>',
      '  </url>',
      '</urlset>',
      '',
    ].join('\n')
  );
});

app.get('/api/qr/shop-code', requireAdminPage, async (req, res) => {
  try {
    const targetUrl = `${getBaseUrl(req)}/qr-print`;
    const qrDataUrl = await QRCode.toDataURL(targetUrl, { width: 320, margin: 2 });
    res.json({ targetUrl, qrDataUrl });
  } catch {
    res.status(500).json({ error: 'QR generate karne me error aaya.' });
  }
});

app.get('/shop-qr', requireAdminPage, async (req, res) => {
  try {
    const targetUrl = `${getBaseUrl(req)}/qr-print`;
    const qrDataUrl = await QRCode.toDataURL(targetUrl, {
      width: 440,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    const settings = readJson(SETTINGS_FILE);

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(settings.shopName)} — Counter QR</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: 'Segoe UI', Arial, sans-serif; min-height: 100vh; margin: 0; padding: 20px; display: flex; flex-direction: column; align-items: center; justify-content: center; background: radial-gradient(circle at top, #e0e7ff 0%, #f1f5f9 60%, #e2e8f0 100%); color: #0f172a; }
    .standee { width: 100%; max-width: 410px; background: #fff; border-radius: 24px; overflow: hidden; box-shadow: 0 22px 48px rgba(15,23,42,.16); border: 1px solid #e2e8f0; text-align: center; }
    .header { background: linear-gradient(135deg, #0f172a 0%, #1d4ed8 100%); color: #fff; padding: 24px 20px 20px; }
    .header h1 { margin: 0; font-size: 24px; font-weight: 800; }
    .header p { margin: 6px 0 0; font-size: 13px; color: #dbeafe; }
    .body { padding: 20px 22px 22px; }
    .qr-frame { display: inline-block; padding: 14px; border-radius: 20px; background: #fff; border: 3px solid #1d4ed8; }
    .qr-frame img { display: block; width: 245px; height: 245px; border-radius: 8px; }
    .rates { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; text-align: left; margin-top: 16px; }
    .rate-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 10px 12px; font-size: 13px; }
    .rate-box.color { background: #eff6ff; border-color: #bfdbfe; }
    .btn { margin-top: 14px; padding: 10px 18px; border: none; border-radius: 10px; background: #1d4ed8; color: #fff; font-size: 13.5px; font-weight: 700; cursor: pointer; }
    @media print { body { background: #fff; padding: 0; } .btn, .url { display: none; } .standee { box-shadow: none; border: 2px solid #cbd5e1; -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
  </style>
</head>
<body>
  <div class="standee">
    <div class="header">
      <h1>${escapeHtml(settings.shopName)}</h1>
      <p>Mobile se turant PDF ya Photo print bhejein</p>
    </div>
    <div class="body">
      <div class="qr-frame"><img src="${qrDataUrl}" alt="Shop Counter QR Code" /></div>
      <div class="rates">
        <div class="rate-box"><b>Black &amp; White</b><br/>Single: ₹${escapeHtml(settings.rates.bwSingle)}<br/>Double: ₹${escapeHtml(settings.rates.bwDouble)}</div>
        <div class="rate-box color"><b>Color Print</b><br/>Single: ₹${escapeHtml(settings.rates.colorSingle)}<br/>Double: ₹${escapeHtml(settings.rates.colorDouble)}</div>
      </div>
      <p class="url" style="font-size:10.5px; color:#64748b; word-break:break-all; margin:12px 0 0;">${escapeHtml(targetUrl)}</p>
    </div>
  </div>
  <button class="btn" onclick="window.print()">Print Counter QR</button>
</body>
</html>`);
  } catch {
    res.status(500).send('QR generate karne me error aaya.');
  }
});

app.get('/api/qr/settings', (_, res) => {
  const s = readJson(SETTINGS_FILE);
  res.json({ shopName: s.shopName, rates: s.rates });
});

app.get('/api/qr/orders/:id/status', (req, res) => {
  const order = readJson(DATA_FILE).find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order nahi mila.' });
  res.json({ paymentStatus: order.paymentStatus, printStatus: order.printStatus });
});

app.get('/api/admin/qr/settings', requireAdmin, (_, res) => {
  res.json(readJson(SETTINGS_FILE));
});

app.put('/api/admin/qr/settings', requireAdmin, (req, res) => {
  const current = readJson(SETTINGS_FILE);
  const upi = String(req.body.upiId ?? current.upiId).trim();
  if (upi && !/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(upi)) {
    return res.status(400).json({ error: 'Valid UPI ID daalein (jaise shop@okaxis).' });
  }

  const updated = {
    shopName: String(req.body.shopName || current.shopName).trim().slice(0, 80),
    upiId: upi || current.upiId,
    rates: {
      bwSingle: Math.min(1000, Math.max(0, Number(req.body?.rates?.bwSingle ?? current.rates.bwSingle) || 0)),
      bwDouble: Math.min(1000, Math.max(0, Number(req.body?.rates?.bwDouble ?? current.rates.bwDouble) || 0)),
      colorSingle: Math.min(1000, Math.max(0, Number(req.body?.rates?.colorSingle ?? current.rates.colorSingle) || 0)),
      colorDouble: Math.min(1000, Math.max(0, Number(req.body?.rates?.colorDouble ?? current.rates.colorDouble) || 0)),
    },
  };
  writeJson(SETTINGS_FILE, updated);
  res.json({ success: true, settings: updated });
});

app.post('/api/qr/orders', uploadLimiter, (req, res) => {
  upload.single('file')(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({ success: false, error: uploadErr.message });
    }
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, error: 'Print file upload karna zaroori hai.' });
      }

      const ext = path.extname(req.file.filename).toLowerCase();
      if (!hasValidMagicBytes(req.file.path, ext)) {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({ success: false, error: 'File corrupt ya fake format ki hai.' });
      }

      const customerName = String(req.body.customerName || '').trim().slice(0, 60) || 'Walk-in Customer';
      const phone = String(req.body.phone || '').trim().replace(/[^0-9]/g, '').slice(0, 10);
      if (phone && phone.length !== 10) {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({ success: false, error: 'Mobile number 10 digits ka daalein ya khaali chhodein.' });
      }

      const colorType = req.body.colorType === 'color' ? 'color' : 'bw';
      const sides = req.body.sides === 'double' ? 'double' : 'single';
      const allowedPapers = ['A4', 'Legal', 'Photo'];
      const paperSize = allowedPapers.includes(req.body.paperSize) ? req.body.paperSize : 'A4';
      const pages = Math.min(500, Math.max(1, parseInt(req.body.pages, 10) || 1));
      const copies = Math.min(100, Math.max(1, parseInt(req.body.copies, 10) || 1));
      const mode = String(req.body.paymentMethod || '').toUpperCase() === 'ONLINE' ? 'ONLINE' : 'CASH';

      const settings = readJson(SETTINGS_FILE);
      const orders = readJson(DATA_FILE);
      const baseAmount = calculateAmount({ colorType, sides, pages, copies }, settings.rates);
      const amount = mode === 'ONLINE' ? assignUniquePayableAmount(baseAmount, orders) : baseAmount;
      const token = String(crypto.randomInt(1000, 10000));
      const baseUrl = getBaseUrl(req);

      const newOrder = {
        id: `ORD-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        token,
        customerName,
        phone,
        fileName: req.file.filename,
        originalName: path.basename(req.file.originalname).slice(0, 100),
        colorType,
        sides,
        paperSize,
        pages,
        copies,
        amount,
        paymentMethod: mode,
        paymentStatus: 'PENDING',
        printStatus: 'QUEUED',
        createdAt: new Date().toISOString(),
      };

      let upiLinks = null;
      let upiQrDataUrl = null;
      if (mode === 'ONLINE') {
        const returnUrl = `${baseUrl}/qr-done?orderId=${encodeURIComponent(newOrder.id)}`;
        upiLinks = buildDirectUpiLinks({
          upiId: settings.upiId,
          shopName: settings.shopName,
          amount,
          token,
          returnUrl,
        });
        upiQrDataUrl = await QRCode.toDataURL(upiLinks.upiLink, { width: 240, margin: 2 });
      }

      orders.unshift(newOrder);
      writeJson(DATA_FILE, orders);

      res.status(201).json({
        success: true,
        order: newOrder,
        upiLinks,
        upiQrDataUrl,
      });
    } catch (err) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      res.status(500).json({ success: false, error: err.message || 'Order save karne me error aaya.' });
    }
  });
});

app.get('/api/admin/qr/files/:fileName', requireAdmin, (req, res) => {
  const safeName = path.basename(req.params.fileName);
  const filePath = path.join(UPLOAD_DIR, safeName);
  if (!filePath.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(filePath)) {
    return res.status(404).send('File nahi mili.');
  }
  res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
  res.sendFile(filePath);
});

app.get('/api/admin/qr/orders', requireAdmin, (_, res) => {
  res.json(readJson(DATA_FILE));
});

app.patch('/api/admin/qr/orders/:id', requireAdmin, (req, res) => {
  const orders = readJson(DATA_FILE);
  const order = orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ success: false, error: 'Order nahi mila.' });

  if (['PENDING', 'PAID'].includes(req.body.paymentStatus)) {
    order.paymentStatus = req.body.paymentStatus;
  }
  if (['QUEUED', 'PRINTED'].includes(req.body.printStatus)) {
    order.printStatus = req.body.printStatus;
  }
  writeJson(DATA_FILE, orders);
  res.json({ success: true });
});

app.delete('/api/admin/qr/orders/:id', requireAdmin, (req, res) => {
  const orders = readJson(DATA_FILE);
  const idx = orders.findIndex((o) => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, error: 'Order nahi mila.' });

  const [removed] = orders.splice(idx, 1);
  const filePath = path.join(UPLOAD_DIR, path.basename(removed.fileName || ''));
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);

  writeJson(DATA_FILE, orders);
  res.json({ success: true });
});

app.get('/admin/qr-orders', requireAdminPage, (_, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Shop Print Queue</title>
  <style>
    body { font-family: Arial, sans-serif; margin: 16px; background: #f5f7fa; }
    .top { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
    input, button { padding: 8px 11px; border-radius: 6px; border: 1px solid #ccc; box-sizing: border-box; }
    button { cursor: pointer; background: #0d6efd; color: #fff; border: none; font-weight: bold; }
    .green { background: #198754; }
    .red { background: #dc3545; }
    .gray { background: #495057; }
    .card { background: #fff; padding: 12px; border-radius: 8px; margin-bottom: 10px; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
    .card.new { border-left: 5px solid #0d6efd; }
    .settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin-top: 8px; }
    .settings-grid label { display: block; font-size: 12px; font-weight: bold; margin-bottom: 3px; }
    .settings-grid input { width: 100%; }
    .actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  </style>
</head>
<body>
  <h2>Shop Print Queue (Direct Bank UPI • Auto-Refresh: 4s)</h2>
  <div class="top">
    <input id="adminKey" type="password" autocomplete="off" data-lpignore="true" placeholder="Admin Key" />
    <button onclick="connectAdmin()">Connect / Refresh</button>
    <button class="gray" onclick="window.open('/shop-qr', '_blank')">Open Counter QR</button>
  </div>

  <details class="card">
    <summary style="cursor:pointer;font-weight:bold;">Direct Bank UPI ID &amp; Rate Settings</summary>
    <div class="settings-grid">
      <div><label>Shop Name</label><input id="shopName" autocomplete="off" /></div>
      <div><label>Apni Bank UPI ID</label><input id="upiId" autocomplete="off" placeholder="shopname@okaxis" /></div>
      <div><label>B&amp;W Single (₹)</label><input id="bwSingle" type="number" min="0" /></div>
      <div><label>B&amp;W Double (₹)</label><input id="bwDouble" type="number" min="0" /></div>
      <div><label>Color Single (₹)</label><input id="colorSingle" type="number" min="0" /></div>
      <div><label>Color Double (₹)</label><input id="colorDouble" type="number" min="0" /></div>
    </div>
    <div class="actions">
      <button class="green" onclick="saveSettings()">Save Settings</button>
      <span id="settingsMsg" style="font-size:13px; align-self:center;"></span>
    </div>
  </details>

  <div id="list"></div>
  <iframe id="printFrame" style="position:fixed;right:0;bottom:0;width:0;height:0;border:0;"></iframe>

  <script>
    let seenIds = new Set();
    let firstLoad = true;
    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    function playBeep() {
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const osc = ctx.createOscillator();
        osc.frequency.value = 880;
        osc.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.18);
      } catch {}
    }
    function getKey() {
      const k = document.getElementById('adminKey').value.trim();
      if (k) sessionStorage.setItem('qrAdminKey', k);
      return k || sessionStorage.getItem('qrAdminKey') || '';
    }
    const saved = sessionStorage.getItem('qrAdminKey');
    if (saved) document.getElementById('adminKey').value = saved;

    async function connectAdmin() {
      await loadSettings();
      await loadOrders();
    }
    async function loadSettings() {
      const key = getKey();
      if (!key) return;
      const res = await fetch('/api/admin/qr/settings', { headers: { 'x-admin-key': key } });
      if (!res.ok) return;
      const s = await res.json();
      document.getElementById('shopName').value = s.shopName || '';
      document.getElementById('upiId').value = s.upiId || '';
      document.getElementById('bwSingle').value = s.rates?.bwSingle ?? 2;
      document.getElementById('bwDouble').value = s.rates?.bwDouble ?? 3;
      document.getElementById('colorSingle').value = s.rates?.colorSingle ?? 10;
      document.getElementById('colorDouble').value = s.rates?.colorDouble ?? 18;
    }
    async function saveSettings() {
      const msg = document.getElementById('settingsMsg');
      const res = await fetch('/api/admin/qr/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-admin-key': getKey() },
        body: JSON.stringify({
          shopName: document.getElementById('shopName').value.trim(),
          upiId: document.getElementById('upiId').value.trim(),
          rates: {
            bwSingle: Number(document.getElementById('bwSingle').value),
            bwDouble: Number(document.getElementById('bwDouble').value),
            colorSingle: Number(document.getElementById('colorSingle').value),
            colorDouble: Number(document.getElementById('colorDouble').value),
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      msg.style.color = res.ok ? '#198754' : '#b00020';
      msg.textContent = res.ok ? 'Settings save ho gayi!' : (data.error || 'Save failed');
    }
    async function directPrint(fileName) {
      const res = await fetch('/api/admin/qr/files/' + encodeURIComponent(fileName), {
        headers: { 'x-admin-key': getKey() },
      });
      if (!res.ok) return alert('Admin Key check karein.');
      const url = URL.createObjectURL(await res.blob());
      const frame = document.getElementById('printFrame');
      frame.onload = () => {
        try { frame.contentWindow.focus(); frame.contentWindow.print(); }
        catch { window.open(url, '_blank'); }
      };
      frame.src = url;
    }
    async function loadOrders() {
      const key = getKey();
      const list = document.getElementById('list');
      if (!key) return (list.innerHTML = '<p>Admin Key paste karke Connect dabayein.</p>');
      const res = await fetch('/api/admin/qr/orders', { headers: { 'x-admin-key': key } });
      if (!res.ok) return (list.innerHTML = '<p style="color:#b00020;"><b>Unauthorized / Blocked</b></p>');
      const orders = await res.json();
      const ids = new Set(orders.map((o) => o.id));
      if (!firstLoad && orders.some((o) => !seenIds.has(o.id))) playBeep();
      seenIds = ids;
      firstLoad = false;
      if (!orders.length) return (list.innerHTML = '<p>Abhi koi order nahi hai.</p>');
      list.innerHTML = '';
      for (const o of orders) {
        const card = document.createElement('div');
        card.className = 'card' + (o.printStatus === 'QUEUED' ? ' new' : '');
        card.innerHTML =
          '<b>Token #' + esc(o.token) + '</b> — ' + esc(o.customerName) +
          (o.phone ? ' (' + esc(o.phone) + ')' : '') + ' | <b>₹' + esc(Number(o.amount).toFixed(2)) + '</b> [' +
          esc(o.paymentMethod) + ' / <b>' + esc(o.paymentStatus) + '</b>]<br/>File: <b>' +
          esc(o.originalName) + '</b> | ' + esc(o.colorType.toUpperCase()) + ', ' + esc(o.sides) + ', ' +
          esc(o.paperSize) + ', ' + esc(o.pages) + 'p x ' + esc(o.copies) + ' copies | <b>' + esc(o.printStatus) + '</b>';
        const actions = document.createElement('div');
        actions.className = 'actions';
        const mk = (txt, cls, fn) => {
          const b = document.createElement('button');
          b.textContent = txt;
          if (cls) b.className = cls;
          b.onclick = fn;
          return b;
        };
        actions.append(
          mk('Direct Print', '', () => directPrint(o.fileName)),
          mk('Mark Paid', 'green', () => updateOrder(o.id, { paymentStatus: 'PAID' })),
          mk('Mark Printed', 'gray', () => updateOrder(o.id, { printStatus: 'PRINTED' })),
          mk('Delete', 'red', () => deleteOrder(o.id))
        );
        card.appendChild(actions);
        list.appendChild(card);
      }
    }
    async function updateOrder(id, body) {
      await fetch('/api/admin/qr/orders/' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-admin-key': getKey() },
        body: JSON.stringify(body),
      });
      loadOrders();
    }
    async function deleteOrder(id) {
      await fetch('/api/admin/qr/orders/' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'x-admin-key': getKey() },
      });
      loadOrders();
    }
    connectAdmin();
    setInterval(() => { if (getKey()) loadOrders(); }, 4000);
  </script>
</body>
</html>`);
});

app.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
  if (!process.env.ADMIN_KEY) {
    console.log(`Generated ADMIN_KEY: ${ADMIN_KEY}`);
  }
  if (!process.env.AUTO_PAID_SECRET) {
    console.log(`Generated AUTO_PAID_SECRET: ${AUTO_PAID_SECRET}`);
  }
});
