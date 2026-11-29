import express from 'express';
import cors from 'cors';
import multer from 'multer';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';

const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 3000);
const API_PIN = (process.env.API_PIN || 'axhd2026').trim();
const AUTH_DIR = path.resolve('./auth_info');
const TMP_DIR = path.resolve('./tmp_uploads');

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

// Clean leftover temp files on startup
for (const file of fs.readdirSync(TMP_DIR)) {
  fs.rmSync(path.join(TMP_DIR, file), { force: true });
}

const app = express();
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-api-key']
}));
app.use(express.json({ limit: '1mb' }));

// Disk storage keeps RAM usage minimal on 256MB containers
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, TMP_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').slice(0, 10) || '.mp4';
    cb(null, `axhd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 22 * 1024 * 1024 } // 22 MB max per clip
});

let sock = null;
let waConnected = false;
let waUserPhone = '';
let waSelfJid = '';
let isConnecting = false;
let reconnectTimer = null;

function requirePin(req, res, next) {
  if (!API_PIN) return next();
  const provided = String(req.headers['x-api-key'] || '').trim();
  if (provided !== API_PIN) {
    return res.status(401).json({ error: 'PIN salah. Periksa API_PIN di pengaturan.' });
  }
  return next();
}

function getRamMB() {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

async function startWhatsApp() {
  if (isConnecting) return sock;
  isConnecting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const instance = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false
    });

    sock = instance;

    instance.ev.on('creds.update', saveCreds);

    instance.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === 'open') {
        waConnected = true;
        const rawId = instance.user?.id || '';
        const cleanNum = rawId.split(':')[0].split('@')[0];
        waUserPhone = cleanNum;
        waSelfJid = cleanNum ? `${cleanNum}@s.whatsapp.net` : '';
        console.log(`[AXHD] WhatsApp tersambung: ${waUserPhone} | RAM: ${getRamMB()} MB`);
      }

      if (connection === 'close') {
        waConnected = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.log(`[AXHD] Koneksi terputus (code: ${statusCode || 'unknown'}).`);

        if (!loggedOut) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            startWhatsApp().catch((err) => console.error('[AXHD] Reconnect error:', err.message));
          }, 3500);
        } else {
          waUserPhone = '';
          waSelfJid = '';
        }
      }
    });

    return instance;
  } finally {
    isConnecting = false;
  }
}

// Health check
app.get('/', (_req, res) => {
  res.json({
    app: 'AXHD STATUS Backend',
    status: 'online',
    connected: waConnected,
    ramMB: getRamMB()
  });
});

// Status endpoint
app.get('/api/status', requirePin, (_req, res) => {
  res.json({
    connected: waConnected,
    phone: waUserPhone,
    jid: waSelfJid,
    ramMB: getRamMB()
  });
});

// Request 8-digit Pairing Code
app.post('/api/pair', requirePin, async (req, res) => {
  try {
    if (waConnected) {
      return res.json({
        connected: true,
        phone: waUserPhone,
        message: 'WhatsApp sudah tersambung.'
      });
    }

    const cleanPhone = String(req.body?.phone || '').replace(/\D/g, '');
    if (cleanPhone.length < 10) {
      return res.status(400).json({ error: 'Nomor WA tidak valid. Gunakan format 628xxx.' });
    }

    // Fresh socket if needed
    if (!sock) {
      await startWhatsApp();
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (sock.authState?.creds?.registered) {
      return res.status(409).json({ error: 'Sesi lama masih ada. Klik Reset Sesi WA dulu lalu coba lagi.' });
    }

    const rawCode = await sock.requestPairingCode(cleanPhone);
    const formatted = rawCode.match(/.{1,4}/g)?.join('-') || rawCode;

    return res.json({
      ok: true,
      code: formatted
    });
  } catch (err) {
    console.error('[AXHD] Pairing error:', err.message);
    return res.status(500).json({
      error: 'Gagal meminta kode pairing. Coba klik Reset Sesi WA lalu ulangi.'
    });
  }
});

// Receive optimized clip and forward to Chat Diri Sendiri
app.post('/api/send', requirePin, upload.single('file'), async (req, res) => {
  const filePath = req.file?.path;

  try {
    if (!waConnected || !sock || !waSelfJid) {
      return res.status(503).json({ error: 'WhatsApp belum tersambung. Lakukan pairing dulu di tab Konek WA.' });
    }

    if (!filePath) {
      return res.status(400).json({ error: 'File media tidak ditemukan.' });
    }

    const mime = req.file.mimetype || '';
    const isImage = mime.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/i.test(req.file.originalname || '');
    const baseCaption = String(req.body?.caption || '').trim();
    const partIndex = Number(req.body?.partIndex || 1);
    const totalParts = Number(req.body?.totalParts || 1);
    const partTag = totalParts > 1 ? `[Part ${partIndex}/${totalParts}]` : '';
    const finalCaption = [partTag, baseCaption].filter(Boolean).join(' ');

    if (isImage) {
      await sock.sendMessage(waSelfJid, {
        image: { url: filePath },
        caption: finalCaption || undefined
      });
    } else {
      await sock.sendMessage(waSelfJid, {
        video: { url: filePath },
        mimetype: 'video/mp4',
        caption: finalCaption || undefined
      });
    }

    return res.json({
      ok: true,
      to: waSelfJid,
      partIndex,
      totalParts,
      ramMB: getRamMB()
    });
  } catch (err) {
    console.error('[AXHD] Send error:', err.message);
    return res.status(500).json({ error: 'Gagal mengirim media ke WhatsApp: ' + err.message });
  } finally {
    if (filePath) {
      fs.unlink(filePath, () => {});
    }
  }
});

// Logout and wipe auth session
app.post('/api/logout', requirePin, async (_req, res) => {
  try {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (sock) {
      try {
        await sock.logout();
      } catch {
        // Ignore if already closed
      }
      try {
        sock.end();
      } catch {
        // Ignore
      }
      sock = null;
    }

    waConnected = false;
    waUserPhone = '';
    waSelfJid = '';

    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    fs.mkdirSync(AUTH_DIR, { recursive: true });

    await startWhatsApp();
    return res.json({ ok: true, message: 'Sesi berhasil direset.' });
  } catch (err) {
    return res.status(500).json({ error: 'Gagal mereset sesi: ' + err.message });
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Ukuran klip melebihi batas 22 MB.' });
  }
  return res.status(500).json({ error: err.message || 'Server error.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[AXHD STATUS] Backend aktif di port ${PORT} | RAM awal: ${getRamMB()} MB`);
  startWhatsApp().catch((err) => console.error('[AXHD] Init WA error:', err.message));
});