#!/usr/bin/env node
/**
 * Shell patcher for siran-dsh-desktop-restart.
 *
 * Commands:
 *   status   read-only report of the installed resources/app.asar
 *   apply    add the Restart commands when the shell has the supported stock layout
 *   restore  put the saved pre-patch lib/main.js back
 *
 * Options: --asar <path>, --original <path>, --json, --dry-run.
 *
 * Writes are serialized by a lock file, preceded by a byte-for-byte backup and
 * a syntax check, and verified by reading the archive again. The rewrite is
 * length-preserving, so no other file offset in the archive moves.
 *
 * @module siran-dsh-desktop-restart/lib/patcher
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { integrityState, readArchive, readMain, writeMain } from './asar.js'
import {
  MARK,
  buildPatch,
  status as shellStatus,
  validatePatched,
} from './patch.js'

/** Override for the app.asar to inspect or patch. */
export const ASAR_ENV = 'DSH_DESKTOP_APP_ASAR'

/** Override for the state directory (backups, lock, last run). */
export const STATE_ENV = 'DSH_DESKTOP_RESTART_HOME'

const LOCK_STALE_MS = 10 * 60 * 1000
const KEEP_BACKUPS = 5

/** Current state-directory name below ~/.dsh. */
export const STATE_DIR_NAME = 'siran-dsh-desktop-restart'

/** State-directory name used by releases 1.0.x. */
export const LEGACY_STATE_DIR_NAME = 'dsh-desktop-restart'

/** Stable text for an unknown thrown value. */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve (and when possible migrate) the default state directory.
 * An installation upgraded from 1.0.x keeps its backup and logs: the legacy
 * ~/.dsh/dsh-desktop-restart directory is moved to the new name once.
 *
 * @param home - user home directory.
 */
export function resolveDefaultStateDirectory(home = homedir()) {
  const current = join(home, '.dsh', STATE_DIR_NAME)
  const legacy = join(home, '.dsh', LEGACY_STATE_DIR_NAME)
  if (!existsSync(current) && existsSync(legacy)) {
    try {
      renameSync(legacy, current)
    } catch {
      // Another process may have migrated it concurrently, or the directory
      // could not be moved; keep using whichever location is actually present.
      if (!existsSync(current)) return legacy
    }
  }
  return current
}

/** Directory that keeps saved originals, the lock, and the last patcher result. */
export function stateDirectory() {
  const override = process.env[STATE_ENV]
  return typeof override === 'string' && override !== ''
    ? override
    : resolveDefaultStateDirectory()
}

/** Directory holding one verified original per pre-patch digest. */
export function backupsDirectory() {
  return join(stateDirectory(), 'backups')
}

/**
 * Locate the packaged desktop app.asar.
 * Order: explicit argument, environment override, the Electron binary that
 * launched this Host, this process's executable, then usual install folders.
 *
 * @param explicit - caller-supplied path.
 */
export function resolveAsar(explicit) {
  if (typeof explicit === 'string' && explicit !== '' && existsSync(explicit)) return explicit
  const fromEnv = process.env[ASAR_ENV]
  if (typeof fromEnv === 'string' && fromEnv !== '' && existsSync(fromEnv)) return fromEnv
  const executables = [process.env.DSH_NODE_EXECUTABLE, process.execPath]
  for (const executable of executables) {
    if (typeof executable !== 'string' || executable === '') continue
    const candidate = join(dirname(executable), 'resources', 'app.asar')
    if (existsSync(candidate)) return candidate
  }
  const local = process.env.LOCALAPPDATA
  if (typeof local === 'string' && local !== '') {
    const candidate = join(local, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar')
    if (existsSync(candidate)) return candidate
  }
  for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (typeof root !== 'string' || root === '') continue
    const candidate = join(root, 'DeepSeek Harness', 'resources', 'app.asar')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function lockIsStale(path) {
  let record
  try {
    record = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return true
  }
  const age = Date.now() - Date.parse(String(record?.at ?? ''))
  if (!(age >= 0 && age < LOCK_STALE_MS)) return true
  const pid = record?.pid
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

/**
 * Serialize archive writes across processes.
 * @returns a release function to call in `finally`.
 */
export function acquireLock() {
  const directory = stateDirectory()
  mkdirSync(directory, { recursive: true })
  const path = join(directory, 'patcher.lock')
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(path, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, {
        flag: 'wx',
      })
      return () => {
        try {
          rmSync(path, { force: true })
        } catch {
          /* a leftover lock is reclaimed when stale */
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (!lockIsStale(path)) {
        throw new Error(`another siran-dsh-desktop-restart patcher is running (lock: ${path})`)
      }
      try {
        rmSync(path, { force: true })
      } catch {
        /* retry above */
      }
    }
  }
  throw new Error(`could not acquire ${path}`)
}

function readSaved(jsPath, metaPath, source) {
  if (!existsSync(jsPath) || !existsSync(metaPath)) return undefined
  let meta
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8'))
  } catch {
    return undefined
  }
  if (meta === null || typeof meta !== 'object') return undefined
  if (typeof meta.size !== 'number' || typeof meta.sha256 !== 'string') return undefined
  let bytes
  try {
    bytes = readFileSync(jsPath)
  } catch {
    return undefined
  }
  if (bytes.length !== meta.size) return undefined
  if (createHash('sha256').update(bytes).digest('hex') !== meta.sha256) return undefined
  return { bytes, meta, path: jsPath, source }
}

/** Every saved original that still matches its recorded size and digest, newest first. */
export function listOriginals() {
  const found = []
  let names = []
  try {
    names = readdirSync(backupsDirectory())
  } catch {
    names = []
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const stem = name.slice(0, -'.json'.length)
    const entry = readSaved(
      join(backupsDirectory(), `${stem}.js`),
      join(backupsDirectory(), name),
      'keyed',
    )
    if (entry !== undefined) found.push(entry)
  }
  return found.sort((left, right) =>
    String(right.meta.savedAt ?? '').localeCompare(String(left.meta.savedAt ?? '')),
  )
}

/** Find the saved original matching this archive path and entry size. */
export function findOriginal(asarPath, size) {
  const candidates = listOriginals().filter((entry) => entry.meta.size === size)
  return candidates.find((entry) => entry.meta.asar === asarPath) ?? candidates[0]
}

function saveOriginal(asarPath, bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const directory = backupsDirectory()
  mkdirSync(directory, { recursive: true })
  const path = join(directory, `${sha256}.js`)
  const metaPath = join(directory, `${sha256}.json`)
  const existing = readSaved(path, metaPath, 'keyed')
  if (existing !== undefined) return existing
  const meta = { size: bytes.length, sha256, asar: asarPath, savedAt: new Date().toISOString() }
  const temp = `${path}.tmp`
  writeFileSync(temp, bytes)
  renameSync(temp, path)
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)
  return { bytes, meta, path, source: 'keyed' }
}

function pruneOriginals(keep = KEEP_BACKUPS) {
  for (const entry of listOriginals().slice(keep)) {
    try {
      rmSync(entry.path, { force: true })
      rmSync(entry.path.replace(/\.js$/u, '.json'), { force: true })
    } catch {
      /* a leftover backup is harmless */
    }
  }
}

/** Parse generated main.js with Node without executing it. */
function assertParses(text) {
  const file = join(
    tmpdir(),
    `siran-dsh-desktop-restart-check-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}.mjs`,
  )
  writeFileSync(file, text)
  try {
    execFileSync(process.execPath, ['--check', file], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
      windowsHide: true,
    })
  } finally {
    rmSync(file, { force: true })
  }
}

/**
 * Read-only report.
 * @param options - `{ asar }`.
 */
export function status(options = {}) {
  const asar = options.asar ?? resolveAsar()
  if (asar === undefined) {
    return { ok: false, status: 'missing', message: 'app.asar not found; is this the packaged Windows desktop app?' }
  }
  let bytes
  let geometry
  try {
    ;({ bytes, geometry } = readMain(asar))
  } catch (error) {
    return { ok: false, status: 'unsupported', asar, message: messageOf(error) }
  }
  const state = shellStatus(bytes.toString('utf8'))
  const saved = findOriginal(asar, geometry.size)
  return {
    ok: state === 'clean' || state === 'patched',
    status: state,
    asar,
    mainBytes: geometry.size,
    headerBytes: geometry.jsonSize,
    integrity: integrityState(geometry, bytes),
    restorable: saved !== undefined,
    savedBackup: saved === undefined ? undefined : saved.meta.sha256,
    stateDir: stateDirectory(),
  }
}

function applyUnlocked(options = {}) {
  const asar = options.asar ?? resolveAsar()
  if (asar === undefined) {
    return { ok: false, status: 'missing', message: 'app.asar not found; is this the packaged Windows desktop app?' }
  }
  let current
  let geometry
  try {
    ;({ bytes: current, geometry } = readMain(asar))
  } catch (error) {
    return { ok: false, status: 'unsupported', asar, message: messageOf(error) }
  }

  const source = current.toString('utf8')
  const state = shellStatus(source)
  if (state === 'patched') {
    return {
      ok: true,
      status: 'already',
      asar,
      mainBytes: geometry.size,
      integrity: integrityState(geometry, current),
      restorable: findOriginal(asar, geometry.size) !== undefined,
      note: 'restart commands are already present; quit and reopen DeepSeek Harness if they are not visible yet',
    }
  }
  if (state !== 'clean') {
    return {
      ok: false,
      status: 'unsupported',
      asar,
      message:
        'main.js is not the supported stock desktop shell layout (a different DSH build or another shell patch); nothing was written',
    }
  }

  let built
  try {
    built = buildPatch(source)
  } catch (error) {
    return { ok: false, status: 'unsupported', asar, message: messageOf(error) }
  }
  const bytes = Buffer.from(built.text, 'utf8')
  if (bytes.length !== geometry.size || !validatePatched(built.text)) {
    return { ok: false, status: 'unsupported', asar, message: 'generated patch failed its self-check; nothing was written' }
  }
  try {
    assertParses(built.text)
  } catch (error) {
    return {
      ok: false,
      status: 'unsupported',
      asar,
      message: `generated shell failed the syntax check: ${messageOf(error)}`,
    }
  }
  if (options.dryRun === true) {
    return {
      ok: true,
      status: 'dry-run',
      asar,
      mainBytes: geometry.size,
      note: 'this archive can be patched safely',
    }
  }

  const backup = saveOriginal(asar, current)
  try {
    writeMain(asar, bytes)
  } catch (error) {
    try {
      writeMain(asar, current)
    } catch {
      /* original bytes remain in the verified backup */
    }
    const denied = error?.code === 'EACCES' || error?.code === 'EPERM'
    return {
      ok: false,
      status: 'write-failed',
      asar,
      backup: backup?.path,
      message: denied
        ? `${asar} is not writable (permission denied); start DeepSeek Harness once as administrator so the patch can be applied`
        : messageOf(error),
    }
  }

  let after
  try {
    ;({ bytes: after, geometry } = readMain(asar))
  } catch (error) {
    after = undefined
    try {
      writeMain(asar, current)
    } catch {
      /* backup is available for manual restore */
    }
    return {
      ok: false,
      status: 'verify-failed',
      asar,
      backup: backup?.path,
      message: `${messageOf(error)}; original bytes were written back`,
    }
  }
  if (shellStatus(after.toString('utf8')) !== 'patched' || integrityState(geometry, after) === 'mismatch') {
    try {
      writeMain(asar, current)
    } catch {
      /* backup is available for manual restore */
    }
    return {
      ok: false,
      status: 'verify-failed',
      asar,
      backup: backup?.path,
      message: 'the archive did not read back as a valid patch; original bytes were written back',
    }
  }
  pruneOriginals()
  return {
    ok: true,
    status: 'patched',
    asar,
    mainBytes: geometry.size,
    integrity: integrityState(geometry, after),
    digest: createHash('sha256').update(after).digest('hex'),
    backup: backup?.path,
    restorable: true,
    note: 'quit and reopen DeepSeek Harness once to show the restart commands',
  }
}

/**
 * Add the restart commands when missing, holding the cross-process lock.
 * @param options - `{ asar, dryRun }`.
 */
export function apply(options = {}) {
  let release
  try {
    release = acquireLock()
  } catch (error) {
    return { ok: false, status: 'locked', message: messageOf(error) }
  }
  try {
    return applyUnlocked(options)
  } finally {
    release()
  }
}

function restoreUnlocked(options = {}) {
  const asar = options.asar ?? resolveAsar()
  if (asar === undefined) return { ok: false, status: 'missing', message: 'app.asar not found' }
  let current
  let geometry
  try {
    ;({ bytes: current, geometry } = readMain(asar))
  } catch (error) {
    return { ok: false, status: 'unsupported', asar, message: messageOf(error) }
  }
  const currentState = shellStatus(current.toString('utf8'))
  if (currentState === 'clean') {
    return { ok: true, status: 'clean', asar, note: 'shell already has the stock layout; nothing to restore' }
  }
  if (currentState !== 'patched') {
    return {
      ok: false,
      status: 'unsupported',
      asar,
      message: 'the installed shell is neither stock nor this plugin\'s patch; refusing to overwrite it',
    }
  }

  let saved
  if (typeof options.original === 'string' && options.original !== '') {
    let bytes
    try {
      bytes = readFileSync(options.original)
    } catch (error) {
      return { ok: false, status: 'original-missing', asar, message: `cannot read ${options.original}: ${messageOf(error)}` }
    }
    if (bytes.length !== geometry.size) {
      return {
        ok: false,
        status: 'size-mismatch',
        asar,
        message: `${options.original} is ${String(bytes.length)} bytes but lib/main.js is ${String(geometry.size)} bytes`,
      }
    }
    if (shellStatus(bytes.toString('utf8')) !== 'clean') {
      return { ok: false, status: 'unsupported', asar, message: `${options.original} is not the stock shell layout` }
    }
    saved = saveOriginal(asar, bytes)
  } else {
    saved = findOriginal(asar, geometry.size)
  }
  if (saved === undefined) {
    return {
      ok: false,
      status: 'no-backup',
      asar,
      stateDir: stateDirectory(),
      message: `no saved original matches lib/main.js (${String(geometry.size)} bytes); reinstall or update DeepSeek Harness Desktop to replace the shell`,
    }
  }

  try {
    writeMain(asar, saved.bytes)
  } catch (error) {
    return { ok: false, status: 'write-failed', asar, message: messageOf(error) }
  }
  let after
  let afterGeometry
  try {
    ;({ bytes: after, geometry: afterGeometry } = readMain(asar))
  } catch (error) {
    after = undefined
  }
  if (
    after === undefined ||
    shellStatus(after.toString('utf8')) !== 'clean' ||
    integrityState(afterGeometry, after) === 'mismatch'
  ) {
    try {
      writeMain(asar, current)
    } catch {
      /* backup remains for a manual retry */
    }
    return { ok: false, status: 'verify-failed', asar, message: 'restore did not read back cleanly; patched bytes were written back' }
  }
  return {
    ok: true,
    status: 'restored',
    asar,
    integrity: integrityState(afterGeometry, after),
    note: 'the original shell is back; quit and reopen DeepSeek Harness to drop the restart commands',
  }
}

/**
 * Write the saved original lib/main.js back, holding the lock.
 * @param options - `{ asar, original }`.
 */
export function restore(options = {}) {
  let release
  try {
    release = acquireLock()
  } catch (error) {
    return { ok: false, status: 'locked', message: messageOf(error) }
  }
  try {
    return restoreUnlocked(options)
  } finally {
    release()
  }
}

/* --------------------------------- CLI ---------------------------------- */

const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  // Electron's Node mode normally makes .asar paths look like directories.
  // This CLI needs the raw archive bytes, so opt out before any file operation.
  try {
    process.noAsar = true
  } catch {
    /* plain Node has no ASAR layer */
  }
  const [command = 'status', ...rest] = process.argv.slice(2)
  const valueAfter = (flag) => {
    const index = rest.indexOf(flag)
    return index >= 0 ? rest[index + 1] : undefined
  }
  const asar = valueAfter('--asar')
  const original = valueAfter('--original')
  const json = rest.includes('--json')
  let result
  try {
    if (command === 'apply') result = apply({ asar, dryRun: rest.includes('--dry-run') })
    else if (command === 'restore') result = restore({ asar, original })
    else if (command === 'status') result = status({ asar })
    else throw new Error(`unknown command: ${command}`)
  } catch (error) {
    result = { ok: false, status: 'error', message: messageOf(error) }
  }
  process.stdout.write(json ? `${JSON.stringify(result)}\n` : `${JSON.stringify(result, null, 2)}\n`)
  process.exitCode = result.ok === true ? 0 : 1
}
