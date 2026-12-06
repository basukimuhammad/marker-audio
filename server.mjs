import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8787;
const TIMING_PATH = path.join(__dirname, 'timing.json');
const DEFAULT_AUDIO_PATH = path.join(__dirname, 'public', 'song.mp3');
const UPLOADED_AUDIO_PATH = path.join(__dirname, 'public', 'active-audio.bin');
const AUDIO_META_PATH = path.join(__dirname, 'public', 'audio-meta.json');
const INDEX_PATH = path.join(__dirname, 'index.html');
const MAX_TIMING_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_BYTES = 60 * 1024 * 1024;

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

function sendJson(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    ...NO_CACHE_HEADERS,
  });
  res.end(JSON.stringify(data));
}

function pipeFileStream(res, filePath, options = {}) {
  const stream = fs.createReadStream(filePath, options);
  stream.on('error', (err) => {
    console.error('Stream error:', err);
    if (!res.headersSent) {
      res.writeHead(500, NO_CACHE_HEADERS);
      res.end('Internal Server Error');
    } else {
      res.end();
    }
  });
  stream.pipe(res);
}

function getActiveAudioInfo() {
  if (fs.existsSync(UPLOADED_AUDIO_PATH) && fs.existsSync(AUDIO_META_PATH)) {
    try {
      const meta = JSON.parse(fs.readFileSync(AUDIO_META_PATH, 'utf8'));
      return { path: UPLOADED_AUDIO_PATH, name: meta.name || 'audio', mime: meta.mime || 'audio/mpeg' };
    } catch {}
  }
  if (fs.existsSync(DEFAULT_AUDIO_PATH)) {
    return { path: DEFAULT_AUDIO_PATH, name: 'song.mp3', mime: 'audio/mpeg' };
  }
  return null;
}

function serveAudio(req, res) {
  const info = getActiveAudioInfo();
  if (!info || !fs.existsSync(info.path)) {
    res.writeHead(404, NO_CACHE_HEADERS);
    return res.end('Audio tidak ditemukan');
  }
  let stat;
  try { stat = fs.statSync(info.path); } catch (e) {
    res.writeHead(500, NO_CACHE_HEADERS);
    return res.end('Gagal membaca file audio');
  }
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? Math.min(total - 1, parseInt(parts[1], 10)) : total - 1;
    const safeStart = Number.isFinite(start) && start >= 0 ? start : 0;
    const safeEnd = Number.isFinite(end) && end >= safeStart ? end : total - 1;
    const chunkSize = safeEnd - safeStart + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${safeStart}-${safeEnd}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': info.mime,
      ...NO_CACHE_HEADERS,
    });
    pipeFileStream(res, info.path, { start: safeStart, end: safeEnd });
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Content-Type': info.mime,
      'Accept-Ranges': 'bytes',
      ...NO_CACHE_HEADERS,
    });
    pipeFileStream(res, info.path);
  }
}

const server = http.createServer((req, res) => {
  const url = req.url?.split('?')[0] || '/';

  if (url === '/favicon.ico') {
    res.writeHead(204, NO_CACHE_HEADERS);
    return res.end();
  }

  if (url.startsWith('/fonts/') && req.method === 'GET') {
    const safeFile = path.basename(url);
    const fontPath = path.join(__dirname, 'public', 'fonts', safeFile);
    if (!fs.existsSync(fontPath)) {
      res.writeHead(404, NO_CACHE_HEADERS);
      return res.end('Font not found');
    }
    const ext = path.extname(fontPath).toLowerCase();
    const mime = ext === '.css' ? 'text/css; charset=utf-8' : 'font/woff2';
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.css' ? 'no-cache' : 'public, max-age=31536000, immutable',
    });
    return pipeFileStream(res, fontPath);
  }

  if (url === '/' || url === '/index.html') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      ...NO_CACHE_HEADERS,
    });
    return pipeFileStream(res, INDEX_PATH);
  }

  if (url === '/audio' && req.method === 'GET') {
    return serveAudio(req, res);
  }

  if (url === '/api/audio-info' && req.method === 'GET') {
    const info = getActiveAudioInfo();
    if (!info) return sendJson(res, 200, { exists: false, name: null });
    try {
      const stat = fs.statSync(info.path);
      return sendJson(res, 200, { exists: true, name: info.name, mime: info.mime, size: stat.size });
    } catch (e) {
      return sendJson(res, 200, { exists: false, name: null });
    }
  }

  if (url === '/api/audio' && req.method === 'POST') {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_AUDIO_BYTES) {
        aborted = true;
        sendJson(res, 413, { ok: false, error: 'Ukuran berkas audio melebihi batas 60 MB' });
        req.pause();
        res.on('finish', () => req.destroy());
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        const buf = Buffer.concat(chunks);
        if (!buf.length) return sendJson(res, 400, { ok: false, error: 'Berkas audio kosong' });
        const rawName = String(req.headers['x-file-name'] || 'audio.mp3');
        const safeName = path.basename(decodeURIComponent(rawName)).slice(0, 120) || 'audio.mp3';
        const mime = String(req.headers['content-type'] || 'audio/mpeg').split(';')[0].trim();

        fs.mkdirSync(path.dirname(UPLOADED_AUDIO_PATH), { recursive: true });
        fs.writeFileSync(UPLOADED_AUDIO_PATH, buf);
        fs.writeFileSync(AUDIO_META_PATH, JSON.stringify({ name: safeName, mime, updatedAt: new Date().toISOString() }, null, 2) + '\n');
        sendJson(res, 200, { ok: true, name: safeName, size: buf.length });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
    });
    return;
  }

  // =========================================================
  // ENDPOINT SINKRONISASI AI (WHISPER GROQ) - SMART DURATION
  // =========================================================
  if (url === '/api/auto-sync' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const lines = parsed.lines || [];
        if (!lines.length) return sendJson(res, 400, { ok: false, error: 'Naskah kosong' });

        const info = getActiveAudioInfo();
        if (!info || !fs.existsSync(info.path)) return sendJson(res, 400, { ok: false, error: 'Audio belum di-upload' });

        const apiKey = process.env.GROQ_API_KEY;
        if (!apiKey) return sendJson(res, 500, { ok: false, error: 'API Key Groq belum dipasang di Environment Render' });

        const audioBuffer = fs.readFileSync(info.path);
        const formData = new FormData();
        formData.append('file', new Blob([audioBuffer], { type: info.mime }), info.name);
        formData.append('model', 'whisper-large-v3');
        formData.append('response_format', 'verbose_json');
        formData.append('timestamp_granularities[]', 'word');
        formData.append('prompt', lines.map(l => l.text).join(' '));

        const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${apiKey}` },
          body: formData
        });

        if (!groqRes.ok) {
          const errText = await groqRes.text();
          throw new Error(`Groq API Error: ${errText}`);
        }

        const groqData = await groqRes.json();
        const words = groqData.words || []; 
        
        if (!words.length) {
            return sendJson(res, 400, { ok: false, error: 'AI tidak mendeteksi suara vokal dalam audio ini.' });
        }

        let newLines = lines.map(l => ({ ...l }));
        let wordIndex = 0;

        const cleanTxt = (txt) => txt.toLowerCase().replace(/[^a-z0-9]/g, '');
        
        // Fuzzy match yang lebih pintar
        const fuzzyMatch = (aiWord, targetWord) => {
          if (!aiWord || !targetWord) return false;
          if (aiWord === targetWord) return true;
          // Cocokkan jika 3 huruf pertama sama (misal "mendampingi" & "mendengar" -> "men")
          if (aiWord.length > 3 && targetWord.length > 3 && aiWord.substring(0, 3) === targetWord.substring(0, 3)) return true;
          return false;
        };

        for (let i = 0; i < newLines.length; i++) {
          const line = newLines[i];
          const lineWords = line.text.split(/\s+/).filter(Boolean).map(cleanTxt).filter(Boolean);
          if (!lineWords.length) continue;

          const firstTarget = lineWords[0];
          const lastTarget = lineWords[lineWords.length - 1];

          let foundStart = null;
          let foundEnd = null;

          // 1. Cari kata pertama
          for (let j = wordIndex; j < words.length; j++) {
            if (fuzzyMatch(cleanTxt(words[j].word), firstTarget)) {
              foundStart = words[j].start;
              wordIndex = j; 
              break;
            }
          }

          // 2. Cari kata terakhir
          if (foundStart !== null) {
            for (let j = wordIndex; j < words.length; j++) {
              if (fuzzyMatch(cleanTxt(words[j].word), lastTarget)) {
                foundEnd = words[j].end;
                wordIndex = j + 1;
                break;
              }
            }
          }

          // 3. Terapkan Waktu & Smart Duration
          if (foundStart !== null) {
            line.startSec = +foundStart.toFixed(2);
            
            // Jika kata terakhir tidak ketemu, ATAU durasinya kependekan (misal cuma 1 detik)
            if (foundEnd === null || (foundEnd - foundStart) < 1.0) {
                // Estimasi: 1 kata = 0.45 detik. Minimal 2 detik.
                const estDur = Math.max(2.0, lineWords.length * 0.45);
                line.endSec = +(line.startSec + estDur).toFixed(2);
            } else {
                line.endSec = +foundEnd.toFixed(2);
            }
          } else {
            // Jika AI tidak mendeteksi awal lirik ini sama sekali
            if (i > 0) {
                line.startSec = newLines[i - 1].endSec;
                const estDur = Math.max(2.0, lineWords.length * 0.45);
                line.endSec = +(line.startSec + estDur).toFixed(2);
            } else {
                line.startSec = 0;
                line.endSec = 2;
            }
          }
        }

        // 4. POST-PROCESSING: Rapikan jika ada waktu yang tabrakan
        for (let i = 0; i < newLines.length - 1; i++) {
          // Jika garis waktu baris ini menabrak garis waktu baris berikutnya
          if (newLines[i].endSec > newLines[i + 1].startSec) {
            
            // Berapa lama durasi baris ini saat ini?
            const currentDur = newLines[i].endSec - newLines[i].startSec;
            
            // Jika durasinya masih wajar (lebih dari 1.5 detik), potong pas di batas baris berikutnya
            if (currentDur > 1.5) {
                newLines[i].endSec = +(newLines[i + 1].startSec - 0.05).toFixed(2);
            } else {
                // Jika durasinya sudah kependekan, JANGAN potong. 
                // Malah dorong baris berikutnya agar mulai setelah baris ini selesai.
                const estDur = Math.max(2.0, newLines[i].text.split(/\s+/).length * 0.45);
                newLines[i].endSec = +(newLines[i].startSec + estDur).toFixed(2);
                newLines[i + 1].startSec = +(newLines[i].endSec + 0.1).toFixed(2);
            }
          }
        }

        sendJson(res, 200, { ok: true, lines: newLines });
      } catch (err) {
        console.error(err);
        sendJson(res, 500, { ok: false, error: err.message });
      }
    });
    return;
  }

  if (url === '/api/timing' && req.method === 'GET') {
    if (!fs.existsSync(TIMING_PATH)) return sendJson(res, 200, { project: 'naskah-audio', durationSec: 0, lines: [] });
    try {
      const raw = fs.readFileSync(TIMING_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_CACHE_HEADERS });
      return res.end(raw);
    } catch (err) { return sendJson(res, 500, { ok: false, error: 'Gagal membaca timing.json' }); }
  }

  if (url === '/api/timing' && req.method === 'POST') {
    let body = '';
    let aborted = false;
    req.on('data', chunk => {
      body += chunk;
      if (body.length > MAX_TIMING_BYTES) {
        aborted = true;
        sendJson(res, 413, { ok: false, error: 'Ukuran JSON melebihi batas 2 MB' });
        req.pause();
        res.on('finish', () => req.destroy());
      }
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const parsed = JSON.parse(body);
        const clean = {
          project: String(parsed.project || 'naskah-audio'),
          audioName: parsed.audioName ? String(parsed.audioName) : undefined,
          durationSec: Number(parsed.durationSec) || 0,
          lines: Array.isArray(parsed.lines) ? parsed.lines.map((ln, idx) => ({
            id: Number(ln.id) || idx + 1, text: String(ln.text ?? ''), startSec: Number(ln.startSec) || 0, endSec: Number(ln.endSec) || 0,
          })) : [],
        };
        fs.writeFileSync(TIMING_PATH, JSON.stringify(clean, null, 2) + '\n');
        sendJson(res, 200, { ok: true });
      } catch (err) { sendJson(res, 400, { ok: false, error: err.message }); }
    });
    return;
  }

  res.writeHead(404, NO_CACHE_HEADERS);
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => console.log(`Server on port ${PORT}`));
