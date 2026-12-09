/**
 * WOFF2 table transforms (W3C WOFF File Format 2.0, section 5).
 *
 * The glyf/loca transform (section 5.1) splits a traditional glyf + loca
 * pair into independent byte streams that compress better under Brotli:
 *
 *   reserved              UInt16  (0)
 *   optionFlags           UInt16  (bit 0: an overlapSimpleBitmap follows the streams)
 *   numGlyphs             UInt16
 *   indexFormat           UInt16  (loca format the decoder must emit)
 *   nContourStreamSize    UInt32
 *   nPointsStreamSize     UInt32
 *   flagStreamSize        UInt32
 *   glyphStreamSize       UInt32
 *   compositeStreamSize   UInt32
 *   bboxStreamSize        UInt32  (bboxBitmap + bboxStream)
 *   instructionStreamSize UInt32
 *   nContourStream        Int16[numGlyphs]         - contours per glyph, -1 = composite
 *   nPointsStream         255UInt16[]              - points per contour
 *   flagStream            UInt8[]                  - one triplet flag per point
 *   glyphStream           triplet data + 255UInt16 instruction lengths
 *   compositeStream       component records, verbatim
 *   bboxBitmap            UInt8[4 * floor((numGlyphs + 31) / 32)], glyph 0 = MSB of byte 0
 *   bboxStream            Int16[4] per glyph whose bitmap bit is set
 *   instructionStream     UInt8[]
 *   overlapSimpleBitmap   UInt8[(numGlyphs + 7) >> 3]  (only when optionFlags bit 0 is set)
 *
 * The decoder writes each glyph's standard glyf bytes straight from the
 * streams, the way Google's reference implementation (woff2_dec.cc) does,
 * so nothing is lost by a round trip through a structured glyph object:
 * composite records and instructions are copied byte for byte.
 */

// ---------------------------------------------------------------------------
// 255UInt16 (spec section 3, "Data types")
// ---------------------------------------------------------------------------
const WORD_CODE = 253
const ONE_MORE_BYTE_CODE_2 = 254
const ONE_MORE_BYTE_CODE_1 = 255
const LOWEST_U_CODE = 253

/** Anything a byte can be appended to: a `number[]` or the internal sink. */
export interface ByteOutput {
  // eslint-disable-next-line pickier/no-unused-vars
  push: (byte: number) => unknown
}

export function read255UInt16(bytes: Uint8Array, offset: number): { value: number, next: number } {
  const code = bytes[offset]
  if (code === undefined)
    throw new Error('WOFF2 glyf transform: truncated 255UInt16')
  if (code === WORD_CODE) {
    if (offset + 2 >= bytes.length)
      throw new Error('WOFF2 glyf transform: truncated 255UInt16')
    return { value: (bytes[offset + 1] << 8) | bytes[offset + 2], next: offset + 3 }
  }
  if (code === ONE_MORE_BYTE_CODE_1 || code === ONE_MORE_BYTE_CODE_2) {
    if (offset + 1 >= bytes.length)
      throw new Error('WOFF2 glyf transform: truncated 255UInt16')
    const base = code === ONE_MORE_BYTE_CODE_1 ? LOWEST_U_CODE : LOWEST_U_CODE * 2
    return { value: bytes[offset + 1] + base, next: offset + 2 }
  }
  return { value: code, next: offset + 1 }
}

export function write255UInt16(value: number, out: ByteOutput): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xFFFF)
    throw new RangeError(`255UInt16 value out of range: ${value}`)
  if (value < LOWEST_U_CODE) {
    out.push(value)
  }
  else if (value < LOWEST_U_CODE * 2) {
    out.push(ONE_MORE_BYTE_CODE_1)
    out.push(value - LOWEST_U_CODE)
  }
  else if (value < LOWEST_U_CODE * 2 + 256) {
    out.push(ONE_MORE_BYTE_CODE_2)
    out.push(value - LOWEST_U_CODE * 2)
  }
  else {
    out.push(WORD_CODE)
    out.push(value >> 8)
    out.push(value & 0xFF)
  }
}

// ---------------------------------------------------------------------------
// Triplet coordinate coding (spec section 5.2)
//
// Every point is one flag byte in the flag stream plus 1 to 4 data bytes in
// the glyph stream. Bit 7 of the flag is CLEAR for an on-curve point; the
// low 7 bits pick one of 128 rows of the spec's triplet table. The rows
// follow a regular pattern, which is what the arithmetic below expresses
// (the same arithmetic as woff2_dec.cc TripletDecode and the encoder's
// WriteTriplet):
//
//   0..9     dx = 0, 8-bit dy, deltas 0/256/512/768/1024, sign = bit 0
//   10..19   dy = 0, 8-bit dx, same layout
//   20..83   4-bit dx + 4-bit dy in one byte, deltas 1/17/33/49 each
//   84..119  8-bit dx + 8-bit dy, deltas 1/257/513 each
//   120..123 12-bit dx + 12-bit dy in three bytes
//   124..127 16-bit dx + 16-bit dy
//
// From 20 up, bit 0 of the flag is the x sign and bit 1 the y sign; a set
// bit means positive.
// ---------------------------------------------------------------------------

/** Data bytes that follow a triplet flag in the glyph stream (1 to 4). */
export function tripletDataLength(flag: number): number {
  const f = flag & 0x7F
  if (f < 84)
    return 1
  if (f < 120)
    return 2
  if (f < 124)
    return 3
  return 4
}

function withSign(flag: number, value: number): number {
  return (flag & 1) ? value : -value
}

export interface DecodedTriplet {
  dx: number
  dy: number
  onCurve: boolean
  /** Offset of the byte after this triplet's data. */
  next: number
}

/** Decode one point delta. `data[offset]` is the first data byte for `flag`. */
export function decodeTriplet(flag: number, data: Uint8Array, offset: number): DecodedTriplet {
  const onCurve = (flag & 0x80) === 0
  const f = flag & 0x7F
  const size = tripletDataLength(f)
  if (offset + size > data.length)
    throw new Error('WOFF2 glyf transform: glyph stream is truncated')
  const b0 = data[offset]
  let dx: number
  let dy: number
  if (f < 10) {
    dx = 0
    dy = withSign(f, ((f & 14) << 7) + b0)
  }
  else if (f < 20) {
    dx = withSign(f, (((f - 10) & 14) << 7) + b0)
    dy = 0
  }
  else if (f < 84) {
    const t = f - 20
    dx = withSign(f, 1 + (t & 0x30) + (b0 >> 4))
    dy = withSign(f >> 1, 1 + ((t & 0x0C) << 2) + (b0 & 0x0F))
  }
  else if (f < 120) {
    const t = f - 84
    dx = withSign(f, 1 + (Math.floor(t / 12) << 8) + b0)
    dy = withSign(f >> 1, 1 + (((t % 12) >> 2) << 8) + data[offset + 1])
  }
  else if (f < 124) {
    const b1 = data[offset + 1]
    dx = withSign(f, (b0 << 4) + (b1 >> 4))
    dy = withSign(f >> 1, ((b1 & 0x0F) << 8) + data[offset + 2])
  }
  else {
    dx = withSign(f, (b0 << 8) + data[offset + 1])
    dy = withSign(f >> 1, (data[offset + 2] << 8) + data[offset + 3])
  }
  return { dx, dy, onCurve, next: offset + size }
}

/**
 * Encode one point delta: appends the flag byte to `flags` and the data
 * bytes to `data`, choosing the shortest row that holds the delta.
 */
export function encodeTriplet(dx: number, dy: number, onCurve: boolean, flags: ByteOutput, data: ByteOutput): void {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  if (!Number.isInteger(dx) || !Number.isInteger(dy) || ax > 0xFFFF || ay > 0xFFFF)
    throw new RangeError(`WOFF2 glyf transform: point delta out of range (${dx}, ${dy})`)
  const oc = onCurve ? 0 : 0x80
  const xs = dx < 0 ? 0 : 1
  const ys = dy < 0 ? 0 : 1
  const xy = xs + 2 * ys
  if (dx === 0 && ay < 1280) {
    flags.push(oc + ((ay & 0xF00) >> 7) + ys)
    data.push(ay & 0xFF)
  }
  else if (dy === 0 && ax < 1280) {
    flags.push(oc + 10 + ((ax & 0xF00) >> 7) + xs)
    data.push(ax & 0xFF)
  }
  else if (ax < 65 && ay < 65) {
    flags.push(oc + 20 + ((ax - 1) & 0x30) + (((ay - 1) & 0x30) >> 2) + xy)
    data.push((((ax - 1) & 0x0F) << 4) | ((ay - 1) & 0x0F))
  }
  else if (ax < 769 && ay < 769) {
    flags.push(oc + 84 + 12 * (((ax - 1) & 0x300) >> 8) + (((ay - 1) & 0x300) >> 6) + xy)
    data.push((ax - 1) & 0xFF)
    data.push((ay - 1) & 0xFF)
  }
  else if (ax < 4096 && ay < 4096) {
    flags.push(oc + 120 + xy)
    data.push(ax >> 4)
    data.push(((ax & 0x0F) << 4) | (ay >> 8))
    data.push(ay & 0xFF)
  }
  else {
    flags.push(oc + 124 + xy)
    data.push(ax >> 8)
    data.push(ax & 0xFF)
    data.push(ay >> 8)
    data.push(ay & 0xFF)
  }
}

// ---------------------------------------------------------------------------
// Byte plumbing
// ---------------------------------------------------------------------------
class ByteSink implements ByteOutput {
  private buf: Uint8Array
  length = 0

  constructor(capacity = 1024) {
    this.buf = new Uint8Array(capacity)
  }

  private reserve(extra: number): void {
    const needed = this.length + extra
    if (needed <= this.buf.length)
      return
    let capacity = this.buf.length * 2
    while (capacity < needed) capacity *= 2
    const grown = new Uint8Array(capacity)
    grown.set(this.buf.subarray(0, this.length))
    this.buf = grown
  }

  push(byte: number): void {
    this.reserve(1)
    this.buf[this.length++] = byte
  }

  pushUint16(value: number): void {
    this.reserve(2)
    this.buf[this.length++] = (value >> 8) & 0xFF
    this.buf[this.length++] = value & 0xFF
  }

  pushBytes(bytes: Uint8Array): void {
    this.reserve(bytes.length)
    this.buf.set(bytes, this.length)
    this.length += bytes.length
  }

  /** Zero-pad to a multiple of `alignment`. */
  align(alignment: number): void {
    while (this.length % alignment !== 0) this.push(0)
  }

  bytes(): Uint8Array {
    return this.buf.slice(0, this.length)
  }
}

/** A bounds-checked read cursor over one of the transform's streams. */
class Stream {
  pos = 0

  constructor(private readonly data: Uint8Array, private readonly name: string) {}

  private need(count: number): void {
    if (this.pos + count > this.data.length)
      throw new Error(`WOFF2 glyf transform: ${this.name} stream is truncated`)
  }

  uint16(): number {
    this.need(2)
    const value = (this.data[this.pos] << 8) | this.data[this.pos + 1]
    this.pos += 2
    return value
  }

  uint255(): number {
    this.need(1)
    const { value, next } = read255UInt16(this.data, this.pos)
    this.pos = next
    return value
  }

  bytes(count: number): Uint8Array {
    this.need(count)
    const slice = this.data.subarray(this.pos, this.pos + count)
    this.pos += count
    return slice
  }

  get raw(): Uint8Array {
    return this.data
  }
}

function toInt16(value: number): number {
  return (value & 0x8000) ? value - 0x10000 : value
}

// glyf simple-glyph flags
const ON_CURVE = 0x01
const X_SHORT = 0x02
const Y_SHORT = 0x04
const REPEAT = 0x08
const X_SAME_OR_POSITIVE = 0x10
const Y_SAME_OR_POSITIVE = 0x20
const OVERLAP_SIMPLE = 0x40

// glyf composite flags
const ARG_1_AND_2_ARE_WORDS = 0x0001
const WE_HAVE_A_SCALE = 0x0008
const MORE_COMPONENTS = 0x0020
const WE_HAVE_AN_X_AND_Y_SCALE = 0x0040
const WE_HAVE_A_TWO_BY_TWO = 0x0080
const WE_HAVE_INSTRUCTIONS = 0x0100

const OPTION_OVERLAP_SIMPLE_BITMAP = 0x0001
const TRANSFORM_HEADER_SIZE = 36

/**
 * Walk a run of composite component records starting at `start` and return
 * where it ends (the byte after the last component, before any
 * instructions) and whether any component carries WE_HAVE_INSTRUCTIONS.
 */
function measureComposite(data: Uint8Array, start: number, limit: number): { end: number, hasInstructions: boolean } {
  let pos = start
  let hasInstructions = false
  let flags = MORE_COMPONENTS
  while (flags & MORE_COMPONENTS) {
    if (pos + 4 > limit)
      throw new Error('WOFF2 glyf transform: composite glyph is truncated')
    flags = (data[pos] << 8) | data[pos + 1]
    if (flags & WE_HAVE_INSTRUCTIONS)
      hasInstructions = true
    let size = 4 // flags + glyphIndex
    size += (flags & ARG_1_AND_2_ARE_WORDS) ? 4 : 2
    if (flags & WE_HAVE_A_SCALE)
      size += 2
    else if (flags & WE_HAVE_AN_X_AND_Y_SCALE)
      size += 4
    else if (flags & WE_HAVE_A_TWO_BY_TWO)
      size += 8
    if (pos + size > limit)
      throw new Error('WOFF2 glyf transform: composite glyph is truncated')
    pos += size
  }
  return { end: pos, hasInstructions }
}

// ---------------------------------------------------------------------------
// Decoding: transformed streams -> glyf + loca
// ---------------------------------------------------------------------------
export interface DecodedGlyfTransform {
  /** Standard glyf table bytes. */
  glyf: Uint8Array
  /** Standard loca table bytes, in the format `indexFormat` names. */
  loca: Uint8Array
  /**
   * loca format of the returned table (0 = short, 1 = long). This is the
   * transform's own indexFormat unless the rebuilt glyf table is too large
   * for short offsets, in which case it is 1 and head.indexToLocFormat has
   * to be updated to match.
   */
  indexFormat: number
  numGlyphs: number
  /** xMin of every glyph (0 for empty glyphs); a transformed hmtx needs it. */
  xMins: Int16Array
}

/**
 * Append one simple glyph's flags and coordinates in standard glyf form,
 * packing repeated flags and short vectors (woff2_dec.cc StorePoints).
 */
function writePoints(out: ByteSink, xs: Int32Array, ys: Int32Array, onCurve: Uint8Array, count: number, overlap: boolean): void {
  const flagBytes = new Uint8Array(count)
  const xBytes = new Uint8Array(count * 2)
  const yBytes = new Uint8Array(count * 2)
  let flagLength = 0
  let xLength = 0
  let yLength = 0
  let lastFlag = -1
  let repeatCount = 0
  let lastX = 0
  let lastY = 0

  for (let i = 0; i < count; i++) {
    let flag = onCurve[i] ? ON_CURVE : 0
    if (overlap && i === 0)
      flag |= OVERLAP_SIMPLE

    const dx = xs[i] - lastX
    const dy = ys[i] - lastY
    if (dx === 0) {
      flag |= X_SAME_OR_POSITIVE
    }
    else if (dx > -256 && dx < 256) {
      flag |= X_SHORT | (dx > 0 ? X_SAME_OR_POSITIVE : 0)
      xBytes[xLength++] = Math.abs(dx)
    }
    else {
      xBytes[xLength++] = (dx >> 8) & 0xFF
      xBytes[xLength++] = dx & 0xFF
    }
    if (dy === 0) {
      flag |= Y_SAME_OR_POSITIVE
    }
    else if (dy > -256 && dy < 256) {
      flag |= Y_SHORT | (dy > 0 ? Y_SAME_OR_POSITIVE : 0)
      yBytes[yLength++] = Math.abs(dy)
    }
    else {
      yBytes[yLength++] = (dy >> 8) & 0xFF
      yBytes[yLength++] = dy & 0xFF
    }

    if (flag === lastFlag && repeatCount !== 255) {
      flagBytes[flagLength - 1] |= REPEAT
      repeatCount++
    }
    else {
      if (repeatCount !== 0)
        flagBytes[flagLength++] = repeatCount
      flagBytes[flagLength++] = flag
      repeatCount = 0
    }
    lastX = xs[i]
    lastY = ys[i]
    lastFlag = flag
  }
  if (repeatCount !== 0)
    flagBytes[flagLength++] = repeatCount

  out.pushBytes(flagBytes.subarray(0, flagLength))
  out.pushBytes(xBytes.subarray(0, xLength))
  out.pushBytes(yBytes.subarray(0, yLength))
}

/**
 * Decode a WOFF2 transformed glyf stream back to standard glyf and loca
 * table bytes.
 */
export function decodeGlyfTransform(transformed: Uint8Array): DecodedGlyfTransform {
  if (transformed.length < TRANSFORM_HEADER_SIZE)
    throw new Error('WOFF2 glyf transform: header is truncated')
  const view = new DataView(transformed.buffer, transformed.byteOffset, transformed.byteLength)
  // Offset 0 is reserved; the reference decoder does not look at it either.
  const optionFlags = view.getUint16(2, false)
  const numGlyphs = view.getUint16(4, false)
  const headerIndexFormat = view.getUint16(6, false)

  const hasOverlapBitmap = (optionFlags & OPTION_OVERLAP_SIMPLE_BITMAP) !== 0
  const sizes: number[] = []
  for (let i = 0; i < 7; i++)
    sizes.push(view.getUint32(8 + i * 4, false))
  const overlapBitmapSize = hasOverlapBitmap ? (numGlyphs + 7) >> 3 : 0
  let streamsEnd = TRANSFORM_HEADER_SIZE + overlapBitmapSize
  for (const size of sizes) streamsEnd += size
  if (streamsEnd > transformed.length)
    throw new Error('WOFF2 glyf transform: stream sizes exceed the table length')

  let cursor = TRANSFORM_HEADER_SIZE
  const take = (size: number): Uint8Array => {
    const slice = transformed.subarray(cursor, cursor + size)
    cursor += size
    return slice
  }
  const nContourStream = new Stream(take(sizes[0]), 'nContour')
  const nPointsStream = new Stream(take(sizes[1]), 'nPoints')
  const flagStream = new Stream(take(sizes[2]), 'flag')
  const glyphStream = new Stream(take(sizes[3]), 'glyph')
  const compositeStream = new Stream(take(sizes[4]), 'composite')
  const bboxData = take(sizes[5])
  const instructionStream = new Stream(take(sizes[6]), 'instruction')
  const overlapBitmap = hasOverlapBitmap ? take(overlapBitmapSize) : null

  // The bbox stream opens with a bitmap, 32 glyphs to a 4-byte word.
  const bboxBitmapSize = ((numGlyphs + 31) >> 5) << 2
  if (bboxData.length < bboxBitmapSize)
    throw new Error('WOFF2 glyf transform: bbox stream is truncated')
  const bboxBitmap = bboxData.subarray(0, bboxBitmapSize)
  const bboxStream = new Stream(bboxData.subarray(bboxBitmapSize), 'bbox')

  // Short loca stores offset / 2, so glyphs only need 2-byte alignment
  // there; long loca gets the customary 4-byte alignment.
  const alignment = headerIndexFormat === 0 ? 2 : 4
  const out = new ByteSink(Math.max(1024, transformed.length * 2))
  const offsets = new Uint32Array(numGlyphs + 1)
  const xMins = new Int16Array(numGlyphs)

  for (let gi = 0; gi < numGlyphs; gi++) {
    offsets[gi] = out.length
    const nContours = nContourStream.uint16()
    const hasBbox = (bboxBitmap[gi >> 3] & (0x80 >> (gi & 7))) !== 0

    if (nContours === 0) {
      // Empty glyph: no bytes, so loca[gi + 1] === loca[gi].
      if (hasBbox)
        throw new Error(`WOFF2 glyf transform: empty glyph ${gi} has an explicit bounding box`)
      continue
    }

    if (nContours === 0xFFFF) {
      // Composite glyph. Its bounding box cannot be derived here, so the
      // spec requires an explicit one.
      if (!hasBbox)
        throw new Error(`WOFF2 glyf transform: composite glyph ${gi} has no bounding box`)
      const start = compositeStream.pos
      const { end, hasInstructions } = measureComposite(compositeStream.raw, start, compositeStream.raw.length)
      const components = compositeStream.bytes(end - start)
      const bbox = bboxStream.bytes(8)
      out.pushUint16(0xFFFF)
      out.pushBytes(bbox)
      out.pushBytes(components)
      if (hasInstructions) {
        const instructionLength = glyphStream.uint255()
        out.pushUint16(instructionLength)
        out.pushBytes(instructionStream.bytes(instructionLength))
      }
      xMins[gi] = toInt16((bbox[0] << 8) | bbox[1])
      out.align(alignment)
      continue
    }

    if (nContours > 0x7FFF)
      throw new Error(`WOFF2 glyf transform: glyph ${gi} has an invalid contour count`)

    // Simple glyph.
    const endPoints: number[] = []
    let totalPoints = 0
    for (let c = 0; c < nContours; c++) {
      totalPoints += nPointsStream.uint255()
      endPoints.push(totalPoints - 1)
    }
    if (totalPoints > 0x10000)
      throw new Error(`WOFF2 glyf transform: glyph ${gi} has too many points`)

    const flags = flagStream.bytes(totalPoints)
    const xs = new Int32Array(totalPoints)
    const ys = new Int32Array(totalPoints)
    const onCurve = new Uint8Array(totalPoints)
    const glyphData = glyphStream.raw
    let x = 0
    let y = 0
    let dataPos = glyphStream.pos
    for (let i = 0; i < totalPoints; i++) {
      const point = decodeTriplet(flags[i], glyphData, dataPos)
      dataPos = point.next
      x += point.dx
      y += point.dy
      xs[i] = x
      ys[i] = y
      onCurve[i] = point.onCurve ? 1 : 0
    }
    glyphStream.pos = dataPos

    const instructionLength = glyphStream.uint255()
    const instructions = instructionStream.bytes(instructionLength)

    out.pushUint16(nContours)
    if (hasBbox) {
      const bbox = bboxStream.bytes(8)
      out.pushBytes(bbox)
      xMins[gi] = toInt16((bbox[0] << 8) | bbox[1])
    }
    else {
      let xMin = 0
      let yMin = 0
      let xMax = 0
      let yMax = 0
      if (totalPoints > 0) {
        xMin = xMax = xs[0]
        yMin = yMax = ys[0]
        for (let i = 1; i < totalPoints; i++) {
          if (xs[i] < xMin) xMin = xs[i]
          if (xs[i] > xMax) xMax = xs[i]
          if (ys[i] < yMin) yMin = ys[i]
          if (ys[i] > yMax) yMax = ys[i]
        }
      }
      out.pushUint16(xMin)
      out.pushUint16(yMin)
      out.pushUint16(xMax)
      out.pushUint16(yMax)
      xMins[gi] = toInt16(xMin & 0xFFFF)
    }
    for (const endPoint of endPoints) out.pushUint16(endPoint)
    out.pushUint16(instructionLength)
    out.pushBytes(instructions)
    const overlap = overlapBitmap !== null && (overlapBitmap[gi >> 3] & (0x80 >> (gi & 7))) !== 0
    writePoints(out, xs, ys, onCurve, totalPoints, overlap)
    out.align(alignment)
  }
  offsets[numGlyphs] = out.length

  // Short offsets top out at 2 * 0xFFFF. A table rebuilt past that (the
  // source shared glyph data, say) can only be addressed with long offsets.
  const indexFormat = headerIndexFormat !== 0 || out.length > 0x1FFFE ? 1 : 0
  const loca = new Uint8Array((numGlyphs + 1) * (indexFormat === 0 ? 2 : 4))
  const locaView = new DataView(loca.buffer)
  for (let i = 0; i <= numGlyphs; i++) {
    if (indexFormat === 0)
      locaView.setUint16(i * 2, offsets[i] >> 1, false)
    else
      locaView.setUint32(i * 4, offsets[i], false)
  }

  return { glyf: out.bytes(), loca, indexFormat, numGlyphs, xMins }
}

// ---------------------------------------------------------------------------
// Encoding: glyf + loca -> transformed streams
// ---------------------------------------------------------------------------
interface SfntTable {
  offset: number
  length: number
}

function findTables(view: DataView): Map<string, SfntTable> {
  const tables = new Map<string, SfntTable>()
  if (view.byteLength < 12)
    throw new Error('Font is truncated: no sfnt header')
  const numTables = view.getUint16(4, false)
  if (12 + numTables * 16 > view.byteLength)
    throw new Error('Font is truncated: incomplete table directory')
  for (let i = 0; i < numTables; i++) {
    const record = 12 + i * 16
    const tag = String.fromCharCode(view.getUint8(record), view.getUint8(record + 1), view.getUint8(record + 2), view.getUint8(record + 3))
    const offset = view.getUint32(record + 8, false)
    const length = view.getUint32(record + 12, false)
    if (offset + length > view.byteLength)
      throw new Error(`Font is truncated: table '${tag}' runs past the end of the file`)
    tables.set(tag, { offset, length })
  }
  return tables
}

/**
 * Encode a TTF's glyf + loca tables as a WOFF2 transformed glyf stream,
 * ready to be Brotli-compressed. The matching transformed loca table is
 * empty (transformLength 0).
 *
 * Glyphs are read from the raw table bytes, so composite records,
 * instructions, explicit bounding boxes and the OVERLAP_SIMPLE flag all
 * survive the round trip.
 */
export function encodeGlyfTransform(ttfBuffer: ArrayBuffer | Uint8Array): Uint8Array {
  const font = ttfBuffer instanceof Uint8Array ? ttfBuffer : new Uint8Array(ttfBuffer)
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength)
  const tables = findTables(view)
  const glyfTable = tables.get('glyf')
  const locaTable = tables.get('loca')
  const headTable = tables.get('head')
  const maxpTable = tables.get('maxp')
  if (!glyfTable || !locaTable || !headTable || !maxpTable)
    throw new Error('Font missing glyf / loca / head / maxp: cannot apply the glyf transform')
  if (headTable.length < 54 || maxpTable.length < 6)
    throw new Error('Font has a truncated head or maxp table')

  const indexFormat = view.getInt16(headTable.offset + 50, false) === 0 ? 0 : 1
  const numGlyphs = view.getUint16(maxpTable.offset + 4, false)
  if (locaTable.length < (numGlyphs + 1) * (indexFormat === 0 ? 2 : 4))
    throw new Error('Font has a truncated loca table')

  const loca = new Uint32Array(numGlyphs + 1)
  for (let i = 0; i <= numGlyphs; i++) {
    loca[i] = indexFormat === 0
      ? view.getUint16(locaTable.offset + i * 2, false) * 2
      : view.getUint32(locaTable.offset + i * 4, false)
  }

  const glyf = font.subarray(glyfTable.offset, glyfTable.offset + glyfTable.length)
  const glyfView = new DataView(glyf.buffer, glyf.byteOffset, glyf.byteLength)

  const nContourStream = new ByteSink(numGlyphs * 2)
  const nPointsStream = new ByteSink()
  const flagStream = new ByteSink()
  const glyphStream = new ByteSink()
  const compositeStream = new ByteSink()
  const bboxBitmap = new Uint8Array(((numGlyphs + 31) >> 5) << 2)
  const bboxStream = new ByteSink()
  const instructionStream = new ByteSink()
  const overlapBitmap = new Uint8Array((numGlyphs + 7) >> 3)
  let hasOverlap = false

  for (let gi = 0; gi < numGlyphs; gi++) {
    const start = loca[gi]
    const end = loca[gi + 1]
    if (end < start || end > glyf.length)
      throw new Error(`Glyph ${gi} has an invalid loca entry`)
    if (end !== start && end - start < 10)
      throw new Error(`Glyph ${gi} is truncated`)
    // A zero-length entry, or a record that declares no contours, is an
    // empty glyph: it carries no outline and no bounding box.
    const nContours = end === start ? 0 : glyfView.getInt16(start, false)
    if (nContours === 0) {
      nContourStream.pushUint16(0)
      continue
    }

    const bboxBytes = glyf.subarray(start + 2, start + 10)
    if (nContours < 0) {
      // Composite: the component records go to the composite stream as
      // they are; instructions, if any, go to the instruction stream.
      const { end: componentsEnd, hasInstructions } = measureComposite(glyf, start + 10, end)
      nContourStream.pushUint16(0xFFFF)
      bboxBitmap[gi >> 3] |= 0x80 >> (gi & 7)
      bboxStream.pushBytes(bboxBytes)
      compositeStream.pushBytes(glyf.subarray(start + 10, componentsEnd))
      if (hasInstructions) {
        if (componentsEnd + 2 > end)
          throw new Error(`Glyph ${gi} is truncated`)
        const instructionLength = glyfView.getUint16(componentsEnd, false)
        if (componentsEnd + 2 + instructionLength > end)
          throw new Error(`Glyph ${gi} is truncated`)
        write255UInt16(instructionLength, glyphStream)
        instructionStream.pushBytes(glyf.subarray(componentsEnd + 2, componentsEnd + 2 + instructionLength))
      }
      continue
    }

    // Simple glyph.
    let pos = start + 10
    if (pos + nContours * 2 + 2 > end)
      throw new Error(`Glyph ${gi} is truncated`)
    let pointCount = 0
    const contourSizes: number[] = []
    for (let c = 0; c < nContours; c++) {
      const endPoint = glyfView.getUint16(pos, false)
      pos += 2
      if (endPoint + 1 < pointCount)
        throw new Error(`Glyph ${gi} has decreasing contour end points`)
      contourSizes.push(endPoint + 1 - pointCount)
      pointCount = endPoint + 1
    }
    const instructionLength = glyfView.getUint16(pos, false)
    pos += 2
    if (pos + instructionLength > end)
      throw new Error(`Glyph ${gi} is truncated`)
    const instructions = glyf.subarray(pos, pos + instructionLength)
    pos += instructionLength

    const flags = new Uint8Array(pointCount)
    for (let i = 0; i < pointCount;) {
      if (pos >= end)
        throw new Error(`Glyph ${gi} is truncated`)
      const flag = glyf[pos++]
      flags[i++] = flag
      if (flag & REPEAT) {
        if (pos >= end)
          throw new Error(`Glyph ${gi} is truncated`)
        let repeat = glyf[pos++]
        if (i + repeat > pointCount)
          throw new Error(`Glyph ${gi} repeats flags past its last point`)
        while (repeat-- > 0) flags[i++] = flag
      }
    }

    const dxs = new Int32Array(pointCount)
    const dys = new Int32Array(pointCount)
    for (let i = 0; i < pointCount; i++) {
      const flag = flags[i]
      if (flag & X_SHORT) {
        if (pos >= end)
          throw new Error(`Glyph ${gi} is truncated`)
        const value = glyf[pos++]
        dxs[i] = (flag & X_SAME_OR_POSITIVE) ? value : -value
      }
      else if (!(flag & X_SAME_OR_POSITIVE)) {
        if (pos + 2 > end)
          throw new Error(`Glyph ${gi} is truncated`)
        dxs[i] = glyfView.getInt16(pos, false)
        pos += 2
      }
    }
    for (let i = 0; i < pointCount; i++) {
      const flag = flags[i]
      if (flag & Y_SHORT) {
        if (pos >= end)
          throw new Error(`Glyph ${gi} is truncated`)
        const value = glyf[pos++]
        dys[i] = (flag & Y_SAME_OR_POSITIVE) ? value : -value
      }
      else if (!(flag & Y_SAME_OR_POSITIVE)) {
        if (pos + 2 > end)
          throw new Error(`Glyph ${gi} is truncated`)
        dys[i] = glyfView.getInt16(pos, false)
        pos += 2
      }
    }

    nContourStream.pushUint16(nContours)
    for (const size of contourSizes) write255UInt16(size, nPointsStream)

    let x = 0
    let y = 0
    let xMin = 0
    let yMin = 0
    let xMax = 0
    let yMax = 0
    for (let i = 0; i < pointCount; i++) {
      encodeTriplet(dxs[i], dys[i], (flags[i] & ON_CURVE) !== 0, flagStream, glyphStream)
      x += dxs[i]
      y += dys[i]
      if (i === 0) {
        xMin = xMax = x
        yMin = yMax = y
      }
      else {
        if (x < xMin) xMin = x
        if (x > xMax) xMax = x
        if (y < yMin) yMin = y
        if (y > yMax) yMax = y
      }
    }
    write255UInt16(instructionLength, glyphStream)
    instructionStream.pushBytes(instructions)

    // The decoder recomputes a simple glyph's bounding box from its
    // points; store it only when the font's own box says something else.
    const storedMatches = glyfView.getInt16(start + 2, false) === xMin
      && glyfView.getInt16(start + 4, false) === yMin
      && glyfView.getInt16(start + 6, false) === xMax
      && glyfView.getInt16(start + 8, false) === yMax
    if (!storedMatches) {
      bboxBitmap[gi >> 3] |= 0x80 >> (gi & 7)
      bboxStream.pushBytes(bboxBytes)
    }
    if (pointCount > 0 && (flags[0] & OVERLAP_SIMPLE)) {
      overlapBitmap[gi >> 3] |= 0x80 >> (gi & 7)
      hasOverlap = true
    }
  }

  const streams = [
    nContourStream.bytes(),
    nPointsStream.bytes(),
    flagStream.bytes(),
    glyphStream.bytes(),
    compositeStream.bytes(),
    bboxBitmap,
    bboxStream.bytes(),
    instructionStream.bytes(),
  ]
  let total = TRANSFORM_HEADER_SIZE + (hasOverlap ? overlapBitmap.length : 0)
  for (const stream of streams) total += stream.length

  const out = new Uint8Array(total)
  const outView = new DataView(out.buffer)
  outView.setUint16(0, 0, false) // reserved
  outView.setUint16(2, hasOverlap ? OPTION_OVERLAP_SIMPLE_BITMAP : 0, false)
  outView.setUint16(4, numGlyphs, false)
  outView.setUint16(6, indexFormat, false)
  outView.setUint32(8, streams[0].length, false)
  outView.setUint32(12, streams[1].length, false)
  outView.setUint32(16, streams[2].length, false)
  outView.setUint32(20, streams[3].length, false)
  outView.setUint32(24, streams[4].length, false)
  outView.setUint32(28, streams[5].length + streams[6].length, false) // bitmap + boxes
  outView.setUint32(32, streams[7].length, false)
  let cursor = TRANSFORM_HEADER_SIZE
  for (const stream of streams) {
    out.set(stream, cursor)
    cursor += stream.length
  }
  if (hasOverlap)
    out.set(overlapBitmap, cursor)
  return out
}

// ---------------------------------------------------------------------------
// hmtx transform (spec section 5.4), decode only
// ---------------------------------------------------------------------------

/**
 * Rebuild a standard hmtx table from its WOFF2 transform (version 1). The
 * transform drops left side bearings that equal the glyph's xMin, so the
 * caller passes every glyph's xMin (see `DecodedGlyfTransform.xMins`).
 */
export function decodeHmtxTransform(transformed: Uint8Array, numGlyphs: number, numberOfHMetrics: number, xMins: ArrayLike<number>): Uint8Array {
  if (transformed.length < 1)
    throw new Error('WOFF2 hmtx transform: table is empty')
  const flags = transformed[0]
  // Bit 0: lsb[] omitted. Bit 1: leftSideBearing[] omitted. At least one
  // has to be set (otherwise nothing was transformed); the rest are reserved.
  if ((flags & 0xFC) !== 0 || (flags & 0x03) === 0)
    throw new Error(`WOFF2 hmtx transform: invalid flags 0x${flags.toString(16)}`)
  if (numberOfHMetrics < 1 || numberOfHMetrics > numGlyphs)
    throw new Error('WOFF2 hmtx transform: numberOfHMetrics does not fit the glyph count')
  if (xMins.length < numGlyphs)
    throw new Error('WOFF2 hmtx transform: missing glyph xMin values')
  const hasProportionalLsbs = (flags & 0x01) === 0
  const hasMonospaceLsbs = (flags & 0x02) === 0
  const monospaceCount = numGlyphs - numberOfHMetrics

  const needed = 1 + numberOfHMetrics * 2
    + (hasProportionalLsbs ? numberOfHMetrics * 2 : 0)
    + (hasMonospaceLsbs ? monospaceCount * 2 : 0)
  if (transformed.length < needed)
    throw new Error('WOFF2 hmtx transform: table is truncated')

  const input = new DataView(transformed.buffer, transformed.byteOffset, transformed.byteLength)
  const out = new Uint8Array(numberOfHMetrics * 4 + monospaceCount * 2)
  const output = new DataView(out.buffer)
  let advancePos = 1
  let lsbPos = 1 + numberOfHMetrics * 2
  let outPos = 0
  for (let i = 0; i < numberOfHMetrics; i++) {
    output.setUint16(outPos, input.getUint16(advancePos, false), false)
    advancePos += 2
    let lsb = xMins[i]
    if (hasProportionalLsbs) {
      lsb = input.getInt16(lsbPos, false)
      lsbPos += 2
    }
    output.setInt16(outPos + 2, lsb, false)
    outPos += 4
  }
  for (let i = numberOfHMetrics; i < numGlyphs; i++) {
    let lsb = xMins[i]
    if (hasMonospaceLsbs) {
      lsb = input.getInt16(lsbPos, false)
      lsbPos += 2
    }
    output.setInt16(outPos, lsb, false)
    outPos += 2
  }
  return out
}

/** xMin of every glyph in an untransformed glyf table (0 for empty glyphs). */
export function readGlyfXMins(glyf: Uint8Array, loca: Uint8Array, indexFormat: number, numGlyphs: number): Int16Array {
  const xMins = new Int16Array(numGlyphs)
  const entrySize = indexFormat === 0 ? 2 : 4
  if (loca.length < (numGlyphs + 1) * entrySize)
    throw new Error('loca table is truncated')
  const locaView = new DataView(loca.buffer, loca.byteOffset, loca.byteLength)
  const glyfView = new DataView(glyf.buffer, glyf.byteOffset, glyf.byteLength)
  const offsetAt = (i: number): number => indexFormat === 0 ? locaView.getUint16(i * 2, false) * 2 : locaView.getUint32(i * 4, false)
  for (let i = 0; i < numGlyphs; i++) {
    const start = offsetAt(i)
    const end = offsetAt(i + 1)
    if (end - start >= 10 && end <= glyf.length && glyfView.getInt16(start, false) !== 0)
      xMins[i] = glyfView.getInt16(start + 2, false)
  }
  return xMins
}
