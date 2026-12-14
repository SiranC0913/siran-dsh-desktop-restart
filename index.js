/**
 * @local/dsh-desktop-restart
 *
 * Adds native Restart commands to the Windows desktop app's system tray and
 * its top-left "Application" menu. Electron builds both menus in its main
 * process, while DSH plugins run in the Host child process; Cordis exposes no
 * Electron, tray, or menu extension point. The plugin therefore applies a
 * small, reversible, byte-length-preserving patch to the desktop shell's
 * resources/app.asar (lib/main.js).
 *
 * At every Host start it checks the installed shell in a separate plain-Node
 * process. A stock shell is patched and saved first; an already-patched shell
 * is a read-only no-op; an unknown layout is left untouched and logged. After
 * a desktop update replaces app.asar, the next Host start patches it again, so
 * the commands reappear after one additional restart.
 *
 * @module @local/dsh-desktop-restart
 */

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis plugin name. */
export const name = 'dsh-desktop-restart'

const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))
const PATCHER = join(PACKAGE_ROOT, 'lib', 'patcher.mjs')

/** Directory for the run status and history; overridable for testing. */
const STATE_DIR =
  process.env.DSH_DESKTOP_RESTART_HOME ??
  join(homedir(), '.dsh', 'dsh-desktop-restart')

/** Wait for Host startup to settle before rewriting the desktop archive. */
const DEFAULT_DELAY_MS = 1500

function log(ctx, level, message) {
  const line = `dsh-desktop-restart: ${message}`
  try {
    if (typeof ctx?.logger?.[level] === 'function') {
      ctx.logger[level](line)
      return
    }
  } catch {
    /* fall through to console */
  }
  try {
    if (level === 'warn') console.warn(line)
    else console.info(line)
  } catch {
    /* logging is best effort */
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function writeStatus(payload) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(join(STATE_DIR, 'status.json'), `${JSON.stringify(payload, null, 2)}\n`)
  } catch {
    /* never break activation for reporting */
  }
  try {
    appendFileSync(join(STATE_DIR, 'patcher.log'), `${new Date().toISOString()} ${JSON.stringify(payload)}\n`)
  } catch {
    /* never break activation for reporting */
  }
}

/**
 * Run the standalone patcher in a child process without Electron's ASAR layer.
 * @param command - `apply`, `status`, or `restore`.
 * @returns parsed result; never rejects.
 */
function runPatcher(command) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(process.execPath, [PATCHER, command, '--json'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      resolve({ ok: false, status: 'spawn-failed', message: errorMessage(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, status: 'timeout', message: 'patcher timed out after 60 seconds' })
    }, 60_000)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('error', (error) => {
      finish({ ok: false, status: 'spawn-failed', message: errorMessage(error) })
    })
    child.once('close', (code) => {
      const line = stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1)
      if (line === undefined) {
        finish({
          ok: false,
          status: 'no-output',
          code,
          message: stderr.trim() || `patcher exited with ${String(code)}`,
        })
        return
      }
      try {
        finish(JSON.parse(line))
      } catch {
        finish({ ok: false, status: 'bad-output', code, message: line })
      }
    })
  })
}

function report(ctx, result) {
  if (result.ok === true) {
    if (result.status === 'patched') {
      log(ctx, 'info', `shell patched (${result.asar}); quit and reopen DeepSeek Harness once to show the restart commands`)
      if (result.integrity === 'mismatch') {
        log(ctx, 'warn', 'archive integrity digest does not match lib/main.js; Electron may refuse to load this shell')
      }
    } else if (result.status === 'already') {
      log(ctx, 'info', result.note ?? `shell already patched (${result.asar ?? 'unknown archive'})`)
    } else {
      log(ctx, 'info', result.note ?? `shell patch result: ${String(result.status)}`)
    }
    return
  }
  if (result.status === 'missing') {
    log(ctx, 'info', 'skipped: no packaged Windows desktop shell was found')
    return
  }
  log(ctx, 'warn', `shell patch ${String(result.status)}: ${result.message ?? 'unknown error'}`)
}

/**
 * Keep the desktop Restart commands installed across shell updates.
 * @param ctx - this plugin's Cordis context.
 */
export function apply(ctx) {
  if (process.platform !== 'win32') {
    log(ctx, 'info', 'skipped: these tray and caption menus exist only in the Windows desktop app')
    return
  }
  ctx.effect(() => {
    const configured = Number.parseInt(process.env.DSH_DESKTOP_RESTART_DELAY_MS ?? '', 10)
    const delay = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_DELAY_MS
    let disposed = false
    const timer = setTimeout(() => {
      if (disposed) return
      runPatcher('apply').then((result) => {
        if (disposed) return
        writeStatus({ at: new Date().toISOString(), ...result })
        report(ctx, result)
      })
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, 'dsh-desktop-restart: keep the desktop Restart commands patched')
}
