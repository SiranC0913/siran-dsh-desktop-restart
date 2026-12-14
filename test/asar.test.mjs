import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { AsarLayoutError, integrityState, readArchive, readMain, writeMain } from '../lib/asar.js'
import { makeStockShell, writeAsarFixture } from './fixture.mjs'

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

test('reads packed main.js and verifies its integrity metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siran-dsh-desktop-restart-asar-'))
  try {
    const path = join(dir, 'app.asar')
    const text = makeStockShell()
    const fixture = writeAsarFixture(path, text)
    const { bytes, geometry } = readMain(path)
    assert.deepEqual(bytes, fixture.mainBytes)
    assert.equal(geometry.size, fixture.mainBytes.length)
    assert.equal(geometry.jsonSize, fixture.jsonSize)
    assert.equal(geometry.dataBase, fixture.dataBase)
    assert.equal(integrityState(geometry, bytes), 'ok')
    assert.equal(readArchive(path).headerText, fixture.headerText)
    // The sibling comes before main.js and must stay at its original region.
    const raw = readFileSync(path)
    assert.deepEqual(
      raw.subarray(fixture.dataBase, fixture.dataBase + fixture.siblingBytes.length),
      fixture.siblingBytes,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('size-preserving write refreshes the hash and block digests only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siran-dsh-desktop-restart-asar-'))
  try {
    const path = join(dir, 'app.asar')
    const text = makeStockShell()
    const fixture = writeAsarFixture(path, text)
    const before = readFileSync(path)
    const nextText = text.replace('fixture-shell-marker', 'changed-shell-marker')
    const nextBytes = Buffer.from(nextText, 'utf8')
    assert.equal(nextBytes.length, fixture.mainBytes.length)

    writeMain(path, nextBytes)
    const after = readFileSync(path)
    assert.equal(after.length, before.length)
    const { bytes, geometry } = readMain(path)
    assert.deepEqual(bytes, nextBytes)
    assert.equal(integrityState(geometry, bytes), 'ok')
    assert.equal(geometry.integrity.hash, digest(nextBytes))
    assert.deepEqual(geometry.integrity.blocks, [digest(nextBytes)])
    assert.equal(geometry.jsonSize, fixture.jsonSize)
    // sibling and all archive structure bytes are untouched
    assert.deepEqual(
      after.subarray(fixture.dataBase, fixture.dataBase + fixture.siblingBytes.length),
      fixture.siblingBytes,
    )
    assert.equal(after.length, fixture.dataBase + fixture.siblingBytes.length + nextBytes.length)
    assert.deepEqual(after.subarray(0, 16), before.subarray(0, 16))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('archives without integrity metadata still support same-length writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siran-dsh-desktop-restart-asar-'))
  try {
    const path = join(dir, 'app.asar')
    const text = makeStockShell()
    const fixture = writeAsarFixture(path, text, { integrity: false })
    const before = readFileSync(path)
    const nextBytes = Buffer.from(text.replace('fixture-shell-marker', 'changed-shell-marker'), 'utf8')
    writeMain(path, nextBytes)
    const after = readFileSync(path)
    assert.equal(after.length, before.length)
    assert.equal(readMain(path).bytes.equals(nextBytes), true)
    assert.equal(integrityState(readMain(path).geometry, nextBytes), 'missing')
    assert.equal(after.subarray(16, 16 + fixture.jsonSize).toString('utf8'), fixture.headerText)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refuses wrong-length writes and detects a stale digest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siran-dsh-desktop-restart-asar-'))
  try {
    const path = join(dir, 'app.asar')
    const text = makeStockShell()
    writeAsarFixture(path, text)
    const before = readFileSync(path)
    assert.throws(() => writeMain(path, Buffer.from(`${text}extra`, 'utf8')), AsarLayoutError)
    assert.deepEqual(readFileSync(path), before)

    const altered = Buffer.from(text.replace('fixture-shell-marker', 'changed-shell-marker'), 'utf8')
    assert.equal(integrityState(readMain(path).geometry, altered), 'mismatch')
    // An unpatched changed body without metadata refresh must be detectable.
    assert.equal(integrityState({ integrity: { algorithm: 'MD5' } }, altered), 'mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
