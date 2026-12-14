/**
 * Synthetic fixtures. The shell fixture is valid JavaScript containing the
 * exact anchors of DSH Desktop 0.3.0-rc.2, so syntax checks run for real
 * without depending on an installed application.
 */

import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'

export function makeStockShell({ regions = 120, version = 'fixture-shell-marker' } = {}) {
  const regionPairs = Array.from(
    { length: regions },
    (_, i) => `//#region fixture-${i}\n//#endregion`,
  ).join('\n')
  return [
    `// ${version}`,
    regionPairs,
    '//#region tray',
    'var DesktopTray = class {',
    '\trelabel() {',
    '\t\tconst tray = this.tray;',
    '\t\tif (tray === void 0) return;',
    '\t\tconst { messages } = this.options.locale();',
    '\t\ttray.setToolTip(messages.aboutProduct);',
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
    '\t}',
    '};',
    '//#endregion',
    '//#region main',
    'async function main() {',
    '\tlet quitting = false;',
    '\tlet tray;',
    '\tconst backend = { host: undefined };',
    '\tconst hideCommands = [];',
    '\tconst trayIconPath = "tray.ico";',
    '\tconst currentDesktopLocale = () => ({ messages: {} });',
    '\tconst resolveDesktopQuitPrompt = () => undefined;',
    '\tconst quitWithoutConfirmation = () => {};',
    '\tconst app = { relaunch() {}, quit() {} };',
    '\tconst dialog = { showMessageBox: async () => ({ response: 1 }) };',
    '\tconst nativeImage = { createFromPath: () => ({}) };',
    '\tconst applicationItems = () => [',
    '\t\t{',
    '\t\t\trole: "toggleDevTools",',
    '\t\t\tlabel: currentDesktopLocale().messages.toggleDevToolsMenu',
    '\t\t},',
    '\t\t{ type: "separator" },',
    '\t\t...hideCommands,',
    '\t\t{',
    '\t\t\trole: "quit",',
    '\t\t\tlabel: "Quit"',
    '\t\t}',
    '\t];',
    '\tvoid applicationItems;',
    '\tconst development = false;',
    '\tif (process.platform === "win32") try {',
    '\t\ttray = new DesktopTray({',
    '\t\t\ticonPath: trayIconPath,',
    '\t\t\tlocale: currentDesktopLocale,',
    '\t\t\topen: () => {},',
    '\t\t\tquit: () => { app.quit(); }',
    '\t\t});',
    '\t} catch (error) { console.warn(error); }',
    '\tvoid tray; void quitting; void backend; void hideCommands; void trayIconPath;',
    '\tvoid resolveDesktopQuitPrompt; void quitWithoutConfirmation; void dialog; void nativeImage; void development;',
    '}',
    '//#endregion',
    'export {};',
    '',
  ].join('\n')
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Write a minimal but real asar with one ordinary sibling file and an optional
 * integrity record for lib/main.js.
 */
export function writeAsarFixture(path, text, { integrity = true, sibling = 'sibling-file-content' } = {}) {
  const mainBytes = Buffer.from(text, 'utf8')
  const siblingBytes = Buffer.from(sibling, 'utf8')
  const blockSize = 4 * 1024 * 1024
  const entry = {
    size: mainBytes.length,
    offset: String(siblingBytes.length),
  }
  if (integrity) {
    entry.integrity = {
      algorithm: 'SHA256',
      hash: sha256(mainBytes),
      blockSize,
      blocks: [sha256(mainBytes)],
    }
  }
  const header = {
    files: {
      'sibling.txt': { size: siblingBytes.length, offset: '0' },
      lib: { files: { 'main.js': entry } },
    },
  }
  const headerText = JSON.stringify(header)
  const jsonSize = Buffer.byteLength(headerText, 'utf8')
  // Electron's asar header pickle occupies 16 + jsonSize + 2 bytes before data.
  const padding = 10
  const headerSize = jsonSize + padding
  const dataBase = 8 + headerSize
  const prefix = Buffer.alloc(16)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(headerSize, 4)
  prefix.writeUInt32LE(jsonSize + 4, 8)
  prefix.writeUInt32LE(jsonSize, 12)
  const headerBytes = Buffer.from(headerText, 'utf8')
  const padBytes = Buffer.alloc(dataBase - 16 - jsonSize)
  const data = Buffer.concat([siblingBytes, mainBytes])
  writeFileSync(path, Buffer.concat([prefix, headerBytes, padBytes, data]))
  return { mainBytes, siblingBytes, header, headerText, jsonSize, headerSize, dataBase, entry }
}
