// Opening another app, before the two are linked (so neither can ask the other anything): a guide's
// "Open Stream Multiview" button. Only from what the system already shows about it, never anything
// the apps write for each other:
//   macOS    the app with one of its bundle ids, in an Applications folder or found by Spotlight
//   Windows  its shortcut in the Start Menu or on the Desktop, when what it points to is there
//   Linux    its link, when the system has an app for it
// An app that handles its link (its scheme, e.g. streammultiview://connected-apps/pear-drops) opens
// on that page. Otherwise it's started again, which brings the copy that's open to the front (its
// single-instance lock). A link only ever opens a page: it never switches anything on or pairs.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { KNOWN_APPS } = require('./known-apps');

const FOUND_MS = 60_000; // how long a look is good for
const BUNDLE_ID = /^[A-Za-z0-9.-]+$/;
const SHORTCUT = /^[^\\/:*?"<>|]+$/;
const SCHEME = /^[a-z][a-z0-9+.-]*$/;
/** The pages a link can open. */
const PAGES = ['connected-apps'];
const MAX_LINK = 200;

/** A macOS app's bundle id, from its Info.plist (electron-builder writes it as XML), or null. */
function bundleId(plist) {
  return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null;
}

/** The link schemes a macOS app's Info.plist says it handles. */
function urlSchemes(plist) {
  const out = [];
  for (const [, list] of plist.matchAll(/<key>CFBundleURLSchemes<\/key>\s*<array>([\s\S]*?)<\/array>/g)) {
    for (const [, s] of list.matchAll(/<string>([^<]+)<\/string>/g)) out.push(s.trim().toLowerCase());
  }
  return out;
}

/**
 * The link that opens an app on one of its pages, about another app: `<scheme>://<page>/<slug>`,
 * e.g. streammultiview://connected-apps/pear-drops (its Connected apps page, at Pear Drops' card).
 * @param {{scheme?: string}} app the app to open (a known app)
 * @param {{page?: string, from?: {slug: string} | string}} [o] `from`: the app it's about (this one), or its slug
 */
function appLink(app, { page = 'connected-apps', from } = {}) {
  if (!app?.scheme || !SCHEME.test(app.scheme)) throw new Error('appLink: that app has no link');
  if (!PAGES.includes(page)) throw new Error(`appLink: no page "${page}"`);
  const slug = typeof from === 'string' ? from : from?.slug;
  return `${app.scheme}://${page}${slug ? `/${encodeURIComponent(slug)}` : ''}`;
}

/**
 * What a link this app was opened with asks for: `{ page, from }`, `from` being the known app it's
 * about (null if none, or one it doesn't know). null for anything else: another scheme, another
 * page, too long. Open that page and nothing more.
 * @param {unknown} url
 * @param {{scheme?: string, id?: string}} self this app (its known-apps entry)
 */
function readAppLink(url, self, knownApps = KNOWN_APPS) {
  if (typeof url !== 'string' || url.length > MAX_LINK || !self?.scheme) return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${self.scheme}:` || !PAGES.includes(u.hostname)) return null;
  let slug = '';
  try {
    slug = decodeURIComponent(u.pathname.replace(/^\/+|\/+$/g, ''));
  } catch {}
  const from = (slug && knownApps.find((a) => a.slug === slug && a.id !== self.id)) || null;
  return { page: u.hostname, from };
}

/**
 * The link among an app's start-up arguments (Windows and Linux pass it there, on a first start and
 * to the copy that's open: Electron's process.argv and second-instance), read; or null.
 * @param {unknown[]} argv
 * @param {{scheme?: string, id?: string}} self
 */
function appLinkIn(argv, self, knownApps = KNOWN_APPS) {
  if (!Array.isArray(argv) || !self?.scheme) return null;
  for (const arg of argv) {
    if (typeof arg !== 'string' || !arg.toLowerCase().startsWith(`${self.scheme}:`)) continue;
    const link = readAppLink(arg, self, knownApps);
    if (link) return link;
  }
  return null;
}

/**
 * Finding and opening other apps. Electron's parts are given to it, so this stays plain Node.
 * @param {object} [o]
 * @param {string} [o.platform]
 * @param {Record<string, string | undefined>} [o.env]
 * @param {string} [o.home]
 * @param {(file: string) => boolean} [o.exists]
 * @param {(file: string) => string} [o.read]
 * @param {(cmd: string, args: string[]) => Promise<string>} [o.run] a command's output ('' when it fails)
 * @param {(lnk: string) => {target?: string}} [o.readShortcut] Electron's shell.readShortcutLink (Windows)
 * @param {(file: string) => Promise<string>} [o.openPath] Electron's shell.openPath: '' when it opened
 * @param {(url: string) => Promise<void>} [o.openExternal] Electron's shell.openExternal, for a link
 * @param {(url: string) => string} [o.handlerFor] Electron's app.getApplicationNameForProtocol: '' when nothing handles it
 * @param {() => number} [o.now]
 */
function createLauncher({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  exists = fs.existsSync,
  read = (file) => fs.readFileSync(file, 'utf8'),
  run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 5000 }, (err, out) => resolve(err ? '' : String(out)))),
  readShortcut = () => ({}),
  openPath = async () => 'Can’t open apps here',
  openExternal = async () => {
    throw new Error('Can’t open links here');
  },
  handlerFor = () => '',
  now = Date.now,
} = {}) {
  const looked = new Map(); // app id -> { at, found }

  const plistOf = (dir) => {
    try {
      return exists(dir) ? read(path.posix.join(dir, 'Contents', 'Info.plist')) : null;
    } catch {
      return null;
    }
  };
  const handles = (app) => {
    try {
      return !!app.scheme && SCHEME.test(app.scheme) && !!handlerFor(`${app.scheme}://`);
    } catch {
      return false;
    }
  };

  async function mac(app) {
    const ids = (app.bundleIds ?? []).filter((id) => BUNDLE_ID.test(id));
    if (!ids.length) return null;
    const isIt = (dir) => {
      const plist = plistOf(dir);
      return plist && ids.includes(bundleId(plist)) ? { path: dir, page: !!app.scheme && urlSchemes(plist).includes(app.scheme) } : null;
    };
    // macOS paths, whatever system this runs on (the tests run everywhere).
    for (const name of app.appNames ?? []) {
      for (const dir of [path.posix.join('/Applications', `${name}.app`), path.posix.join(home, 'Applications', `${name}.app`)]) {
        const found = isIt(dir);
        if (found) return found;
      }
    }
    // Somewhere else (renamed, another folder): Spotlight knows it by its bundle id.
    const out = await run('mdfind', [ids.map((id) => `kMDItemCFBundleIdentifier == '${id}'`).join(' || ')]);
    for (const dir of out.split('\n').map((s) => s.trim())) {
      const found = dir.endsWith('.app') && isIt(dir);
      if (found) return found;
    }
    return null;
  }

  function windows(app) {
    const menu = ['Microsoft', 'Windows', 'Start Menu', 'Programs'];
    const dirs = [
      env.APPDATA && path.win32.join(env.APPDATA, ...menu),
      env.ProgramData && path.win32.join(env.ProgramData, ...menu),
      env.USERPROFILE && path.win32.join(env.USERPROFILE, 'Desktop'),
      env.PUBLIC && path.win32.join(env.PUBLIC, 'Desktop'),
    ].filter(Boolean);
    for (const name of (app.appNames ?? []).filter((n) => SHORTCUT.test(n))) {
      for (const dir of dirs) {
        const lnk = path.win32.join(dir, `${name}.lnk`);
        if (!exists(lnk)) continue;
        try {
          const target = readShortcut(lnk)?.target;
          // Its link counts only with the app there too: one left behind by an uninstall opens nothing.
          if (target && exists(target)) return { path: lnk, page: handles(app) };
        } catch {}
      }
    }
    return null;
  }

  /**
   * Whether an app can be opened from here, and how: `path` (an .app or a shortcut; null on Linux)
   * and `page` (it handles its link, so it can open on a page). null when it can't be.
   * @returns {Promise<{path: string | null, page: boolean} | null>}
   */
  async function find(app) {
    if (!app?.id) return null;
    const last = looked.get(app.id);
    if (last && now() - last.at < FOUND_MS) return last.found;
    let found = null;
    if (platform === 'darwin') found = await mac(app);
    else if (platform === 'win32') found = windows(app);
    else if (platform === 'linux' && handles(app)) found = { path: null, page: true };
    looked.set(app.id, { at: now(), found });
    return found;
  }

  /**
   * Opens an app, or brings the copy that's open to the front: on `page` (with `from`, the app it's
   * about) when it handles its link.
   * @param {any} app a known app
   * @param {{page?: string | null, from?: {slug: string} | string}} [o]
   * @returns {Promise<{ok: boolean, page: boolean, text: string}>}
   */
  async function open(app, { page = 'connected-apps', from } = {}) {
    const found = await find(app);
    if (!found) return { ok: false, page: false, text: `${app?.name ?? 'The app'} wasn’t found` };
    if (page && found.page) {
      try {
        await openExternal(appLink(app, { page, from }));
        return { ok: true, page: true, text: `Opened ${app.name}` };
      } catch {}
    }
    const err = found.path ? await openPath(found.path) : `${app.name} couldn’t be opened`;
    if (err) looked.delete(app.id); // look again next time
    return err ? { ok: false, page: false, text: String(err) } : { ok: true, page: false, text: `Opened ${app.name}` };
  }

  return { find, open };
}

module.exports = { createLauncher, appLink, readAppLink, appLinkIn, bundleId, urlSchemes, PAGES };
