import express from 'express';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { Readable } from 'stream';
import { supabase } from './db.js';

// Guard against headless container environments (Hostinger/Docker) where stdin throws EEXIST
try {
  const dummyStdin = new Readable({ read() {} });
  Object.defineProperty(process, 'stdin', {
    value: dummyStdin,
    configurable: true,
    writable: true,
  });
} catch (_) {}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isDevMode = process.argv.includes('--dev') || process.env.NODE_ENV === 'development';

const app = express();
const PORT = Number(process.env.PORT) || 3000;

const distPath = path.join(__dirname, 'dist');
const indexPath = path.join(distPath, 'index.html');

// Shared durable storage inside strictly confined .data directory
const DATA_DIR = path.resolve(__dirname, '.data');
const SCORES_FILE = path.resolve(DATA_DIR, 'scores.json');

if (!SCORES_FILE.startsWith(DATA_DIR + path.sep)) {
  throw new Error('Invalid scores storage path configuration');
}

const READ_ONLY_EXAM_IDS = new Set([
  'nts-wapda-ae-2026',
  'fpsc-inspector-customs-2026',
  'ppsc-lecturer-cs-2026',
]);

const KNOWN_EXAM_TOTAL_MARKS = {
  'sts-sukkur-iba-sthp-2027': 100,
  'nts-ismo-engineer-ee-2026': 100,
  'nts-ismo-senior-engineer-2026': 100,
  'nts-ismo-it-cadre-2026': 100,
  'nts-ismo-finance-tariff-2026': 100,
  'nts-ismo-corporate-admin-2026': 100,
  'spsc-ad-anticorruption-2026': 100,
  'sts-iba-jest-2026': 100,
  'fpsc-css-mpt-2026': 200,
  'kppsc-asi-police-2026': 100,
  'hec-hat-scholarship-2026': 100,
};

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readStoredScores() {
  try {
    ensureDataDir();
    if (!existsSync(SCORES_FILE)) {
      return [];
    }
    const raw = readFileSync(SCORES_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('Failed to read scores store:', err?.message || err);
    return [];
  }
}

let writeQueue = Promise.resolve();

function persistStoredScores(records) {
  writeQueue = writeQueue.then(() => {
    ensureDataDir();
    const tmpFile = path.resolve(DATA_DIR, `scores.${process.pid}.${Date.now()}.tmp`);
    if (!tmpFile.startsWith(DATA_DIR + path.sep)) {
      throw new Error('Unsafe temp path');
    }
    writeFileSync(tmpFile, JSON.stringify(records, null, 2), 'utf8');
    renameSync(tmpFile, SCORES_FILE);
  });
  return writeQueue;
}

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function sanitizeText(value, maxLen = 80) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, maxLen);
}

function maskRollNumber(roll) {
  const clean = sanitizeText(roll, 32);
  if (!clean) return undefined;
  if (clean.length <= 4) return `${clean[0]}***`;
  return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
}

async function verifySupabaseUser(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return { user: null, error: 'Missing Authorization Bearer token' };
  }
  const token = authHeader.slice(7).trim();
  if (!token || token.length > 4096) {
    return { user: null, error: 'Invalid Authorization token' };
  }
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
      return { user: null, error: error?.message || 'Invalid or expired session token' };
    }
    return { user: data.user, error: null };
  } catch (err) {
    return { user: null, error: 'Authentication verification failed' };
  }
}

// Simple per-user/IP rate limiter for writes (max 30 submissions per 60s)
const writeRateMap = new Map();
function checkWriteRateLimit(key) {
  const now = Date.now();
  const windowMs = 60_000;
  const maxWrites = 30;
  const entry = writeRateMap.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    writeRateMap.set(key, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= maxWrites) {
    return false;
  }
  entry.count += 1;
  return true;
}

function formatPublicRecord(row, callerId) {
  const isOwn = Boolean(callerId && row.candidateId === callerId);
  const totalMarks = Number(row.totalMarks) || 100;
  const marksObtained = Number(row.obtainedMarks) || 0;
  return {
    id: row.id,
    examId: row.examId,
    userId: isOwn ? callerId : `anon_${shortHash(row.candidateId)}`,
    userName: isOwn ? row.candidateName : 'Verified Candidate',
    marksObtained,
    totalMarks,
    percentage: Number(((marksObtained / totalMarks) * 100).toFixed(1)),
    province: row.province || 'All Pakistan',
    quota: row.quotaCategory || 'Open Merit',
    rollNumberMasked: row.rollNumberMasked || undefined,
    evidenceProvided: Boolean(row.evidenceProvided),
    evidenceStatus: row.evidenceStatus || 'Reported',
    submittedAt: row.submittedAt || new Date().toISOString().replace('T', ' ').slice(0, 16),
    isFlagged: false,
    isOwn,
    syncedToSupabase: Boolean(row.syncedToSupabase),
  };
}

function formatOwnRecord(row) {
  const totalMarks = Number(row.totalMarks) || 100;
  const marksObtained = Number(row.obtainedMarks) || 0;
  return {
    id: row.id,
    examId: row.examId,
    userId: row.candidateId,
    userName: row.candidateName,
    marksObtained,
    totalMarks,
    percentage: Number(((marksObtained / totalMarks) * 100).toFixed(1)),
    province: row.province || 'All Pakistan',
    quota: row.quotaCategory || 'Open Merit',
    rollNumberMasked: row.rollNumberMasked || undefined,
    evidenceProvided: Boolean(row.evidenceProvided),
    evidenceUrl: row.evidenceUrl || undefined,
    evidenceStatus: row.evidenceStatus || 'Reported',
    submittedAt: row.submittedAt || new Date().toISOString().replace('T', ' ').slice(0, 16),
    isFlagged: false,
    isOwn: true,
  };
}

// JSON body parser strictly scoped to API routes
app.use('/api', express.json({ limit: '64kb' }));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, mode: isDevMode ? 'development' : 'production' });
});

// Public shared competition pool (PII-stripped; recognizes caller if Bearer token supplied)
app.get('/api/scores', async (req, res) => {
  try {
    const examIdFilter = typeof req.query.examId === 'string' ? sanitizeText(req.query.examId, 80) : '';
    let callerId = '';
    if (req.headers.authorization) {
      const { user } = await verifySupabaseUser(req);
      callerId = user?.id || '';
    }

    const records = readStoredScores();
    const filtered = examIdFilter
      ? records.filter((r) => r.examId === examIdFilter)
      : records;

    const sorted = [...filtered].sort((a, b) => Number(b.obtainedMarks) - Number(a.obtainedMarks));
    res.json({
      data: sorted.map((row) => formatPublicRecord(row, callerId)),
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load shared scores' });
  }
});

// Authenticated user's own submissions
app.get('/api/scores/mine', async (req, res) => {
  const { user, error } = await verifySupabaseUser(req);
  if (!user) {
    return res.status(401).json({ error: error || 'Authentication required' });
  }

  try {
    const examIdFilter = typeof req.query.examId === 'string' ? sanitizeText(req.query.examId, 80) : '';
    const records = readStoredScores().filter((r) => r.candidateId === user.id);
    const filtered = examIdFilter ? records.filter((r) => r.examId === examIdFilter) : records;
    const sorted = [...filtered].sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
    res.json({ data: sorted.map(formatOwnRecord) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load user submissions' });
  }
});

// Submit or update authenticated candidate's score in shared store
app.post('/api/scores', async (req, res) => {
  const { user, error } = await verifySupabaseUser(req);
  if (!user) {
    return res.status(401).json({ error: error || 'Sign in required to submit exam scores.' });
  }

  const rateKey = `${user.id}:${req.ip || 'unknown'}`;
  if (!checkWriteRateLimit(rateKey)) {
    return res.status(429).json({ error: 'Too many score submissions. Please wait a minute and try again.' });
  }

  const body = req.body || {};
  const examId = sanitizeText(body.examId, 80);
  if (!examId || !/^[a-zA-Z0-9_-]{2,80}$/.test(examId)) {
    return res.status(400).json({ error: 'Invalid exam identifier.' });
  }

  if (READ_ONLY_EXAM_IDS.has(examId)) {
    return res.status(403).json({
      error: 'Score submissions are closed for this read-only benchmark showcase test.',
    });
  }

  const knownTotal = KNOWN_EXAM_TOTAL_MARKS[examId];
  const requestedTotal = Number(body.totalMarks);
  const totalMarks = knownTotal || (Number.isFinite(requestedTotal) && requestedTotal > 0 && requestedTotal <= 2000 ? requestedTotal : 100);
  const obtainedMarksRaw = Number(body.obtainedMarks);

  if (!Number.isFinite(obtainedMarksRaw) || obtainedMarksRaw < 0 || obtainedMarksRaw > totalMarks) {
    return res.status(400).json({
      error: `Obtained marks must be between 0 and ${totalMarks}.`,
    });
  }

  const obtainedMarks = Math.round(obtainedMarksRaw * 100) / 100;
  const province = sanitizeText(body.province, 60) || 'All Pakistan';
  const quotaCategory = sanitizeText(body.quotaCategory, 60) || 'Open Merit';
  const metaName = user.user_metadata?.full_name || user.user_metadata?.name || '';
  const candidateName = sanitizeText(metaName || body.candidateName, 80) || 'Candidate';
  const rollNumberMasked = maskRollNumber(body.rollNumber);
  const evidenceUrl = sanitizeText(body.evidenceUrl, 300) || undefined;
  const evidenceProvided = Boolean(evidenceUrl);
  const submittedAt = new Date().toISOString().replace('T', ' ').slice(0, 16);

  try {
    const records = readStoredScores();
    const existingIdx = records.findIndex(
      (r) => r.examId === examId && r.candidateId === user.id
    );

    const record = {
      id: existingIdx >= 0 ? records[existingIdx].id : `srv_${crypto.randomUUID()}`,
      examId,
      candidateId: user.id,
      candidateName,
      obtainedMarks,
      totalMarks,
      province,
      quotaCategory,
      rollNumberMasked,
      evidenceProvided,
      evidenceUrl,
      evidenceStatus: evidenceProvided ? 'Evidence Submitted' : 'Reported',
      submittedAt,
      syncedToSupabase: Boolean(body.syncedToSupabase),
    };

    if (existingIdx >= 0) {
      records[existingIdx] = record;
    } else {
      records.push(record);
    }

    await persistStoredScores(records);
    return res.json({ success: true, score: formatOwnRecord(record) });
  } catch (err) {
    console.error('Failed to persist score:', err?.message || err);
    return res.status(500).json({ error: 'Unable to save score to shared server storage.' });
  }
});

// Unknown /api/* handler returns JSON 404 before SPA fallback
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

let isBuilding = false;
let buildError = null;
let buildComplete = existsSync(indexPath);

async function startBackgroundBuild() {
  if (buildComplete || isBuilding) return;
  isBuilding = true;
  console.log('⚡ [Hostinger] Starting background Vite build...');
  try {
    const { build: viteBuild } = await import('vite');
    await viteBuild();
    buildComplete = true;
    buildError = null;
    console.log('✅ [Hostinger] Vite build completed successfully!');
  } catch (err) {
    buildError = err?.stack || err?.message || String(err);
    console.error('❌ [Hostinger] Vite build failed:', buildError);
  } finally {
    isBuilding = false;
  }
}

let viteServer = null;
const viteReadyPromise = isDevMode
  ? (async () => {
      const { createServer } = await import('vite');
      viteServer = await createServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      return viteServer;
    })()
  : null;

// 1. Immediately start listening so reverse proxy never gets 503
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Muqabla server listening immediately on port ${PORT} (${isDevMode ? 'dev' : 'prod'})`);
  if (!isDevMode && !buildComplete) {
    startBackgroundBuild();
  }
});

if (isDevMode) {
  app.use(async (req, res, next) => {
    try {
      const vite = viteServer || (await viteReadyPromise);
      return vite.middlewares(req, res, next);
    } catch (err) {
      next(err);
    }
  });
} else {
  // Dynamic static handler (once built, serves static files from dist)
  app.use((req, res, next) => {
    if (buildComplete && existsSync(distPath)) {
      return express.static(distPath)(req, res, next);
    }
    next();
  });

  // SPA fallback & status router
  app.get('*', (req, res) => {
    if (buildComplete && existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }

    // Return status 200 with auto-refresh so Hostinger does not treat it as an error
    res.status(200).send(`
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <meta http-equiv="refresh" content="3">
          <title>Muqabla - Launching</title>
          <style>
            body {
              font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
              background-color: #0b101b;
              color: white;
              display: flex;
              align-items: center;
              justify-content: center;
              min-height: 100vh;
              margin: 0;
              padding: 1.5rem;
              box-sizing: border-box;
            }
            .card {
              background: rgba(15, 23, 42, 0.85);
              border: 1px solid rgba(255, 255, 255, 0.12);
              border-radius: 1.25rem;
              padding: 2.25rem;
              max-width: 480px;
              width: 100%;
              text-align: center;
              box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6);
            }
            .spinner {
              width: 44px;
              height: 44px;
              border: 3px solid rgba(16, 185, 129, 0.2);
              border-top-color: #10b981;
              border-radius: 50%;
              animation: spin 1s linear infinite;
              margin: 0 auto 1.25rem;
            }
            @keyframes spin { to { transform: rotate(360deg); } }
            h2 { margin: 0 0 0.5rem; font-size: 1.3rem; font-weight: 700; color: #f8fafc; }
            p { color: #94a3b8; font-size: 0.9rem; margin: 0 0 1rem; line-height: 1.5; }
            .error-box { background: #1e1b2e; border: 1px solid #ef4444; color: #fca5a5; text-align: left; padding: 1rem; border-radius: 0.75rem; font-size: 12px; overflow-x: auto; white-space: pre-wrap; margin-top: 1rem; }
            .btn { background: #10b981; color: #000; border: none; padding: 0.6rem 1.2rem; border-radius: 0.5rem; font-weight: 600; cursor: pointer; margin-top: 1rem; }
          </style>
        </head>
        <body>
          <div class="card">
            <div class="spinner"></div>
            <h2>⚡ Finalizing Muqabla Application...</h2>
            <p>Compiling assets for first-time launch. This page will refresh automatically in 3 seconds.</p>
            ${buildError ? `<div class="error-box"><strong>Build Diagnostic:</strong>\n${buildError}</div><button class="btn" onclick="location.reload()">Retry Now</button>` : ''}
          </div>
        </body>
      </html>
    `);
  });
}
