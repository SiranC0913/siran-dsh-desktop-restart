/**
 * Minimal, size-preserving read/write access to lib/main.js inside Electron's
 * app.asar. Offsets of every other packed file stay valid; the entry's SHA-256
 * integrity metadata is refreshed after each write.
 *
 * Callers must disable Electron's ASAR layer on node:fs (ELECTRON_NO_ASAR=1 or
 * process.noAsar = true) so this file sees the archive as ordinary bytes.
 *
 * @module @local/dsh-desktop-restart/lib/asar
 */

import { createHash } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, openSync, readSync, writeSync } from 'node:fs'

/** Raised when app.asar does not have the layout this plugin expects. */
export class AsarLayoutError extends Error {}

function readExactly(fd, length, position) {
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const n = readSync(fd, buffer, read, length - read, position + read)
    if (n <= 0) throw new AsarLayoutError('unexpected end of archive')
    read += n
  }
  return buffer
}

function writeAll(fd, buffer, position) {
  let written = 0
  while (written < buffer.length) {
    const n = writeSync(fd, buffer, written, buffer.length - written, position + written)
    if (n <= 0) throw new Error('short write to app.asar')
    written += n
  }
}

/**
 * Parse the archive header and locate /lib/main.js.
 * @param asarPath - path to app.asar.
 */
export function readArchive(asarPath) {
  const fd = openSync(asarPath, 'r')
  try {
    const fileSize = fstatSync(fd).size
    const prefix = readExactly(fd, 16, 0)
    const hashSize = prefix.readUInt32LE(0)
    const headerSize = prefix.readUInt32LE(4)
    const jsonSize = prefix.readUInt32LE(12)
    if (hashSize !== 4) throw new AsarLayoutError(`unexpected asar hash header (${String(hashSize)})`)
    if (jsonSize <= 0 || jsonSize > 64 * 1024 * 1024) {
      throw new AsarLayoutError(`unexpected asar directory size (${String(jsonSize)})`)
    }
    if (headerSize < jsonSize) throw new AsarLayoutError('unexpected asar directory layout')
    const headerText = readExactly(fd, jsonSize, 16).toString('utf8')
    let header
    try {
      header = JSON.parse(headerText)
    } catch {
      throw new AsarLayoutError('app.asar directory is not valid JSON')
    }
    const entry = header?.files?.lib?.files?.['main.js']
    if (entry === undefined || entry.offset === undefined || entry.size === undefined) {
      throw new AsarLayoutError('lib/main.js is not packed in this archive')
    }
    if (entry.unpacked === true) {
      throw new AsarLayoutError('lib/main.js is unpacked from this archive; this desktop build is not supported')
    }
    const offset = Number(entry.offset)
    const size = Number(entry.size)
    const dataBase = 8 + headerSize
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size <= 0) {
      throw new AsarLayoutError('lib/main.js has invalid archive geometry')
    }
    if (dataBase + offset + size > fileSize) {
      throw new AsarLayoutError('lib/main.js lies outside app.asar')
    }
    return {
      headerSize,
      jsonSize,
      headerText,
      header,
      entry,
      dataBase,
      offset,
      size,
      integrity: entry.integrity,
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Read packed /lib/main.js bytes and archive geometry.
 * @param asarPath - path to app.asar.
 */
export function readMain(asarPath) {
  const geometry = readArchive(asarPath)
  const fd = openSync(asarPath, 'r')
  try {
    const bytes = readExactly(fd, geometry.size, geometry.dataBase + geometry.offset)
    return { bytes, geometry }
  } finally {
    closeSync(fd)
  }
}

/** SHA-256 hex digest of a buffer. */
export function digestOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Compare archive integrity metadata with the actual bytes.
 * @returns `'ok'`, `'missing'`, or `'mismatch'`.
 */
export function integrityState(geometry, bytes) {
  const integrity = geometry.integrity
  if (integrity === undefined || integrity === null) return 'missing'
  if (integrity.algorithm !== 'SHA256' || typeof integrity.hash !== 'string') return 'mismatch'
  if (integrity.hash !== digestOf(bytes)) return 'mismatch'
  if (!Number.isSafeInteger(integrity.blockSize) || integrity.blockSize <= 0) return 'mismatch'
  if (!Array.isArray(integrity.blocks)) return 'mismatch'
  const expectedBlocks = Math.ceil(bytes.length / integrity.blockSize)
  if (integrity.blocks.length !== expectedBlocks) return 'mismatch'
  for (let i = 0; i < expectedBlocks; i += 1) {
    const block = bytes.subarray(i * integrity.blockSize, Math.min(bytes.length, (i + 1) * integrity.blockSize))
    if (integrity.blocks[i] !== digestOf(block)) return 'mismatch'
  }
  return 'ok'
}

function nextHeaderText(geometry, bytes) {
  const entry = geometry.entry
  const integrity = entry.integrity
  if (integrity === undefined || integrity === null) return undefined
  if (integrity.algorithm !== 'SHA256' || !Number.isSafeInteger(integrity.blockSize) || integrity.blockSize <= 0) {
    throw new AsarLayoutError('unsupported archive integrity metadata')
  }
  if (typeof integrity.hash !== 'string' || !Array.isArray(integrity.blocks)) {
    throw new AsarLayoutError('malformed archive integrity metadata')
  }
  const blocks = []
  for (let start = 0; start < bytes.length; start += integrity.blockSize) {
    blocks.push(digestOf(bytes.subarray(start, Math.min(bytes.length, start + integrity.blockSize))))
  }
  const updated = structuredClone(geometry.header)
  const nextEntry = updated.files.lib.files['main.js']
  nextEntry.integrity.hash = digestOf(bytes)
  nextEntry.integrity.blocks = blocks
  const text = JSON.stringify(updated)
  if (Buffer.byteLength(text, 'utf8') !== geometry.jsonSize) {
    throw new AsarLayoutError('integrity header update would change the directory size')
  }
  return text
}

/**
 * Overwrite /lib/main.js in place and refresh its integrity metadata.
 * `bytes` must be exactly the same length as the packed entry.
 *
 * @param asarPath - path to app.asar.
 * @param bytes - replacement bytes.
 */
export function writeMain(asarPath, bytes) {
  const geometry = readArchive(asarPath)
  if (bytes.length !== geometry.size) {
    throw new AsarLayoutError(
      `refusing to write ${String(bytes.length)} bytes over a ${String(geometry.size)} byte entry`,
    )
  }
  const headerText = nextHeaderText(geometry, bytes)
  const fd = openSync(asarPath, 'r+')
  try {
    writeAll(fd, bytes, geometry.dataBase + geometry.offset)
    if (headerText !== undefined) {
      const headerBytes = Buffer.from(headerText, 'utf8')
      if (headerBytes.length !== geometry.jsonSize) {
        throw new AsarLayoutError('updated integrity header has an unexpected size')
      }
      writeAll(fd, headerBytes, 16)
    }
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
