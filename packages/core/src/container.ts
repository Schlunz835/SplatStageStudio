import { SCHEMA_VERSION, type SpvIndex, type SpvManifest } from './schema.js';

export interface ContainerInputEntry {
  path: string;
  bytes: Uint8Array;
}

export interface ZipSecurityLimits {
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxEntries: number;
}

export const DEFAULT_ZIP_LIMITS: ZipSecurityLimits = {
  maxEntryBytes: 512 * 1024 * 1024, // 512 MB per entry
  maxTotalBytes: 2 * 1024 * 1024 * 1024, // 2 GB total
  maxEntries: 4096,
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function crc32Hex(bytes: Uint8Array): string {
  return crc32(bytes).toString(16).padStart(8, '0');
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WebCrypto subtle.digest ist in dieser Laufzeitumgebung nicht verfügbar.');
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const FORBIDDEN_SCRIPT_EXTENSIONS = [
  '.js', '.mjs', '.cjs', '.html', '.htm', '.svg', '.exe', '.sh', '.bat', '.cmd', '.ps1', '.php', '.wasm',
];

/**
 * Validates archive paths against directory traversal, Windows separators, control characters,
 * and executable/script payloads (declarative media+JSON container security rule).
 */
export function validateZipPath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('Leerer Archivpfad abgewiesen.');
  }
  if (rawPath.includes('\\') || rawPath.includes('\0')) {
    throw new Error(`Ungültiger Archivpfad (Backslash/Nullbyte): ${rawPath}`);
  }
  if (rawPath.startsWith('/')) {
    throw new Error(`Absoluter Archivpfad abgewiesen: ${rawPath}`);
  }
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Directory-Traversal oder ungültiges Pfadsegment abgewiesen: ${rawPath}`);
    }
  }
  const lower = rawPath.toLowerCase();
  for (const ext of FORBIDDEN_SCRIPT_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      throw new Error(`Ausführbare/Skript-Datei im .spv Container abgewiesen (${ext}): ${rawPath}`);
    }
  }
  return rawPath;
}

const PLAYBACK_ORDER_PREFIXES = [
  'posters/',
  'subtitles/',
  'audio/',
  'video/',
  'splats/',
  'overlays/',
];

function playbackPriority(path: string): number {
  if (path === 'index.json') return 0;
  if (path === 'manifest.json') return 1;
  if (path.startsWith('video/fallback/')) return 7;
  if (path.startsWith('integrity/')) return 8;
  for (let i = 0; i < PLAYBACK_ORDER_PREFIXES.length; i++) {
    if (path.startsWith(PLAYBACK_ORDER_PREFIXES[i])) {
      // Within splats, keep lite before high so streaming loads Lite-LOD first
      if (path.startsWith('splats/') && path.includes('high')) return 5.5;
      return 2 + i;
    }
  }
  return 6;
}

function encodeUtf8(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * Packs a manifest and media entries into a standard uncompressed Store-ZIP (.spv)
 * with front-loaded `index.json` + `manifest.json` at byte 0 and physical playback order.
 */
export async function packSpvContainer(
  mediaEntries: ContainerInputEntry[],
  manifest: SpvManifest,
): Promise<{ bytes: Uint8Array; index: SpvIndex; hashes: Record<string, string> }> {
  const seen = new Set<string>();
  const normalizedMedia: ContainerInputEntry[] = [];

  for (const entry of mediaEntries) {
    const clean = validateZipPath(entry.path);
    if (clean === 'index.json' || clean === 'manifest.json' || clean === 'integrity/hashes.json') {
      continue;
    }
    if (seen.has(clean)) {
      throw new Error(`Doppelter Archiv-Eintrag: ${clean}`);
    }
    seen.add(clean);
    normalizedMedia.push({ path: clean, bytes: entry.bytes });
  }

  const manifestBytes = encodeUtf8(JSON.stringify(manifest, null, 2));
  const hashes: Record<string, string> = {};
  hashes['manifest.json'] = await sha256Hex(manifestBytes);

  for (const entry of normalizedMedia) {
    hashes[entry.path] = await sha256Hex(entry.bytes);
  }
  const hashesBytes = encodeUtf8(JSON.stringify({ algorithm: 'sha256', files: hashes }, null, 2));

  const bodyEntries: ContainerInputEntry[] = [
    { path: 'manifest.json', bytes: manifestBytes },
    ...normalizedMedia,
    { path: 'integrity/hashes.json', bytes: hashesBytes },
  ].sort((a, b) => {
    const pa = playbackPriority(a.path);
    const pb = playbackPriority(b.path);
    if (pa !== pb) return pa - pb;
    return a.path.localeCompare(b.path);
  });

  // Two-pass layout stabilization so index.json contains exact payload byte offsets
  let indexLengthEstimate = 0;
  let finalIndex: SpvIndex | null = null;
  let indexBytes: Uint8Array = new Uint8Array(0);

  for (let iter = 0; iter < 6; iter++) {
    const indexHeaderLen = 30 + encodeUtf8('index.json').length;
    let cursor = indexHeaderLen + indexLengthEstimate;
    const entriesMap: SpvIndex['entries'] = {};
    let manifestOffset = 0;
    let manifestLength = 0;

    for (const item of bodyEntries) {
      const nameLen = encodeUtf8(item.path).length;
      const payloadOffset = cursor + 30 + nameLen;
      if (item.path === 'manifest.json') {
        manifestOffset = payloadOffset;
        manifestLength = item.bytes.length;
      }
      entriesMap[item.path] = {
        offset: payloadOffset,
        length: item.bytes.length,
        crc32: crc32Hex(item.bytes),
        sha256: hashes[item.path],
      };
      cursor = payloadOffset + item.bytes.length;
    }

    const candidateIndex: SpvIndex = {
      magic: 'SPV1',
      schemaVersion: manifest.schemaVersion || SCHEMA_VERSION,
      manifestOffset,
      manifestLength,
      entries: entriesMap,
    };
    const candidateBytes = encodeUtf8(JSON.stringify(candidateIndex));
    if (candidateBytes.length === indexLengthEstimate) {
      finalIndex = candidateIndex;
      indexBytes = candidateBytes;
      break;
    }
    indexLengthEstimate = candidateBytes.length;
    finalIndex = candidateIndex;
    indexBytes = candidateBytes;
  }

  if (!finalIndex) {
    throw new Error('Konnte Store-ZIP Front-Index nicht stabilisieren.');
  }

  const allEntries: ContainerInputEntry[] = [
    { path: 'index.json', bytes: indexBytes },
    ...bodyEntries,
  ];

  // Compute exact total ZIP size
  let localAreaSize = 0;
  let centralDirSize = 0;
  for (const item of allEntries) {
    const nameBytes = encodeUtf8(item.path);
    localAreaSize += 30 + nameBytes.length + item.bytes.length;
    centralDirSize += 46 + nameBytes.length;
  }
  const eocdSize = 22;
  const out = new Uint8Array(localAreaSize + centralDirSize + eocdSize);
  const view = new DataView(out.buffer);

  const centralRecords: Array<{
    nameBytes: Uint8Array;
    crc: number;
    size: number;
    localHeaderOffset: number;
  }> = [];

  let offset = 0;
  for (const item of allEntries) {
    const nameBytes = encodeUtf8(item.path);
    const crc = crc32(item.bytes);
    const localHeaderOffset = offset;

    // Local File Header (30 bytes + filename)
    view.setUint32(offset + 0, 0x04034b50, true); // Signature
    view.setUint16(offset + 4, 20, true); // Version needed 2.0
    view.setUint16(offset + 6, 0x0800, true); // UTF-8 flag
    view.setUint16(offset + 8, 0, true); // Compression method 0 (STORE)
    view.setUint16(offset + 10, 0, true); // Mod time
    view.setUint16(offset + 12, 0x5421, true); // Mod date
    view.setUint32(offset + 14, crc, true);
    view.setUint32(offset + 18, item.bytes.length, true); // Compressed size
    view.setUint32(offset + 22, item.bytes.length, true); // Uncompressed size
    view.setUint16(offset + 26, nameBytes.length, true);
    view.setUint16(offset + 28, 0, true); // Extra length
    out.set(nameBytes, offset + 30);
    offset += 30 + nameBytes.length;

    out.set(item.bytes, offset);
    offset += item.bytes.length;

    centralRecords.push({
      nameBytes,
      crc,
      size: item.bytes.length,
      localHeaderOffset,
    });
  }

  const centralDirStart = offset;
  for (const rec of centralRecords) {
    view.setUint32(offset + 0, 0x02014b50, true); // Central header signature
    view.setUint16(offset + 4, 20, true); // Version made by
    view.setUint16(offset + 6, 20, true); // Version needed
    view.setUint16(offset + 8, 0x0800, true); // UTF-8
    view.setUint16(offset + 10, 0, true); // STORE
    view.setUint16(offset + 12, 0, true);
    view.setUint16(offset + 14, 0x5421, true);
    view.setUint32(offset + 16, rec.crc, true);
    view.setUint32(offset + 20, rec.size, true);
    view.setUint32(offset + 24, rec.size, true);
    view.setUint16(offset + 28, rec.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true);
    view.setUint16(offset + 32, 0, true);
    view.setUint16(offset + 34, 0, true);
    view.setUint16(offset + 36, 0, true);
    view.setUint32(offset + 38, 0, true); // Regular file attrs (no symlinks)
    view.setUint32(offset + 42, rec.localHeaderOffset, true);
    out.set(rec.nameBytes, offset + 46);
    offset += 46 + rec.nameBytes.length;
  }

  // End of Central Directory (22 bytes)
  view.setUint32(offset + 0, 0x06054b50, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, centralRecords.length, true);
  view.setUint16(offset + 10, centralRecords.length, true);
  view.setUint32(offset + 12, offset - centralDirStart, true);
  view.setUint32(offset + 16, centralDirStart, true);
  view.setUint16(offset + 20, 0, true);

  return { bytes: out, index: finalIndex, hashes };
}

/**
 * Parses the front-loaded `index.json` directly from the first Range-Request bytes (`0..131071`).
 * Rejects compressed entries, symlinks, invalid paths, and zip bombs.
 */
export function parseFrontIndexFromBytes(
  initialBytes: Uint8Array,
  limits: ZipSecurityLimits = DEFAULT_ZIP_LIMITS,
): SpvIndex {
  if (initialBytes.length < 30) {
    throw new Error('Datei zu klein für gültigen .spv Store-ZIP Header.');
  }
  const view = new DataView(initialBytes.buffer, initialBytes.byteOffset, initialBytes.byteLength);
  const sig = view.getUint32(0, true);
  if (sig !== 0x04034b50) {
    throw new Error('Ungültige ZIP-Signatur am Dateianfang.');
  }
  const method = view.getUint16(8, true);
  if (method !== 0) {
    throw new Error(`Nicht unterstützte Kompressionsmethode (${method}): Nur STORE (0) erlaubt.`);
  }
  const compressedSize = view.getUint32(18, true);
  const uncompressedSize = view.getUint32(22, true);
  const nameLen = view.getUint16(26, true);
  const extraLen = view.getUint16(28, true);

  if (compressedSize !== uncompressedSize || uncompressedSize > 4 * 1024 * 1024) {
    throw new Error('Verdächtiger oder übergroßer Front-Index (Zip-Bomb-Schutz).');
  }
  const nameStart = 30;
  const payloadStart = nameStart + nameLen + extraLen;
  if (payloadStart + uncompressedSize > initialBytes.length) {
    throw new Error('Initialer Byte-Chunk enthält nicht den vollständigen Front-Index.');
  }
  const firstEntryName = decodeUtf8(initialBytes.subarray(nameStart, nameStart + nameLen));
  if (firstEntryName !== 'index.json') {
    throw new Error(`Erster Eintrag muss "index.json" sein, gefunden: "${firstEntryName}".`);
  }

  const indexJson = decodeUtf8(initialBytes.subarray(payloadStart, payloadStart + uncompressedSize));
  const parsed = JSON.parse(indexJson) as SpvIndex;
  if (parsed.magic !== 'SPV1') {
    throw new Error(`Ungültiges Magic-Feld im Index: ${String(parsed.magic)}`);
  }

  const entryPaths = Object.keys(parsed.entries ?? {});
  if (entryPaths.length > limits.maxEntries) {
    throw new Error(`Zu viele Archiv-Einträge (${entryPaths.length} > ${limits.maxEntries}).`);
  }

  let totalBytes = 0;
  for (const p of entryPaths) {
    validateZipPath(p);
    const meta = parsed.entries[p];
    if (!meta || meta.offset < 0 || meta.length < 0 || meta.length > limits.maxEntryBytes) {
      throw new Error(`Ungültige Entry-Größe für ${p}.`);
    }
    totalBytes += meta.length;
    if (totalBytes > limits.maxTotalBytes) {
      throw new Error('Gesamtgröße des Archivs überschreitet Sicherheitslimit.');
    }
  }

  return parsed;
}
