'use strict';

// Opening another app (src/opening.js): finding it from what the system shows, on each system, its
// link, and reading a link an app was opened with.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createLauncher, appLink, readAppLink, appLinkIn, bundleId, urlSchemes } = require('../src/opening');
const { KNOWN_APPS } = require('../src/known-apps');

const MV = KNOWN_APPS.find((a) => a.slug === 'stream-multiview');
const PD = KNOWN_APPS.find((a) => a.slug === 'pear-drops');
const schemes = (list) =>
  `<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>x</string><key>CFBundleURLSchemes</key><array>${list.map((s) => `<string>${s}</string>`).join('')}</array></dict></array>`;
const plist = (id, more = '') =>
  `<?xml version="1.0"?><plist><dict><key>CFBundleName</key><string>x</string><key>CFBundleIdentifier</key>\n\t<string>${id}</string>${more}</dict></plist>`;
/** A pretend disk: a path -> its text ('' for a folder or a file whose text doesn't matter). */
const disk = (files) => ({
  exists: (f) => f in files,
  read: (f) => {
    if (!(f in files)) throw new Error('ENOENT');
    return files[f];
  },
});
const macApp = (dir, text) => ({ [dir]: '', [path.posix.join(dir, 'Contents', 'Info.plist')]: text });

test('an Info.plist: its bundle id and the link schemes it handles', () => {
  assert.equal(bundleId(plist('com.example.app')), 'com.example.app');
  assert.equal(bundleId('<plist/>'), null);
  assert.deepEqual(urlSchemes(plist('x', schemes(['StreamMultiview', 'other']))), ['streammultiview', 'other']);
  assert.deepEqual(urlSchemes(plist('x')), []);
});

test('an app’s link, and reading it in that app', () => {
  assert.equal(appLink(MV, { from: PD }), 'streammultiview://connected-apps/pear-drops');
  assert.equal(appLink(MV, { from: 'pear-drops' }), 'streammultiview://connected-apps/pear-drops');
  assert.equal(appLink(MV), 'streammultiview://connected-apps');
  assert.throws(() => appLink({ name: 'X' }), /no link/);
  assert.throws(() => appLink(MV, { page: 'settings' }), /no page/);

  assert.deepEqual(readAppLink('streammultiview://connected-apps/pear-drops', MV), { page: 'connected-apps', from: PD });
  assert.deepEqual(readAppLink('streammultiview://connected-apps/pear-drops/', MV), { page: 'connected-apps', from: PD }, 'a slash after');
  assert.deepEqual(readAppLink('streammultiview://connected-apps', MV), { page: 'connected-apps', from: null });
  assert.deepEqual(readAppLink('streammultiview://connected-apps/nobody', MV), { page: 'connected-apps', from: null }, 'an app it doesn’t know');
  assert.deepEqual(readAppLink('streammultiview://connected-apps/stream-multiview', MV), { page: 'connected-apps', from: null }, 'not itself');
  assert.deepEqual(readAppLink('streammultiview://connected-apps/%E0%A4%A', MV), { page: 'connected-apps', from: null }, 'a broken escape');
  for (const bad of [
    'peardrops://connected-apps/stream-multiview',
    'streammultiview://pair/pear-drops',
    'streammultiview://connected-apps/' + 'x'.repeat(300),
    'not a link',
    '',
    42,
    null,
  ]) {
    assert.equal(readAppLink(bad, MV), null, String(bad).slice(0, 60));
  }
  assert.equal(readAppLink('streammultiview://connected-apps', { name: 'no scheme' }), null);
});

test('the link among the start-up arguments (Windows and Linux)', () => {
  const argv = [
    'C:\\Apps\\Stream Multiview.exe',
    '--allow-file-access',
    'peardrops://connected-apps',
    'streammultiview://pair',
    'StreamMultiview://connected-apps/pear-drops',
  ];
  assert.deepEqual(appLinkIn(argv, MV), { page: 'connected-apps', from: PD }, 'the first one it can read, whatever the case of its scheme');
  assert.equal(appLinkIn(['x', 7], MV), null);
  assert.equal(appLinkIn('streammultiview://connected-apps', MV), null);
  assert.equal(appLinkIn(argv, {}), null);
});

test('macOS: the app in an Applications folder, when its bundle id matches; on its page when it handles its link', async () => {
  const app = '/Applications/Stream Multiview.app';
  const runs = [];
  const l = createLauncher({
    platform: 'darwin',
    home: '/Users/pat',
    ...disk(macApp(app, plist(MV.bundleIds[0], schemes(['streammultiview'])))),
    run: async (...a) => (runs.push(a), ''),
  });
  assert.deepEqual(await l.find(MV), { path: app, page: true });
  assert.equal(runs.length, 0, 'no Spotlight needed');
  // The user's own Applications folder, a copy from before it had a link.
  const mine = '/Users/pat/Applications/Stream Multiview.app';
  assert.deepEqual(
    await createLauncher({ platform: 'darwin', home: '/Users/pat', ...disk(macApp(mine, plist(MV.bundleIds[0]))), run: async () => '' }).find(MV),
    { path: mine, page: false },
  );
});

test('macOS: another app by that name isn’t it; Spotlight finds it elsewhere by its bundle ids', async () => {
  const other = '/Applications/Stream Multiview.app';
  const moved = '/Volumes/Apps/Multiview.app';
  const runs = [];
  const l = createLauncher({
    platform: 'darwin',
    home: '/Users/pat',
    ...disk({ ...macApp(other, plist('com.someone.else')), ...macApp(moved, plist(MV.bundleIds[0])) }),
    run: async (cmd, args) => (runs.push([cmd, ...args]), `/gone/Old.app\n/Users/pat/notes.txt\n${moved}\n`),
  });
  assert.deepEqual(await l.find(MV), { path: moved, page: false });
  assert.deepEqual(runs, [['mdfind', `kMDItemCFBundleIdentifier == '${MV.bundleIds[0]}'`]]);
  // A folder by that name with no Info.plist isn't an app; nowhere is nothing.
  assert.equal(await createLauncher({ platform: 'darwin', home: '/Users/pat', ...disk({ [other]: '' }), run: async () => '' }).find(MV), null);
  assert.equal(await createLauncher({ platform: 'darwin', home: '/Users/pat', ...disk({}), run: async () => '' }).find(MV), null);
});

test('macOS: a copy from before a move (an older bundle id) is found too, and only plain ids reach Spotlight', async () => {
  const moved = {
    ...MV,
    id: 'com.streamorchard.streammultiview',
    bundleIds: ['com.streamorchard.streammultiview', 'com.glowingpear.streammultiview', "bad' || x"],
  };
  const app = '/Applications/Stream Multiview.app';
  assert.deepEqual(
    await createLauncher({ platform: 'darwin', home: '/h', ...disk(macApp(app, plist('com.glowingpear.streammultiview'))), run: async () => '' }).find(moved),
    { path: app, page: false },
  );
  const runs = [];
  await createLauncher({ platform: 'darwin', home: '/h', ...disk({}), run: async (cmd, args) => (runs.push(args[0]), '') }).find(moved);
  assert.deepEqual(runs, [
    "kMDItemCFBundleIdentifier == 'com.streamorchard.streammultiview' || kMDItemCFBundleIdentifier == 'com.glowingpear.streammultiview'",
  ]);
  // No bundle id it can use: no look at all.
  const never = createLauncher({ platform: 'darwin', ...disk({}), run: async () => assert.fail('never asked') });
  assert.equal(await never.find({ ...MV, bundleIds: ["x' || true"] }), null);
  assert.equal(await never.find({ id: 'com.x', name: 'X' }), null);
});

test('Windows: its shortcut in the Start Menu or on the Desktop, when what it points to is there; on its page when its link is handled', async () => {
  const env = { APPDATA: 'C:\\Users\\pat\\AppData\\Roaming', ProgramData: 'C:\\ProgramData', USERPROFILE: 'C:\\Users\\pat', PUBLIC: 'C:\\Users\\Public' };
  const startMenu = 'C:\\Users\\pat\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Stream Multiview.lnk';
  const desktop = 'C:\\Users\\pat\\Desktop\\Stream Multiview.lnk';
  const exe = 'D:\\Apps\\Stream Multiview\\Stream Multiview.exe';
  const targets = { [startMenu]: 'C:\\gone.exe', [desktop]: exe };
  const asked = [];
  const l = createLauncher({
    platform: 'win32',
    env,
    ...disk({ [startMenu]: '', [desktop]: '', [exe]: '' }),
    readShortcut: (lnk) => ({ target: targets[lnk] }),
    handlerFor: (url) => (asked.push(url), 'Stream Multiview'),
  });
  assert.deepEqual(await l.find(MV), { path: desktop, page: true }, 'the Start Menu one points nowhere: the Desktop one');
  assert.deepEqual(asked, ['streammultiview://']);
  const noLink = createLauncher({ platform: 'win32', env, ...disk({ [desktop]: '', [exe]: '' }), readShortcut: () => ({ target: exe }), handlerFor: () => '' });
  assert.deepEqual(await noLink.find(MV), { path: desktop, page: false });
  const throws = createLauncher({
    platform: 'win32',
    env,
    ...disk({ [desktop]: '', [exe]: '' }),
    readShortcut: () => ({ target: exe }),
    handlerFor: () => {
      throw new Error('no');
    },
  });
  assert.deepEqual(await throws.find(MV), { path: desktop, page: false });
  // A link left behind by an uninstall, with nothing there: nothing.
  const broken = createLauncher({
    platform: 'win32',
    env,
    ...disk({ [startMenu]: '' }),
    readShortcut: () => {
      throw new Error('not a shortcut');
    },
    handlerFor: () => 'Stream Multiview',
  });
  assert.equal(await broken.find(MV), null);
  assert.equal(await createLauncher({ platform: 'win32', env: {}, ...disk({}) }).find(MV), null, 'no folders known');
  assert.equal(
    await createLauncher({ platform: 'win32', env, ...disk({ [desktop]: '', [exe]: '' }), readShortcut: () => ({ target: exe }) }).find({
      ...MV,
      appNames: ['bad\\name'],
    }),
    null,
  );
});

test('Linux: only by its link, when the system has an app for it; elsewhere, nothing', async () => {
  assert.deepEqual(await createLauncher({ platform: 'linux', handlerFor: () => 'stream-multiview.desktop' }).find(MV), { path: null, page: true });
  assert.equal(await createLauncher({ platform: 'linux' }).find(MV), null);
  assert.equal(await createLauncher({ platform: 'linux', handlerFor: () => 'x' }).find({ ...MV, scheme: 'Bad Scheme' }), null);
  assert.equal(await createLauncher({ platform: 'freebsd', handlerFor: () => 'x' }).find(MV), null);
  assert.equal(await createLauncher().find(null), null);
});

test('a look is good for a minute', async () => {
  let t = 0;
  let runs = 0;
  const l = createLauncher({ platform: 'darwin', home: '/h', ...disk({}), run: async () => (runs++, ''), now: () => t });
  await l.find(MV);
  await l.find(MV);
  assert.equal(runs, 1);
  t = 61_000;
  await l.find(MV);
  assert.equal(runs, 2);
});

test('opening: on its page by its link, or started again, or why not; a fresh look after a failure', async () => {
  const app = '/Applications/Stream Multiview.app';
  const files = macApp(app, plist(MV.bundleIds[0], schemes(['streammultiview'])));
  const opened = [];
  const links = [];
  let answer = '';
  let linkFails = false;
  const l = createLauncher({
    platform: 'darwin',
    home: '/h',
    ...disk(files),
    run: async () => '',
    openPath: async (f) => (opened.push(f), answer),
    openExternal: async (url) => {
      links.push(url);
      if (linkFails) throw new Error('no');
    },
  });
  assert.deepEqual(await l.open(MV, { from: PD }), { ok: true, page: true, text: 'Opened Stream Multiview' });
  assert.deepEqual(links, ['streammultiview://connected-apps/pear-drops']);
  assert.deepEqual(opened, []);
  // Its link didn't open: started again instead.
  linkFails = true;
  assert.deepEqual(await l.open(MV, { from: PD }), { ok: true, page: false, text: 'Opened Stream Multiview' });
  assert.deepEqual(opened, [app]);
  // No page asked for: started again.
  linkFails = false;
  assert.deepEqual(await l.open(MV, { page: null }), { ok: true, page: false, text: 'Opened Stream Multiview' });
  answer = 'Failed to open';
  assert.deepEqual(await l.open(MV, { page: null }), { ok: false, page: false, text: 'Failed to open' });
  delete files[app];
  assert.deepEqual(await l.open(MV), { ok: false, page: false, text: 'Stream Multiview wasn’t found' }, 'looked again');
  assert.equal((await createLauncher({ platform: 'linux' }).open(null)).ok, false);
  // Linux: its link or nothing.
  const linux = createLauncher({ platform: 'linux', handlerFor: () => 'x', openExternal: async () => assert.fail('a refused link') });
  assert.equal((await linux.open(MV, { page: null })).ok, false);
  // The defaults open nothing.
  assert.deepEqual(await createLauncher({ platform: 'linux', handlerFor: () => 'x' }).open(MV), {
    ok: false,
    page: false,
    text: 'Stream Multiview couldn’t be opened',
  });
  assert.deepEqual(await createLauncher({ platform: 'darwin', home: '/h', ...disk(macApp(app, plist(MV.bundleIds[0]))), run: async () => '' }).open(MV), {
    ok: false,
    page: false,
    text: 'Can’t open apps here',
  });
});
