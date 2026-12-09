/**
 * Native WOFF2 encoder/decoder that does not require the Google WOFF2
 * module. Uses whatever Brotli implementation is available on the host:
 *
 *   - Node.js: `zlib.brotliCompressSync` / `zlib.brotliDecompressSync`
 *   - Deno / modern browsers: `CompressionStream('br')` if implemented
 *   - Caller override: `setBrotli({ compress, decompress })`
 *
 * The decoder undoes the glyf/loca transform (spec section 5.1) and the
 * optional hmtx transform (section 5.4), which is what real-world WOFF2
 * files use. Font collections (ttcf) are refused.
 *
 * The encoder defaults to WOFF2 null transforms (transformVersion=3 for
 * glyf/loca), which is permitted by the spec and accepted by browsers;
 * `transformGlyf: true` applies the glyf/loca transform for a smaller file.
 */

import { Reader } from '../io/reader'
import { Writer } from '../io/writer'
import { checkSum, pad4 } from '../ttf/checksum'
import { WOFF2_SIGNATURE } from '../ttf/enum'
import { decodeGlyfTransform, decodeHmtxTransform, encodeGlyfTransform, readGlyfXMins } from './transform'

// eslint-disable-next-line pickier/no-unused-vars
export type BrotliCompressor = (data: Uint8Array) => Uint8Array | Promise<Uint8Array>
// eslint-disable-next-line pickier/no-unused-vars
export type BrotliDecompressor = (data: Uint8Array) => Uint8Array | Promise<Uint8Array>

interface BrotliImpls {
  compress?: BrotliCompressor
  decompress?: BrotliDecompressor
}

const state: BrotliImpls = {}

export function setBrotli(impls: BrotliImpls): void {
  Object.assign(state, impls)
}

async function getDefaultCompressor(): Promise<BrotliCompressor | undefined> {
  if (state.compress) return state.compress
  const g = globalThis as unknown as { process?: unknown }
  if (g.process) {
    try {
      const zlib = await import('node:zlib')
      return (data: Uint8Array) => new Uint8Array(zlib.brotliCompressSync(data, {
        params: {
          [zlib.constants.BROTLI_PARAM_LGWIN]: 11,
          [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        },
      }))
    }
    catch {
      // fall through
    }
  }
  return undefined
}

async function getDefaultDecompressor(): Promise<BrotliDecompressor | undefined> {
  if (state.decompress) return state.decompress
  const g = globalThis as unknown as { process?: unknown }
  if (g.process) {
    try {
      const zlib = await import('node:zlib')
      return (data: Uint8Array) => new Uint8Array(zlib.brotliDecompressSync(data))
    }
    catch {
      // fall through
    }
  }
  // eslint-disable-next-line pickier/no-unused-vars
  type DecompressionStreamCtor = new (format: string) => unknown
  const gg = globalThis as unknown as { DecompressionStream?: DecompressionStreamCtor }
  if (gg.DecompressionStream) {
    try {
      // eslint-disable-next-line pickier/no-unused-vars
      const Ctor = gg.DecompressionStream as unknown as new (fmt: string) => ReadableWritablePair<Uint8Array, Uint8Array>
      return async (data: Uint8Array) => {
        const stream = new Ctor('br' as unknown as string)
        const writer = (stream as unknown as { writable: { getWriter: () => { write: (d: Uint8Array) => Promise<void>, close: () => Promise<void> } } }).writable.getWriter()
        writer.write(data)
        writer.close()
        const reader = (stream as unknown as { readable: { getReader: () => { read: () => Promise<{ done: boolean, value?: Uint8Array }> } } }).readable.getReader()
        const chunks: Uint8Array[] = []
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) chunks.push(value)
        }
        const total = chunks.reduce((s, c) => s + c.length, 0)
        const out = new Uint8Array(total)
        let off = 0
        for (const c of chunks) { out.set(c, off); off += c.length }
        return out
      }
    }
    catch {
      // fall through
    }
  }
  return undefined
}

// WOFF2 variable-length UIntBase128 encoding (spec section 3, "Data types")
function writeBase128(value: number, out: number[]): void {
  const bytes: number[] = []
  if (value === 0) { out.push(0); return }
  let v = value
  while (v > 0) {
    bytes.unshift(v & 0x7F)
    v >>>= 7
  }
  for (let i = 0; i < bytes.length - 1; i++)
    out.push(bytes[i] | 0x80)
  out.push(bytes[bytes.length - 1])
}

function readBase128(bytes: Uint8Array, offset: number): { value: number, next: number } {
  let value = 0
  let i = offset
  for (let k = 0; k < 5; k++) {
    if (i >= bytes.length)
      throw new Error('WOFF2 table directory is truncated')
    const b = bytes[i++]
    // No leading zeros, and the value has to fit in 32 bits.
    if (k === 0 && b === 0x80)
      throw new Error('UIntBase128 has a leading zero')
    if (value > 0x01FFFFFF)
      throw new Error('UIntBase128 overflow')
    value = value * 128 + (b & 0x7F)
    if ((b & 0x80) === 0) return { value, next: i }
  }
  throw new Error('UIntBase128 overflow')
}

/** 4-char tag → index into the WOFF2 known-table list (spec §5.3) or -1. */
const WOFF2_KNOWN_TABLES = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post',
  'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea',
  'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
  'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop',
  'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
]

function tagIndex(tag: string): number {
  return WOFF2_KNOWN_TABLES.indexOf(tag)
}

function orderWoff2Tables<T extends { tag: string }>(entries: T[]): T[] {
  const glyf = entries.find(e => e.tag === 'glyf')
  const loca = entries.find(e => e.tag === 'loca')
  if (!glyf || !loca)
    return entries

  const ordered: T[] = []
  for (const entry of entries) {
    if (entry.tag === 'loca')
      continue

    ordered.push(entry)
    if (entry.tag === 'glyf')
      ordered.push(loca)
  }

  return ordered
}

export interface EncodeWOFF2Options {
  /**
   * Apply the WOFF2 glyf/loca transform (spec section 5.1), which makes
   * the file smaller. Default `false`: glyf and loca are stored as they
   * are (the null transform). Ignored for CFF fonts.
   */
  transformGlyf?: boolean
}

/**
 * Encode a TTF/OTF ArrayBuffer as WOFF2 using the given Brotli compressor.
 * If no compressor is passed, attempts Node's built-in Brotli.
 */
export async function encodeWOFF2Native(
  ttfBuffer: ArrayBuffer,
  compress?: BrotliCompressor,
  opts: EncodeWOFF2Options = {},
): Promise<Uint8Array> {
  const br = compress ?? await getDefaultCompressor()
  if (!br)
    throw new Error('No Brotli encoder available — pass a compressor or call setBrotli()')

  const reader = new Reader(ttfBuffer)
  const sfntVersion = reader.readUint32()
  const numTables = reader.readUint16()
  reader.offset += 6

  interface TableEntry {
    tag: string
    origOffset: number
    origLength: number
    origChecksum: number
  }
  const entries: TableEntry[] = []
  for (let i = 0; i < numTables; i++) {
    const tag = reader.readString(reader.offset, 4)
    const checksum = reader.readUint32()
    const offset = reader.readUint32()
    const length = reader.readUint32()
    entries.push({ tag, origOffset: offset, origLength: length, origChecksum: checksum })
  }
  // Decide per-table what bytes to feed the brotli compressor and what
  // transformLength to advertise in the directory.
  const useGlyfTransform = (opts.transformGlyf ?? false) && entries.some(e => e.tag === 'glyf') && entries.some(e => e.tag === 'loca')
  let transformedGlyfBytes: Uint8Array | null = null
  if (useGlyfTransform) {
    try {
      transformedGlyfBytes = encodeGlyfTransform(ttfBuffer)
    }
    catch {
      // If the encoder rejects the font for any reason, fall back to identity.
      transformedGlyfBytes = null
    }
  }
  const woffEntries = transformedGlyfBytes ? orderWoff2Tables(entries) : entries

  // Build concatenated, unpadded table stream - using the transformed glyf
  // bytes when applicable. A transformed loca contributes no bytes: the
  // decoder rebuilds it from the glyf transform.
  const src = new Uint8Array(ttfBuffer)
  const chunks: Uint8Array[] = []
  interface DirEntry { tag: string, origLength: number, transformLength?: number }
  const dirEntries: DirEntry[] = []
  for (const e of woffEntries) {
    if (transformedGlyfBytes && e.tag === 'glyf') {
      chunks.push(transformedGlyfBytes)
      dirEntries.push({ tag: 'glyf', origLength: e.origLength, transformLength: transformedGlyfBytes.length })
      continue
    }
    if (transformedGlyfBytes && e.tag === 'loca') {
      dirEntries.push({ tag: 'loca', origLength: e.origLength, transformLength: 0 })
      continue
    }
    let table = src.subarray(e.origOffset, e.origOffset + e.origLength)
    if (transformedGlyfBytes && e.tag === 'head' && table.length >= 18) {
      // An encoder that transforms the font has to say so: bit 11 of
      // head.flags (spec section 5, "lossless modifying transform").
      table = table.slice()
      table[16] |= 0x08
    }
    chunks.push(table)
    dirEntries.push({ tag: e.tag, origLength: e.origLength })
  }
  let streamLength = 0
  for (const chunk of chunks) streamLength += chunk.length
  const streamBytes = new Uint8Array(streamLength)
  let streamCursor = 0
  for (const chunk of chunks) {
    streamBytes.set(chunk, streamCursor)
    streamCursor += chunk.length
  }
  const maybeCompressed = br(streamBytes)
  const compressed = maybeCompressed instanceof Promise ? await maybeCompressed : maybeCompressed

  // Build WOFF2 table directory.
  const dirBytes: number[] = []
  for (const e of dirEntries) {
    const kt = tagIndex(e.tag)
    // Top 2 bits = transformVersion. For most tables, 0 is the null
    // transform. glyf/loca are special: 0 means WOFF2's glyf transform,
    // while 3 is their null transform.
    let transformVersion = 0
    if ((e.tag === 'glyf' || e.tag === 'loca') && e.transformLength !== undefined) {
      transformVersion = 0
    }
    else if (e.tag === 'glyf' || e.tag === 'loca') {
      transformVersion = 3
    }
    const flags = kt < 0 ? (transformVersion << 6) | 0x3F : (kt | (transformVersion << 6))
    dirBytes.push(flags)
    if (kt < 0) {
      for (let i = 0; i < 4; i++) dirBytes.push(e.tag.charCodeAt(i))
    }
    writeBase128(e.origLength, dirBytes)
    // transformLength is present only when a non-null transform is applied.
    if (e.transformLength !== undefined)
      writeBase128(e.transformLength, dirBytes)
  }

  const headerSize = 48
  const dirSize = dirBytes.length
  const compressedSize = compressed.length
  const unpaddedTotalSize = headerSize + dirSize + compressedSize
  const totalSize = unpaddedTotalSize + pad4(unpaddedTotalSize)

  // totalSfntSize for WOFF2 header: 12 + numTables*16 + padded(origLength)
  let totalSfntSize = 12 + numTables * 16
  for (const e of entries) totalSfntSize += (e.origLength + 3) & ~3

  const out = new ArrayBuffer(totalSize)
  const writer = new Writer(out)
  writer.writeUint32(WOFF2_SIGNATURE)
  writer.writeUint32(sfntVersion)
  writer.writeUint32(totalSize)
  writer.writeUint16(numTables)
  writer.writeUint16(0) // reserved
  writer.writeUint32(totalSfntSize)
  writer.writeUint32(compressedSize)
  writer.writeUint16(1) // majorVersion
  writer.writeUint16(0) // minorVersion
  writer.writeUint32(0) // metaOffset
  writer.writeUint32(0) // metaLength
  writer.writeUint32(0) // metaOrigLength
  writer.writeUint32(0) // privOffset
  writer.writeUint32(0) // privLength

  writer.writeBytes(Uint8Array.from(dirBytes))
  writer.writeBytes(compressed)
  return new Uint8Array(out)
}

const TTC_FLAVOR = 0x74746366 // 'ttcf'
const WOFF2_HEADER_SIZE = 48

/**
 * Decode a WOFF2 buffer to a TTF/OTF byte array using the given Brotli
 * decompressor.
 */
export async function decodeWOFF2Native(woff2Buffer: ArrayBuffer | Uint8Array, decompress?: BrotliDecompressor): Promise<Uint8Array> {
  const br = decompress ?? await getDefaultDecompressor()
  if (!br)
    throw new Error('No Brotli decoder available — pass a decompressor or call setBrotli()')

  const buf = woff2Buffer instanceof Uint8Array
    ? woff2Buffer
    : new Uint8Array(woff2Buffer)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)

  if (buf.length < WOFF2_HEADER_SIZE || view.getUint32(0, false) !== WOFF2_SIGNATURE)
    throw new Error('not a WOFF2 font')
  const sfntVersion = view.getUint32(4, false)
  if (sfntVersion === TTC_FLAVOR)
    throw new Error('WOFF2 font collections (ttcf) are not supported')
  /* length */ view.getUint32(8, false)
  const numTables = view.getUint16(12, false)
  if (numTables === 0)
    throw new Error('WOFF2 font has no tables')
  /* reserved */ view.getUint16(14, false)
  /* totalSfntSize */ view.getUint32(16, false)
  const totalCompressedSize = view.getUint32(20, false)
  /* majorVersion */ view.getUint16(24, false)
  /* minorVersion */ view.getUint16(26, false)
  /* metaOffset */ view.getUint32(28, false)
  /* metaLength */ view.getUint32(32, false)
  /* metaOrigLength */ view.getUint32(36, false)
  /* privOffset */ view.getUint32(40, false)
  /* privLength */ view.getUint32(44, false)

  // Parse the table directory. Tables sit in the decompressed stream in
  // directory order, each taking transformLength bytes (origLength when
  // the table is not transformed).
  interface TableEntry {
    tag: string
    transformLength: number
    transformVersion: number
    streamOffset: number
    /** Reconstructed bytes, when they differ from the stream's. */
    data?: Uint8Array
  }
  let cursor = WOFF2_HEADER_SIZE
  let streamLength = 0
  const entries: TableEntry[] = []
  for (let i = 0; i < numTables; i++) {
    if (cursor >= buf.length)
      throw new Error('WOFF2 table directory is truncated')
    const flags = buf[cursor++]
    const tableIdx = flags & 0x3F
    const transformVersion = (flags >> 6) & 0x03
    let tag: string
    if (tableIdx === 0x3F) {
      if (cursor + 4 > buf.length)
        throw new Error('WOFF2 table directory is truncated')
      tag = String.fromCharCode(buf[cursor], buf[cursor + 1], buf[cursor + 2], buf[cursor + 3])
      cursor += 4
    }
    else {
      tag = WOFF2_KNOWN_TABLES[tableIdx]
    }
    const { value: origLength, next } = readBase128(buf, cursor)
    cursor = next
    // transformLength is in the file only for a transformed table. For
    // glyf and loca version 0 IS the transform and 3 the null transform;
    // for every other table 0 is the null transform.
    const isGlyfOrLoca = tag === 'glyf' || tag === 'loca'
    const isTransformed = isGlyfOrLoca ? transformVersion !== 3 : transformVersion !== 0
    let transformLength = origLength
    if (isTransformed) {
      const { value, next: afterLength } = readBase128(buf, cursor)
      transformLength = value
      cursor = afterLength
    }
    const supported = isGlyfOrLoca
      ? transformVersion === 0 || transformVersion === 3
      : transformVersion === 0 || (tag === 'hmtx' && transformVersion === 1)
    if (!supported)
      throw new Error(`Unsupported WOFF2 transform version ${transformVersion} for table '${tag}'`)
    entries.push({ tag, transformLength, transformVersion, streamOffset: streamLength })
    streamLength += transformLength
  }

  // Decompress the table stream
  if (cursor + totalCompressedSize > buf.length)
    throw new Error('WOFF2 compressed data is truncated')
  const compressed = buf.subarray(cursor, cursor + totalCompressedSize)
  const maybe = br(compressed)
  const decompressed = maybe instanceof Promise ? await maybe : maybe
  if (decompressed.length < streamLength)
    throw new Error('WOFF2 table data is shorter than the table directory says')

  const streamBytes = (e: TableEntry): Uint8Array => decompressed.subarray(e.streamOffset, e.streamOffset + e.transformLength)
  const find = (tag: string): TableEntry | undefined => entries.find(e => e.tag === tag)
  const glyfEntry = find('glyf')
  const locaEntry = find('loca')
  const headEntry = find('head')

  // Undo the glyf/loca transform. The two tables are transformed together
  // or not at all, and the transformed loca is empty: it is rebuilt here.
  const glyfIsTransformed = glyfEntry?.transformVersion === 0
  const locaIsTransformed = locaEntry?.transformVersion === 0
  if (glyfIsTransformed !== locaIsTransformed)
    throw new Error('WOFF2 glyf and loca tables must be transformed together')
  let glyfTransform: ReturnType<typeof decodeGlyfTransform> | null = null
  if (glyfEntry && locaEntry && glyfIsTransformed) {
    if (locaEntry.transformLength !== 0)
      throw new Error('WOFF2 transformed loca table must be empty')
    glyfTransform = decodeGlyfTransform(streamBytes(glyfEntry))
    glyfEntry.data = glyfTransform.glyf
    locaEntry.data = glyfTransform.loca
  }

  // head: checkSumAdjustment is recomputed below, and indexToLocFormat has
  // to name the format of the loca table that was just rebuilt.
  if (headEntry) {
    const head = streamBytes(headEntry).slice()
    if (head.length >= 54) {
      head[8] = head[9] = head[10] = head[11] = 0
      if (glyfTransform) {
        head[50] = 0
        head[51] = glyfTransform.indexFormat
      }
    }
    headEntry.data = head
  }

  // Undo the hmtx transform, which drops left side bearings that equal the
  // glyph's xMin.
  const hmtxEntry = find('hmtx')
  if (hmtxEntry && hmtxEntry.transformVersion === 1) {
    const hheaEntry = find('hhea')
    const hhea = hheaEntry ? streamBytes(hheaEntry) : null
    if (!hhea || hhea.length < 36)
      throw new Error('WOFF2 hmtx transform needs an hhea table')
    const numberOfHMetrics = (hhea[34] << 8) | hhea[35]
    let numGlyphs: number
    let xMins: Int16Array
    if (glyfTransform) {
      numGlyphs = glyfTransform.numGlyphs
      xMins = glyfTransform.xMins
    }
    else {
      const maxpEntry = find('maxp')
      const maxp = maxpEntry ? streamBytes(maxpEntry) : null
      if (!glyfEntry || !locaEntry || !headEntry?.data || headEntry.data.length < 54 || !maxp || maxp.length < 6)
        throw new Error('WOFF2 hmtx transform needs glyf, loca, head and maxp tables')
      numGlyphs = (maxp[4] << 8) | maxp[5]
      const indexFormat = (headEntry.data[50] << 8) | headEntry.data[51]
      xMins = readGlyfXMins(streamBytes(glyfEntry), streamBytes(locaEntry), indexFormat, numGlyphs)
    }
    hmtxEntry.data = decodeHmtxTransform(streamBytes(hmtxEntry), numGlyphs, numberOfHMetrics, xMins)
  }

  // Assemble the sfnt: tables in directory order, records sorted by tag.
  const tables = entries.map(e => e.data ?? streamBytes(e))
  const headerSize = 12 + numTables * 16
  let outCursor = headerSize
  const offsets: number[] = []
  for (const table of tables) {
    offsets.push(outCursor)
    outCursor += table.length
    outCursor = (outCursor + 3) & ~3
  }
  const totalSize = outCursor
  const out = new ArrayBuffer(totalSize)
  const ov = new DataView(out)
  const dstView = new Uint8Array(out)
  for (let i = 0; i < tables.length; i++)
    dstView.set(tables[i], offsets[i])

  ov.setUint32(0, sfntVersion, false)
  const entrySelector = Math.floor(Math.log2(numTables))
  const searchRange = 16 * (2 ** entrySelector)
  ov.setUint16(4, numTables, false)
  ov.setUint16(6, searchRange, false)
  ov.setUint16(8, entrySelector, false)
  ov.setUint16(10, numTables * 16 - searchRange, false)

  const sortedIdx = entries
    .map((e, i) => ({ tag: e.tag, i }))
    .sort((a, b) => a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0)
    .map(x => x.i)

  for (let k = 0; k < sortedIdx.length; k++) {
    const i = sortedIdx[k]
    const recOff = 12 + k * 16
    for (let j = 0; j < 4; j++)
      ov.setUint8(recOff + j, `${entries[i].tag}    `.charCodeAt(j))
    ov.setUint32(recOff + 4, checkSum(out, offsets[i], tables[i].length), false)
    ov.setUint32(recOff + 8, offsets[i], false)
    ov.setUint32(recOff + 12, tables[i].length, false)
  }

  // head.checkSumAdjustment makes the whole file sum to 0xB1B0AFBA.
  const headIndex = entries.findIndex(e => e.tag === 'head')
  if (headIndex >= 0 && tables[headIndex].length >= 12)
    ov.setUint32(offsets[headIndex] + 8, (0xB1B0AFBA - checkSum(out)) >>> 0, false)

  return dstView
}
