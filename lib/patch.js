/**
 * Pure text transformation for the DeepSeek Harness Desktop shell.
 *
 * The Windows tray menu and the items behind the top-left "Application"
 * caption button are built in Electron's main process, inside
 * resources/app.asar -> lib/main.js. DSH plugins run in the Host child
 * process, so this plugin applies a small, length-preserving source patch.
 *
 * Nothing here touches the filesystem or evaluates the generated code.
 * lib/patcher.mjs owns validation, backups and the actual write.
 *
 * @module siran-dsh-desktop-restart/lib/patch
 */

/** Written into the patched shell, and used for idempotency checks. */
export const MARK = '// siran-dsh-desktop-restart: shell patch v1'

/**
 * Marker written by releases named dsh-desktop-restart (1.0.x). Existing
 * installations keep recognizing that patch, so renaming the project does not
 * require rewriting app.asar again.
 */
export const LEGACY_MARK = '// dsh-desktop-restart: shell patch v1'

/** Tail of the stock applicationItems() menu, immediately before Quit. */
const MENU_OLD = '\t\t...hideCommands,\n\t\t{\n\t\t\trole: "quit",'

/** Adds the localized Restart item between the hide/developer rows and Quit. */
const MENU_NEW =
  '\t\t...hideCommands,\n' +
  '\t\t{\n' +
  '\t\t\tlabel: currentDesktopLocale().messages.restartApplication,\n' +
  '\t\t\tclick: () => {\n' +
  '\t\t\t\tvoid restartFromMenu();\n' +
  '\t\t\t}\n' +
  '\t\t},\n' +
  '\t\t{\n' +
  '\t\t\trole: "quit",'

/** The stock DesktopTray constructor call inside main(). */
const TRAY_CTOR_OLD =
  '\t\ttray = new DesktopTray({\n' +
  '\t\t\ticonPath: trayIconPath,\n' +
  '\t\t\tlocale: currentDesktopLocale,'

/** Hand the tray a restart callback, implemented in main() beside the menus. */
const TRAY_CTOR_NEW =
  '\t\ttray = new DesktopTray({\n' +
  '\t\t\ticonPath: trayIconPath,\n' +
  '\t\t\trestart: () => {\n' +
  '\t\t\t\tvoid restartFromMenu();\n' +
  '\t\t\t},\n' +
  '\t\t\tlocale: currentDesktopLocale,'

/** The stock tray context-menu template inside DesktopTray.relabel(). */
const TRAY_MENU_OLD = [
  '\t\ttray.setContextMenu(Menu.buildFromTemplate([',
  '\t\t\t{',
  '\t\t\t\tlabel: messages.openApplication,',
  '\t\t\t\tclick: () => {',
  '\t\t\t\t\tthis.options.open();',
  '\t\t\t\t}',
  '\t\t\t},',
  '\t\t\t{ type: "separator" },',
  '\t\t\t{',
  '\t\t\t\tlabel: messages.quitApplication,',
  '\t\t\t\tclick: () => {',
  '\t\t\t\t\tthis.options.quit();',
  '\t\t\t\t}',
  '\t\t\t}',
  '\t\t]));',
].join('\n')

/** Open / separator / Restart DeepSeek Harness / separator / Quit. */
const TRAY_MENU_NEW = [
  '\t\ttray.setContextMenu(Menu.buildFromTemplate([',
  '\t\t\t{',
  '\t\t\t\tlabel: messages.openApplication,',
  '\t\t\t\tclick: () => {',
  '\t\t\t\t\tthis.options.open();',
  '\t\t\t\t}',
  '\t\t\t},',
  '\t\t\t{ type: "separator" },',
  '\t\t\t{',
  '\t\t\t\tlabel: messages.restartApplication + " " + messages.aboutProduct,',
  '\t\t\t\tclick: () => {',
  '\t\t\t\t\tthis.options.restart();',
  '\t\t\t\t}',
  '\t\t\t},',
  '\t\t\t{ type: "separator" },',
  '\t\t\t{',
  '\t\t\t\tlabel: messages.quitApplication,',
  '\t\t\t\tclick: () => {',
  '\t\t\t\t\tthis.options.quit();',
  '\t\t\t\t}',
  '\t\t\t}',
  '\t\t]));',
].join('\n')

/** applicationItems() is declared inside main(), where locale, backend and quit live. */
const ITEMS_ANCHOR = '\tconst applicationItems = () => ['

/**
 * Restart machinery. It first asks the Host whether anything would be
 * interrupted, using the same inspection and copy as the shipped quit flow
 * (with restart-specific title and buttons). Only after approval does it ask
 * Electron to relaunch and enter the shell's own graceful quit path.
 */
function makeRestartBlock(mark) {
  return [
    '\t' + mark,
    '\tlet restartPending = false;',
    '\tconst restartFromMenu = async () => {',
    '\t\tif (quitting || restartPending) return;',
    '\t\trestartPending = true;',
    '\t\ttry {',
    '\t\t\tlet prompt;',
    '\t\t\ttry {',
    '\t\t\t\tconst inspection = backend.host?.inspectQuit();',
    '\t\t\t\tprompt = inspection === void 0 ? void 0 : resolveDesktopQuitPrompt(await inspection);',
    '\t\t\t} catch {',
    '\t\t\t\tprompt = "quitActiveTasks";',
    '\t\t\t}',
    '\t\t\tif (quitting) return;',
    '\t\t\tif (prompt !== void 0) {',
    '\t\t\t\tconst { messages } = currentDesktopLocale();',
    '\t\t\t\tconst result = await dialog.showMessageBox({',
    '\t\t\t\t\ttype: "none",',
    '\t\t\t\t\ticon: nativeImage.createFromPath(trayIconPath),',
    '\t\t\t\t\ttitle: messages.aboutProduct,',
    '\t\t\t\t\tmessage: messages.restartApplication + " " + messages.aboutProduct,',
    '\t\t\t\t\tdetail: messages[prompt],',
    '\t\t\t\t\tbuttons: [messages.restartApplication, messages.cancel],',
    '\t\t\t\t\tdefaultId: 0,',
    '\t\t\t\t\tcancelId: 1,',
    '\t\t\t\t\tnoLink: true',
    '\t\t\t\t});',
    '\t\t\t\tif (quitting || result.response !== 0) return;',
    '\t\t\t}',
    '\t\t\tapp.relaunch();',
    '\t\t\tquitWithoutConfirmation();',
    '\t\t} finally {',
    '\t\t\trestartPending = false;',
    '\t\t}',
    '\t};',
  ].join('\n') + '\n'
}

/** Current patch body, carrying the renamed marker. */
const RESTART_BLOCK = makeRestartBlock(MARK)

/** Patch body written by 1.0.x; identical except for its marker line. */
const LEGACY_RESTART_BLOCK = makeRestartBlock(LEGACY_MARK)

/** The stock anchors, exposed for tests and documentation. */
export const anchors = {
  MENU_OLD,
  MENU_NEW,
  TRAY_CTOR_OLD,
  TRAY_CTOR_NEW,
  TRAY_MENU_OLD,
  TRAY_MENU_NEW,
  ITEMS_ANCHOR,
  RESTART_BLOCK,
}

/** Count non-overlapping occurrences of a literal string. */
function count(haystack, needle) {
  if (needle === '') return 0
  let total = 0
  let at = haystack.indexOf(needle)
  while (at !== -1) {
    total += 1
    at = haystack.indexOf(needle, at + needle.length)
  }
  return total
}

/** Replace exactly one occurrence or fail without producing a partial patch. */
function replaceOnce(source, oldText, newText, label) {
  const parts = source.split(oldText)
  if (parts.length !== 2) {
    throw new Error(`${label} anchor occurred ${String(parts.length - 1)} times; expected once`)
  }
  return parts[0] + newText + parts[1]
}

/**
 * Inspect a shell main.js text.
 *
 * @param source - file contents.
 * @returns `'patched'`, `'clean'`, or `'unsupported'`.
 */
export function status(source) {
  if (typeof source !== 'string' || source === '') return 'unsupported'
  const patchedWith = (mark, block) =>
    count(source, mark) === 1 &&
    count(source, block) === 1 &&
    count(source, MENU_NEW) === 1 &&
    count(source, TRAY_CTOR_NEW) === 1 &&
    count(source, TRAY_MENU_NEW) === 1 &&
    count(source, ITEMS_ANCHOR) === 1 &&
    count(source, MENU_OLD) === 0 &&
    count(source, TRAY_CTOR_OLD) === 0 &&
    count(source, TRAY_MENU_OLD) === 0
  if (source.includes(MARK)) {
    return !source.includes(LEGACY_MARK) && patchedWith(MARK, RESTART_BLOCK) ? 'patched' : 'unsupported'
  }
  if (source.includes(LEGACY_MARK)) {
    return patchedWith(LEGACY_MARK, LEGACY_RESTART_BLOCK) ? 'patched' : 'unsupported'
  }
  // Never stack this patch onto another desktop-shell patcher.
  if (/\/\/[^\n]*(?:shell patch|dsh-restart-asar|dsh-retry|dsh-tray-restart)/iu.test(source)) {
    return 'unsupported'
  }
  const clean =
    count(source, MENU_OLD) === 1 &&
    count(source, TRAY_CTOR_OLD) === 1 &&
    count(source, TRAY_MENU_OLD) === 1 &&
    count(source, ITEMS_ANCHOR) === 1
  return clean ? 'clean' : 'unsupported'
}

/** Lines that are only rolldown region comments; removing a pair changes no code. */
const REGION_LINE_RE = /^\s*\/\/#(region|endregion)\b/

/**
 * Remove matched region-marker line pairs until at least `need` bytes are freed.
 * This makes room for the patch without moving any other file in the archive.
 *
 * @param text - text still longer than the original.
 * @param need - bytes to free.
 * @returns shortened text and the exact number of bytes freed.
 */
export function trimRegionMarkers(text, need) {
  if (need <= 0) return { text, freed: 0 }
  const lines = text.split('\n')
  const markers = []
  for (let i = 0; i < lines.length; i += 1) {
    if (REGION_LINE_RE.test(lines[i])) markers.push(i)
  }
  const drop = new Set()
  let freed = 0
  for (let i = 0; i + 1 < markers.length && freed < need; i += 2) {
    const start = markers[i]
    const end = markers[i + 1]
    if (!/^\s*\/\/#region\b/.test(lines[start])) continue
    if (!/^\s*\/\/#endregion\b/.test(lines[end])) continue
    drop.add(start)
    drop.add(end)
    freed += Buffer.byteLength(lines[start], 'utf8') + 1
    freed += Buffer.byteLength(lines[end], 'utf8') + 1
  }
  return { text: lines.filter((_, index) => !drop.has(index)).join('\n'), freed }
}

/**
 * Build patched shell text. The result is always exactly as long as the input
 * in UTF-8 bytes: excess patch bytes are taken from region comments, any
 * remaining deficit is padded with trailing spaces.
 *
 * @param source - stock or already patched main.js text.
 * @returns `{ changed, text, note }`.
 * @throws when the layout is unknown, from another patch, or cannot fit.
 */
export function buildPatch(source) {
  if (typeof source !== 'string' || source === '') {
    throw new Error('main.js is empty or not text')
  }
  const state = status(source)
  if (state === 'patched') return { changed: false, text: source, note: 'already patched' }
  if (state !== 'clean') {
    throw new Error(
      'main.js is not the supported stock desktop shell layout (a different DSH build or another shell patch); nothing will be written',
    )
  }

  let next = source
  next = replaceOnce(next, MENU_OLD, MENU_NEW, 'application menu')
  next = replaceOnce(next, TRAY_CTOR_OLD, TRAY_CTOR_NEW, 'tray constructor')
  next = replaceOnce(next, TRAY_MENU_OLD, TRAY_MENU_NEW, 'tray menu')
  next = replaceOnce(next, ITEMS_ANCHOR, RESTART_BLOCK + ITEMS_ANCHOR, 'menu function anchor')

  const originalBytes = Buffer.byteLength(source, 'utf8')
  let extra = Buffer.byteLength(next, 'utf8') - originalBytes
  if (extra > 0) {
    const trimmed = trimRegionMarkers(next, extra)
    next = trimmed.text
    extra -= trimmed.freed
  }
  if (extra > 0) {
    throw new Error(`patch needs ${String(extra)} more bytes than the shell file allows`)
  }
  if (extra < 0) next += ' '.repeat(-extra)

  if (Buffer.byteLength(next, 'utf8') !== originalBytes) {
    throw new Error('patch length check failed')
  }
  if (status(next) !== 'patched') throw new Error('patched shell text failed its own validation')
  return { changed: true, text: next, note: 'patch ready' }
}

/**
 * Final content checks used before a patch is written.
 * @param text - generated main.js.
 */
export function validatePatched(text) {
  return (
    status(text) === 'patched' &&
    text.includes('app.relaunch();') &&
    text.includes('quitWithoutConfirmation();') &&
    text.includes('messages.restartApplication + " " + messages.aboutProduct') &&
    text.includes('this.options.restart();') &&
    text.includes('inspectQuit()') &&
    text.includes('resolveDesktopQuitPrompt')
  )
}
