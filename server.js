const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, exec } = require('child_process');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const INDEX_FILE = path.join(__dirname, 'index.html');
const UPLOAD_DIR = path.join(__dirname, 'uploads', 'qr-prints');
const DATA_FILE = path.join(__dirname, 'qr-orders.json');
const SETTINGS_FILE = path.join(__dirname, 'qr-settings.json');
const ADMIN_KEY = process.env.ADMIN_KEY || '5083c2f0c0381e777dbc8682';
const GITHUB_ORIGIN = process.env.GITHUB_ORIGIN || '*';
const GITHUB_PAGES_URL = process.env.GITHUB_PAGES_URL
  ? process.env.GITHUB_PAGES_URL.replace(/\/+$/, '')
  : '';
const FILE_TTL_MS = 24 * 60 * 60 * 1000;

let PUBLIC_URL = process.env.PUBLIC_URL
  ? process.env.PUBLIC_URL.replace(/\/+$/, '')
  : '';
const TUNNEL_NAME = process.env.TUNNEL_NAME ? process.env.TUNNEL_NAME.trim() : '';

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

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isLocalShopPc(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) {
    return false;
  }
  const addr = req.socket.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function requireLocalOnly(req, res, next) {
  if (!isLocalShopPc(req)) {
    return res.status(403).send('Access denied: Yeh page sirf shop ke PC par khulega.');
  }
  next();
}

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  return req.ip || req.socket.remoteAddress || 'unknown';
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

function isValidAdminKey(input) {
  if (typeof input !== 'string' || !input) return false;
  const a = Buffer.from(input);
  const b = Buffer.from(ADMIN_KEY);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function requireAdmin(req, res, next) {
  if (!isLocalShopPc(req)) {
    return res.status(403).json({ error: 'Admin access sirf shop PC se allowed hai.' });
  }
  const key = String(req.headers['x-admin-key'] || '').trim();
  if (!isValidAdminKey(key)) {
    return res.status(401).json({ error: 'Unauthorized admin key' });
  }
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

function syncIndexToGitHub(apiUrl) {
  if (!fs.existsSync(INDEX_FILE)) return;
  const html = fs.readFileSync(INDEX_FILE, 'utf8');
  const updated = html.replace(
    /const API_BASE = ["'][^"']*["'];/,
    `const API_BASE = ${JSON.stringify(apiUrl)};`
  );
  if (updated !== html) {
    fs.writeFileSync(INDEX_FILE, updated, 'utf8');
  }
  if (!fs.existsSync(path.join(__dirname, '.git'))) return;

  const cmd = 'git add index.html && (git diff --cached --quiet || (git commit -m "Update API_BASE" && git push origin main))';
  exec(cmd, { cwd: __dirname }, (err) => {
    if (!err) console.log('GitHub Pages index.html auto-push ho gaya.');
  });
}

function getQrTargetUrl(req) {
  if (GITHUB_PAGES_URL) return GITHUB_PAGES_URL;
  if (PUBLIC_URL) return `${PUBLIC_URL}/qr-print`;
  return `${req.protocol}://${req.get('host')}/qr-print`;
}

function startTunnel() {
  const args = TUNNEL_NAME
    ? ['tunnel', 'run', '--url', `http://127.0.0.1:${PORT}`, TUNNEL_NAME]
    : ['tunnel', '--url', `http://127.0.0.1:${PORT}`];

  const tunnel = spawn('cloudflared', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const onData = (chunk) => {
    const match = chunk
      .toString()
      .match(/https:\/\/(?!www\.)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.trycloudflare\.com/i);
    if (match && match[0] !== PUBLIC_URL) {
      PUBLIC_URL = match[0];
      console.log(`Live Backend API_BASE: ${PUBLIC_URL}`);
      console.log(`Shop Counter QR:       http://127.0.0.1:${PORT}/shop-qr`);
      syncIndexToGitHub(PUBLIC_URL);
    }
  };
  tunnel.stdout.on('data', onData);
  tunnel.stderr.on('data', onData);
  tunnel.on('error', () => {
    console.log('cloudflared nahi mila. Install karein: winget install --id Cloudflare.cloudflared');
  });
}

app.use((_, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self' https:; img-src 'self' data: blob:; frame-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'"
  );
  next();
});

app.use('/api/qr', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', GITHUB_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: true, limit: '50kb' }));

const uploadLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 15 });
const utrLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20 });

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

function calculateAmount({ colorType, sides, pages, copies }, rates) {
  const safePages = Math.min(500, Math.max(1, parseInt(pages, 10) || 1));
  const safeCopies = Math.min(100, Math.max(1, parseInt(copies, 10) || 1));
  let perPage = rates.bwSingle;

  if (colorType === 'bw' && sides === 'double') perPage = rates.bwDouble;
  if (colorType === 'color' && sides === 'single') perPage = rates.colorSingle;
  if (colorType === 'color' && sides === 'double') perPage = rates.colorDouble;

  return safePages * safeCopies * perPage;
}

app.get('/', (_, res) => res.redirect('/qr-print'));
app.get('/qr-print', (_, res) => {
  if (!fs.existsSync(INDEX_FILE)) {
    return res.status(404).send('index.html file project folder me nahi mili.');
  }
  res.sendFile(INDEX_FILE);
});

app.get('/api/qr/shop-code', requireLocalOnly, async (req, res) => {
  try {
    const targetUrl = getQrTargetUrl(req);
    const qrDataUrl = await QRCode.toDataURL(targetUrl, { width: 320, margin: 2 });
    res.json({ targetUrl, qrDataUrl, ready: Boolean(PUBLIC_URL || GITHUB_PAGES_URL) });
  } catch {
    res.status(500).json({ error: 'QR generate karne me error aaya.' });
  }
});

// Standee-Style Printable Counter QR Poster (/shop-qr)
app.get('/shop-qr', requireLocalOnly, async (req, res) => {
  try {
    const targetUrl = getQrTargetUrl(req);
    const qrDataUrl = await QRCode.toDataURL(targetUrl, {
      width: 440,
      margin: 2,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    const settings = readJson(SETTINGS_FILE);
    const isPublic = /^https:\/\//i.test(targetUrl);
    const badgeText = isPublic
      ? '4G/5G Ready — Scan & Print'
      : '4G/5G Link Ban Raha Hai... Auto-refreshing';

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${isPublic ? '' : '<meta http-equiv="refresh" content="3" />'}
  <title>${escapeHtml(settings.shopName)} — Counter QR</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: 'Segoe UI', Arial, sans-serif; min-height: 100vh; margin: 0; padding: 20px; display: flex; flex-direction: column; align-items: center; justify-content: center; background: radial-gradient(circle at top, #e0e7ff 0%, #f1f5f9 60%, #e2e8f0 100%); color: #0f172a; }
    .status-bar { margin-bottom: 12px; font-size: 12px; font-weight: 700; padding: 6px 14px; border-radius: 999px; background: ${isPublic ? '#dcfce7' : '#fef3c7'}; color: ${isPublic ? '#166534' : '#92400e'}; border: 1px solid ${isPublic ? '#86efac' : '#fcd34d'}; }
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
    @media print { body { background: #fff; padding: 0; } .status-bar, .btn, .url { display: none; } .standee { box-shadow: none; border: 2px solid #cbd5e1; -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
  </style>
</head>
<body>
  <div class="status-bar">${escapeHtml(badgeText)}</div>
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
      const utr = String(req.body.utr || '').trim().replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40);

      const settings = readJson(SETTINGS_FILE);
      const amount = calculateAmount({ colorType, sides, pages, copies }, settings.rates);
      const orders = readJson(DATA_FILE);
      const token = String(crypto.randomInt(1000, 10000));
      const utrToken = crypto.randomBytes(16).toString('hex');

      let upiLink = null;
      let upiQrDataUrl = null;
      if (mode === 'ONLINE') {
        const note = encodeURIComponent(`Print Token ${token}`);
        const pn = encodeURIComponent(settings.shopName);
        upiLink = `upi://pay?pa=${encodeURIComponent(settings.upiId)}&pn=${pn}&am=${amount.toFixed(2)}&cu=INR&tn=${note}`;
        upiQrDataUrl = await QRCode.toDataURL(upiLink, { width: 240, margin: 2 });
      }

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
        paymentStatus: mode === 'ONLINE' && utr ? 'VERIFY_UPI' : 'PENDING',
        utr,
        utrToken,
        printStatus: 'QUEUED',
        createdAt: new Date().toISOString(),
      };

      orders.unshift(newOrder);
      writeJson(DATA_FILE, orders);

      const { utrToken: _hidden, ...publicOrder } = newOrder;
      res.status(201).json({ success: true, order: publicOrder, utrToken, upiLink, upiQrDataUrl });
    } catch {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      res.status(500).json({ success: false, error: 'Order save karne me error aaya.' });
    }
  });
});

app.post('/api/qr/orders/:id/utr', utrLimiter, (req, res) => {
  const orders = readJson(DATA_FILE);
  const order = orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ success: false, error: 'Order nahi mila.' });

  if (!order.utrToken || String(req.body.utrToken || '') !== order.utrToken) {
    return res.status(403).json({ success: false, error: 'Invalid order token.' });
  }

  const cleanUtr = String(req.body.utr || '').trim().replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40);
  if (cleanUtr.length < 6) {
    return res.status(400).json({ success: false, error: 'Valid UTR number daalein.' });
  }

  order.utr = cleanUtr;
  order.paymentStatus = 'VERIFY_UPI';
  writeJson(DATA_FILE, orders);
  res.json({ success: true });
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
  res.json(readJson(DATA_FILE).map(({ utrToken: _hidden, ...o }) => o));
});

app.patch('/api/admin/qr/orders/:id', requireAdmin, (req, res) => {
  const orders = readJson(DATA_FILE);
  const order = orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ success: false, error: 'Order nahi mila.' });

  if (['PENDING', 'VERIFY_UPI', 'PAID'].includes(req.body.paymentStatus)) {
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

app.get('/admin/qr-orders', requireLocalOnly, (_, res) => {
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
  <h2>Shop Print Queue (Auto-Refresh: 5s)</h2>
  <div class="top">
    <input id="adminKey" type="text" autocomplete="off" data-lpignore="true" placeholder="Admin Key" />
    <button onclick="connectAdmin()">Connect / Refresh</button>
    <button class="gray" onclick="window.open('/shop-qr', '_blank')">Open Counter QR</button>
  </div>

  <details class="card">
    <summary style="cursor:pointer;font-weight:bold;">Shop UPI &amp; Rate Settings</summary>
    <div class="settings-grid">
      <div><label>Shop Name</label><input id="shopName" autocomplete="off" /></div>
      <div><label>UPI ID</label><input id="upiId" autocomplete="off" placeholder="name@upi" /></div>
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
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      }[c]));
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
      if (!res.ok) return (list.innerHTML = '<p style="color:#b00020;"><b>Invalid Admin Key</b></p>');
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
          (o.phone ? ' (' + esc(o.phone) + ')' : '') + ' | <b>₹' + esc(o.amount) + '</b> [' +
          esc(o.paymentMethod) + ' / ' + esc(o.paymentStatus) + ']<br/>File: <b>' +
          esc(o.originalName) + '</b> | ' + esc(o.colorType.toUpperCase()) + ', ' + esc(o.sides) + ', ' +
          esc(o.paperSize) + ', ' + esc(o.pages) + 'p x ' + esc(o.copies) + ' copies | <b>' + esc(o.printStatus) + '</b>' +
          (o.utr ? '<br/>UTR: <b>' + esc(o.utr) + '</b>' : '');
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
    setInterval(() => { if (getKey()) loadOrders(); }, 5000);
  </script>
</body>
</html>`);
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Shop Print Queue: http://127.0.0.1:${PORT}/admin/qr-orders`);
  console.log(`Admin Key:        ${ADMIN_KEY}`);
  startTunnel();
});
