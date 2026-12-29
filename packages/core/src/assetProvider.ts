import {
  crc32Hex,
  parseFrontIndexFromBytes,
  sha256Hex,
  validateZipPath,
} from './container.js';
import { validateManifest, type SpvIndex, type SpvManifest } from './schema.js';

export interface AssetProvider {
  readonly mode: 'single-file' | 'web-package' | 'modular';
  getManifest(): Promise<SpvManifest>;
  readAssetBytes(path: string): Promise<Uint8Array>;
  getAssetUrl(path: string, mime?: string): Promise<string>;
  dispose(): void;
}

/**
 * Reads a single `.spv` Store-ZIP either from a local `File`/`Blob` (zero-copy `File.slice`)
 * or over HTTP (`Range: bytes=...` with automatic fallback to sequential fetch if server returns 200 OK).
 */
export class SingleFileSpvProvider implements AssetProvider {
  public readonly mode = 'single-file' as const;
  private index: SpvIndex | null = null;
  private manifest: SpvManifest | null = null;
  private headCache: Uint8Array | null = null;
  private fullBufferFallback: Uint8Array | null = null;
  private objectUrls = new Map<string, string>();
  private rangeSupported: boolean | null = null;

  constructor(private readonly source: Blob | string) {}

  private async fetchRange(start: number, endInclusive: number): Promise<Uint8Array> {
    if (typeof this.source !== 'string') {
      const slice = this.source.slice(start, endInclusive + 1);
      return new Uint8Array(await slice.arrayBuffer());
    }

    if (this.fullBufferFallback) {
      return this.fullBufferFallback.subarray(start, endInclusive + 1);
    }

    const res = await fetch(this.source, {
      headers: { Range: `bytes=${start}-${endInclusive}` },
    });

    if (res.status === 206) {
      this.rangeSupported = true;
      return new Uint8Array(await res.arrayBuffer());
    }

    if (res.status === 200) {
      // Server ignored Range header; read full stream once and serve slices from memory
      this.rangeSupported = false;
      this.fullBufferFallback = new Uint8Array(await res.arrayBuffer());
      return this.fullBufferFallback.subarray(start, endInclusive + 1);
    }

    throw new Error(`HTTP Fehler beim Laden von ${this.source}: ${res.status}`);
  }

  public isRangeStreamingActive(): boolean | null {
    return this.rangeSupported;
  }

  public async getIndex(): Promise<SpvIndex> {
    if (this.index) return this.index;
    let headBytes = await this.fetchRange(0, 131_071);
    // If index.json exceeds initial 128 KB window, read the ZIP local file header to fetch the exact index size
    if (headBytes.length >= 30) {
      const view = new DataView(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength);
      if (view.getUint32(0, true) === 0x04034b50) {
        const uncompressedSize = view.getUint32(22, true);
        const nameLen = view.getUint16(26, true);
        const extraLen = view.getUint16(28, true);
        const needed = 30 + nameLen + extraLen + uncompressedSize;
        if (needed > headBytes.length && needed <= 4 * 1024 * 1024) {
          headBytes = await this.fetchRange(0, needed - 1);
        }
      }
    }
    this.headCache = headBytes;
    this.index = parseFrontIndexFromBytes(headBytes);
    return this.index;
  }

  public async getManifest(): Promise<SpvManifest> {
    if (this.manifest) return this.manifest;
    const idx = await this.getIndex();
    const endExcl = idx.manifestOffset + idx.manifestLength;
    const bytes =
      this.headCache && endExcl <= this.headCache.length
        ? this.headCache.subarray(idx.manifestOffset, endExcl)
        : await this.fetchRange(idx.manifestOffset, endExcl - 1);
    const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes)) as SpvManifest;
    const check = validateManifest(parsed);
    if (!check.valid) {
      throw new Error(`Ungültiges Manifest in .spv: ${check.errors.join(' ')}`);
    }
    this.manifest = parsed;
    return parsed;
  }

  public async readAssetBytes(rawPath: string): Promise<Uint8Array> {
    const clean = validateZipPath(rawPath);
    const idx = await this.getIndex();
    const entry = idx.entries[clean];
    if (!entry) {
      throw new Error(`Asset "${clean}" nicht im .spv Index gefunden.`);
    }
    const endExcl = entry.offset + entry.length;
    const bytes =
      this.headCache && endExcl <= this.headCache.length
        ? this.headCache.subarray(entry.offset, endExcl)
        : await this.fetchRange(entry.offset, endExcl - 1);
    if (entry.sha256 && globalThis.crypto?.subtle) {
      const actual = await sha256Hex(bytes);
      if (actual !== entry.sha256) {
        throw new Error(`SHA-256 Integritätsfehler bei "${clean}".`);
      }
    } else if (entry.crc32) {
      const actualCrc = crc32Hex(bytes);
      if (actualCrc !== entry.crc32) {
        throw new Error(`CRC32 Integritätsfehler bei "${clean}".`);
      }
    }
    return bytes;
  }

  public async getAssetUrl(rawPath: string, mime = 'application/octet-stream'): Promise<string> {
    const clean = validateZipPath(rawPath);
    const existing = this.objectUrls.get(clean);
    if (existing) return existing;
    const bytes = await this.readAssetBytes(clean);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy.buffer], { type: mime }));
    this.objectUrls.set(clean, url);
    return url;
  }

  public dispose(): void {
    for (const url of this.objectUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.objectUrls.clear();
    this.headCache = null;
    this.fullBufferFallback = null;
  }
}

/**
 * Reads an unpacked Web-Package directory over standard HTTP without requiring Range support.
 */
export class WebPackageProvider implements AssetProvider {
  public readonly mode = 'web-package' as const;
  private manifest: SpvManifest | null = null;
  private readonly base: string;

  constructor(baseUrl: string) {
    this.base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  }

  public async getManifest(): Promise<SpvManifest> {
    if (this.manifest) return this.manifest;
    const res = await fetch(`${this.base}manifest.json`);
    if (!res.ok) throw new Error(`Konnte manifest.json nicht laden (${res.status})`);
    const parsed = (await res.json()) as SpvManifest;
    const check = validateManifest(parsed);
    if (!check.valid) {
      throw new Error(`Ungültiges Web-Paket Manifest: ${check.errors.join(' ')}`);
    }
    this.manifest = parsed;
    return parsed;
  }

  public async readAssetBytes(rawPath: string): Promise<Uint8Array> {
    const clean = validateZipPath(rawPath);
    const res = await fetch(`${this.base}${clean}`);
    if (!res.ok) throw new Error(`Asset "${clean}" nicht ladbar (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }

  public async getAssetUrl(rawPath: string): Promise<string> {
    const clean = validateZipPath(rawPath);
    return `${this.base}${clean}`;
  }

  public dispose(): void {
    // Nothing to revoke for remote URLs
  }
}

/**
 * Supports large 10-20 room tours where each room's heavy assets live in its own `.spvchunk` archive.
 */
export class ModularRoomProvider implements AssetProvider {
  public readonly mode = 'modular' as const;
  private manifest: SpvManifest | null = null;
  private chunkProviders = new Map<string, SingleFileSpvProvider>();
  private readonly base: string;

  constructor(
    baseUrl: string,
    private readonly roomChunkMap: Record<string, string> = {},
  ) {
    this.base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  }

  public async getManifest(): Promise<SpvManifest> {
    if (this.manifest) return this.manifest;
    const res = await fetch(`${this.base}manifest.json`);
    if (!res.ok) throw new Error(`Konnte modulares Manifest nicht laden (${res.status})`);
    const parsed = (await res.json()) as SpvManifest;
    const check = validateManifest(parsed);
    if (!check.valid) throw new Error(check.errors.join(' '));
    this.manifest = parsed;
    return parsed;
  }

  private resolveChunkUrl(path: string): string | null {
    for (const [prefix, chunkFile] of Object.entries(this.roomChunkMap)) {
      if (path.startsWith(prefix)) {
        return `${this.base}${chunkFile}`;
      }
    }
    return null;
  }

  public async readAssetBytes(rawPath: string): Promise<Uint8Array> {
    const clean = validateZipPath(rawPath);
    const chunkUrl = this.resolveChunkUrl(clean);
    if (chunkUrl) {
      let provider = this.chunkProviders.get(chunkUrl);
      if (!provider) {
        provider = new SingleFileSpvProvider(chunkUrl);
        this.chunkProviders.set(chunkUrl, provider);
      }
      return provider.readAssetBytes(clean);
    }
    const res = await fetch(`${this.base}${clean}`);
    if (!res.ok) throw new Error(`Modulares Asset "${clean}" nicht ladbar (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }

  public async getAssetUrl(rawPath: string, mime?: string): Promise<string> {
    const clean = validateZipPath(rawPath);
    const chunkUrl = this.resolveChunkUrl(clean);
    if (chunkUrl) {
      let provider = this.chunkProviders.get(chunkUrl);
      if (!provider) {
        provider = new SingleFileSpvProvider(chunkUrl);
        this.chunkProviders.set(chunkUrl, provider);
      }
      return provider.getAssetUrl(clean, mime);
    }
    return `${this.base}${clean}`;
  }

  public dispose(): void {
    for (const p of this.chunkProviders.values()) {
      p.dispose();
    }
    this.chunkProviders.clear();
  }
}

export async function createAssetProviderFromUrl(url: string): Promise<AssetProvider> {
  if (url.toLowerCase().endsWith('.spv') || url.toLowerCase().endsWith('.spvchunk')) {
    return new SingleFileSpvProvider(url);
  }
  const base = url.endsWith('/manifest.json') ? url.slice(0, -'manifest.json'.length) : url;
  const webProvider = new WebPackageProvider(base);
  try {
    const manifest = await webProvider.getManifest();
    if (manifest.chunks && Object.keys(manifest.chunks).length > 0) {
      return new ModularRoomProvider(base, manifest.chunks);
    }
  } catch {
    // Let caller surface manifest fetch error on getManifest()
  }
  return webProvider;
}
