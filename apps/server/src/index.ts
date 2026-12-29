import { execFile, spawn } from 'node:child_process';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseFrontIndexFromBytes, validateZipPath } from '@splatstage/core';

const execFileAsync = promisify(execFile);

const __dirname = resolve(fileURLToPath(import.meta.url), '..');
const MONOREPO_ROOT = resolve(__dirname, '../../..');
const EXPORTS_DIR = process.env.SPLATSTAGE_EXPORTS_DIR
  ? resolve(process.env.SPLATSTAGE_EXPORTS_DIR)
  : resolve(MONOREPO_ROOT, 'exports');
const PROJECTS_DIR = process.env.SPLATSTAGE_PROJECTS_DIR
  ? resolve(process.env.SPLATSTAGE_PROJECTS_DIR)
  : resolve(MONOREPO_ROOT, 'projects');
const MEDIA_DIR = resolve(PROJECTS_DIR, '_media');
const SAMPLE_SPLAT_PATH = process.env.SPLATSTAGE_SAMPLE_SPLAT
  ? resolve(process.env.SPLATSTAGE_SAMPLE_SPLAT)
  : resolve(MONOREPO_ROOT, 'samples/demo/scene.spz');

mkdirSync(EXPORTS_DIR, { recursive: true });
mkdirSync(PROJECTS_DIR, { recursive: true });
mkdirSync(MEDIA_DIR, { recursive: true });

const PORT = Number(process.env.SPLATSTAGE_SERVER_PORT ?? 4179);
const PUBLIC_ORIGIN = (process.env.SPLATSTAGE_PUBLIC_ORIGIN ?? `http://localhost:${PORT}`).replace(/\/+$/, '');
const PLAYER_DEMO_URL = (process.env.SPLATSTAGE_PLAYER_URL ?? 'http://localhost:5174').replace(/\/+$/, '');

async function detectFfmpeg(): Promise<{ available: boolean; version: string | null }> {
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-version']);
    const firstLine = stdout.split(/\r?\n/)[0] ?? 'ffmpeg';
    return { available: true, version: firstLine.trim() };
  } catch {
    return { available: false, version: null };
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,POST,PUT,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Range,X-Filename,X-K1,X-Scale,X-Package-Name',
    'Access-Control-Expose-Headers': 'Content-Range,Accept-Ranges,Content-Length',
  });
  res.end(json);
}

function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.vtt':
      return 'text/vtt; charset=utf-8';
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.m4a':
      return 'audio/mp4';
    case '.wav':
      return 'audio/wav';
    case '.mp3':
      return 'audio/mpeg';
    case '.webp':
      return 'image/webp';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    default:
      return 'application/octet-stream';
  }
}

function serveFileWithRanges(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  mime: string,
): void {
  if (!existsSync(filePath)) {
    sendJson(res, 404, { error: 'Datei nicht gefunden' });
    return;
  }

  const stat = statSync(filePath);
  const total = stat.size;
  const rangeHeader = req.headers.range;

  const commonHeaders: Record<string, string | number> = {
    'Accept-Ranges': 'bytes',
    'Content-Type': mime,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
    'Access-Control-Allow-Headers': 'Range,Content-Type',
    'Access-Control-Expose-Headers': 'Content-Range,Accept-Ranges,Content-Length',
  };

  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
    const start = Number(startStr);
    const end = endStr ? Math.min(total - 1, Number(endStr)) : total - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= total) {
      res.writeHead(416, { ...commonHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const chunkLen = end - start + 1;
    res.writeHead(206, {
      ...commonHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': chunkLen,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    ...commonHeaders,
    'Content-Length': total,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(filePath).pipe(res);
}

async function readBodyBuffer(req: http.IncomingMessage, maxBytes = 512 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request payload too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', (err) => rejectPromise(err));
    proc.on('exit', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`FFmpeg beendet mit Code ${code}: ${stderr.slice(-500)}`));
    });
  });
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // Ignore cleanup error
  }
}

function sanitizeFilename(raw: string): string {
  const base = basename(raw).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!base || base === '.' || base === '..') {
    throw new Error('Ungültiger Dateiname');
  }
  return base;
}

function encodeMediaUrl(relPath: string): string {
  return `/api/media/${relPath.split('/').map(encodeURIComponent).join('/')}`;
}

function resolveSafeMediaPath(rawEncodedRel: string): { relPath: string; fullPath: string } {
  const rawSegments = rawEncodedRel.split('/').filter(Boolean);
  if (rawSegments.length === 0) {
    throw new Error('Ungültiger Medien-Pfad');
  }
  const decodedSegments = rawSegments.map((seg) => decodeURIComponent(seg));
  const cleanRel = validateZipPath(decodedSegments.join('/'));
  const fullPath = resolve(MEDIA_DIR, cleanRel);
  if (!fullPath.startsWith(MEDIA_DIR + sep)) {
    throw new Error('Zugriff verweigert');
  }
  return { relPath: cleanRel, fullPath };
}

function collectMediaFiles(
  dir: string,
  prefix = '',
): Array<{ logicalPath: string; url: string; bytes: number }> {
  if (!existsSync(dir)) return [];
  const results: Array<{ logicalPath: string; url: string; bytes: number }> = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || name.endsWith('.tmp')) continue;
    const full = join(dir, name);
    const st = statSync(full);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (st.isDirectory()) {
      results.push(...collectMediaFiles(full, rel));
    } else if (st.isFile()) {
      results.push({ logicalPath: rel, url: encodeMediaUrl(rel), bytes: st.size });
    }
  }
  return results;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,HEAD,POST,PUT,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Range,X-Filename,X-K1,X-Scale,X-Package-Name',
      'Access-Control-Expose-Headers': 'Content-Range,Accept-Ranges,Content-Length',
    });
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const pathname = url.pathname;

  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      const ffmpeg = await detectFfmpeg();
      sendJson(res, 200, {
        ok: true,
        ffmpeg,
        sampleSplatAvailable: existsSync(SAMPLE_SPLAT_PATH),
        exportsDir: './exports',
      });
      return;
    }

    if (pathname === '/sample-assets/demo/scene.spz' && (req.method === 'GET' || req.method === 'HEAD')) {
      serveFileWithRanges(req, res, SAMPLE_SPLAT_PATH, 'application/octet-stream');
      return;
    }

    if (pathname === '/api/exports' && req.method === 'GET') {
      const items = readdirSync(EXPORTS_DIR)
        .filter((f) => !f.startsWith('.'))
        .map((name) => {
          const full = join(EXPORTS_DIR, name);
          const st = statSync(full);
          return {
            name,
            isDir: st.isDirectory(),
            bytes: st.size,
            updatedAt: st.mtime.toISOString(),
            url: `${PUBLIC_ORIGIN}/exports/${encodeURIComponent(name)}${st.isDirectory() ? '/manifest.json' : ''}`,
          };
        });
      sendJson(res, 200, { ok: true, items });
      return;
    }

    if (pathname.startsWith('/exports/') && (req.method === 'GET' || req.method === 'HEAD')) {
      let rel = decodeURIComponent(pathname.slice('/exports/'.length));
      if (rel.endsWith('/')) rel += 'index.html';
      const segments = rel.split('/').filter(Boolean);
      if (segments.length === 0 || segments.some((s) => s === '.' || s === '..' || s.includes('\\'))) {
        sendJson(res, 403, { error: 'Ungültiger Export-Pfad' });
        return;
      }
      const target = resolve(EXPORTS_DIR, ...segments);
      if (!target.startsWith(EXPORTS_DIR)) {
        sendJson(res, 403, { error: 'Zugriff verweigert' });
        return;
      }
      const resolvedTarget = existsSync(target) && statSync(target).isDirectory()
        ? join(target, 'index.html')
        : target;
      serveFileWithRanges(req, res, resolvedTarget, mimeForExt(extname(resolvedTarget)));
      return;
    }

    if (pathname === '/api/export/spv' && req.method === 'POST') {
      const name = sanitizeFilename(String(req.headers['x-filename'] ?? `tour_${Date.now()}.spv`));
      const body = await readBodyBuffer(req);
      const outPath = join(EXPORTS_DIR, name);
      writeFileSync(outPath, body);
      sendJson(res, 200, {
        ok: true,
        filename: name,
        bytes: body.length,
        streamUrl: `${PUBLIC_ORIGIN}/exports/${encodeURIComponent(name)}`,
      });
      return;
    }

    // Unpacks a Store-ZIP .spv payload into a 1:1 Web-Paket directory (no HTTP Range needed)
    if (pathname === '/api/export/web-package' && req.method === 'POST') {
      const pkgName = sanitizeFilename(String(req.headers['x-package-name'] ?? `web_pkg_${Date.now()}`));
      const body = await readBodyBuffer(req);
      const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
      const index = parseFrontIndexFromBytes(bytes);

      const pkgDir = resolve(EXPORTS_DIR, pkgName);
      if (!pkgDir.startsWith(EXPORTS_DIR)) {
        sendJson(res, 403, { error: 'Ungültiger Paketname' });
        return;
      }
      mkdirSync(pkgDir, { recursive: true });

      let fileCount = 0;
      for (const [entryPath, meta] of Object.entries(index.entries)) {
        const clean = validateZipPath(entryPath);
        const dest = resolve(pkgDir, clean);
        if (!dest.startsWith(pkgDir)) throw new Error(`Traversal abgewiesen: ${clean}`);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, bytes.subarray(meta.offset, meta.offset + meta.length));
        fileCount++;
      }

      const manifestUrl = `${PUBLIC_ORIGIN}/exports/${encodeURIComponent(pkgName)}/manifest.json`;
      const html = `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>SplatStage Web-Paket – ${pkgName}</title>
  <style>body{margin:0;height:100vh;background:#070a10;color:#f8fafc;font-family:sans-serif;display:flex;flex-direction:column}</style>
</head>
<body>
  <splat-stage src="./manifest.json" quality="auto"></splat-stage>
  <p style="padding:12px;font-size:12px;color:#94a3b8;text-align:center">
    Entpacktes 1:1 Web-Paket · Manifest: <a href="./manifest.json" style="color:#ff6b00">manifest.json</a> ·
    Direkt im Player testen: <a href="${PLAYER_DEMO_URL}/?spv=${encodeURIComponent(manifestUrl)}" style="color:#ff6b00">Player öffnen</a>
  </p>
</body>
</html>`;
      writeFileSync(join(pkgDir, 'index.html'), html, 'utf-8');

      sendJson(res, 200, {
        ok: true,
        packageName: pkgName,
        fileCount,
        manifestUrl,
        indexUrl: `${PUBLIC_ORIGIN}/exports/${encodeURIComponent(pkgName)}/index.html`,
      });
      return;
    }

    if (pathname === '/api/transcode/video' && req.method === 'POST') {
      const k1 = Number(req.headers['x-k1'] ?? 0);
      const scaleMode = String(req.headers['x-scale'] ?? '');
      const inputBuf = await readBodyBuffer(req);
      const stamp = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
      const inFile = join(tmpdir(), `splatstage_in_${stamp}.bin`);
      const outFile = join(tmpdir(), `splatstage_out_${stamp}.mp4`);

      try {
        writeFileSync(inFile, inputBuf);
        const vfFilters: string[] = [];
        if (Number.isFinite(k1) && Math.abs(k1) > 0.0001) {
          vfFilters.push(`lenscorrection=k1=${k1.toFixed(5)}:k2=0`);
        }
        if (scaleMode === '720p') {
          vfFilters.push('scale=-2:720');
        } else {
          // Ensure even dimensions for yuv420p H.264
          vfFilters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
        }

        const args = [
          '-y',
          '-i', inFile,
          '-vf', vfFilters.join(','),
          '-c:v', 'libx264',
          '-profile:v', 'high',
          '-pix_fmt', 'yuv420p',
          ...(scaleMode === '720p' ? ['-b:v', '2M', '-an'] : ['-crf', '20', '-c:a', 'aac', '-b:a', '160k']),
          '-g', '30',
          '-keyint_min', '30',
          '-movflags', '+faststart',
          outFile,
        ];
        await runFfmpeg(args);
        const outBytes = readFileSync(outFile);
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': outBytes.length,
          'Access-Control-Allow-Origin': '*',
        });
        res.end(outBytes);
      } finally {
        safeUnlink(inFile);
        safeUnlink(outFile);
      }
      return;
    }

    if (pathname === '/api/transcode/audio' && req.method === 'POST') {
      const inputBuf = await readBodyBuffer(req);
      const stamp = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
      const inFile = join(tmpdir(), `splatstage_aud_in_${stamp}.bin`);
      const outFile = join(tmpdir(), `splatstage_aud_out_${stamp}.m4a`);

      try {
        writeFileSync(inFile, inputBuf);
        try {
          await runFfmpeg([
            '-y',
            '-i', inFile,
            '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
            '-c:a', 'aac',
            '-b:a', '160k',
            '-movflags', '+faststart',
            outFile,
          ]);
        } catch {
          // Fallback if input is silent/too short for loudnorm analysis
          await runFfmpeg([
            '-y',
            '-i', inFile,
            '-c:a', 'aac',
            '-b:a', '160k',
            '-movflags', '+faststart',
            outFile,
          ]);
        }
        const outBytes = readFileSync(outFile);
        res.writeHead(200, {
          'Content-Type': 'audio/mp4',
          'Content-Length': outBytes.length,
          'Access-Control-Allow-Origin': '*',
        });
        res.end(outBytes);
      } finally {
        safeUnlink(inFile);
        safeUnlink(outFile);
      }
      return;
    }

    if (pathname === '/api/projects' && req.method === 'GET') {
      const projects = readdirSync(PROJECTS_DIR)
        .filter((f) => f.endsWith('.sproj.json'))
        .map((file) => {
          const full = join(PROJECTS_DIR, file);
          const st = statSync(full);
          return {
            id: file.replace(/\.sproj\.json$/, ''),
            filename: file,
            updatedAt: st.mtime.toISOString(),
          };
        });
      sendJson(res, 200, { ok: true, projects });
      return;
    }

    if (pathname.startsWith('/api/projects/') && req.method === 'POST') {
      const id = sanitizeFilename(pathname.slice('/api/projects/'.length));
      const body = await readBodyBuffer(req, 32 * 1024 * 1024);
      writeFileSync(join(PROJECTS_DIR, `${id}.sproj.json`), body);
      sendJson(res, 200, { ok: true, id });
      return;
    }

    if (pathname.startsWith('/api/projects/') && req.method === 'GET') {
      const id = sanitizeFilename(pathname.slice('/api/projects/'.length));
      const target = join(PROJECTS_DIR, `${id}.sproj.json`);
      if (!existsSync(target)) {
        sendJson(res, 404, { error: 'Projekt nicht gefunden' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(readFileSync(target));
      return;
    }

    if (pathname === '/api/media-index' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, items: collectMediaFiles(MEDIA_DIR) });
      return;
    }

    if (pathname.startsWith('/api/media/') && req.method === 'PUT') {
      const { relPath, fullPath } = resolveSafeMediaPath(pathname.slice('/api/media/'.length));
      mkdirSync(dirname(fullPath), { recursive: true });
      const tmpPath = `${fullPath}.${Date.now()}.tmp`;
      try {
        await pipeline(req, createWriteStream(tmpPath));
        renameSync(tmpPath, fullPath);
      } catch (err) {
        safeUnlink(tmpPath);
        throw err;
      }
      const st = statSync(fullPath);
      sendJson(res, 200, {
        ok: true,
        logicalPath: relPath,
        url: encodeMediaUrl(relPath),
        bytes: st.size,
      });
      return;
    }

    if (pathname.startsWith('/api/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const { fullPath } = resolveSafeMediaPath(pathname.slice('/api/media/'.length));
      serveFileWithRanges(req, res, fullPath, mimeForExt(extname(fullPath)));
      return;
    }

    sendJson(res, 404, { error: `Unbekannter Endpunkt: ${pathname}` });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, () => {
  console.log(`[splatstage-server] HTTP Range & FFmpeg Companion läuft auf ${PUBLIC_ORIGIN}`);
});
