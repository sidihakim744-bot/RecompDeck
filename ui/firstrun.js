// The first time the launcher opens: a short setup, like a new console. Language, how you play,
// where your games are (and which have recomps), where games go, a few choices. Mouse, keyboard
// or controller.
(() => {
  'use strict';
  const STEPS = ['lang', 'welcome', 'play', 'games', 'library', 'appearance', 'choices', 'sources', 'env', 'data', 'account', 'cloud', 'done'];
  // Cloud saves for every game is only a question once they're signed in, and no account (hence no
  // sign-in) is offered to a player who isn't: both steps are for a session that already exists.
  const steps = () => STEPS.filter((k) => !['account', 'cloud'].includes(k) || (S.account && S.account.signedIn));
  // Detected on this PC for the storage, sources and environment steps: undefined until asked,
  // null while asking, 'error' when the core has no answer (the step then says so and goes on).
  const O = { el: null, step: 0, scanning: false, scanned: false, dir: 1, storageInfo: undefined, storageDefaults: {}, srcData: undefined, srcSel: new Set(), srcImported: [], srcResult: null, runtime: undefined, importing: false, initialLibrary: '' };
  const LOGO = '<svg viewBox="0 0 256 256" aria-hidden="true"><defs><linearGradient id="oobg" x1="0" y1="0" x2="0" y2="256" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#F0C868"/><stop offset="1" stop-color="#D8A63A"/></linearGradient></defs><g stroke-linecap="round" stroke-linejoin="round"><path d="M223.8 93.1A102 102 0 1 1 162.9 32.2" fill="none" stroke="url(#oobg)" stroke-width="16"/><path fill="url(#oobg)" d="M191.1 42.4 161.9 11.6 148.9 47.3Z"/><path d="M84 96V160M53 128H115" fill="none" stroke="url(#oobg)" stroke-width="20"/></g><g fill="url(#oobg)"><circle cx="171" cy="101" r="11"/><circle cx="196" cy="128" r="11"/><circle cx="171" cy="155" r="11"/><circle cx="146" cy="128" r="11"/></g></svg>';
  const ICON = {
    desk: '<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
    tv: '<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="13" rx="2"/><path d="M8 21h8"/><path d="M9 10.5h2M10 9.5v2M14.5 10h.01M15.5 11h.01"/></svg>',
    find: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    disc: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/></svg>',
    look: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z"/><path d="M18.5 15.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/></svg>',
    folder: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H10l2 2.5h7.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/></svg>',
    user: '<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.5" r="3.6"/><path d="M4.8 20a7.2 7.2 0 0 1 14.4 0"/></svg>',
    plus: '<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="8.5" r="3.4"/><path d="M3.5 20a6.6 6.6 0 0 1 11.6-4.3M18.5 14v6M15.5 17h6"/></svg>',
    cloud: '<svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.5 1.6A3.8 3.8 0 0 1 17.5 18z"/><path d="m9.5 13.5 2.5 2.5 3-3.5" /></svg>',
    all: '<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.5 1.6A3.8 3.8 0 0 1 17.5 18z"/><path d="m9.5 13.5 2 2 3.2-3.6"/></svg>',
    pick: '<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 6.5h10M10 12h10M10 17.5h10"/><path d="m3.5 6.5 1.5 1.5 2.5-3"/><circle cx="5.2" cy="12" r=".6"/><circle cx="5.2" cy="17.5" r=".6"/></svg>',
    check: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>',
    bin: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M7 7l1 13h8l1-13"/></svg>',
  };
  const $o = (s) => O.el && O.el.querySelector(s);
  const $$o = (s) => (O.el ? [...O.el.querySelectorAll(s)] : []);

  function firstRun() {
    if (O.el) return;
    // Setup is always in a window, whatever was picked before (Big Picture comes after, if chosen).
    try { window.__TAURI__.window.getCurrentWindow().setFullscreen(false); } catch (e) { /* fine */ }
    O.el = document.createElement('div');
    O.el.className = 'oob';
    O.el.setAttribute('role', 'dialog');
    O.el.setAttribute('aria-modal', 'true');
    O.el.innerHTML = '<div class="oob-aurora" aria-hidden="true"><i></i><i></i><i></i></div><div class="oob-top" data-tauri-drag-region><img class="oob-logo-h" src="img/logo.svg" alt="RecompDeck"><div class="win oob-win"><button type="button" data-o="w-min" aria-label="Minimize"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 6h9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></button><button type="button" data-o="w-max" aria-label="Maximize"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/></svg></button><button type="button" class="close" data-o="w-close" aria-label="Close"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m2 2 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></button></div></div><div class="oob-stage"></div><div class="oob-foot"></div>';
    // Stop the home page behind the wizard from drawing covers and running its animations.
    document.body.classList.add('first-run');
    document.body.append(O.el);
    O.el.addEventListener('click', onClick);
    O.el.addEventListener('keydown', onKey);
    O.el.addEventListener('change', onChange);
    O.el.addEventListener('input', onInput);
    // A fresh run: detections are asked again, and what was imported last time is another session's.
    O.storageInfo = undefined; O.srcData = undefined; O.runtime = undefined;
    O.srcSel = new Set(); O.srcImported = []; O.srcResult = null; O.importing = false;
    O.initialLibrary = S.settings.library_dir || '';
    O.step = 0;
    // Interrupted last time: the step that was reached is remembered in the ui settings (see go),
    // the same place every other choice in setup is kept. Finishing clears it (see finish).
    const savedStep = (S.settings.ui || {}).oob_step;
    if (savedStep) {
      const at = steps().indexOf(savedStep);
      if (at > 0) O.step = at;
    }
    // A Steam Deck is mostly played with its controls: Big Picture mode is the way it starts.
    if (S.deck && !(S.settings.ui || {}).deck_seen) save({ start_in_tv: true, ui: Object.assign({}, S.settings.ui || {}, { deck_seen: true }) }).then(draw);
    draw();
  }
  window.firstRun = firstRun;

  // One per game the player has, not per recomp, or two Zeldas would fill the row with Zeldas.
  const games = () => ownedGames().map(gameShown);
  // A game's name and cover: those of the version the catalog recommends, when it has several.
  const gameShown = (a) => {
    const g = a.title ? index().titles.get(a.title) : null;
    const lead = (g && byId(g.pick)) || a;
    return { name: (g && g.name) || a.game || a.name, cover: lead.cover || a.cover };
  };
  const sw = (k, label, sub) => `<div class="oob-row"><div class="k"><b>${esc(label)}</b><span>${esc(sub)}</span></div><button type="button" class="switch" role="switch" aria-checked="${S.settings[k] !== false}" aria-label="${esc(label)}" data-o="sw" data-k="${k}"></button></div>`;
  const covers = (list) => `<div class="oob-covers">${list.slice(0, 6).map((a) => `<div class="oob-cover" title="${esc(a.name)}">${a.cover ? pic(a.cover) : `<span>${esc(a.name)}</span>`}</div>`).join('')}</div>`;
  // The ui settings with a patch on them, the shape Settings' saveUi writes (saveSettings merges
  // the patch into ui the same way), so setup and Settings always read one another's choices.
  const uiWith = (patch) => Object.assign({}, S.settings.ui || {}, patch);
  // Where setup got to, kept across a close that wasn't a finish: every choice made along the way
  // is already saved by its own control, this only says which screen was showing.
  async function persistStep(k) {
    await save({ ui: uiWith({ oob_step: k }) });
  }
  const paintThemeSafe = () => { try { if (typeof paintTheme === 'function') paintTheme(); } catch (e) { /* fine */ } };
  // Language, the way the first step always did it: load the words, keep the choice in ui, redraw.
  async function applyLang(c) {
    await loadLang(c === 'auto' ? systemLang() : c);
    await save({ ui: uiWith({ lang: c }) });
    tDom();
    draw();
    render(true);
  }
  const lightLabel = () => (typeof tc === 'function' ? tc('Light|theme') : t('Light'));
  // The three detections setup asks the core for, each kept in one place here: asked once when
  // their step is drawn (and again on purpose), an error kept as 'error' so the step can say the
  // answer isn't there instead of inventing one. Nothing here is shown as found unless it was.
  async function loadStorage(force) {
    if (!force && O.storageInfo !== undefined) return;
    O.storageInfo = null;
    try {
      const v = await invoke('setup_storage_info');
      O.storageInfo = Array.isArray(v) ? v : [];
      // The defaults "Use Defaults" goes back to: what the core reported before any change here.
      for (const e of O.storageInfo) if (e && e.key && !(e.key in O.storageDefaults)) O.storageDefaults[e.key] = e.path;
    } catch (e) { O.storageInfo = 'error'; }
    if (O.el && steps()[O.step] === 'library') draw();
  }
  async function loadSources(force) {
    if (!force && O.srcData !== undefined) return;
    O.srcData = null;
    try { O.srcData = await invoke('setup_sources_detect'); } catch (e) { O.srcData = 'error'; }
    if (O.el && steps()[O.step] === 'sources') draw();
  }
  async function loadRuntime(force) {
    if (!force && O.runtime !== undefined) return;
    O.runtime = null;
    try { O.runtime = await invoke('setup_runtime_detect'); } catch (e) { O.runtime = 'error'; }
    if (O.el && steps()[O.step] === 'env') draw();
  }
  // The source links the launcher already has, as Settings lists them: from the ui copy the
  // add-source flow keeps in step, and from the list it read off disk when one was read.
  const knownSourceUrls = () => {
    const out = new Set();
    for (const s of (S.settings.ui || {}).sources || []) { const u = typeof s === 'string' ? s : s && s.url; if (u) out.add(u); }
    for (const s of S.sources || []) if (s && s.url) out.add(s.url);
    return out;
  };
  // The one road a typed or linked source already travels (app.js): fetched, refused and added
  // exactly as in Settings, duplicates included. Undefined only where that file isn't loaded.
  const addSourceFn = () => {
    if (typeof addSourceByUrl === 'function') return addSourceByUrl;
    return typeof window !== 'undefined' && typeof window.addSourceByUrl === 'function' ? window.addSourceByUrl : null;
  };
  const srcHost = (url) => { try { return new URL(url).host || url; } catch (e) { return url; } };
  // The system's own way to get Wine, shown as text to copy: the launcher never runs a package
  // manager. One line per family of distributions, labelled, so the wrong one is never implied.
  const WINE_CMDS = [['Debian / Ubuntu', 'sudo apt install wine'], ['Fedora', 'sudo dnf install wine'], ['Arch', 'sudo pacman -S wine']];
  // The storage rows: a key the core reports, the words Settings use for it where there are any.
  const storageLabel = (k) => ({ library: t('Recomp Library'), downloads: t('Downloads'), temp: t('Temporary'), cache: t('Cache'), backups: t('Backups') })[k] || k;
  // The folder a row shows: the choice made here for folders the launcher has no setting of its
  // own for yet (kept in ui, where dl_limit and friends live), else the one the core reported.
  const storageShown = (e) => (((S.settings.ui || {}).storage_dirs || {})[e.key]) || e.path || '';
  const storageMeta = (e) => {
    const bits = [];
    if (e.exists === false) bits.push(t('Not found'));
    if (e.is_dir === false) bits.push(t('Not a folder'));
    if (e.writable === false) bits.push(t('Read-only'));
    if (typeof fmtB === 'function' && e.free_bytes != null) bits.push(e.total_bytes != null ? tf('{free} of {total} free', { free: fmtB(e.free_bytes), total: fmtB(e.total_bytes) }) : tf('{free} free on this drive', { free: fmtB(e.free_bytes) }));
    return bits.join(' · ');
  };
  const storageRow = (e) => {
    const path = storageShown(e);
    const meta = storageMeta(e);
    // The library row keeps its original button: the handler below it is the one setup always had.
    const acts = e.key === 'library'
      ? `<button type="button" class="btn sm" data-o="lib">${esc(t('Change'))}</button>`
      : `<button type="button" class="btn sm" data-o="storage-pick" data-k="${esc(e.key)}">${esc(t('Change'))}</button>`;
    return `<div class="oob-srow"><div class="oob-srow-k"><b>${esc(storageLabel(e.key))}</b><span class="oob-path" title="${esc(path)}">${esc(path)}</span>${meta ? `<span class="oob-meta">${esc(meta)}</span>` : ''}</div>${acts}</div>`;
  };

  function body(k) {
    switch (k) {
      case 'lang': {
        // The computer's own language first, then the 23 others: a full grid.
        const chosen = (S.settings.ui || {}).lang || 'auto';
        const sys = LANGS.find((l) => l[0] === systemLang());
        return `<div class="oob-logo">${LOGO}</div><h1>${esc(t('Choose your language'))}</h1>
          <div class="oob-langs" role="radiogroup" aria-label="${esc(t('Language'))}"><button type="button" role="radio" aria-checked="${chosen === 'auto'}" class="oob-lang auto" data-o="lang" data-c="auto"><span>${esc(S.os === 'windows' ? t('Same as Windows') : t('Same as your computer'))}</span><small>${esc(sys ? sys[1] : 'English (US)')}</small></button>${LANGS.map(([c, n]) => `<button type="button" role="radio" aria-checked="${c === chosen}" class="oob-lang" data-o="lang" data-c="${c}" lang="${c}">${esc(n)}</button>`).join('')}</div>`;
      }
      case 'welcome':
        return `<div class="oob-logo big">${LOGO}</div><h1>${esc(t('Welcome to RecompDeck'))}</h1><p class="oob-lead">${esc(t('Your own games, rebuilt for PC. A minute of setup and you\'re in.'))}</p>
          <div class="oob-three">
            <div class="oob-card">${ICON.find}<b>${esc(t('Finds your games'))}</b><span>${esc(t('Point it at your game backups and it spots the ones with recomps.'))}</span></div>
            <div class="oob-card">${ICON.disc}<b>${esc(t('Sets them up from your copy'))}</b><span>${esc(t('Your disc image or ROM is checked once. After that, you just press Play.'))}</span></div>
            <div class="oob-card">${ICON.look}<b>${esc(t('Your way'))}</b><span>${esc(t('Settings, shaders and mods for every game, at a desk or on a TV.'))}</span></div>
          </div>`;
      case 'play': {
        const tv = !!S.settings.start_in_tv;
        return `<h1>${esc(t('How will you play?'))}</h1><p class="oob-lead">${esc(t('You can switch any time.'))}</p>
          <div class="oob-two" role="radiogroup" aria-label="${esc(t('How will you play?'))}">
            <button type="button" role="radio" aria-checked="${!tv}" class="oob-pick" data-o="play" data-v="desk">${ICON.desk}<b>${esc(t('At a desk'))}</b><span>${esc(t('A window, with a mouse and keyboard. Hold Menu on a controller to switch to Big Picture mode.'))}</span></button>
            <button type="button" role="radio" aria-checked="${tv}" class="oob-pick" data-o="play" data-v="tv">${ICON.tv}<b>${esc(t('On a TV'))}</b><span>${esc(t('Full screen and made for a controller. It opens this way every time.'))}</span></button>
          </div>${S.deck && S.steam ? `<div class="oob-deck"><div><b>${esc(t('On a Steam Deck'))}</b><span>${esc((S.settings.ui || {}).in_steam ? t('RecompDeck is in your Steam library. Open it from Gaming Mode.') : t('Add RecompDeck to Steam and it\'s right there in Gaming Mode, opening in Big Picture mode.'))}</span></div>${(S.settings.ui || {}).in_steam ? '' : `<button type="button" class="btn main" data-o="deck-steam">${esc(t('Add to Steam'))}</button>`}</div>` : ''}`;
      }
      case 'games': {
        const dirs = S.settings.rom_dirs || [];
        const found = games();
        const status = O.scanning ? `<p class="oob-status"><span class="spinr"></span>${esc(t('Looking through your folders…'))}</p>`
          : found.length ? `<p class="oob-status ok">${ICON.check}${esc(tn(found.length, 'Found 1 game that has a recomp', 'Found {n} games that have recomps'))}</p>${covers(found)}`
            : O.scanned && dirs.length ? `<p class="oob-status">${esc(t('None of these have recomps yet. You\'ll hear about it when one does.'))}</p>` : '';
        // The folders the player's emulators already list: one press adds them all.
        if (O.emus === undefined) { O.emus = null; invoke('emulator_folders').then((f) => { O.emus = (f || []).filter((x) => !dirs.includes(x.path)); draw(); }).catch(() => { O.emus = []; }); }
        const emus = (O.emus || []).filter((x) => !dirs.includes(x.path));
        // As a Flatpak: ~/Games/ROMs is read directly, no picker. Offered until it's added.
        const romBtn = S.flatpak && !dirs.some((d) => /\/Games\/ROMs\/?$/.test(d)) ? `<button type="button" class="btn main" data-o="romdir" title="${esc(t('Put your ROMs and disc images here and the launcher finds them on its own.'))}">${ICON.folder}${esc(t('Use Games/ROMs'))}</button>` : '';
        const emuBtn = emus.length ?`<button type="button" class="btn main oob-add" data-o="emus">${ICON.folder}${esc(tf('Add {n} from {emus}', { n: emus.length, emus: [...new Set(emus.map((x) => x.emu))].join(', ') }))}</button>` : '';
        return `<h1>${esc(t('Where do you keep your ROMs?'))}</h1><p class="oob-lead">${esc(t('Add the folders with your disc images, ROMs and game backups. The launcher finds the games that have recomps. Nothing leaves your PC.'))}</p>
          <div class="oob-box">${dirs.map((d) => `<div class="oob-dir"><span title="${esc(d)}">${esc(d)}</span><button type="button" class="btn sm icon danger" data-o="rm" data-path="${esc(d)}" aria-label="${esc(t('Remove'))}" title="${esc(t('Remove'))}">${ICON.bin}</button></div>`).join('')}
          ${emuBtn}${romBtn
            // The Flatpak: Games/ROMs first and highlighted, the picker beside it.
            ? `<div class="oob-choice">${romBtn}<span class="oob-or">${esc(t('or'))}</span><button type="button" class="btn" data-o="add">${ICON.folder}${esc(dirs.length ? t('Add another folder') : t('Add a folder'))}</button></div>`
            : `<button type="button" class="btn${dirs.length || emus.length ? '' : ' main'} oob-add" data-o="add">${ICON.folder}${esc(dirs.length ? t('Add another folder') : t('Add a folder'))}</button>`}</div>${status}<p class="oob-free">${esc(t('You can also add your own download sources later, in Settings → Download sources.'))}</p>`;
      }
      case 'library': {
        const lib = S.settings.library_dir || '';
        const info = (S.libs || []).find((l) => l.path === lib);
        // What the core reports about this PC's folders; asked once, on the way in, like the
        // emulator folders above. Without an answer the library row still works as it always did.
        if (O.storageInfo === undefined) loadStorage();
        const entries = Array.isArray(O.storageInfo) ? O.storageInfo : [];
        const haveLib = entries.some((e) => e && e.key === 'library');
        const libRow = haveLib ? '' : `<div class="oob-dir big"><span title="${esc(lib)}">${esc(lib)}</span><button type="button" class="btn sm" data-o="lib">${esc(t('Change'))}</button></div>
          ${info && info.free && typeof fmtB === 'function' ? `<p class="oob-free">${esc(tf('{free} free on this drive', { free: fmtB(info.free) }))}</p>` : ''}`;
        const head = O.storageInfo === 'error'
          ? `<p class="oob-status">${esc(t("Storage info isn't available right now."))}</p>`
          : !entries.length ? `<p class="oob-status"><span class="spinr"></span>${esc(t('Checking…'))}</p>` : '';
        return `<h1>${esc(t('Storage'))}</h1><p class="oob-lead">${esc(t('Where games and downloads go. These are the folders this PC reported.'))}</p>
          <div class="oob-box">${entries.map((e) => e && e.key ? storageRow(e) : '').join('')}${libRow}${head}
          ${sharedLibraryNote([lib])}<div class="oob-srow-acts"><button type="button" class="btn sm" data-o="storage-defaults">${esc(t('Use Defaults'))}</button></div></div>
          <div class="oob-deck"><div><b>${esc(t('Already have recomps?'))}</b><span>${esc(t('Bring in the ones you installed yourself, with another launcher or in Steam. They keep updating from here, where they are.'))}</span></div><button type="button" class="btn" data-o="adopt">${esc(t('Bring Your Recomps'))}</button></div>`;
      }
      case 'appearance': {
        const ui = S.settings.ui || {};
        const theme = ui.theme === 'light' ? 'light' : ui.oled ? 'oled' : 'dark';
        const accent = /^#[0-9a-f]{6}$/i.test(ui.accent || '') ? ui.accent : '#E8B84B';
        const seg = (act, opts, cur) => `<div class="seg oob-seg" role="radiogroup">${opts.map(([k, n, v]) => `<button type="button" role="radio" aria-checked="${cur === k}" data-o="${act}" data-k="${v !== undefined ? v : k}">${esc(n)}</button>`).join('')}</div>`;
        // The same three rows as Settings → Appearance, writing the same ui keys it writes:
        // theme/oled, accent, radius — and painted at once by the same paintTheme Settings calls.
        return `<h1>${esc(t('Appearance'))}</h1><p class="oob-lead">${esc(t('Changes apply right away.'))}</p>
          <div class="oob-box rows">
            <div class="oob-row"><div class="k"><b>${esc(t('Theme'))}</b><span>${esc(t('Dark, black for OLED screens, or light.'))}</span></div>${seg('theme', [['dark', t('Dark')], ['oled', t('OLED')], ['light', lightLabel()]], theme)}</div>
            <div class="oob-row"><div class="k"><b>${esc(t('Accent colour'))}</b><span>${esc(t('The one thing to do, links and highlights. Empty: the theme\'s own.'))}</span></div><span class="acts oob-acts"><input type="color" class="src-color oob-accent" data-o="accent" value="${esc(accent)}" aria-label="${esc(t('Accent colour'))}"><button type="button" class="btn sm" data-o="accent-save">${esc(t('Save'))}</button><button type="button" class="btn sm" data-o="accent-reset">${esc(t('Default'))}</button></span></div>
            <div class="oob-row"><div class="k"><b>${esc(t('Corner roundness'))}</b><span>${esc(t('How round buttons, cards and panels are.'))}</span></div>${seg('radius', [[4, t('Sharp'), 4], [8, t('Normal'), 8], [12, t('Round'), 12]], Number(ui.radius) || 12)}</div>
          </div><p class="oob-free">${esc(t('All of these are in Settings later.'))}</p>`;
      }
      case 'choices': {
        // The choices step, grown into Preferences: the same switches it always had, plus the
        // language, Big Picture, starting with the PC and the speed limit — each writing the
        // same key Settings writes (see the handlers in onClick/onChange below).
        const ui = S.settings.ui || {};
        const langOpts = [['auto', tf('Same as your computer ({lang})', { lang: (typeof LANGS !== 'undefined' && (LANGS.find((x) => x[0] === systemLang()) || ['', 'English (US)']))[1] })]].concat(typeof LANGS !== 'undefined' ? LANGS : []).map(([c, n]) => `<option value="${c}"${(ui.lang || 'auto') === c ? ' selected' : ''}>${esc(n)}</option>`).join('');
        const dlLimits = typeof DL_LIMITS !== 'undefined' && DL_LIMITS.length ? DL_LIMITS : [0, 1, 2, 5, 10, 25, 50];
        const dlOpts = dlLimits.map((n) => `<option value="${n}"${Number(ui.dl_limit || 0) === n ? ' selected' : ''}>${esc(n ? tf('{n} MB/s', { n }) : t('No Limit'))}</option>`).join('');
        const swOn = (k, on, label, sub) => `<div class="oob-row"><div class="k"><b>${esc(label)}</b><span>${esc(sub)}</span></div><button type="button" class="switch" role="switch" aria-checked="${!!on}" aria-label="${esc(label)}" data-o="sw" data-k="${k}"></button></div>`;
        const loginNote = typeof startAtLoginNote === 'function' ? startAtLoginNote() : '';
        return `<h1>${esc(t('Preferences'))}</h1><p class="oob-lead">${esc(t('All of these are in Settings later.'))}</p>
          <div class="oob-box rows">
            <div class="oob-row"><div class="k"><b>${esc(t('Language'))}</b><span>${esc(t('The launcher and its quick menu over your games.'))}</span></div><select class="sel oob-sel" data-o="pref-lang" aria-label="${esc(t('Language'))}">${langOpts}</select></div>
            ${sw('check_updates', t('Look for updates'), t('Checks for new versions of your games when the launcher opens.'))}
            ${sw('backup_before_update', t('Back up your saves'), t('Before every update, so you can always go back.'))}
            ${sw('notify', t('Notifications'), t('RecompDeck updates, new versions from developers you follow, and games you saved from Coming Soon.'))}
            ${sw('discord', t('Discord'), t('Shows the game you\'re playing on your profile.'))}
            ${swOn('start_in_tv', S.settings.start_in_tv, t('Start in Big Picture mode'), t('Opens full screen, ready for a controller. Good for a TV or a handheld.'))}
            ${S.canStartAtLogin ? swOn('start_at_login', S.settings.start_at_login, t('Start with your PC'), loginNote) : ''}
            <div class="oob-row"><div class="k"><b>${esc(t('Speed Limit'))}</b><span>${esc(t('Keeps downloads under this speed, so the rest of your home\'s internet stays quick.'))}</span></div><select class="sel oob-sel" data-o="dl-limit" aria-label="${esc(t('Speed Limit'))}">${dlOpts}</select></div>
          </div>`;
      }
      case 'sources': {
        if (O.srcData === undefined) loadSources();
        const head = `<h1>${esc(t('Download sources'))}</h1><p class="oob-lead">${esc(t('Sources found on this PC, in Hydra and Ascendara. Tick the ones to import.'))}</p>`;
        if (O.srcData === 'error') return `${head}<p class="oob-status">${esc(t("Source detection isn't available right now."))}</p><button type="button" class="btn" data-o="src-recheck">${esc(t('Check again'))}</button>`;
        if (!O.srcData) return `${head}<p class="oob-status"><span class="spinr"></span>${esc(t('Checking…'))}</p>`;
        const known = knownSourceUrls();
        const apps = Array.isArray(O.srcData.apps) ? O.srcData.apps : [];
        const anySource = apps.some((a) => a && Array.isArray(a.sources) && a.sources.length);
        if (!anySource) return `${head}<div class="oob-box"><p class="oob-lead">${esc(t('No sources were found on this PC.'))}</p><button type="button" class="btn" data-o="next">${esc(t('Continue without importing'))}</button></div>`;
        const srcRow = (s) => {
          const url = s && s.url ? String(s.url) : '';
          const usable = !!(url && s.compatible);
          const added = !!url && known.has(url);
          const checked = added || O.srcSel.has(url);
          const meta = [s && s.format ? String(s.format) : '', s && s.entries != null ? tf('{n} games', { n: s.entries }) : ''].filter(Boolean).join(' · ');
          const tag = added ? `<em class="tag">${esc(t('Already added'))}</em>` : s && s.compatible ? `<em class="tag ok">${esc(t('Compatible'))}</em>` : `<em class="tag">${esc(t('Not compatible'))}</em>`;
          // The url rides in data-srcurl, not data-url: the global click handler opens
          // data-url in the browser, which would steal the tick from the checkbox.
          return `<label class="oob-src-row"><input type="checkbox" data-o="src-check" data-srcurl="${esc(url)}"${checked ? ' checked' : ''}${usable && !added ? '' : ' disabled'}><span class="oob-src-k"><b>${esc((s && s.name) || srcHost(url))}</b><span class="oob-path" title="${esc(url)}">${esc(url ? srcHost(url) : '')}</span>${meta ? `<span class="oob-meta">${esc(meta)}</span>` : ''}${s && s.note ? `<span class="oob-meta">${esc(s.note)}</span>` : ''}</span>${tag}</label>`;
        };
        const appBox = (a) => (a ? `<div class="oob-appsub"><h3>${esc(a.name || a.id || '')}</h3>${(a.config_paths || []).map((p) => `<span class="oob-path" title="${esc(p)}">${esc(p)}</span>`).join('')}</div>${(a.sources || []).map(srcRow).join('')}` : '');
        const summary = O.srcResult ? `<p class="oob-status">${esc([tn(O.srcResult.imported.length, '1 source imported', '{n} sources imported'), tn(O.srcResult.skipped.length, '1 source skipped', '{n} sources skipped'), tn(O.srcResult.failed.length, '1 source failed', '{n} sources failed')].join(' · '))}</p>` : '';
        const nonePicked = !O.srcSel.size;
        return `${head}<div class="oob-box rows">${apps.map(appBox).join('')}</div>${summary}
          <button type="button" class="btn main" data-o="src-import"${nonePicked || O.importing ? ' disabled' : ''}>${esc(t('Import Selected'))}</button>`;
      }
      case 'env': {
        if (O.runtime === undefined) loadRuntime();
        const head = `<h1>${esc(t('Gaming Environment'))}</h1><p class="oob-lead">${esc(t('What this PC has for running Windows recomps.'))}</p>`;
        if (O.runtime === 'error') return `${head}<p class="oob-status">${esc(t("Runtime detection isn't available right now."))}</p><button type="button" class="btn" data-o="env-recheck">${esc(t('Check again'))}</button>`;
        if (!O.runtime) return `${head}<p class="oob-status"><span class="spinr"></span>${esc(t('Checking…'))}</p>`;
        const r = O.runtime, os = r.os || S.os || '';
        const recs = (r.recommendations || []).map((x) => `<div class="oob-srow"><div class="oob-srow-k"><b>${esc(x && x.id ? String(x.id).charAt(0).toUpperCase() + String(x.id).slice(1) : '')}</b>${x && x.detail ? `<span class="oob-meta">${esc(x.detail)}</span>` : ''}</div><em class="tag${x && x.status === 'ok' ? ' ok' : ''}">${esc(x && x.status === 'missing' ? t('Missing') : x && x.status === 'ok' ? t('OK') : t('Unknown'))}</em></div>`).join('');
        // Windows runs recomps as they are: no Proton or Wine is offered, whatever was reported.
        if (os === 'windows') return `${head}<div class="oob-box rows"><p class="oob-lead">${esc(t("On Windows, recomps run as they are. Proton and Wine aren't needed."))}</p>${recs}</div>`;
        const list = (items, fmt) => (items || []).map(fmt).join('');
        const steam = r.steam || {}, proton = r.proton || {}, wine = r.wine || {};
        const cmds = os !== 'linux' || wine.found ? '' : `<div class="oob-cmds"><b>${esc(t('Wine'))}</b>${WINE_CMDS.map(([who, cmd]) => `<div class="oob-cmd-row"><span class="oob-meta">${esc(who)}</span><code class="oob-cmd" tabindex="0">${esc(cmd)}</code><button type="button" class="btn sm" data-o="copy-cmd" data-cmd="${esc(cmd)}">${esc(t('Copy'))}</button></div>`).join('')}</div>`;
        const protonRow = os === 'linux' ? `<div class="oob-row"><div class="k"><b>${esc(t('Play Windows recomps with Proton'))}</b><span>${esc(t("Recomps that only have a Windows version install that one and play through Proton. Steam's Proton, GE-Proton, umu-launcher and Wine are found on their own."))}</span></div><button type="button" class="switch" role="switch" aria-checked="${!!S.settings.proton}" aria-label="${esc(t('Play Windows recomps with Proton'))}" data-o="sw" data-k="proton"></button></div>` : '';
        return `${head}<div class="oob-box rows">
          <div class="oob-srow"><div class="oob-srow-k"><b>${esc(t('Steam'))}</b><span class="oob-meta">${steam.found ? (steam.paths || []).map((p) => esc(p)).join('<br>') : esc(t('Not found'))}</span></div>${steam.found ? `<button type="button" class="btn sm" data-o="open-steam">${esc(t('Open Steam'))}</button>` : `<em class="tag">${esc(t('Not found'))}</em>`}</div>
          <div class="oob-srow"><div class="oob-srow-k"><b>${esc(t('Proton'))}</b><span class="oob-meta">${proton.found ? list(proton.versions, (v) => `${esc(v.name || '')}${v.source ? ' · ' + esc(v.source) : ''}<br><span class="oob-path">${esc(v.path || '')}</span>`) : esc(t('Not found'))}</span></div><em class="tag${proton.found ? ' ok' : ''}">${esc(proton.found ? t('OK') : t('Not found'))}</em></div>
          <div class="oob-srow"><div class="oob-srow-k"><b>${esc(t('Wine'))}</b><span class="oob-meta">${wine.found ? list(wine.versions, (v) => `${esc(v.name || '')}<br><span class="oob-path">${esc(v.path || '')}</span>`) + ((wine.prefixes || []).length ? `<br>${esc(tn(wine.prefixes.length, '1 prefix', '{n} prefixes'))}` : '') : esc(t('Not found'))}</span></div><em class="tag${wine.found ? ' ok' : ''}">${esc(wine.found ? t('OK') : t('Not found'))}</em></div>
          ${protonRow}${recs}${cmds}</div>
          <button type="button" class="btn" data-o="env-recheck">${esc(t('Check again'))}</button>`;
      }
      case 'data': {
        // Off unless the player turns them on.
        const sw2 = (k, label, sub) => `<div class="oob-row"><div class="k"><b>${esc(label)}</b><span>${esc(sub)}</span></div><button type="button" class="switch" role="switch" aria-checked="${!!S.settings[k]}" aria-label="${esc(label)}" data-o="sw" data-k="${k}"></button></div>`;
        return `<h1>${esc(t('Help Improve RecompDeck?'))}</h1><p class="oob-lead">${esc(t('Both are off unless you turn them on. You can change this any time in Settings.'))}</p>
          <div class="oob-box rows">
            ${sw2('share_usage', t('Share usage and diagnostics'), t('Your PC\'s parts, which games you play and for how long, and what went wrong when one crashes or won\'t install. No names, no files.'))}
            ${sw2('share_stats', t('Share anonymous usage stats'), t('When the launcher is open and which recomps are being played, under a random ID that isn\'t linked to you or your account.'))}
          </div><p class="oob-free"><a href="#" data-o="what">${esc(t('What\'s sent'))}</a></p>`;
      }
      case 'account': {
        const a = S.account || {};
        return `<div class="oob-logo oob-cloud">${ICON.cloud}</div><h1>${esc(t('You\'re signed in'))}</h1><p class="oob-lead">${esc(tf('As {name}. Next, pick which games back up their saves.', { name: a.user.username }))}</p>`;
      }
      case 'cloud': {
        // The same two answers as the question signed-in players get later (account.js), picked
        // like How Will You Play. Every game is marked until they pick: Continue keeps it.
        const all = (S.settings.ui || {}).cloud_all !== false;
        const [every, mine] = window.cloudAllChoices();
        const tag = (c) => (c.tag ? `<em class="oob-rec">${esc(c.tag)}</em>` : '');
        const pick = (c, icon, on) => `<button type="button" role="radio" aria-checked="${on}" class="oob-pick" data-o="cloud" data-v="${c.v}">${icon}<b>${esc(c.label)}${tag(c)}</b><span>${esc(c.sub)}</span></button>`;
        return `<h1>${esc(t('Back up your saves?'))}</h1><p class="oob-lead">${esc(t('After you play, a game\'s saves can go to your account, ready on any PC. A copy always stays on this PC.'))}</p>
          <div class="oob-two" role="radiogroup" aria-label="${esc(t('Back up your saves?'))}">${pick(every, ICON.all, all)}${pick(mine, ICON.pick, !all)}</div>`;
      }
      default: {
        // The last screen is the review: everything read back from the settings as they now
        // stand (the same keys Settings reads), with a way back to the step that sets each one.
        const found = games();
        const ui = S.settings.ui || {};
        const themeName = ui.theme === 'light' ? lightLabel() : ui.oled ? t('OLED') : t('Dark');
        const look = [themeName, /^#[0-9a-f]{6}$/i.test(ui.accent || '') ? ui.accent : '', ([4, 8, 12].includes(Number(ui.radius)) ? { 4: t('Sharp'), 8: t('Normal'), 12: t('Round') } : {})[Number(ui.radius)] || ''].filter(Boolean).join(' · ');
        const langName = (typeof LANGS !== 'undefined' && LANGS.find((l) => l[0] === (ui.lang || 'auto'))) || null;
        const langShown = ui.lang && ui.lang !== 'auto' ? (langName ? langName[1] : ui.lang) : (typeof LANGS !== 'undefined' && (LANGS.find((l) => l[0] === systemLang()) || [])[1]) || 'English (US)';
        const srcVal = O.srcResult ? [tn(O.srcResult.imported.length, '1 source imported', '{n} sources imported'), O.srcResult.failed.length ? tn(O.srcResult.failed.length, '1 source failed', '{n} sources failed') : ''].filter(Boolean).join(' · ') : '—';
        const rt = O.runtime && O.runtime !== 'error' ? O.runtime : null;
        const envVal = !rt ? t('Not available.') : [t('Steam'), t('Proton'), t('Wine')].map((n, i) => {
          const part = [rt.steam, rt.proton, rt.wine][i];
          return `${n}: ${part && part.found ? t('OK') : t('Not found')}`;
        }).join(' · ');
        const rev = (label, value, k) => `<div class="oob-srow"><div class="oob-srow-k"><b>${esc(label)}</b><span class="oob-path" title="${esc(value)}">${esc(value)}</span></div><button type="button" class="btn sm" data-o="goto" data-k="${k}">${esc(t('Change'))}</button></div>`;
        return `<div class="oob-logo big done">${LOGO}</div><h1>${esc(t('You\'re all set'))}</h1>
          <p class="oob-lead">${esc(found.length ? tn(found.length, 'One of your games has a recomp. It\'s in your Library, ready to install.', '{n} of your games have recomps. They\'re in your Library, ready to install.') : t('Find something to play in the Catalog.'))}</p>
          <div class="oob-box rows">
            ${rev(t('Storage'), S.settings.library_dir || '', 'library')}
            ${rev(t('Appearance'), look, 'appearance')}
            ${rev(t('Preferences'), langShown, 'choices')}
            ${rev(t('Download sources'), srcVal, 'sources')}
            ${rev(t('Gaming Environment'), envVal, 'env')}
          </div>${found.length ? covers(found) : ''}`;
      }
    }
  }

  function draw() {
    if (!O.el) return;
    const k = steps()[O.step];
    const stage = $o('.oob-stage');
    stage.innerHTML = `<div class="oob-step ${O.dir < 0 ? 'back' : ''}" data-step="${k}">${body(k)}</div>`;
    const last = O.step === steps().length - 1;
    $o('.oob-foot').innerHTML = `<div class="oob-side">${O.step > 0 ? `<button type="button" class="btn" data-o="back">${esc(t('Back'))}</button>` : ''}</div>
      <div class="oob-dots" aria-hidden="true">${steps().map((s, i) => `<i class="${i === O.step ? 'on' : i < O.step ? 'past' : ''}"></i>`).join('')}</div>
      <div class="oob-side r">${k === 'games' && !(S.settings.rom_dirs || []).length ? `<button type="button" class="btn" data-o="next">${esc(t('Skip'))}</button>` : ''}<button type="button" class="btn main" data-o="${last ? 'finish' : 'next'}"${O.scanning || O.importing ? ' disabled' : ''}>${esc(last ? t('Finish Setup') : t('Continue'))}</button></div>`;
    O.el.setAttribute('aria-label', t('Set up RecompDeck'));
    const f = $o('.oob-step [aria-checked="true"]') || $o('.oob-step .btn.main') || $o('.oob-foot .btn.main');
    if (f) f.focus({ preventScroll: true });
  }

  async function save(patch) {
    const next = Object.assign({}, S.settings, patch);
    try { if (!S.settingsMissing) await invoke('save_settings', { settings: next }); S.settings = next; } catch (e) { fail(e); }
  }

  async function scan() {
    O.scanning = true; draw();
    try { S.roms = await invoke('scan_roms'); S.owned = await invoke('rom_matches'); if (window.addOwned) await window.addOwned(); } catch (e) { fail(e); }
    O.scanning = false; O.scanned = true;
    draw();
    render(true);
  }

  async function onClick(e) {
    const b = e.target.closest('[data-o]');
    if (!b || b.disabled) return;
    const win = () => window.__TAURI__.window.getCurrentWindow();
    switch (b.dataset.o) {
      // Setup is in a window like the rest: it can be moved, made smaller or closed.
      case 'w-min': return win().minimize();
      case 'w-max': return win().toggleMaximize();
      case 'w-close': return win().close();
      case 'lang': {
        const c = b.dataset.c;
        await applyLang(c);
        const again = $o(`[data-c="${c}"]`);
        if (again) again.focus({ preventScroll: true });
        return;
      }
      case 'deck-steam': {
        b.disabled = true;
        if (window.selfToSteam) await window.selfToSteam(false);
        b.disabled = false;
        return draw();
      }
      case 'play':
        await save({ start_in_tv: b.dataset.v === 'tv' });
        $$o('.oob-pick').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
        return;
      case 'cloud':
        await window.setCloudAll(b.dataset.v === 'true');
        $$o('.oob-pick').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
        return;
      case 'add': {
        const p = await pickFile({ title: t('A folder with your games'), directory: true }).catch(fail);
        if (!p) return;
        await save({ rom_dirs: uniq([...(S.settings.rom_dirs || []), p]) });
        return scan();
      }
      case 'romdir': {
        const p = await invoke('games_rom_folder').catch(fail);
        if (!p) return;
        await save({ rom_dirs: uniq([...(S.settings.rom_dirs || []), p]) });
        return scan();
      }
      case 'emus': {
        const add = (O.emus || []).map((x) => x.path);
        if (!add.length) return;
        await save({ rom_dirs: uniq([...(S.settings.rom_dirs || []), ...add]) });
        return scan();
      }
      case 'rm':
        await save({ rom_dirs: (S.settings.rom_dirs || []).filter((d) => d !== b.dataset.path) });
        return scan();
      case 'lib': {
        const p = await pickFile({ title: t('Where new games install'), directory: true, defaultPath: S.settings.library_dir }).catch(fail);
        if (!p) return;
        await save({ library_dir: typeof p === 'string' ? p : p.path, asked_location: true });
        try { S.libs = await invoke('libraries'); } catch (err) { /* fine */ }
        return draw();
      }
      case 'sw': {
        const k = b.dataset.k, on = b.getAttribute('aria-checked') !== 'true';
        // Starting with the PC changes the system's own list first (Settings' startAtLogin,
        // the same function its switch calls) and shows what the system took.
        if (k === 'start_at_login' && typeof startAtLogin === 'function') {
          b.setAttribute('aria-checked', String(on));
          await startAtLogin(on);
          b.setAttribute('aria-checked', String(!!S.settings.start_at_login));
          return;
        }
        b.setAttribute('aria-checked', String(on));
        return save({ [k]: on });
      }
      // Appearance, painted at once: the aria-checked follows the press in place (like Play
      // above) so the preview is the wizard itself changing, with no redraw in between.
      case 'theme': {
        const k = b.dataset.k;
        await save({ ui: uiWith({ theme: k === 'light' ? 'light' : '', oled: k === 'oled' }) });
        paintThemeSafe();
        $$o('[data-o="theme"]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
        return;
      }
      case 'radius':
        await save({ ui: uiWith({ radius: Number(b.dataset.k) }) });
        paintThemeSafe();
        $$o('[data-o="radius"]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
        return;
      case 'accent-save': {
        const box = $o('[data-o="accent"]');
        await save({ ui: uiWith({ accent: box ? box.value : '' }) });
        paintThemeSafe();
        return;
      }
      case 'accent-reset':
        await save({ ui: uiWith({ accent: '' }) });
        paintThemeSafe();
        return draw();
      case 'storage-pick': {
        const k = b.dataset.k;
        const reported = (Array.isArray(O.storageInfo) ? O.storageInfo.find((e) => e && e.key === k) : null) || {};
        const p = await pickFile({ title: t('Where new games install'), directory: true, defaultPath: storageShown({ key: k, path: reported.path || '' }) }).catch(fail);
        if (!p) return;
        const path = typeof p === 'string' ? p : p.path;
        if (!path) return;
        // Folders with no setting of their own yet (downloads is the library's .downloads,
        // temp/cache/backups are the launcher's own): kept beside dl_limit in ui, and only
        // what the picker handed back — a cancelled or refused pick saves nothing.
        await save({ ui: uiWith({ storage_dirs: Object.assign({}, (S.settings.ui || {}).storage_dirs || {}, { [k]: path }) }) });
        return draw();
      }
      case 'storage-defaults': {
        const libTo = O.storageDefaults.library || O.initialLibrary;
        // One save at a time, like every other handler here: two in flight would each be
        // built on the settings before the other landed, and the later would undo the first.
        if (libTo && libTo !== S.settings.library_dir) await save({ library_dir: libTo, asked_location: true });
        await save({ ui: uiWith({ storage_dirs: {} }) });
        try { S.libs = await invoke('libraries'); } catch (err) { /* fine */ }
        await loadStorage(true);
        return draw();
      }
      case 'src-recheck': return loadSources(true);
      case 'env-recheck': return loadRuntime(true);
      case 'open-steam': return invoke('open_url', { url: 'steam://open/main' }).catch(fail);
      case 'copy-cmd': {
        const cmd = b.dataset.cmd || '';
        let ok = false;
        try {
          if (typeof copyText === 'function') ok = await copyText(cmd);
          else if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(cmd); ok = true; }
        } catch (e) { ok = false; }
        // Nothing copied: the line stays on screen selected-by-hand territory (tabindex code).
        if (ok && typeof toast === 'function') toast(t('Copied.'));
        return;
      }
      case 'src-import': {
        if (O.importing) return;
        const urls = [...new Set([...O.srcSel].filter(Boolean))];
        if (!urls.length || !addSourceFn()) return;
        O.importing = true;
        draw();
        const res = { imported: [], skipped: [], failed: [] };
        for (const url of urls) {
          const was = knownSourceUrls().has(url);
          try { await addSourceFn()(url); } catch (e) { /* the existing flow reports its own errors */ }
          if (knownSourceUrls().has(url)) {
            if (was) res.skipped.push(url);
            else { res.imported.push(url); if (!O.srcImported.includes(url)) O.srcImported.push(url); }
          } else res.failed.push(url);
          if (!res.failed.includes(url)) O.srcSel.delete(url);
        }
        O.srcResult = res;
        O.importing = false;
        return draw();
      }
      case 'goto': {
        const at = steps().indexOf(b.dataset.k);
        if (at < 0) return;
        O.dir = -1;
        O.step = at;
        await persistStep(b.dataset.k);
        return draw();
      }
      case 'adopt': return window.adoptAct && window.adoptAct('adopt', b);
      case 'what': e.preventDefault(); return invoke('open_url', { url: 'https://recompstore.com/privacy#launcher' }).catch(fail);
      case 'back': return go(-1);
      case 'next': return go(1);
      case 'finish': return finish();
    }
  }

  async function go(d) {
    const n = O.step + d;
    if (n < 0 || n >= steps().length) return;
    // Continue on the cloud step without picking keeps the one marked: every game.
    const leavingCloud = d > 0 && steps()[O.step] === 'cloud';
    if (leavingCloud && (S.settings.ui || {}).cloud_all == null) await window.setCloudAll(true);
    O.dir = d;
    O.step = n;
    const k = steps()[n];
    if (k === 'library') invoke('libraries').then((l) => { S.libs = l; if (steps()[O.step] === 'library') draw(); }).catch(() => {});
    if (k === 'library') loadStorage();
    if (k === 'sources') loadSources();
    if (k === 'env') loadRuntime();
    await persistStep(k);
    draw();
  }

  async function finish() {
    if (O.finishing) return;
    O.finishing = true;
    // The remembered step goes with completion: a later "run setup again" starts at the top.
    await save({ setup_done: true, asked_location: true, data_asked: true, ui: Object.assign({}, S.settings.ui || {}, { oob_step: '' }) });
    if (!O.el) return;
    document.body.classList.remove('first-run');
    O.el.classList.add('out');
    const tv = !!S.settings.start_in_tv;
    setTimeout(() => { if (O.el) O.el.remove(); O.el = null; }, 450);
    S.view = 'home';
    S.anim = 'enter';
    render(true);
    if (tv && window.startTV) window.startTV();
  }

  // The selects and checkboxes setup draws: each writes the same key its Settings twin writes.
  async function onChange(e) {
    const el = e.target;
    const k = el && el.dataset && el.dataset.o;
    if (!k) return;
    if (k === 'pref-lang') return applyLang(el.value);
    if (k === 'dl-limit') {
      await save({ ui: uiWith({ dl_limit: Number(el.value) || 0 }) });
      try { if (typeof sendLimits === 'function') await sendLimits(); } catch (err) { /* fine */ }
      return;
    }
    if (k === 'accent') {
      await save({ ui: uiWith({ accent: el.value || '' }) });
      paintThemeSafe();
      return;
    }
    if (k === 'src-check') {
      const url = el.dataset.srcurl || '';
      if (!url) return;
      if (el.checked) O.srcSel.add(url); else O.srcSel.delete(url);
      const btn = $o('[data-o="src-import"]');
      if (btn) btn.disabled = !O.srcSel.size;
    }
  }
  // The accent colour previews as it is picked (painted, not yet saved; the change saves it,
  // the way Settings saves on its Save button).
  function onInput(e) {
    const el = e.target;
    if (!el || !el.dataset || el.dataset.o !== 'accent') return;
    S.settings.ui = uiWith({ accent: el.value || '' });
    paintThemeSafe();
  }

  // Arrow keys and a controller's d-pad move between the things on screen.
  function nearest(dir) {
    const cur = document.activeElement && O.el.contains(document.activeElement) ? document.activeElement : null;
    const all = $$o('button:not([disabled])').filter((x) => x.offsetParent);
    if (!cur) { if (all[0]) all[0].focus(); return; }
    const r = cur.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let best = null, score = Infinity;
    for (const e of all) {
      if (e === cur) continue;
      const q = e.getBoundingClientRect(), ex = q.left + q.width / 2, ey = q.top + q.height / 2;
      const dx = ex - cx, dy = ey - cy;
      let main, side;
      if (dir === 'right') { if (q.left < r.right - 4) continue; main = dx; side = dy; }
      else if (dir === 'left') { if (q.right > r.left + 4) continue; main = -dx; side = dy; }
      else if (dir === 'down') { if (q.top < r.bottom - 4) continue; main = dy; side = dx; }
      else { if (q.bottom > r.top + 4) continue; main = -dy; side = dx; }
      const sc = main + Math.abs(side) * 2.4;
      if (sc < score) { score = sc; best = e; }
    }
    if (best) best.focus();
  }
  function onKey(e) {
    // Inside a field the arrows belong to the field (a select's own list, a colour picker's):
    // only on the wizard's buttons do they move between controls.
    if (e.target.matches('input, select, textarea')) return;
    const dirs = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
    if (dirs[e.key]) { e.preventDefault(); nearest(dirs[e.key]); }
    else if (e.key === 'Escape' && O.step > 0) { e.preventDefault(); go(-1); }
  }
  // Signed in while setup is open: the Account step shows it.
  window.oobRedraw = () => { if (O.el && steps()[O.step] === 'account') draw(); };
  window.oobPad = (b) => {
    if (!O.el || document.querySelector('.scrim')) return false;
    if (['up', 'down', 'left', 'right'].includes(b)) nearest(b);
    else if (b === 'a') { const f = document.activeElement; if (f && O.el.contains(f)) f.click(); }
    else if (b === 'b') go(-1);
    else if (b === 'menu') { const n = $o('.oob-foot .btn.main'); if (n) n.click(); }
    return true;
  };
})();
