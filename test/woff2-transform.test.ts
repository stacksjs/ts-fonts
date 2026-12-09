import type { Glyph } from '../src'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { describe, expect, it } from 'bun:test'
import { decodeWOFF2Native, encodeWOFF2Native, TTFReader } from '../src'
import { Reader } from '../src/io/reader'
import { readGlyf } from '../src/ttf/tables/glyf'
import {
  decodeGlyfTransform,
  decodeHmtxTransform,
  decodeTriplet,
  encodeGlyfTransform,
  encodeTriplet,
  read255UInt16,
  tripletDataLength,
  write255UInt16,
} from '../src/woff2/transform'

const FIXTURES = join(import.meta.dir, 'fixtures')

function loadBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)))
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function uint16(value: number): number[] {
  return [(value >> 8) & 0xFF, value & 0xFF]
}

function uint32(value: number): number[] {
  return [(value >>> 24) & 0xFF, (value >>> 16) & 0xFF, (value >>> 8) & 0xFF, value & 0xFF]
}

/** Tables of an sfnt, in directory order. */
function sfntTables(font: Uint8Array): Array<{ tag: string, data: Uint8Array }> {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength)
  const tables: Array<{ tag: string, data: Uint8Array }> = []
  for (let i = 0; i < view.getUint16(4, false); i++) {
    const record = 12 + i * 16
    const tag = String.fromCharCode(font[record], font[record + 1], font[record + 2], font[record + 3])
    const offset = view.getUint32(record + 8, false)
    tables.push({ tag, data: font.subarray(offset, offset + view.getUint32(record + 12, false)) })
  }
  return tables
}

function tableOf(font: Uint8Array, tag: string): Uint8Array {
  const table = sfntTables(font).find(t => t.tag === tag)
  if (!table)
    throw new Error(`no ${tag} table`)
  return table.data
}

/** A bare sfnt holding the given tables (no checksums; the transform ignores them). */
function buildSfnt(tables: Record<string, Uint8Array>): Uint8Array {
  const tags = Object.keys(tables).sort()
  let size = 12 + tags.length * 16
  const offsets: number[] = []
  for (const tag of tags) {
    offsets.push(size)
    size += (tables[tag].length + 3) & ~3
  }
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x00010000, false)
  view.setUint16(4, tags.length, false)
  tags.forEach((tag, i) => {
    const record = 12 + i * 16
    for (let j = 0; j < 4; j++) out[record + j] = tag.charCodeAt(j)
    view.setUint32(record + 8, offsets[i], false)
    view.setUint32(record + 12, tables[tag].length, false)
    out.set(tables[tag], offsets[i])
  })
  return out
}

interface TransformStreams {
  indexFormat: number
  nContours: number[]
  nPoints: number[]
  flags: number[]
  glyph: number[]
  composite: number[]
  bboxBitmap: number[]
  bboxes: number[]
  instructions: number[]
  overlapBitmap?: number[]
}

/** Lay out a transformed glyf table by hand, straight from spec section 5.1. */
function buildTransform(s: TransformStreams): Uint8Array {
  const nContourStream = s.nContours.flatMap(n => uint16(n & 0xFFFF))
  const bboxStream = [...s.bboxBitmap, ...s.bboxes]
  return Uint8Array.from([
    ...uint16(0), // reserved
    ...uint16(s.overlapBitmap ? 1 : 0), // optionFlags
    ...uint16(s.nContours.length),
    ...uint16(s.indexFormat),
    ...uint32(nContourStream.length),
    ...uint32(s.nPoints.length),
    ...uint32(s.flags.length),
    ...uint32(s.glyph.length),
    ...uint32(s.composite.length),
    ...uint32(bboxStream.length),
    ...uint32(s.instructions.length),
    ...nContourStream,
    ...s.nPoints,
    ...s.flags,
    ...s.glyph,
    ...s.composite,
    ...bboxStream,
    ...s.instructions,
    ...(s.overlapBitmap ?? []),
  ])
}

function parseGlyphs(glyf: Uint8Array, loca: Uint8Array, indexFormat: number): Glyph[] {
  const view = new DataView(loca.buffer, loca.byteOffset, loca.byteLength)
  const offsets: number[] = []
  const count = loca.length / (indexFormat === 0 ? 2 : 4)
  for (let i = 0; i < count; i++)
    offsets.push(indexFormat === 0 ? view.getUint16(i * 2, false) * 2 : view.getUint32(i * 4, false))
  return readGlyf(new Reader(toArrayBuffer(glyf)), 0, offsets)
}

/** Everything a glyph says, so two fonts can be compared glyph for glyph. */
function glyphShape(glyph: Glyph): unknown {
  return {
    contours: glyph.contours ?? null,
    components: glyph.glyfs ?? null,
    instructions: glyph.instructions ?? null,
    bbox: [glyph.xMin, glyph.yMin, glyph.xMax, glyph.yMax],
    advanceWidth: glyph.advanceWidth,
    leftSideBearing: glyph.leftSideBearing,
  }
}

function expectSameGlyphs(actual: Glyph[], expected: Glyph[]): void {
  expect(actual.length).toBe(expected.length)
  const different: number[] = []
  for (let i = 0; i < expected.length; i++) {
    if (JSON.stringify(glyphShape(actual[i])) !== JSON.stringify(glyphShape(expected[i])))
      different.push(i)
  }
  expect(different).toEqual([])
}

function readFont(bytes: Uint8Array): ReturnType<TTFReader['read']> {
  return new TTFReader().read(toArrayBuffer(bytes))
}

/**
 * Glyphs read straight from a font's glyf + loca bytes. Unlike TTFReader's
 * default this keeps instructions, so hinted fonts are compared in full.
 */
function rawGlyphs(font: Uint8Array): Glyph[] {
  const head = tableOf(font, 'head')
  return parseGlyphs(tableOf(font, 'glyf'), tableOf(font, 'loca'), (head[50] << 8) | head[51])
}

// ---------------------------------------------------------------------------

describe('WOFF2 255UInt16', () => {
  it('reads every form the spec allows', () => {
    expect(read255UInt16(Uint8Array.of(0), 0)).toEqual({ value: 0, next: 1 })
    expect(read255UInt16(Uint8Array.of(252), 0)).toEqual({ value: 252, next: 1 })
    // 255 is oneMoreByteCode1 (+253); 254 is oneMoreByteCode2 (+506).
    expect(read255UInt16(Uint8Array.of(255, 0), 0)).toEqual({ value: 253, next: 2 })
    expect(read255UInt16(Uint8Array.of(255, 253), 0)).toEqual({ value: 506, next: 2 })
    expect(read255UInt16(Uint8Array.of(254, 0), 0)).toEqual({ value: 506, next: 2 })
    expect(read255UInt16(Uint8Array.of(254, 255), 0)).toEqual({ value: 761, next: 2 })
    expect(read255UInt16(Uint8Array.of(253, 1, 250), 0)).toEqual({ value: 506, next: 3 })
    expect(read255UInt16(Uint8Array.of(9, 253, 0xFF, 0xFF), 1)).toEqual({ value: 65535, next: 4 })
  })

  it('writes the shortest form', () => {
    const cases: Array<[number, number[]]> = [
      [0, [0]],
      [252, [252]],
      [253, [255, 0]],
      [505, [255, 252]],
      [506, [254, 0]],
      [761, [254, 255]],
      [762, [253, 2, 250]],
      [65535, [253, 255, 255]],
    ]
    for (const [value, bytes] of cases) {
      const out: number[] = []
      write255UInt16(value, out)
      expect(out).toEqual(bytes)
      expect(read255UInt16(Uint8Array.from(out), 0).value).toBe(value)
    }
  })

  it('refuses a truncated value', () => {
    expect(() => read255UInt16(Uint8Array.of(253, 1), 0)).toThrow(/truncated/)
    expect(() => read255UInt16(Uint8Array.of(255), 0)).toThrow(/truncated/)
  })
})

describe('WOFF2 triplet coordinate coding', () => {
  /**
   * The spec's "Triplet Encoding" table (section 5.2), generated row by
   * row the way the table is laid out, independently of the library's
   * arithmetic: bits of x, bits of y, and the delta added to each.
   */
  interface Row { xBits: number, yBits: number, deltaX: number, deltaY: number, xSign: number, ySign: number }
  function specRow(index: number): Row {
    const sign = (bit: number): number => bit ? 1 : -1
    if (index < 10)
      return { xBits: 0, yBits: 8, deltaX: 0, deltaY: 256 * Math.floor(index / 2), xSign: 0, ySign: sign(index & 1) }
    if (index < 20)
      return { xBits: 8, yBits: 0, deltaX: 256 * Math.floor((index - 10) / 2), deltaY: 0, xSign: sign(index & 1), ySign: 0 }
    const xSign = sign(index & 1)
    const ySign = sign(index & 2)
    if (index < 84) {
      const group = Math.floor((index - 20) / 4) // 16 groups of 4 sign rows
      return { xBits: 4, yBits: 4, deltaX: 1 + 16 * Math.floor(group / 4), deltaY: 1 + 16 * (group % 4), xSign, ySign }
    }
    if (index < 120) {
      const group = Math.floor((index - 84) / 4) // 9 groups of 4 sign rows
      return { xBits: 8, yBits: 8, deltaX: 1 + 256 * Math.floor(group / 3), deltaY: 1 + 256 * (group % 3), xSign, ySign }
    }
    if (index < 124)
      return { xBits: 12, yBits: 12, deltaX: 0, deltaY: 0, xSign, ySign }
    return { xBits: 16, yBits: 16, deltaX: 0, deltaY: 0, xSign, ySign }
  }

  /** Read x then y, most significant bit first, as the spec packs them. */
  function specDecode(index: number, data: number[]): { dx: number, dy: number, size: number } {
    const row = specRow(index)
    let bits = 0n
    for (const byte of data) bits = (bits << 8n) | BigInt(byte)
    const totalBits = row.xBits + row.yBits
    bits >>= BigInt(data.length * 8 - totalBits)
    const x = Number(bits >> BigInt(row.yBits))
    const y = Number(bits & ((1n << BigInt(row.yBits)) - 1n))
    return {
      dx: row.xBits ? row.xSign * (x + row.deltaX) : 0,
      dy: row.yBits ? row.ySign * (y + row.deltaY) : 0,
      size: totalBits / 8,
    }
  }

  it('uses 1, 2, 3 or 4 data bytes by flag range', () => {
    for (let flag = 0; flag < 256; flag++) {
      const index = flag & 0x7F
      const expected = index < 84 ? 1 : index < 120 ? 2 : index < 124 ? 3 : 4
      expect(tripletDataLength(flag)).toBe(expected)
      expect(specDecode(index, [0, 0, 0, 0]).size).toBe(expected)
    }
  })

  it('decodes all 128 rows of the spec table', () => {
    const patterns = [
      [0x00, 0x00, 0x00, 0x00],
      [0xFF, 0xFF, 0xFF, 0xFF],
      [0x12, 0x34, 0x56, 0x78],
      [0xA5, 0x0F, 0xF0, 0x5A],
      [0x80, 0x01, 0x7F, 0xFE],
    ]
    for (let index = 0; index < 128; index++) {
      for (const pattern of patterns) {
        const size = tripletDataLength(index)
        const expected = specDecode(index, pattern.slice(0, size))
        // Leading and trailing junk proves only this triplet's bytes are read.
        const data = Uint8Array.from([0xEE, ...pattern.slice(0, size), 0xEE])
        for (const offCurve of [0, 0x80]) {
          const point = decodeTriplet(index | offCurve, data, 1)
          expect({ index, dx: point.dx, dy: point.dy }).toEqual({ index, dx: expected.dx, dy: expected.dy })
          expect(point.onCurve).toBe(offCurve === 0)
          expect(point.next).toBe(1 + size)
        }
      }
    }
  })

  it('pins one point per flag range, both signs', () => {
    const cases: Array<{ flag: number, data: number[], dx: number, dy: number }> = [
      // 0..9: dx = 0, 8-bit dy
      { flag: 0, data: [5], dx: 0, dy: -5 },
      { flag: 1, data: [5], dx: 0, dy: 5 },
      { flag: 2, data: [0], dx: 0, dy: -256 },
      { flag: 8, data: [255], dx: 0, dy: -1279 },
      { flag: 9, data: [255], dx: 0, dy: 1279 },
      // 10..19: dy = 0, 8-bit dx
      { flag: 10, data: [5], dx: -5, dy: 0 },
      { flag: 11, data: [5], dx: 5, dy: 0 },
      { flag: 13, data: [0], dx: 256, dy: 0 },
      { flag: 18, data: [255], dx: -1279, dy: 0 },
      { flag: 19, data: [255], dx: 1279, dy: 0 },
      // 20..83: two nibbles
      { flag: 20, data: [0x00], dx: -1, dy: -1 },
      { flag: 21, data: [0x00], dx: 1, dy: -1 },
      { flag: 22, data: [0x00], dx: -1, dy: 1 },
      { flag: 23, data: [0x00], dx: 1, dy: 1 },
      { flag: 23, data: [0x2B], dx: 3, dy: 12 },
      { flag: 24, data: [0x00], dx: -1, dy: -17 },
      { flag: 36, data: [0x00], dx: -17, dy: -1 },
      { flag: 80, data: [0xFF], dx: -64, dy: -64 },
      { flag: 83, data: [0xFF], dx: 64, dy: 64 },
      // 84..119: two bytes
      { flag: 84, data: [0, 0], dx: -1, dy: -1 },
      { flag: 85, data: [0, 0], dx: 1, dy: -1 },
      { flag: 86, data: [0, 0], dx: -1, dy: 1 },
      { flag: 87, data: [64, 63], dx: 65, dy: 64 },
      { flag: 88, data: [0, 0], dx: -1, dy: -257 },
      { flag: 96, data: [0, 0], dx: -257, dy: -1 },
      { flag: 116, data: [255, 255], dx: -768, dy: -768 },
      { flag: 119, data: [255, 255], dx: 768, dy: 768 },
      // 120..123: two 12-bit values in three bytes
      { flag: 120, data: [0x12, 0x34, 0x56], dx: -0x123, dy: -0x456 },
      { flag: 121, data: [0x12, 0x34, 0x56], dx: 0x123, dy: -0x456 },
      { flag: 122, data: [0x12, 0x34, 0x56], dx: -0x123, dy: 0x456 },
      { flag: 123, data: [0xFF, 0xFF, 0xFF], dx: 4095, dy: 4095 },
      // 124..127: two 16-bit values
      { flag: 124, data: [0x12, 0x34, 0x56, 0x78], dx: -0x1234, dy: -0x5678 },
      { flag: 125, data: [0x12, 0x34, 0x56, 0x78], dx: 0x1234, dy: -0x5678 },
      { flag: 126, data: [0x12, 0x34, 0x56, 0x78], dx: -0x1234, dy: 0x5678 },
      { flag: 127, data: [0xFF, 0xFF, 0xFF, 0xFF], dx: 65535, dy: 65535 },
    ]
    for (const c of cases) {
      const on = decodeTriplet(c.flag, Uint8Array.from(c.data), 0)
      expect({ flag: c.flag, dx: on.dx, dy: on.dy, onCurve: on.onCurve }).toEqual({ flag: c.flag, dx: c.dx, dy: c.dy, onCurve: true })
      // Bit 7 SET means off-curve.
      expect(decodeTriplet(c.flag | 0x80, Uint8Array.from(c.data), 0).onCurve).toBe(false)
    }
  })

  it('encodes the boundary values into the shortest row', () => {
    const cases: Array<{ dx: number, dy: number, flag: number, data: number[] }> = [
      { dx: 0, dy: 0, flag: 1, data: [0] },
      { dx: 0, dy: -1, flag: 0, data: [1] },
      { dx: 0, dy: 1279, flag: 9, data: [255] },
      { dx: 0, dy: -1279, flag: 8, data: [255] },
      { dx: 0, dy: 1280, flag: 123, data: [0x00, 0x05, 0x00] },
      { dx: 1279, dy: 0, flag: 19, data: [255] },
      { dx: -1279, dy: 0, flag: 18, data: [255] },
      { dx: 1280, dy: 0, flag: 123, data: [0x50, 0x00, 0x00] },
      { dx: 1, dy: 1, flag: 23, data: [0x00] },
      { dx: 64, dy: 64, flag: 83, data: [0xFF] },
      { dx: -64, dy: -64, flag: 80, data: [0xFF] },
      { dx: 65, dy: 64, flag: 87, data: [64, 63] },
      { dx: 64, dy: 65, flag: 87, data: [63, 64] },
      { dx: -65, dy: 1, flag: 86, data: [64, 0] },
      { dx: 768, dy: 768, flag: 119, data: [255, 255] },
      { dx: -768, dy: 768, flag: 118, data: [255, 255] },
      { dx: 769, dy: 768, flag: 123, data: [0x30, 0x13, 0x00] },
      { dx: 768, dy: -769, flag: 121, data: [0x30, 0x03, 0x01] },
      { dx: 4095, dy: 4095, flag: 123, data: [0xFF, 0xFF, 0xFF] },
      { dx: -4095, dy: -4095, flag: 120, data: [0xFF, 0xFF, 0xFF] },
      { dx: 4096, dy: 1, flag: 127, data: [0x10, 0x00, 0x00, 0x01] },
      { dx: -4096, dy: -4096, flag: 124, data: [0x10, 0x00, 0x10, 0x00] },
      { dx: 1, dy: -4096, flag: 125, data: [0x00, 0x01, 0x10, 0x00] },
      { dx: 65535, dy: -65535, flag: 125, data: [0xFF, 0xFF, 0xFF, 0xFF] },
    ]
    for (const c of cases) {
      for (const onCurve of [true, false]) {
        const flags: number[] = []
        const data: number[] = []
        encodeTriplet(c.dx, c.dy, onCurve, flags, data)
        expect({ dx: c.dx, dy: c.dy, flags, data }).toEqual({ dx: c.dx, dy: c.dy, flags: [c.flag | (onCurve ? 0 : 0x80)], data: c.data })
      }
    }
  })

  it('round-trips every boundary delta in both signs', () => {
    const magnitudes = [0, 1, 2, 15, 16, 17, 63, 64, 65, 66, 255, 256, 257, 767, 768, 769, 770, 1023, 1024, 1279, 1280, 1281, 4094, 4095, 4096, 4097, 32767, 32768, 65535]
    const values = [...new Set(magnitudes.flatMap(m => [m, -m]))]
    for (const dx of values) {
      for (const dy of values) {
        for (const onCurve of [true, false]) {
          const flags: number[] = []
          const data: number[] = []
          encodeTriplet(dx, dy, onCurve, flags, data)
          expect(flags.length).toBe(1)
          expect(data.length).toBe(tripletDataLength(flags[0]))
          expect(data.every(byte => byte >= 0 && byte <= 255)).toBe(true)
          const point = decodeTriplet(flags[0], Uint8Array.from(data), 0)
          expect({ dx: point.dx, dy: point.dy, onCurve: point.onCurve }).toEqual({ dx, dy, onCurve })
          // And the spec table agrees with what was written.
          const spec = specDecode(flags[0] & 0x7F, data)
          expect({ dx: spec.dx, dy: spec.dy }).toEqual({ dx, dy })
        }
      }
    }
  })

  it('refuses a delta that does not fit in 16 bits', () => {
    const sink: number[] = []
    expect(() => encodeTriplet(65536, 0, true, sink, sink)).toThrow(RangeError)
    expect(() => encodeTriplet(0, -65536, true, sink, sink)).toThrow(RangeError)
    expect(sink).toEqual([])
  })

  it('refuses to read past the glyph stream', () => {
    expect(() => decodeTriplet(127, Uint8Array.of(1, 2, 3), 0)).toThrow(/truncated/)
  })
})

describe('WOFF2 glyf transform: hand-built streams', () => {
  // Four glyphs: a simple triangle, an empty glyph, a composite with
  // instructions, and a hinted simple glyph with an explicit bounding box
  // and the overlap flag. Every byte below is written out from the spec.
  const componentA = [
    ...uint16(0x002B), // ARG_1_AND_2_ARE_WORDS | ARGS_ARE_XY_VALUES | WE_HAVE_A_SCALE | MORE_COMPONENTS
    ...uint16(0), // glyphIndex
    ...uint16(-300 & 0xFFFF),
    ...uint16(20),
    ...uint16(0x2000), // scale 0.5
  ]
  const componentB = [
    ...uint16(0x0182), // ARGS_ARE_XY_VALUES | WE_HAVE_A_TWO_BY_TWO | WE_HAVE_INSTRUCTIONS
    ...uint16(3), // glyphIndex
    10,
    -5 & 0xFF,
    ...uint16(0x4000),
    ...uint16(0),
    ...uint16(0),
    ...uint16(0x4000),
  ]
  const compositeInstructions = [0xB0, 0x01, 0x2B]
  const simpleInstructions = [0x4B, 0x4C]
  const compositeBbox = [-300, -5, 110, 80].flatMap(v => uint16(v & 0xFFFF))
  const explicitBbox = [-2001, -1500, 3000, 2500].flatMap(v => uint16(v & 0xFFFF))

  const streams: TransformStreams = {
    indexFormat: 0,
    nContours: [1, 0, -1, 2],
    nPoints: [3, 3, 3],
    flags: [
      // glyph 0: (0,0) on, (+100,0) on, (-50,+80) off
      1,
      11,
      0x80 | 86,
      // glyph 3: (+10,+10), (0,+490), (+390,0) off, (-2400,-2000), (+5000,+4000), (0,-4000)
      23,
      3,
      0x80 | 13,
      120,
      127,
      121,
    ],
    glyph: [
      0,
      100,
      49,
      79,
      0, // glyph 0: no instructions
      3, // glyph 2: three instruction bytes
      0x99,
      234,
      134,
      150,
      7,
      208,
      19,
      136,
      15,
      160,
      0,
      15,
      160,
      2, // glyph 3: two instruction bytes
    ],
    composite: [...componentA, ...componentB],
    bboxBitmap: [0x30, 0, 0, 0], // glyphs 2 and 3
    bboxes: [...compositeBbox, ...explicitBbox],
    instructions: [...compositeInstructions, ...simpleInstructions],
    overlapBitmap: [0x10], // glyph 3
  }

  function locaOffsets(loca: Uint8Array, indexFormat: number): number[] {
    const view = new DataView(loca.buffer, loca.byteOffset, loca.byteLength)
    const offsets: number[] = []
    for (let i = 0; i < loca.length / (indexFormat === 0 ? 2 : 4); i++)
      offsets.push(indexFormat === 0 ? view.getUint16(i * 2, false) * 2 : view.getUint32(i * 4, false))
    return offsets
  }

  it('reconstructs simple, empty and composite glyphs', () => {
    const decoded = decodeGlyfTransform(buildTransform(streams))
    expect(decoded.indexFormat).toBe(0)
    expect(decoded.numGlyphs).toBe(4)
    const offsets = locaOffsets(decoded.loca, 0)
    // 20-byte triangle, a zero-length empty glyph, the composite padded
    // from 39 to 40 bytes.
    expect(offsets.slice(0, 4)).toEqual([0, 20, 20, 60])
    expect(offsets[4]).toBe(decoded.glyf.length)

    const glyphs = parseGlyphs(decoded.glyf, decoded.loca, 0)
    expect(glyphs[0].contours).toEqual([[
      { x: 0, y: 0, onCurve: true },
      { x: 100, y: 0, onCurve: true },
      { x: 50, y: 80, onCurve: false },
    ]])
    // No explicit box for glyph 0: it comes from the points.
    expect([glyphs[0].xMin, glyphs[0].yMin, glyphs[0].xMax, glyphs[0].yMax]).toEqual([0, 0, 100, 80])
    expect(glyphs[1].contours).toEqual([])

    expect(glyphs[2].compound).toBe(true)
    expect(glyphs[2].glyfs?.map(g => g.glyphIndex)).toEqual([0, 3])
    expect(glyphs[2].glyfs?.[0].transform).toEqual({ a: 0.5, b: 0, c: 0, d: 0.5, e: -300, f: 20 })
    expect(glyphs[2].glyfs?.[1].transform).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 10, f: -5 })
    expect(glyphs[2].instructions).toEqual(compositeInstructions)
    // Negative composite boxes are signed.
    expect([glyphs[2].xMin, glyphs[2].yMin, glyphs[2].xMax, glyphs[2].yMax]).toEqual([-300, -5, 110, 80])

    // The glyph after the composite still finds its own instructions.
    expect(glyphs[3].instructions).toEqual(simpleInstructions)
    expect(glyphs[3].contours).toEqual([
      [
        { x: 10, y: 10, onCurve: true },
        { x: 10, y: 500, onCurve: true },
        { x: 400, y: 500, onCurve: false },
      ],
      [
        { x: -2000, y: -1500, onCurve: true },
        { x: 3000, y: 2500, onCurve: true },
        { x: 3000, y: -1500, onCurve: true },
      ],
    ])
    expect([glyphs[3].xMin, glyphs[3].yMin, glyphs[3].xMax, glyphs[3].yMax]).toEqual([-2001, -1500, 3000, 2500])
    expect(Array.from(decoded.xMins)).toEqual([0, 0, -300, -2001])
  })

  it('writes composite records and instructions byte for byte', () => {
    const decoded = decodeGlyfTransform(buildTransform(streams))
    expect(Array.from(decoded.glyf.subarray(20, 60))).toEqual([
      0xFF,
      0xFF,
      ...compositeBbox,
      ...componentA,
      ...componentB,
      ...uint16(compositeInstructions.length),
      ...compositeInstructions,
      0, // padding to an even offset
    ])
    expect(Array.from(decoded.glyf.subarray(0, 20))).toEqual([
      ...uint16(1),
      ...uint16(0),
      ...uint16(0),
      ...uint16(100),
      ...uint16(80),
      ...uint16(2), // endPtsOfContours
      ...uint16(0), // instructionLength
      0x31, // on curve, x same, y same
      0x33, // on curve, x short positive, y same
      0x26, // off curve, x short negative, y short positive
      100,
      50,
      80,
    ])
  })

  it('carries the overlapSimpleBitmap into the first flag', () => {
    const decoded = decodeGlyfTransform(buildTransform(streams))
    // glyph 3: header 10 + two endPts 4 + instructionLength 2 + two instructions
    const firstFlag = decoded.glyf[60 + 10 + 4 + 2 + 2]
    expect(firstFlag & 0x40).toBe(0x40)
    const withoutBitmap = decodeGlyfTransform(buildTransform({ ...streams, overlapBitmap: undefined }))
    expect(withoutBitmap.glyf[60 + 10 + 4 + 2 + 2] & 0x40).toBe(0)
  })

  it('pads glyphs to 4 bytes for long loca, 2 for short', () => {
    const long = decodeGlyfTransform(buildTransform({ ...streams, indexFormat: 1 }))
    expect(long.indexFormat).toBe(1)
    expect(long.loca.length).toBe(5 * 4)
    const offsets = locaOffsets(long.loca, 1)
    expect(offsets.slice(0, 4)).toEqual([0, 20, 20, 60])
    expect(offsets.every(offset => offset % 4 === 0)).toBe(true)
    const short = decodeGlyfTransform(buildTransform(streams))
    expectSameGlyphs(parseGlyphs(long.glyf, long.loca, 1), parseGlyphs(short.glyf, short.loca, 0))

    // A 21-byte glyph: one point more than the triangle.
    const odd = decodeGlyfTransform(buildTransform({
      indexFormat: 0,
      nContours: [1, 1],
      nPoints: [1, 1],
      flags: [23, 23],
      glyph: [0x00, 0, 0x00, 0],
      composite: [],
      bboxBitmap: [0, 0, 0, 0],
      bboxes: [],
      instructions: [],
    }))
    // 10 header + 2 endPts + 2 instructionLength + 1 flag + 1 x + 1 y = 17 -> 18
    expect(locaOffsets(odd.loca, 0)).toEqual([0, 18, 36])
  })

  it('encodes the rebuilt tables back to the same streams', () => {
    for (const indexFormat of [0, 1]) {
      const transform = buildTransform({ ...streams, indexFormat })
      const decoded = decodeGlyfTransform(transform)
      const head = new Uint8Array(54)
      head[51] = decoded.indexFormat
      const maxp = Uint8Array.from([0, 1, 0, 0, ...uint16(decoded.numGlyphs)])
      const font = buildSfnt({ head, maxp, glyf: decoded.glyf, loca: decoded.loca })
      expect(Array.from(encodeGlyfTransform(font))).toEqual(Array.from(transform))
      // An ArrayBuffer works as well as a view into one.
      expect(Array.from(encodeGlyfTransform(toArrayBuffer(font)))).toEqual(Array.from(transform))
    }
  })

  it('rejects what the spec says to reject', () => {
    // A composite glyph must carry its bounding box.
    expect(() => decodeGlyfTransform(buildTransform({ ...streams, bboxBitmap: [0x10, 0, 0, 0], bboxes: explicitBbox })))
      .toThrow(/composite glyph 2 has no bounding box/)
    // An empty glyph must not.
    expect(() => decodeGlyfTransform(buildTransform({ ...streams, bboxBitmap: [0x70, 0, 0, 0], bboxes: [...explicitBbox, ...compositeBbox, ...explicitBbox] })))
      .toThrow(/empty glyph 1 has an explicit bounding box/)
    // Streams that end early are an error, not garbage.
    expect(() => decodeGlyfTransform(buildTransform({ ...streams, instructions: compositeInstructions })))
      .toThrow(/instruction stream is truncated/)
    expect(() => decodeGlyfTransform(buildTransform({ ...streams, glyph: streams.glyph.slice(0, 10) })))
      .toThrow(/truncated/)
    expect(() => decodeGlyfTransform(buildTransform(streams).subarray(0, 60)))
      .toThrow(/stream sizes exceed the table length/)
  })
})

// ---------------------------------------------------------------------------

/** A WOFF2 file assembled table by table, so a test can set any transform. */
function buildWoff2(tables: Array<{ tag: string, version: number, data: Uint8Array, origLength?: number }>, flavor = 0x00010000): Uint8Array {
  const known = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep']
  const base128 = (value: number): number[] => {
    const bytes = [value & 0x7F]
    for (let v = value >>> 7; v > 0; v >>>= 7) bytes.unshift((v & 0x7F) | 0x80)
    return bytes
  }
  const directory: number[] = []
  const stream: number[] = []
  for (const table of tables) {
    const index = known.indexOf(table.tag)
    directory.push((table.version << 6) | (index < 0 ? 0x3F : index))
    if (index < 0)
      directory.push(...Array.from(table.tag, c => c.charCodeAt(0)))
    const isGlyfOrLoca = table.tag === 'glyf' || table.tag === 'loca'
    const transformed = isGlyfOrLoca ? table.version !== 3 : table.version !== 0
    directory.push(...base128(table.origLength ?? table.data.length))
    if (transformed)
      directory.push(...base128(table.data.length))
    stream.push(...table.data)
  }
  const compressed = new Uint8Array(brotliCompressSync(Uint8Array.from(stream)))
  const length = 48 + directory.length + compressed.length
  const out = new Uint8Array((length + 3) & ~3)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x774F4632, false)
  view.setUint32(4, flavor, false)
  view.setUint32(8, out.length, false)
  view.setUint16(12, tables.length, false)
  view.setUint32(20, compressed.length, false)
  view.setUint16(24, 1, false)
  out.set(directory, 48)
  out.set(compressed, 48 + directory.length)
  return out
}

/** Transform version of each table in a WOFF2 directory. */
function transformVersions(woff2: Uint8Array): Record<string, number> {
  const known = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill']
  const versions: Record<string, number> = {}
  let cursor = 48
  const skipBase128 = (): void => {
    while (woff2[cursor++] & 0x80) { /* continuation byte */ }
  }
  for (let i = 0; i < ((woff2[12] << 8) | woff2[13]); i++) {
    const flags = woff2[cursor++]
    let tag = known[flags & 0x3F]
    if ((flags & 0x3F) === 0x3F) {
      tag = String.fromCharCode(woff2[cursor], woff2[cursor + 1], woff2[cursor + 2], woff2[cursor + 3])
      cursor += 4
    }
    const version = flags >> 6
    skipBase128()
    if ((tag === 'glyf' || tag === 'loca') ? version !== 3 : version !== 0)
      skipBase128()
    versions[tag] = version
  }
  return versions
}

describe('WOFF2 hmtx transform', () => {
  const advances = [...uint16(500), ...uint16(620)]
  const xMins = [5, -7, 9, -11]

  function metrics(table: Uint8Array): number[] {
    const view = new DataView(table.buffer, table.byteOffset, table.byteLength)
    return [view.getUint16(0), view.getInt16(2), view.getUint16(4), view.getInt16(6), view.getInt16(8), view.getInt16(10)]
  }

  it('rebuilds omitted left side bearings from xMin', () => {
    // Both arrays omitted.
    expect(metrics(decodeHmtxTransform(Uint8Array.from([0x03, ...advances]), 4, 2, xMins)))
      .toEqual([500, 5, 620, -7, 9, -11])
    // Only lsb[] omitted: leftSideBearing[] is in the table.
    expect(metrics(decodeHmtxTransform(Uint8Array.from([0x01, ...advances, ...uint16(33), ...uint16(-44 & 0xFFFF)]), 4, 2, xMins)))
      .toEqual([500, 5, 620, -7, 33, -44])
    // Only leftSideBearing[] omitted: lsb[] is in the table.
    expect(metrics(decodeHmtxTransform(Uint8Array.from([0x02, ...advances, ...uint16(-1 & 0xFFFF), ...uint16(2)]), 4, 2, xMins)))
      .toEqual([500, -1, 620, 2, 9, -11])
  })

  it('rejects invalid flags and short tables', () => {
    expect(() => decodeHmtxTransform(Uint8Array.from([0x00, ...advances]), 4, 2, xMins)).toThrow(/invalid flags/)
    expect(() => decodeHmtxTransform(Uint8Array.from([0x07, ...advances]), 4, 2, xMins)).toThrow(/invalid flags/)
    expect(() => decodeHmtxTransform(Uint8Array.from([0x03, 0, 1]), 4, 2, xMins)).toThrow(/truncated/)
    expect(() => decodeHmtxTransform(Uint8Array.from([0x03, ...advances]), 4, 5, xMins)).toThrow(/numberOfHMetrics/)
  })

  /** bebas.ttf with every left side bearing set to its glyph's xMin. */
  function fontWithXMinBearings(): { font: Uint8Array, hmtx: Uint8Array, transformedHmtx: Uint8Array } {
    const source = loadBytes('bebas.ttf').slice()
    const parsed = readFont(source)
    const hhea = tableOf(source, 'hhea')
    const numberOfHMetrics = (hhea[34] << 8) | hhea[35]
    const hmtx = tableOf(source, 'hmtx')
    const view = new DataView(hmtx.buffer, hmtx.byteOffset, hmtx.byteLength)
    const transformed = [0x03]
    parsed.glyf.forEach((glyph, i) => {
      const hasOutline = glyph.compound || (glyph.contours?.length ?? 0) > 0
      const offset = i < numberOfHMetrics ? i * 4 + 2 : numberOfHMetrics * 4 + (i - numberOfHMetrics) * 2
      view.setInt16(offset, hasOutline ? glyph.xMin : 0, false)
      if (i < numberOfHMetrics)
        transformed.push(hmtx[i * 4], hmtx[i * 4 + 1])
    })
    return { font: source, hmtx: hmtx.slice(), transformedHmtx: Uint8Array.from(transformed) }
  }

  it('decodes a file whose hmtx and glyf are both transformed', async () => {
    const { font, hmtx, transformedHmtx } = fontWithXMinBearings()
    const tables = sfntTables(font).filter(t => t.tag !== 'loca').flatMap((t) => {
      if (t.tag === 'hmtx')
        return [{ tag: t.tag, version: 1, data: transformedHmtx, origLength: t.data.length }]
      if (t.tag === 'glyf') {
        return [
          { tag: 'glyf', version: 0, data: encodeGlyfTransform(font), origLength: t.data.length },
          { tag: 'loca', version: 0, data: new Uint8Array(0), origLength: tableOf(font, 'loca').length },
        ]
      }
      return [{ tag: t.tag, version: 0, data: t.data }]
    })
    const decoded = await decodeWOFF2Native(buildWoff2(tables))
    expect(Array.from(tableOf(decoded, 'hmtx'))).toEqual(Array.from(hmtx))
    expectSameGlyphs(readFont(decoded).glyf, readFont(font).glyf)
  })

  it('decodes a transformed hmtx beside an untransformed glyf', async () => {
    const { font, hmtx, transformedHmtx } = fontWithXMinBearings()
    const tables = sfntTables(font).map((t) => {
      if (t.tag === 'hmtx')
        return { tag: t.tag, version: 1, data: transformedHmtx, origLength: t.data.length }
      return { tag: t.tag, version: t.tag === 'glyf' || t.tag === 'loca' ? 3 : 0, data: t.data }
    })
    const decoded = await decodeWOFF2Native(buildWoff2(tables))
    expect(Array.from(tableOf(decoded, 'hmtx'))).toEqual(Array.from(hmtx))
    expectSameGlyphs(readFont(decoded).glyf, readFont(font).glyf)
  })
})

describe('WOFF2 container', () => {
  it('refuses transforms it cannot undo instead of passing them through', async () => {
    const font = loadBytes('baiduHealth.ttf')
    const withVersion = (tag: string, version: number): Uint8Array => buildWoff2(sfntTables(font).map(t => ({
      tag: t.tag,
      version: t.tag === tag ? version : (t.tag === 'glyf' || t.tag === 'loca' ? 3 : 0),
      data: t.data,
    })))
    await expect(decodeWOFF2Native(withVersion('hmtx', 2))).rejects.toThrow(/Unsupported WOFF2 transform version 2 for table 'hmtx'/)
    await expect(decodeWOFF2Native(withVersion('cmap', 1))).rejects.toThrow(/Unsupported WOFF2 transform version 1 for table 'cmap'/)
    await expect(decodeWOFF2Native(withVersion('glyf', 1))).rejects.toThrow(/Unsupported WOFF2 transform version 1 for table 'glyf'/)
    // glyf transformed, loca not: the pair has to match.
    await expect(decodeWOFF2Native(withVersion('glyf', 0))).rejects.toThrow(/transformed together/)
  })

  it('refuses font collections', async () => {
    const font = loadBytes('baiduHealth.ttf')
    const tables = sfntTables(font).map(t => ({ tag: t.tag, version: t.tag === 'glyf' || t.tag === 'loca' ? 3 : 0, data: t.data }))
    await expect(decodeWOFF2Native(buildWoff2(tables, 0x74746366))).rejects.toThrow(/collections/)
  })
})

describe('WOFF2 decode of real fonts', () => {
  function tableChecksum(table: Uint8Array): number {
    let sum = 0
    for (let i = 0; i < table.length; i += 4)
      sum = (sum + (((table[i] ?? 0) << 24) | ((table[i + 1] ?? 0) << 16) | ((table[i + 2] ?? 0) << 8) | (table[i + 3] ?? 0))) >>> 0
    return sum
  }

  it('decodes bebas.woff2 to the outlines of bebas.ttf', async () => {
    // bebas.woff2 is the same font run through a real WOFF2 encoder, with
    // the glyf/loca transform applied.
    const woff2 = loadBytes('bebas.woff2')
    expect(transformVersions(woff2).glyf).toBe(0)
    expect(transformVersions(woff2).loca).toBe(0)
    const decoded = await decodeWOFF2Native(woff2)
    const actual = readFont(decoded)
    const expected = readFont(loadBytes('bebas.ttf'))
    expectSameGlyphs(actual.glyf, expected.glyf)
    // bebas is hinted: 95 glyphs carry instructions, and they survive too.
    expect(rawGlyphs(decoded).filter(g => g.instructions?.length).length).toBe(95)
    expect(rawGlyphs(decoded)).toEqual(rawGlyphs(loadBytes('bebas.ttf')))
    expect(actual.glyf.reduce((n, g) => n + (g.contours?.length ?? 0), 0)).toBeGreaterThan(100)
    for (const glyph of actual.glyf) {
      expect(glyph.xMin).toBeGreaterThanOrEqual(actual.head.xMin)
      expect(glyph.yMin).toBeGreaterThanOrEqual(actual.head.yMin)
      expect(glyph.xMax).toBeLessThanOrEqual(actual.head.xMax)
      expect(glyph.yMax).toBeLessThanOrEqual(actual.head.yMax)
    }
  })

  it('writes table checksums and head.checkSumAdjustment', async () => {
    const decoded = await decodeWOFF2Native(loadBytes('bebas.woff2'))
    expect(decoded.length % 4).toBe(0)
    expect(tableChecksum(decoded)).toBe(0xB1B0AFBA)
    const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength)
    for (let i = 0; i < view.getUint16(4, false); i++) {
      const record = 12 + i * 16
      const tag = String.fromCharCode(decoded[record], decoded[record + 1], decoded[record + 2], decoded[record + 3])
      if (tag === 'head')
        continue // its checksum is taken with checkSumAdjustment zeroed
      const offset = view.getUint32(record + 8, false)
      const table = decoded.subarray(offset, offset + view.getUint32(record + 12, false))
      expect({ tag, checksum: view.getUint32(record + 4, false) }).toEqual({ tag, checksum: tableChecksum(table) })
    }
  })
})

describe('WOFF2 encode with the glyf transform', () => {
  for (const name of ['bebas.ttf', 'baiduHealth.ttf', 'FiraSansMedium.ttf', 'Inter-VariableFont.ttf']) {
    it(`round-trips ${name} through transformed glyf/loca`, async () => {
      const ttf = loadBytes(name)
      const woff2 = await encodeWOFF2Native(toArrayBuffer(ttf), undefined, { transformGlyf: true })
      const versions = transformVersions(woff2)
      expect(versions.glyf).toBe(0)
      expect(versions.loca).toBe(0)

      const decoded = await decodeWOFF2Native(woff2)
      const actual = readFont(decoded)
      const expected = readFont(ttf)
      expectSameGlyphs(actual.glyf, expected.glyf)
      expectSameGlyphs(rawGlyphs(decoded), rawGlyphs(ttf))
      expect(actual.name.fontFamily).toBe(expected.name.fontFamily)
      // Nothing but glyf, loca and head is rewritten.
      for (const table of sfntTables(ttf)) {
        if (!['glyf', 'loca', 'head'].includes(table.tag))
          expect({ tag: table.tag, same: Buffer.compare(tableOf(decoded, table.tag), table.data) === 0 }).toEqual({ tag: table.tag, same: true })
      }
      // The encoder marks a transformed font: head.flags bit 11.
      expect(tableOf(decoded, 'head')[16] & 0x08).toBe(0x08)
      // head still names the loca format the decoder wrote.
      const numGlyphs = (tableOf(decoded, 'maxp')[4] << 8) | tableOf(decoded, 'maxp')[5]
      const entrySize = tableOf(decoded, 'head')[51] === 0 ? 2 : 4
      expect(tableOf(decoded, 'loca').length).toBe((numGlyphs + 1) * entrySize)
    })
  }

  it('makes a smaller file than the null transform', async () => {
    const ttf = toArrayBuffer(loadBytes('FiraSansMedium.ttf'))
    const transformed = await encodeWOFF2Native(ttf, undefined, { transformGlyf: true })
    const plain = await encodeWOFF2Native(ttf, undefined, { transformGlyf: false })
    expect(transformed.length).toBeLessThan(plain.length)
  })

  it('keeps composite glyphs, their boxes and their order', async () => {
    // baiduHealth.ttf has two composite glyphs.
    const ttf = loadBytes('baiduHealth.ttf')
    const expected = readFont(ttf)
    const composites = expected.glyf.filter(g => g.compound)
    expect(composites.length).toBe(2)
    const stream = encodeGlyfTransform(ttf)
    const decoded = decodeGlyfTransform(stream)
    const glyphs = parseGlyphs(decoded.glyf, decoded.loca, decoded.indexFormat)
    const actualComposites = glyphs.filter(g => g.compound)
    expect(actualComposites.map(g => g.glyfs)).toEqual(composites.map(g => g.glyfs))
    expect(actualComposites.map(g => [g.xMin, g.yMin, g.xMax, g.yMax])).toEqual(composites.map(g => [g.xMin, g.yMin, g.xMax, g.yMax]))
  })
})
