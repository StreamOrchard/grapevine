// Opening another app, before the two are linked (so neither can ask the other anything): a guide's
// "Open Stream Multiview" button. Only from what the system already shows about it, never anything
// the apps write for each other:
//   macOS    the app with one of its bundle ids, in an Applications folder or found by Spotlight
//   Windows  its shortcut in the Start Menu or on the Desktop, when what it points to is there
//   Linux    its link, when the system has an app for it
// Each app declares its links (its scheme, and a path for each key: known apps' `links`), and another
// app asks for one by its key: Stream Multiview's 'connected-apps' is
// streammultiview://settings/connected-apps/pear-drops. An app that handles its scheme opens on that
// page. Otherwise it's started again, which brings the copy that's open to the front (its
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
const KEY = /^[a-z][a-z0-9-]*$/;
const SEGMENT = /^[a-z0-9-]+$/;
const FROM = '{from}';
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
 * A link's path, as an app declares it, in segments: plain ones (a-z, 0-9, -), and `{from}` (the
 * slug of the app it's about) last, if at all. null if it isn't one.
 * @param {unknown} path e.g. 'settings/connected-apps/{from}'
 */
function linkPath(path) {
  if (typeof path !== 'string') return null;
  const parts = path.split('/');
  const ok = parts.every((p, i) => SEGMENT.test(p) || (p === FROM && i === parts.length - 1 && i > 0));
  return ok && parts.length ? parts : null;
}

/** An app's links that can be used: { key: segments }. */
function linksOf(app) {
  const out = {};
  if (!app?.scheme || !SCHEME.test(app.scheme)) return out;
  for (const [key, path] of Object.entries(app.links ?? {})) {
    const parts = KEY.test(key) && linkPath(path);
    if (parts) out[key] = parts;
  }
  return out;
}

/**
 * The link that opens an app at one of the links it declares, by its key, about another app: Stream
 * Multiview's 'connected-apps' (`settings/connected-apps/{from}`), from Pear Drops, is
 * streammultiview://settings/connected-apps/pear-drops (its Connected apps page, at Pear Drops' card).
 * @param {{name?: string, scheme?: string, links?: Record<string, string>}} app the app to open (a known app)
 * @param {string} key
 * @param {{from?: {slug: string} | string}} [o] `from`: the app it's about (this one), or its slug
 */
function appLink(app, key, { from } = {}) {
  const parts = linksOf(app)[key];
  if (!parts) throw new Error(`appLink: ${app?.name ?? 'that app'} has no "${key}" link`);
  const slug = typeof from === 'string' ? from : from?.slug;
  const filled = parts.flatMap((p) => (p !== FROM ? [p] : slug ? [encodeURIComponent(slug)] : []));
  return `${app.scheme}://${filled.join('/')}`;
}

/**
 * What a link this app was opened with asks for: `{ link, from }`, `link` being the key of one of
 * the links this app declares and `from` the known app it's about (null if none, or one it doesn't
 * know). null for anything else: another scheme, a path it doesn't declare, a query, too long. Open
 * that page and nothing more.
 * @param {unknown} url
 * @param {{scheme?: string, id?: string, links?: Record<string, string>}} self this app: its scheme and links (its package.json's `grapevine` field)
 */
function readAppLink(url, self, knownApps = KNOWN_APPS) {
  const links = linksOf(self);
  if (typeof url !== 'string' || url.length > MAX_LINK || !Object.keys(links).length) return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${self.scheme}:` || u.search || u.hash) return null;
  const got = [u.hostname, ...u.pathname.split('/')].filter(Boolean);
  for (const [key, parts] of Object.entries(links)) {
    const plain = parts[parts.length - 1] === FROM ? parts.slice(0, -1) : parts;
    if (got.length < plain.length || got.length > parts.length || plain.some((p, i) => got[i] !== p)) continue;
    let name = '';
    try {
      name = got.length > plain.length ? decodeURIComponent(got[plain.length]) : '';
    } catch {}
    const from = (name && knownApps.find((a) => a.slug === name && a.id !== self.id)) || null;
    return { link: key, from };
  }
  return null;
}

/**
 * The link among an app's start-up arguments (Windows and Linux pass it there, on a first start and
 * to the copy that's open: Electron's process.argv and second-instance), read; or null.
 * @param {unknown[]} argv
 * @param {{scheme?: string, id?: string}} self
 */
function appLinkIn(argv, self, knownApps = KNOWN_APPS) {
  if (!Array.isArray(argv) || !self?.scheme || !SCHEME.test(self.scheme)) return null;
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
      return plist && ids.includes(bundleId(plist)) ? { path: dir, links: !!app.scheme && urlSchemes(plist).includes(app.scheme) } : null;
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
          if (target && exists(target)) return { path: lnk, links: handles(app) };
        } catch {}
      }
    }
    return null;
  }

  /**
   * Whether an app can be opened from here, and how: `path` (an .app or a shortcut; null on Linux)
   * and `links` (it handles its scheme, so it can open at one of its links). null when it can't be.
   * @returns {Promise<{path: string | null, links: boolean} | null>}
   */
  async function find(app) {
    if (!app?.id) return null;
    const last = looked.get(app.id);
    if (last && now() - last.at < FOUND_MS) return last.found;
    let found = null;
    if (platform === 'darwin') found = await mac(app);
    else if (platform === 'win32') found = windows(app);
    else if (platform === 'linux' && handles(app)) found = { path: null, links: true };
    looked.set(app.id, { at: now(), found });
    return found;
  }

  /**
   * Opens an app, or brings the copy that's open to the front: at its link `link` (a key it declares,
   * with `from`, the app it's about) when it handles its scheme. A copy too old to know that key
   * still comes to the front.
   * @param {any} app a known app
   * @param {{link?: string | null, from?: {slug: string} | string}} [o]
   * @returns {Promise<{ok: boolean, link: boolean, text: string}>} `link`: opened by its link
   */
  async function open(app, { link = null, from } = {}) {
    const found = await find(app);
    if (!found) return { ok: false, link: false, text: `${app?.name ?? 'The app'} wasn’t found` };
    if (link && found.links && linksOf(app)[link]) {
      try {
        await openExternal(appLink(app, link, { from }));
        return { ok: true, link: true, text: `Opened ${app.name}` };
      } catch {}
    }
    const err = found.path ? await openPath(found.path) : `${app.name} couldn’t be opened`;
    if (err) looked.delete(app.id); // look again next time
    return err ? { ok: false, link: false, text: String(err) } : { ok: true, link: false, text: `Opened ${app.name}` };
  }

  return { find, open };
}

module.exports = { createLauncher, appLink, readAppLink, appLinkIn, linkPath, bundleId, urlSchemes };
