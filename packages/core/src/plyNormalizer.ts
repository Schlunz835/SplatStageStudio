export interface PlyPropertyLayout {
  name: string;
  type: string;
  offset: number;
  byteSize: number;
}

export interface PlyHeaderInspection {
  detectedFormat: 'ply' | 'spz';
  format?: string;
  vertexCount?: number;
  headerByteLength?: number;
  vertexStride?: number;
  fRestCount: number;
  isCompressedChunkPly: boolean;
  allVertexPropsFloat32: boolean;
  propOffsets: Record<string, PlyPropertyLayout>;
  propertyNames: string[];
  summary?: string;
  fatalError?: string;
  needsNormalization: boolean;
  normalizationReason?: string;
}

export interface NormalizePlyOptions {
  onProgress?: (progress: {
    processedVertices: number;
    totalVertices: number;
    writtenVertices: number;
    percent: number;
  }) => void;
  chunkBytes?: number;
  sh0AboveVertices?: number;
}

export interface NormalizePlyResult {
  blob: Blob;
  vertexCount: number;
  prunedCount: number;
  shDegree: 0 | 1;
  fRestCount: 0 | 9;
  originalBytes: number;
  normalizedBytes: number;
}

const SPARK_SUPPORTED_FREST_COUNTS = new Set([0, 9, 24, 45]);
const LARGE_PLY_THRESHOLD_BYTES = 500 * 1024 * 1024;
const HIGH_SPLAT_PRUNE_THRESHOLD = 1_500_000;
const OPACITY_PRUNE_LOGIT = Math.log(0.02 / 0.98); // alpha < 0.02 (~ -3.8918)
const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024;

const PLY_TYPE_SIZES: Record<string, number> = {
  char: 1,
  int8: 1,
  uchar: 1,
  uint8: 1,
  short: 2,
  int16: 2,
  ushort: 2,
  uint16: 2,
  int: 4,
  int32: 4,
  uint: 4,
  uint32: 4,
  float: 4,
  float32: 4,
  double: 8,
  float64: 8,
};

const REQUIRED_CORE_SPLATS = [
  'x',
  'y',
  'z',
  'f_dc_0',
  'f_dc_1',
  'f_dc_2',
  'opacity',
  'scale_0',
  'scale_1',
  'scale_2',
  'rot_0',
  'rot_1',
  'rot_2',
  'rot_3',
] as const;

const IS_LITTLE_ENDIAN_HOST = (() => {
  const buf = new ArrayBuffer(2);
  new DataView(buf).setUint16(0, 0x0102, true);
  return new Uint8Array(buf)[0] === 0x02;
})();

function findEndHeaderOffset(bytes: Uint8Array): number {
  // Search for line "end_header" terminated by \n or \r\n (or at start of file, though "ply" comes first).
  const target = [101, 110, 100, 95, 104, 101, 97, 100, 101, 114]; // "end_header"
  for (let i = 0; i <= bytes.length - target.length; i++) {
    // Must be at offset 0 or preceded by \n
    if (i > 0 && bytes[i - 1] !== 10) continue;
    let match = true;
    for (let j = 0; j < target.length; j++) {
      if (bytes[i + j] !== target[j]) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    const after = i + target.length;
    if (after < bytes.length && bytes[after] === 10) {
      return after + 1;
    }
    if (after + 1 < bytes.length && bytes[after] === 13 && bytes[after + 1] === 10) {
      return after + 2;
    }
  }
  return -1;
}

function estimateShDegree(fRestCount: number): number {
  if (fRestCount <= 0) return 0;
  const perChannel = fRestCount / 3;
  const deg = Math.round(Math.sqrt(perChannel + 1) - 1);
  return Number.isFinite(deg) && deg >= 0 ? deg : 0;
}

/**
 * Inspects the first 16 KB of a PLY (or misnamed GZIP/SPZ) Blob to validate headers,
 * calculate exact vertex byte offsets, and determine whether Spark normalization is needed.
 */
export async function inspectPlyBlobHeader(blob: Blob): Promise<PlyHeaderInspection> {
  const headBuf = await blob.slice(0, 16 * 1024).arrayBuffer();
  const bytes = new Uint8Array(headBuf);

  if (bytes.length < 4) {
    return {
      detectedFormat: 'ply',
      fRestCount: 0,
      isCompressedChunkPly: false,
      allVertexPropsFloat32: false,
      propOffsets: {},
      propertyNames: [],
      fatalError: 'Datei ist leer oder beschädigt.',
      needsNormalization: false,
    };
  }

  // GZIP magic bytes (0x1f 0x8b) -> misnamed .spz saved as .ply
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return {
      detectedFormat: 'spz',
      fRestCount: 0,
      isCompressedChunkPly: false,
      allVertexPropsFloat32: false,
      propOffsets: {},
      propertyNames: [],
      summary: 'GZIP-komprimiertes SPZ-Format erkannt (als .spz geladen)',
      needsNormalization: false,
    };
  }

  const headerByteLength = findEndHeaderOffset(bytes);
  if (headerByteLength < 0) {
    return {
      detectedFormat: 'ply',
      fRestCount: 0,
      isCompressedChunkPly: false,
      allVertexPropsFloat32: false,
      propOffsets: {},
      propertyNames: [],
      fatalError: 'Ungültiger PLY-Header ("end_header" innerhalb der ersten 16 KB nicht gefunden).',
      needsNormalization: false,
    };
  }

  const headerText = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, headerByteLength));
  const lines = headerText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (lines[0] !== 'ply') {
    return {
      detectedFormat: 'ply',
      fRestCount: 0,
      isCompressedChunkPly: false,
      allVertexPropsFloat32: false,
      propOffsets: {},
      propertyNames: [],
      fatalError: `Kein gültiger PLY-Start ("${lines[0] ?? ''}").`,
      needsNormalization: false,
    };
  }

  let format: string | undefined;
  let vertexCount: number | undefined;
  let currentElement: string | null = null;
  let hasChunkElement = false;
  let vertexStride = 0;
  let fRestCount = 0;
  let allVertexPropsFloat32 = true;
  const propOffsets: Record<string, PlyPropertyLayout> = {};
  const propertyNames: string[] = [];

  for (const line of lines) {
    if (line === 'ply' || line === 'end_header' || line.startsWith('comment ') || line.startsWith('obj_info ')) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts[0] === 'format' && parts.length >= 2) {
      format = parts[1];
    } else if (parts[0] === 'element' && parts.length >= 3) {
      currentElement = parts[1];
      if (currentElement === 'vertex') {
        const parsed = Number.parseInt(parts[2], 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          vertexCount = parsed;
        }
      } else if (currentElement === 'chunk') {
        hasChunkElement = true;
      }
    } else if (parts[0] === 'property' && currentElement === 'vertex') {
      if (parts[1] === 'list') {
        allVertexPropsFloat32 = false;
        continue;
      }
      if (parts.length >= 3) {
        const type = parts[1];
        const name = parts[2];
        const byteSize = PLY_TYPE_SIZES[type];
        if (!byteSize) {
          return {
            detectedFormat: 'ply',
            format,
            vertexCount,
            headerByteLength,
            fRestCount,
            isCompressedChunkPly: hasChunkElement,
            allVertexPropsFloat32: false,
            propOffsets,
            propertyNames,
            fatalError: `Unbekannter PLY-Property-Typ "${type}" bei "${name}".`,
            needsNormalization: false,
          };
        }
        if (type !== 'float' && type !== 'float32') {
          allVertexPropsFloat32 = false;
        }
        propOffsets[name] = { name, type, offset: vertexStride, byteSize };
        propertyNames.push(name);
        vertexStride += byteSize;
        if (/^f_rest_\d+$/.test(name)) {
          fRestCount += 1;
        }
      }
    }
  }

  if (!format) {
    return {
      detectedFormat: 'ply',
      vertexCount,
      headerByteLength,
      fRestCount,
      isCompressedChunkPly: hasChunkElement,
      allVertexPropsFloat32,
      propOffsets,
      propertyNames,
      fatalError: 'PLY-Header enthält keine "format"-Angabe.',
      needsNormalization: false,
    };
  }

  if (vertexCount === undefined || vertexCount <= 0) {
    return {
      detectedFormat: 'ply',
      format,
      vertexCount,
      headerByteLength,
      fRestCount,
      isCompressedChunkPly: hasChunkElement,
      allVertexPropsFloat32,
      propOffsets,
      propertyNames,
      fatalError: 'PLY-Header enthält keine gültigen Vertices ("element vertex").',
      needsNormalization: false,
    };
  }

  const isCompressedChunkPly = hasChunkElement || Boolean(propOffsets['packed_position']);
  if (!isCompressedChunkPly && format === 'ascii') {
    return {
      detectedFormat: 'ply',
      format,
      vertexCount,
      headerByteLength,
      vertexStride,
      fRestCount,
      isCompressedChunkPly,
      allVertexPropsFloat32,
      propOffsets,
      propertyNames,
      fatalError:
        'ASCII-PLY wird nicht unterstützt. Bitte als binäres 3D-Gaussian-Splatting-PLY (binary_little_endian) oder .spz/.sog exportieren.',
      needsNormalization: false,
    };
  }
  if (!isCompressedChunkPly && (!propOffsets['x'] || !propOffsets['y'] || !propOffsets['z'])) {
    return {
      detectedFormat: 'ply',
      format,
      vertexCount,
      headerByteLength,
      vertexStride,
      fRestCount,
      isCompressedChunkPly,
      allVertexPropsFloat32,
      propOffsets,
      propertyNames,
      fatalError: 'PLY enthält keine x/y/z-Koordinaten.',
      needsNormalization: false,
    };
  }
  const hasGaussianFields =
    isCompressedChunkPly ||
    Boolean(propOffsets['scale_0'] || propOffsets['opacity'] || propOffsets['rot_0'] || propOffsets['f_dc_0']);
  if (!hasGaussianFields) {
    return {
      detectedFormat: 'ply',
      format,
      vertexCount,
      headerByteLength,
      vertexStride,
      fRestCount,
      isCompressedChunkPly,
      allVertexPropsFloat32,
      propOffsets,
      propertyNames,
      fatalError: `Diese .ply-Datei ist eine reguläre Punktwolke/Mesh ohne 3D-Gaussian-Splatting-Daten (es fehlen scale_0, opacity, rot_0, f_dc_0). Gefundene Felder: ${propertyNames.slice(0, 10).join(', ')}`,
      needsNormalization: false,
    };
  }

  const isBinaryLittleEndian = format === 'binary_little_endian';
  const unsupportedFRest = !SPARK_SUPPORTED_FREST_COUNTS.has(fRestCount);
  const exceedsSizeThreshold = blob.size > LARGE_PLY_THRESHOLD_BYTES;
  const needsNormalization = !isCompressedChunkPly && isBinaryLittleEndian && (unsupportedFRest || exceedsSizeThreshold);

  let normalizationReason: string | undefined;
  if (needsNormalization) {
    const reasons: string[] = [];
    if (unsupportedFRest) {
      reasons.push(`SH-Grad ${estimateShDegree(fRestCount)} (${fRestCount} f_rest) nicht direkt kompatibel`);
    }
    if (exceedsSizeThreshold) {
      reasons.push(`Dateigröße ${(blob.size / (1024 * 1024 * 1024)).toFixed(2)} GB`);
    }
    normalizationReason = reasons.join(' · ');
  }

  const shDeg = estimateShDegree(fRestCount);
  const sizeMb = (blob.size / (1024 * 1024)).toFixed(0);
  const summary = isCompressedChunkPly
    ? `SuperSplat Compressed PLY · ${vertexCount.toLocaleString('de-DE')} Splats · ${sizeMb} MB`
    : `${format} · ${vertexCount.toLocaleString('de-DE')} Splats · SH${shDeg} (${fRestCount} f_rest) · ${sizeMb} MB`;

  return {
    detectedFormat: 'ply',
    format,
    vertexCount,
    headerByteLength,
    vertexStride,
    fRestCount,
    isCompressedChunkPly,
    allVertexPropsFloat32,
    propOffsets,
    propertyNames,
    summary,
    needsNormalization,
    normalizationReason,
  };
}

function readScalarLittleEndian(view: DataView, byteOffset: number, type: string): number {
  switch (type) {
    case 'float':
    case 'float32':
      return view.getFloat32(byteOffset, true);
    case 'double':
    case 'float64':
      return view.getFloat64(byteOffset, true);
    case 'uchar':
    case 'uint8':
      return view.getUint8(byteOffset);
    case 'char':
    case 'int8':
      return view.getInt8(byteOffset);
    case 'ushort':
    case 'uint16':
      return view.getUint16(byteOffset, true);
    case 'short':
    case 'int16':
      return view.getInt16(byteOffset, true);
    case 'uint':
    case 'uint32':
      return view.getUint32(byteOffset, true);
    case 'int':
    case 'int32':
      return view.getInt32(byteOffset, true);
    default:
      return 0;
  }
}

function buildSparkPlyHeaderBytes(vertexCount: number, fRestCount: 0 | 9): Uint8Array<ArrayBuffer> {
  const lines = [
    'ply',
    'format binary_little_endian 1.0',
    `element vertex ${vertexCount}`,
    'property float x',
    'property float y',
    'property float z',
    'property float f_dc_0',
    'property float f_dc_1',
    'property float f_dc_2',
    'property float opacity',
    'property float scale_0',
    'property float scale_1',
    'property float scale_2',
    'property float rot_0',
    'property float rot_1',
    'property float rot_2',
    'property float rot_3',
  ];
  for (let i = 0; i < fRestCount; i++) {
    lines.push(`property float f_rest_${i}`);
  }
  lines.push('end_header');
  const text = `${lines.join('\n')}\n`;
  const encoded = new TextEncoder().encode(text);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

function resolveSh1SourceNames(fRestCount: number): string[] {
  // 3DGS stores f_rest channel-major: [R_0..R_{K-1}, G_0..G_{K-1}, B_0..B_{K-1}]
  // where the first 3 per channel (0..2, K..K+2, 2K..2K+2) are SH degree 1.
  const k = fRestCount / 3;
  return [
    'f_rest_0',
    'f_rest_1',
    'f_rest_2',
    `f_rest_${k}`,
    `f_rest_${k + 1}`,
    `f_rest_${k + 2}`,
    `f_rest_${2 * k}`,
    `f_rest_${2 * k + 1}`,
    `f_rest_${2 * k + 2}`,
  ];
}

async function runNormalizationPass(
  blob: Blob,
  inspection: PlyHeaderInspection,
  targetShDegree: 0 | 1,
  targetFRestCount: 0 | 9,
  pruneOpacity: boolean,
  options: NormalizePlyOptions
): Promise<{ outChunks: Uint8Array<ArrayBuffer>[]; writtenCount: number }> {
  const vertexCount = inspection.vertexCount!;
  const headerByteLength = inspection.headerByteLength!;
  const vertexStride = inspection.vertexStride!;
  const outFloatsPerVertex = 14 + targetFRestCount;
  const outStrideBytes = outFloatsPerVertex * 4;

  const targetNames: string[] = [...REQUIRED_CORE_SPLATS];
  if (targetFRestCount === 9) {
    targetNames.push(...resolveSh1SourceNames(inspection.fRestCount));
  }

  const defaults = new Float32Array(outFloatsPerVertex);
  // Default opacity logit 10 (opaque), default scale -5, default rot_0 = 1
  defaults[6] = 10.0;
  defaults[7] = -5.0;
  defaults[8] = -5.0;
  defaults[9] = -5.0;
  defaults[10] = 1.0;

  const propLayouts = targetNames.map((name) => inspection.propOffsets[name] ?? null);
  const useFloat32FastPath =
    IS_LITTLE_ENDIAN_HOST &&
    inspection.allVertexPropsFloat32 &&
    vertexStride % 4 === 0 &&
    propLayouts.every((p) => p === null || p.offset % 4 === 0);

  const floatStride = vertexStride / 4;
  const propFloatIndices = propLayouts.map((p) => (p ? p.offset / 4 : -1));
  const opacityLayout = inspection.propOffsets['opacity'] ?? null;
  const opacityFloatIdx = opacityLayout ? opacityLayout.offset / 4 : -1;
  const xFloatIdx = propFloatIndices[0];
  const yFloatIdx = propFloatIndices[1];
  const zFloatIdx = propFloatIndices[2];

  const chunkBytesTarget = Math.max(vertexStride, options.chunkBytes ?? DEFAULT_CHUNK_BYTES);
  const verticesPerChunk = Math.max(1, Math.floor(chunkBytesTarget / vertexStride));

  const outChunks: Uint8Array<ArrayBuffer>[] = [];
  let processed = 0;
  let writtenCount = 0;

  while (processed < vertexCount) {
    const batchCount = Math.min(verticesPerChunk, vertexCount - processed);
    const startByte = headerByteLength + processed * vertexStride;
    const endByte = startByte + batchCount * vertexStride;
    const chunkBuf = await blob.slice(startByte, endByte).arrayBuffer();

    const availableVertices = Math.min(batchCount, Math.floor(chunkBuf.byteLength / vertexStride));
    if (availableVertices <= 0) break;

    const outBuffer = new ArrayBuffer(availableVertices * outStrideBytes);
    const outF32 = new Float32Array(outBuffer);
    let writtenInBatch = 0;

    if (useFloat32FastPath) {
      const inF32 = new Float32Array(chunkBuf, 0, availableVertices * floatStride);
      for (let v = 0; v < availableVertices; v++) {
        const inBase = v * floatStride;
        const x = xFloatIdx >= 0 ? inF32[inBase + xFloatIdx] : 0;
        const y = yFloatIdx >= 0 ? inF32[inBase + yFloatIdx] : 0;
        const z = zFloatIdx >= 0 ? inF32[inBase + zFloatIdx] : 0;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

        if (pruneOpacity && opacityFloatIdx >= 0) {
          const op = inF32[inBase + opacityFloatIdx];
          if (!Number.isFinite(op) || op < OPACITY_PRUNE_LOGIT) continue;
        }

        const outBase = writtenInBatch * outFloatsPerVertex;
        for (let p = 0; p < outFloatsPerVertex; p++) {
          const idx = propFloatIndices[p];
          if (idx >= 0) {
            const val = inF32[inBase + idx];
            outF32[outBase + p] = Number.isFinite(val) ? val : defaults[p];
          } else {
            outF32[outBase + p] = defaults[p];
          }
        }
        writtenInBatch += 1;
      }
    } else {
      const view = new DataView(chunkBuf);
      for (let v = 0; v < availableVertices; v++) {
        const inByteBase = v * vertexStride;
        const x = propLayouts[0] ? readScalarLittleEndian(view, inByteBase + propLayouts[0].offset, propLayouts[0].type) : 0;
        const y = propLayouts[1] ? readScalarLittleEndian(view, inByteBase + propLayouts[1].offset, propLayouts[1].type) : 0;
        const z = propLayouts[2] ? readScalarLittleEndian(view, inByteBase + propLayouts[2].offset, propLayouts[2].type) : 0;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

        if (pruneOpacity && opacityLayout) {
          const op = readScalarLittleEndian(view, inByteBase + opacityLayout.offset, opacityLayout.type);
          if (!Number.isFinite(op) || op < OPACITY_PRUNE_LOGIT) continue;
        }

        const outBase = writtenInBatch * outFloatsPerVertex;
        for (let p = 0; p < outFloatsPerVertex; p++) {
          const layout = propLayouts[p];
          if (layout) {
            const val = readScalarLittleEndian(view, inByteBase + layout.offset, layout.type);
            outF32[outBase + p] = Number.isFinite(val) ? val : defaults[p];
          } else {
            outF32[outBase + p] = defaults[p];
          }
        }
        writtenInBatch += 1;
      }
    }

    if (writtenInBatch > 0) {
      const usedBytes = writtenInBatch * outStrideBytes;
      if (writtenInBatch < availableVertices * 0.85) {
        // Reclaim unused trailing bytes from heavily pruned batches
        const tightBuf = new ArrayBuffer(usedBytes);
        new Uint8Array(tightBuf).set(new Uint8Array(outBuffer, 0, usedBytes));
        outChunks.push(new Uint8Array(tightBuf));
      } else {
        outChunks.push(new Uint8Array(outBuffer, 0, usedBytes));
      }
      writtenCount += writtenInBatch;
    }

    processed += availableVertices;
    options.onProgress?.({
      processedVertices: processed,
      totalVertices: vertexCount,
      writtenVertices: writtenCount,
      percent: Math.min(100, Math.round((processed / vertexCount) * 100)),
    });

    // Yield to browser main thread so UI progress updates render smoothly
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  return { outChunks, writtenCount };
}

/**
 * Streams a binary_little_endian PLY Blob in vertex-aligned chunks and converts it into
 * a Spark-compatible binary_little_endian PLY (SH1 for <= 1.5M splats, SH0 + opacity pruning for > 1.5M splats).
 */
export async function normalizePlyForSpark(
  blob: Blob,
  inspection: PlyHeaderInspection,
  options: NormalizePlyOptions = {}
): Promise<NormalizePlyResult> {
  if (inspection.fatalError) {
    throw new Error(inspection.fatalError);
  }
  if (inspection.format !== 'binary_little_endian') {
    throw new Error(`PLY-Normalisierung unterstützt nur binary_little_endian (gefunden: ${inspection.format ?? 'unbekannt'}).`);
  }
  if (!inspection.vertexCount || !inspection.headerByteLength || !inspection.vertexStride) {
    throw new Error('PLY-Header unvollständig für Normalisierung.');
  }

  const vertexCount = inspection.vertexCount;
  const sh0Threshold = options.sh0AboveVertices ?? HIGH_SPLAT_PRUNE_THRESHOLD;
  const keepSh1 =
    vertexCount <= sh0Threshold &&
    inspection.fRestCount >= 9 &&
    inspection.fRestCount % 3 === 0;
  const targetShDegree: 0 | 1 = keepSh1 ? 1 : 0;
  const targetFRestCount: 0 | 9 = keepSh1 ? 9 : 0;
  const shouldPruneOpacity = vertexCount > sh0Threshold;

  let pass = await runNormalizationPass(
    blob,
    inspection,
    targetShDegree,
    targetFRestCount,
    shouldPruneOpacity,
    options
  );

  // Fallback: if opacity pruning eliminated every vertex, re-run without opacity pruning
  if (pass.writtenCount === 0 && shouldPruneOpacity && vertexCount > 0) {
    pass = await runNormalizationPass(
      blob,
      inspection,
      targetShDegree,
      targetFRestCount,
      false,
      options
    );
  }

  if (pass.writtenCount === 0) {
    throw new Error('Keine gültigen Splats in der PLY-Datei gefunden.');
  }

  const headerBytes = buildSparkPlyHeaderBytes(pass.writtenCount, targetFRestCount);
  const normalizedBlob = new Blob([headerBytes, ...pass.outChunks], {
    type: 'application/octet-stream',
  });

  return {
    blob: normalizedBlob,
    vertexCount: pass.writtenCount,
    prunedCount: Math.max(0, vertexCount - pass.writtenCount),
    shDegree: targetShDegree,
    fRestCount: targetFRestCount,
    originalBytes: blob.size,
    normalizedBytes: normalizedBlob.size,
  };
}
