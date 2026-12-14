import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  MARK,
  LEGACY_MARK,
  anchors,
  buildPatch,
  status,
  trimRegionMarkers,
  validatePatched,
} from '../lib/patch.js'
import { makeStockShell } from './fixture.mjs'

test('stock shell becomes a valid, byte-length-preserving patch', () => {
  const source = makeStockShell()
  assert.equal(status(source), 'clean')

  const built = buildPatch(source)
  assert.equal(built.changed, true)
  assert.equal(Buffer.byteLength(built.text, 'utf8'), Buffer.byteLength(source, 'utf8'))
  assert.equal(status(built.text), 'patched')
  assert.equal(validatePatched(built.text), true)
  assert.equal(built.text.includes(MARK), true)
  assert.equal(built.text.includes(LEGACY_MARK), false)

  const itemsStart = built.text.indexOf('const applicationItems = () => [')
  const itemsEnd = built.text.indexOf('\t];', itemsStart)
  const items = built.text.slice(itemsStart, itemsEnd)
  const restartAt = items.indexOf('label: currentDesktopLocale().messages.restartApplication,')
  const quitAt = items.indexOf('role: "quit",')
  assert.ok(restartAt > 0 && quitAt > restartAt, 'Restart sits above Quit in the Application menu')
  assert.match(items.slice(restartAt, quitAt), /void restartFromMenu\(\);/)

  const trayStart = built.text.indexOf('tray.setContextMenu(Menu.buildFromTemplate([')
  const trayEnd = built.text.indexOf('\t\t]));', trayStart)
  const tray = built.text.slice(trayStart, trayEnd)
  const openAt = tray.indexOf('messages.openApplication')
  const trayRestartAt = tray.indexOf('messages.restartApplication + " " + messages.aboutProduct')
  const trayQuitAt = tray.indexOf('messages.quitApplication')
  assert.ok(openAt > 0 && trayRestartAt > openAt && trayQuitAt > trayRestartAt)
  assert.match(tray, /this\.options\.restart\(\);/)

  const ctor = built.text.indexOf('tray = new DesktopTray({')
  assert.ok(built.text.slice(ctor, ctor + 260).includes('void restartFromMenu();'))
  assert.ok(built.text.includes('app.relaunch();\n\t\t\tquitWithoutConfirmation();'))
  assert.ok(built.text.includes('await inspection'))
  assert.ok(built.text.includes('resolveDesktopQuitPrompt'))
})

test('a patched shell is idempotent', () => {
  const first = buildPatch(makeStockShell())
  const second = buildPatch(first.text)
  assert.equal(second.changed, false)
  assert.equal(second.text, first.text)
  assert.equal(status(first.text), 'patched')
})

test('a patch written by 1.0.x is recognized as already patched', () => {
  const current = buildPatch(makeStockShell()).text
  const legacy = current.replace(MARK, LEGACY_MARK)
  assert.equal(legacy.includes(MARK), false)
  assert.equal(status(legacy), 'patched')
  assert.equal(validatePatched(legacy), true)
  const again = buildPatch(legacy)
  assert.equal(again.changed, false)
  assert.equal(again.text, legacy)
  // A damaged legacy patch is still refused.
  assert.equal(status(legacy.replace('app.relaunch();', 'app.relaunchX();')), 'unsupported')
})

test('an unknown or partially modified shell is refused', () => {
  const source = makeStockShell()
  assert.equal(status(''), 'unsupported')
  assert.equal(status('not a shell'), 'unsupported')
  assert.equal(status(source.replace('label: messages.quitApplication,', 'label: "Other",')), 'unsupported')
  assert.equal(status(`${source}\n// an unrelated trailing comment\n`), 'clean')
  assert.equal(status(`${source}\n// another shell patch\n`), 'unsupported')
  assert.equal(status(`${source}\n// dsh-restart-asar: shell patch\n`), 'unsupported')

  const broken = source.replace(anchors.ITEMS_ANCHOR, '\tconst applicationItems = (x) => [')
  assert.equal(status(broken), 'unsupported')
  assert.throws(() => buildPatch(broken), /not the supported stock desktop shell layout/)

  // A marker plus a damaged body must never be mistaken for a complete patch.
  const patched = buildPatch(source).text
  assert.equal(status(patched.replace('app.relaunch();', 'app.relaunchX();')), 'unsupported')
  assert.equal(validatePatched(patched.replace('app.relaunch();', 'app.relaunchX();')), false)
})

test('region-comment trimming removes only balanced comment pairs', () => {
  const sample = [
    '//#region a',
    'const keep = 1',
    '//#endregion',
    '//#region b',
    'const keep2 = 2',
    '//#endregion',
  ].join('\n')
  const need =
    Buffer.byteLength('//#region a', 'utf8') + 1 +
    Buffer.byteLength('//#endregion', 'utf8') + 1
  const trimmed = trimRegionMarkers(sample, need)
  assert.equal(trimmed.freed, need)
  assert.equal(trimmed.text.includes('const keep = 1'), true)
  assert.equal(trimmed.text.includes('const keep2 = 2'), true)
  assert.equal(trimmed.text.includes('//#region b'), true)
  assert.equal(trimmed.text.includes('//#region a'), false)
})

test('too little comment slack fails instead of growing the archive entry', () => {
  const source = makeStockShell({ regions: 0 })
  assert.equal(status(source), 'clean')
  assert.throws(() => buildPatch(source), /more bytes than the shell file allows/)
})
