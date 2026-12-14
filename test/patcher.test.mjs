import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, test } from 'node:test'

import {
  LEGACY_STATE_DIR_NAME,
  STATE_DIR_NAME,
  acquireLock,
  apply,
  resolveDefaultStateDirectory,
  restore,
  status,
} from '../lib/patcher.mjs'
import { LEGACY_MARK, MARK, buildPatch } from '../lib/patch.js'
import { makeStockShell, writeAsarFixture } from './fixture.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
let dir
let asar
let state
let previousState

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'siran-dsh-desktop-restart-patcher-'))
  asar = join(dir, 'app.asar')
  state = join(dir, 'state')
  previousState = process.env.DSH_DESKTOP_RESTART_HOME
  process.env.DSH_DESKTOP_RESTART_HOME = state
})

afterEach(() => {
  if (previousState === undefined) delete process.env.DSH_DESKTOP_RESTART_HOME
  else process.env.DSH_DESKTOP_RESTART_HOME = previousState
  rmSync(dir, { recursive: true, force: true })
})

test('apply is idempotent, keeps a verified backup, and restore returns to stock', () => {
  const stock = makeStockShell()
  const fixture = writeAsarFixture(asar, stock)
  const originalFile = readFileSync(asar)

  const before = status({ asar })
  assert.equal(before.ok, true)
  assert.equal(before.status, 'clean')
  assert.equal(before.integrity, 'ok')
  assert.equal(before.restorable, false)

  const dry = apply({ asar, dryRun: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.status, 'dry-run')
  assert.deepEqual(readFileSync(asar), originalFile)
  assert.equal(existsSync(join(state, 'backups')), false)

  const patched = apply({ asar })
  assert.equal(patched.ok, true, patched.message)
  assert.equal(patched.status, 'patched')
  assert.equal(patched.integrity, 'ok')
  assert.equal(patched.restorable, true)
  assert.equal(patched.mainBytes, fixture.mainBytes.length)
  assert.equal(readFileSync(asar).length, originalFile.length)
  assert.ok(patched.backup && existsSync(patched.backup))
  assert.deepEqual(readFileSync(patched.backup), fixture.mainBytes)

  const afterApply = status({ asar })
  assert.equal(afterApply.ok, true)
  assert.equal(afterApply.status, 'patched')
  assert.equal(afterApply.integrity, 'ok')
  assert.equal(afterApply.restorable, true)

  const again = apply({ asar })
  assert.equal(again.ok, true)
  assert.equal(again.status, 'already')
  assert.equal(again.integrity, 'ok')
  assert.equal(existsSync(join(state, 'patcher.lock')), false)

  const restored = restore({ asar })
  assert.equal(restored.ok, true, restored.message)
  assert.equal(restored.status, 'restored')
  assert.equal(restored.integrity, 'ok')
  assert.deepEqual(readFileSync(asar), originalFile)
  assert.equal(status({ asar }).status, 'clean')

  const noop = restore({ asar })
  assert.equal(noop.ok, true)
  assert.equal(noop.status, 'clean')
})

test('unknown layouts are never modified', () => {
  const stock = makeStockShell()
  const unknown = stock.replace('label: messages.quitApplication,', 'label: "Other",')
  writeAsarFixture(asar, unknown)
  const before = readFileSync(asar)
  const result = apply({ asar })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'unsupported')
  assert.match(result.message, /nothing was written/)
  assert.deepEqual(readFileSync(asar), before)
  assert.equal(existsSync(join(state, 'backups')), false)

  const restored = restore({ asar })
  assert.equal(restored.ok, false)
  assert.equal(restored.status, 'unsupported')
  assert.deepEqual(readFileSync(asar), before)
})

test('patched archives written by another tool are left alone', () => {
  const stock = makeStockShell()
  const foreign = `${stock}\n// dsh-restart-asar: shell patch rev1\n`
  writeAsarFixture(asar, foreign)
  const before = readFileSync(asar)
  const result = apply({ asar })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'unsupported')
  assert.deepEqual(readFileSync(asar), before)
})

test('a patch written by 1.0.x is recognized as already patched and untouched', () => {
  const legacy = buildPatch(makeStockShell()).text.replace(MARK, LEGACY_MARK)
  writeAsarFixture(asar, legacy)
  const before = readFileSync(asar)
  const result = apply({ asar })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.status, 'already')
  assert.equal(result.integrity, 'ok')
  assert.equal(result.restorable, false)
  assert.deepEqual(readFileSync(asar), before)
})

test('the 1.0.x state directory is migrated once with its backup intact', () => {
  const home = mkdtempSync(join(tmpdir(), 'siran-dsh-desktop-restart-home-'))
  try {
    const oldDir = join(home, '.dsh', LEGACY_STATE_DIR_NAME)
    const newDir = join(home, '.dsh', STATE_DIR_NAME)
    mkdirSync(join(oldDir, 'backups'), { recursive: true })
    writeFileSync(join(oldDir, 'backups', 'original.js'), 'original-bytes')
    writeFileSync(join(oldDir, 'status.json'), '{"ok":true}\n')

    const resolved = resolveDefaultStateDirectory(home)
    assert.equal(resolved, newDir)
    assert.equal(existsSync(oldDir), false)
    assert.equal(readFileSync(join(newDir, 'backups', 'original.js'), 'utf8'), 'original-bytes')
    assert.equal(readFileSync(join(newDir, 'status.json'), 'utf8'), '{"ok":true}\n')
    // A second call is a no-op and keeps using the current directory.
    assert.equal(resolveDefaultStateDirectory(home), newDir)

    // If both directories already exist, the current one wins and is not overwritten.
    mkdirSync(oldDir, { recursive: true })
    writeFileSync(join(oldDir, 'status.json'), 'legacy')
    assert.equal(resolveDefaultStateDirectory(home), newDir)
    assert.equal(readFileSync(join(newDir, 'status.json'), 'utf8'), '{"ok":true}\n')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a live lock prevents concurrent writes until released', () => {
  writeAsarFixture(asar, makeStockShell())
  const before = readFileSync(asar)
  const release = acquireLock()
  try {
    const locked = apply({ asar })
    assert.equal(locked.ok, false)
    assert.equal(locked.status, 'locked')
    assert.deepEqual(readFileSync(asar), before)
  } finally {
    release()
  }
  assert.equal(apply({ asar }).status, 'patched')
})

test('missing backup fails safely and explicit original can restore', () => {
  const stock = makeStockShell()
  writeAsarFixture(asar, stock)
  const stockFile = join(dir, 'stock-main.js')
  writeFileSync(stockFile, stock)
  const patched = apply({ asar })
  assert.equal(patched.ok, true)
  rmSync(join(state, 'backups'), { recursive: true, force: true })
  const missing = restore({ asar })
  assert.equal(missing.ok, false)
  assert.equal(missing.status, 'no-backup')
  const restored = restore({ asar, original: stockFile })
  assert.equal(restored.ok, true, restored.message)
  assert.equal(restored.status, 'restored')
  assert.equal(status({ asar }).status, 'clean')
})

test('status reports missing, malformed, and CLI JSON results', () => {
  // Explicit path missing falls back to resolution; force env to a missing path.
  const oldAsarEnv = process.env.DSH_DESKTOP_APP_ASAR
  const oldNodeEnv = process.env.DSH_NODE_EXECUTABLE
  const oldProgramFiles = process.env.ProgramFiles
  const oldProgramFilesX86 = process.env['ProgramFiles(x86)']
  const oldLocal = process.env.LOCALAPPDATA
  process.env.DSH_DESKTOP_APP_ASAR = join(dir, 'absent.asar')
  process.env.DSH_NODE_EXECUTABLE = join(dir, 'no-binary.exe')
  process.env.ProgramFiles = dir
  process.env['ProgramFiles(x86)'] = dir
  process.env.LOCALAPPDATA = dir
  try {
    const absent = status()
    assert.equal(absent.ok, false)
    assert.equal(absent.status, 'missing')
  } finally {
    if (oldAsarEnv === undefined) delete process.env.DSH_DESKTOP_APP_ASAR
    else process.env.DSH_DESKTOP_APP_ASAR = oldAsarEnv
    if (oldNodeEnv === undefined) delete process.env.DSH_NODE_EXECUTABLE
    else process.env.DSH_NODE_EXECUTABLE = oldNodeEnv
    if (oldProgramFiles === undefined) delete process.env.ProgramFiles
    else process.env.ProgramFiles = oldProgramFiles
    if (oldProgramFilesX86 === undefined) delete process.env['ProgramFiles(x86)']
    else process.env['ProgramFiles(x86)'] = oldProgramFilesX86
    if (oldLocal === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = oldLocal
  }

  writeFileSync(join(dir, 'bad.asar'), 'not an archive')
  const malformed = status({ asar: join(dir, 'bad.asar') })
  assert.equal(malformed.ok, false)
  assert.equal(malformed.status, 'unsupported')

  writeAsarFixture(asar, makeStockShell())
  const cli = spawnSync(process.execPath, [join(ROOT, 'lib', 'patcher.mjs'), 'status', '--asar', asar, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_DESKTOP_RESTART_HOME: state },
  })
  assert.equal(cli.status, 0, cli.stderr)
  const parsed = JSON.parse(cli.stdout.trim())
  assert.equal(parsed.ok, true)
  assert.equal(parsed.status, 'clean')
  assert.equal(parsed.integrity, 'ok')
})
