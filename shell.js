/* ============================================================================
   لیجر — آف لائن شیل (v55، v56 میں پراجیکٹ سوئچنگ)
   یہ فائل Netlify سائٹ پر چلتی ہے (index.html سے لوڈ ہوتی ہے)۔ پہلے یہی کام Apps Script کے اندر چھوٹا "شیل" کرتا تھا؛ اب یہ سائٹ خود
   ایپ کا دروازہ ہے، اس لیے:
     • ایپ کے صفحے (html/pre/post) فون کی IndexedDB میں محفوظ ہوتے ہیں — نیٹ نہ ہو تب بھی آئیکن سے ایپ کھل جاتی ہے؛
     • صفحے ہر بار پورے نہیں آتے (build ملے تو صرف چھوٹے حصے)، موبائل ڈیٹا کی بچت؛
     • نیٹ نہ ہو تو لکھا ہوا ڈیٹا فون میں قطار میں رہتا ہے (صفحات کا اپنا offlineQueueV1 / کیش بک / گودام) اور نیٹ آتے ہی خود شیٹ میں چلا جاتا ہے؛
     • "نیٹ ہے مگر ڈیٹا نہیں چل رہا" کی صورت بھی پکڑی جاتی ہے (ping.txt) — صفحات کو window.parent.__netDown سے پتا چلتا ہے۔
   ڈیٹا اور حساب کتاب پہلے کی طرح Google Sheet / Apps Script ہی میں رہتے ہیں۔
   ========================================================================== */
(function () {
  'use strict';
  var CFG = window.__SHELL_CFG || {};
  var APP = String(CFG.appUrl || '');
  if (!APP) return;
  var VERSION = 'shell-v10';
  var DB_NAME = 'ledger_offline_v1';
  var SK = 'ledger_session', OUTK = 'ledger_logged_out', LASTK = '__shellLast', IDLEK = 'ledger_idle_ms';
  var DEFAULT_IDLE = 720 * 3600000;                         // Code.gs کا SESSION_IDLE_HOURS (سرور سے بھی آتا ہے)
  var PAGES = ['index', 'billbook_t', 'billbook_f', 'billbook_p', 'cashbook', 'godownkhata', 'gatepass', 'ratebook', 'owner', 'closing', 'brokery'];
  var PREFETCH_GAP = 450, PREFETCH_MIN_AGE = 6 * 3600000;

  var cache = {};                                           // page → {build, html} (میموری میں؛ IndexedDB سے بھری جاتی ہے)
  var cur = null, seq = 0, openSeq = 0, busyTimer = null, pend = null, lastParams = null, failParams = null;
  var netDown = false, pingFails = 0, wasDown = false, prefetching = false, prefetchedFor = '';
  var idleMs = DEFAULT_IDLE;
  var bannerT = null, qWas = 0;

  function $(id) { return document.getElementById(id); }
  function ls(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function lsj(k, d) { try { var v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch (e) { return d; } }
  function lsWorks() { try { var k = '__lsprobe'; localStorage.setItem(k, '1'); localStorage.removeItem(k); return true; } catch (e) { return false; } }
  function hash(s) { var h = 5381, i; s = String(s); for (i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
  var NS = hash(APP);

  try { var im = Number(ls(IDLEK)); if (im > 3600000) idleMs = im; } catch (e0) {}

  /* ------------------------- IndexedDB (ناکام ہو تو خاموشی سے صرف میموری) ------------------------- */
  var _db = null;
  function db() {
    if (_db) return _db;
    _db = new Promise(function (res) {
      try {
        var rq = indexedDB.open(DB_NAME, 1);
        rq.onupgradeneeded = function () { try { if (!rq.result.objectStoreNames.contains('kv')) rq.result.createObjectStore('kv'); } catch (e) {} };
        rq.onsuccess = function () { res(rq.result); };
        rq.onerror = function () { res(null); };
        rq.onblocked = function () { res(null); };
      } catch (e) { res(null); }
    });
    return _db;
  }
  function idbGet(k) {
    return db().then(function (d) {
      if (!d) return null;
      return new Promise(function (res) {
        try { var r = d.transaction('kv', 'readonly').objectStore('kv').get(NS + '|' + k); r.onsuccess = function () { res(r.result === undefined ? null : r.result); }; r.onerror = function () { res(null); }; }
        catch (e) { res(null); }
      });
    });
  }
  function idbSet(k, v) {
    return db().then(function (d) {
      if (!d) return false;
      return new Promise(function (res) {
        try { var tx = d.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, NS + '|' + k); tx.oncomplete = function () { res(true); }; tx.onerror = tx.onabort = function () { res(false); }; }
        catch (e) { res(false); }
      });
    });
  }

  /* ------------------------------------ نام اور کلیدیں ------------------------------------ */
  function normPage(p) {
    var n = String(p == null || p === '' ? 'index' : p).replace(/ /g, '+').toLowerCase().trim();
    var m = { 'billbook+f': 'billbook_f', 'billbook+t': 'billbook_t', 'billbook+p': 'billbook_p', 'billbookf': 'billbook_f', 'billbookt': 'billbook_t', 'billbookp': 'billbook_p', 'billbook': 'billbook_t' };
    return m[n] || n;
  }
  function isDemoParams(p) { return !!(p && (p.demo === '1' || /^DEMO\d{6,}$/.test(String(p.userId || '')))); }
  function partsKey(page, uid) { return 'parts|' + normPage(page) + '|' + (uid || ''); }
  function sess() { var s = lsj(SK, null); return (s && s.u && s.t) ? s : null; }
  function uidOf(params) { return String((params && params.userId) || (sess() && sess().u) || ''); }

  /* ------------------------------------ دکھانے کا ڈھانچہ ------------------------------------ */
  function busy(on) {
    var b = $('__busy'); if (!b) return;
    clearTimeout(busyTimer);
    if (!on) { b.className = ''; return; }
    if (!cur) { b.className = 'on show'; return; }
    b.className = 'on';
    busyTimer = setTimeout(function () { b.className = 'on show'; }, 350);
  }
  function post(body, ms) {
    return new Promise(function (res, rej) {
      var done = false, ctl = null;
      try { ctl = (typeof AbortController === 'function') ? new AbortController() : null; } catch (e) {}
      var t = setTimeout(function () { if (done) return; done = true; try { if (ctl) ctl.abort(); } catch (e) {} var er = new Error('timeout'); er.kind = 'net'; rej(er); }, ms || 45000);
      var opts = { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) };
      if (ctl) opts.signal = ctl.signal;
      fetch(APP, opts).then(function (r) { return r.json(); }).then(function (d) {
        if (done) return; done = true; clearTimeout(t); res(d);
      }, function (er) { if (done) return; done = true; clearTimeout(t); er = er || new Error('net'); er.kind = 'net'; rej(er); });
    });
  }
  // نیٹ آف لائن ہو تو صفحے کے اندر "گھر/واپس" بھی شیل کے ذریعے جائیں (کئی صفحات window.location.href = APP_URL کرتے ہیں — وہ یہاں سائٹ سے باہر لے جاتا)
  var OVERRIDE = '<script>try{window.goHome=window.goBack=function(){__nav(__withSession(String(window.APP_URL||"")),true);};}catch(e){}<\/script>';
  // نیٹ کی نگرانی (ping) کہے "نیٹ نہیں" تو صفحات کو navigator.onLine بھی false دکھائے — یوں "سگنل ہے مگر ڈیٹا نہیں چل رہا" پر بھی سب صفحات
  // آف لائن راستہ اپناتے ہیں (قطار میں رکھنا، مقامی ڈیٹا)، بجائے اس کے کہ درخواست لٹکی رہے
  var ONLINE_FIX = '<script>try{var __od=Object.getOwnPropertyDescriptor(Navigator.prototype,"onLine");Object.defineProperty(navigator,"onLine",{configurable:true,get:function(){try{if(window.parent.__netDown===true)return false;}catch(e){}return __od.get.call(navigator);}});}catch(e){}<\/script>';
  function assemble(html, pre, post_) {
    var inj = '<base target="_top">' + ONLINE_FIX + pre, m = /<head[^>]*>/i.exec(html);
    if (m) html = html.slice(0, m.index + m[0].length) + inj + html.slice(m.index + m[0].length);
    else html = inj + html;
    return html + post_ + OVERRIDE;
  }
  function qs(p) {
    var a = []; Object.keys(p || {}).forEach(function (k) { a.push(encodeURIComponent(k) + '=' + encodeURIComponent(p[k])); });
    return a.length ? '?' + a.join('&') : '';
  }
  function swapIn(f) {
    var old = cur; cur = f;
    busy(false);
    var fl = $('__fail'); if (fl) fl.style.display = 'none';
    if (old && old !== f) { try { old.src = 'about:blank'; } catch (e) {} setTimeout(function () { try { if (old.parentNode) old.parentNode.removeChild(old); } catch (e) {} }, 50); }
  }
  function strayNav(f) {
    // صفحے نے آئی فریم کو شیل سے باہر کسی اور پتے پر موڑ دیا (مثلاً سیدھا APP_URL) — فریم ہٹا کر شیل کے اندر ہی گھر کھولیں
    if (f !== cur && !(pend && pend.f === f)) return;
    entry({ home: true });
  }
  function mountFrame(full) {
    var my = ++seq, f = document.createElement('iframe');
    f.className = '__pg';
    f.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen; geolocation; microphone; camera');
    f.style.visibility = 'hidden';
    var revealed = false;
    function reveal() { if (revealed || my !== seq) return; revealed = true; f.style.visibility = 'visible'; swapIn(f); }
    pend = { f: f, my: my, ok: false, reveal: reveal };
    f.onload = function () {
      var h = 'about:srcdoc';
      try { h = String(f.contentWindow.location.href); } catch (e) { h = 'cross'; }
      if (h !== 'about:srcdoc' && h !== 'about:blank') { strayNav(f); return; }
      setTimeout(reveal, 0);
    };
    setTimeout(function () { if (pend && pend.my === my && pend.ok) reveal(); }, 10000);
    setTimeout(function () { if (my === seq && !revealed) reveal(); }, 12000);     // پرانے طریقے (document.write) کی ضرورت نہیں — فریم ہی دکھا دیں
    document.body.appendChild(f);
    f.srcdoc = full;
  }
  function show(p, params, stale) {
    var full = assemble(p.html, p.pre, p.post);
    try {
      if (params && (params.page || 'index') !== 'login' && params.userId) sessionStorage.setItem(LASTK, JSON.stringify(params)); else sessionStorage.removeItem(LASTK);
    } catch (e) {}
    try { if (p.title) document.title = p.title; } catch (e2) {}
    staleNote(!!stale);
    try { window.__ledgerShell.page = p.page; window.__ledgerShell.fromCache = !!stale; } catch (e3) {}
    mountFrame(full);
  }

  /* ------------------------------------ پیغام / بینر ------------------------------------ */
  function staleNote(on) {
    var el = $('__stale'); if (!el) return;
    if (!on) { el.style.display = 'none'; return; }
    el.style.display = 'block';
  }
  function queueCount() {
    var n = 0;
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i) || '';
        if (/(^|_)offlineQueueV1$/.test(k) || /cashbook2_pendingSyncRows$/.test(k)) {
          var a = JSON.parse(localStorage.getItem(k) || '[]');
          if (a && a.length) n += a.length;
        }
      }
    } catch (e) {}
    return n;
  }
  function paintNet() {
    var el = $('__net'); if (!el) return;
    var q = queueCount(), txt = '', cls = '';
    if (netDown) { txt = '📴 آف لائن — آپ کا ڈیٹا فون میں محفوظ ہو رہا ہے' + (q ? ' (' + q + ' بھیجنے باقی)' : ''); cls = 'off'; }
    else if (q > 0) { txt = '🔄 شیٹ میں بھیجا جا رہا ہے… ' + q + ' باقی'; cls = 'sync'; }
    else if (qWas > 0) { txt = '✅ سب ڈیٹا شیٹ میں پہنچ گیا'; cls = 'ok'; clearTimeout(bannerT); bannerT = setTimeout(function () { qWas = 0; paintNet(); }, 3500); qWas = 0; }
    if (q > 0) qWas = q;
    if (!txt) { el.style.display = 'none'; el.className = ''; return; }
    el.textContent = txt; el.className = cls; el.style.display = 'block';
  }

  /* --------------------------------- محفوظ شدہ صفحات کا ذخیرہ --------------------------------- */
  function saveParts(p, params) {
    if (!p || !p.page || typeof p.pre !== 'string' || isDemoParams(params)) return;
    var uid = uidOf(params);
    if (p.html) { cache[p.page] = { build: p.build, html: p.html }; idbSet('html|' + p.page, { build: p.build, html: p.html }); }
    else if (cache[p.page]) { /* html پہلے سے ہے */ }
    idbSet(partsKey(p.page, uid), { page: p.page, build: p.build, pre: p.pre, post: p.post, title: p.title || '', at: Date.now() });
    if (p.idleMs && p.idleMs > 3600000) { idleMs = p.idleMs; lsSet(IDLEK, String(p.idleMs)); }
  }
  function fromCache(params) {
    var page = normPage(params && params.page), uid = uidOf(params);
    if (isDemoParams(params)) return Promise.resolve(null);
    return idbGet(partsKey(page, uid)).then(function (rec) {
      if (!rec) return null;
      var h = cache[page] && cache[page].html ? Promise.resolve(cache[page]) : idbGet('html|' + page);
      return h.then(function (hc) {
        if (!hc || !hc.html) return null;
        cache[page] = { build: hc.build, html: hc.html };
        return { page: page, build: rec.build, html: hc.html, pre: rec.pre, post: rec.post, title: rec.title };
      });
    });
  }
  function loadCache() {
    return Promise.all(PAGES.concat(['login', 'adminpanel']).map(function (pg) {
      return idbGet('html|' + pg).then(function (r) { if (r && r.html) cache[pg] = { build: r.build, html: r.html }; });
    }));
  }

  /* ------------------------------------ صفحہ کھولنا ------------------------------------ */
  /* ----------- (v56) دوسرے پراجیکٹ (شہر) پر جانا — اسی سائٹ کے اندر، تاکہ آف لائن سہولت ہر پراجیکٹ کے یوزر کو ملے -----------
     دو موقعوں پر: (۱) یوزر منتقل ہو چکا (سرور moved+newUrl بتاتا ہے)؛ (۲) لاگ اِن/سائن اپ پر ڈائریکٹری بتائے کہ فون نمبر دوسرے پراجیکٹ کا ہے۔
     نیا پراجیکٹ اسی سائٹ کے ?app=… پر کھلتا ہے (اپنی الگ آف لائن کیش کے ساتھ) اور اس فون کا آئیکن آگے سے وہیں کھلتا ہے (ledger_app_sticky)۔ */
  var APP_RE = /^(https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.\-]+|macros)\/s\/[A-Za-z0-9_\-]{15,300}\/exec)(?:\?([^\s#]*))?(?:#.*)?$/;
  function switchApp(u, params) {
    var m = APP_RE.exec(String(u || ''));
    if (!m) return false;
    var base = m[1], q = m[2] || '';
    if (base === APP) return false;                                   // وہی پراجیکٹ — عام کھلنا
    var n = 0;                                                         // چکر سے بچاؤ: ایک منٹ میں 3 سے زیادہ سوئچ نہیں
    try {
      n = Number(sessionStorage.getItem('__swN') || '0'); var t0 = Number(sessionStorage.getItem('__swT') || '0');
      if (Date.now() - t0 > 60000) n = 0;
      sessionStorage.setItem('__swN', String(n + 1)); sessionStorage.setItem('__swT', String(Date.now()));
    } catch (e) {}
    if (n >= 3) return false;
    lsSet('ledger_app', base); lsSet('ledger_app_sticky', '1');
    // منتقلی پر جو صفحہ کھولنا چاہ رہے تھے وہی نئے پراجیکٹ پر کھلے (entry() آخری کھلے صفحے کے پیرامیٹر دہراتا ہے)
    if (!q && params && params.userId && params.tenantSheetId) { try { sessionStorage.setItem(LASTK, JSON.stringify(params)); } catch (e0) {} }
    var extra = q;
    if (!extra && params && params.page && params.page !== 'login') extra = 'page=' + encodeURIComponent(params.page);
    try { window.location.replace(window.location.pathname + '?app=' + encodeURIComponent(base) + '&sw=1' + (extra ? '&' + extra : '')); } catch (e2) { return false; }
    return true;
  }

  function open(params, noCache) {
    var mine = ++openSeq;
    params = params || {};
    lastParams = params;
    busy(true);
    function fallback(er) {
      return fromCache(params).then(function (p) {
        if (mine !== openSeq) return;
        if (p) { show(p, params, true); return; }
        busy(false); fail(params, er);
      });
    }
    if (netDown || navigator.onLine === false) { var e0 = new Error('offline'); e0.kind = 'net'; return fallback(e0); }
    var have = {};
    if (!noCache) Object.keys(cache).forEach(function (k) { have[k] = cache[k].build; });
    return fromCache(params).then(function (c) {
      return post({ action: 'openPage', params: params, have: have }, c ? 14000 : 45000).then(function (d) {
        if (mine !== openSeq) return;
        if (!d || d.status !== 'success') { var es = new Error((d && d.message) || 'bad'); es.kind = 'srv'; throw es; }
        if (d.moved && d.newUrl) {                                       // 🚚 یوزر دوسرے پراجیکٹ میں منتقل ہو چکا
          if (switchApp(d.newUrl, params)) return;
          var em = new Error('یہ اکاؤنٹ نئے سرور پر منتقل ہو چکا ہے — "پرانے طریقے سے کھولیں" دبائیں'); em.kind = 'srv'; throw em;
        }
        if (d.fullHtml) { staleNote(false); mountFrame(String(d.fullHtml)); return; }
        var p = d.parts;
        if (!p || !p.page) { var eb = new Error('bad'); eb.kind = 'srv'; throw eb; }
        if (p.html) cache[p.page] = { build: p.build, html: p.html };
        else if (cache[p.page] && cache[p.page].build === p.build) p.html = cache[p.page].html;
        else { if (!noCache) return open(params, true); var en = new Error('nohtml'); en.kind = 'srv'; throw en; }
        saveParts(p, params);
        show(p, params, false);
        schedulePrefetch(params, p);
      }).catch(function (er) {
        if (mine !== openSeq) return;
        if (er && er.kind === 'net') return fallback(er);
        busy(false); fail(params, er);
      });
    });
  }
  function entry(opt) {
    opt = opt || {};
    var base = {}; Object.keys(CFG.entry || {}).forEach(function (k) { base[k] = CFG.entry[k]; });
    if (opt.home) base = {};
    var s = lsj(SK, null), out = lsj(OUTK, {}) || {}, has = ls('ledger_has_account') === '1', phone = ls('ledger_last_phone') || '';
    var fresh = !!(s && s.u && s.t && typeof s.at === 'number' && (Date.now() - s.at) < idleMs && !out[s.u]);
    var p = base;
    // 🔒 لنک کی شناخت صرف تب مانی جائے جب وہ اسی فون کے اپنے تازہ لاگ اِن سے ملے (v47 کا اصول)
    var cU = base.userId || '', cT = base.tenantSheetId || '';
    if ((cU || cT) && lsWorks()) {
      var same = !!(fresh && s.u === cU && s.t === cT);
      delete base.userId; delete base.tenantSheetId; delete base.vt;
      if (!same && base.page && base.page !== 'login') delete base.page;
    }
    delete base.rtoken; delete base.dkey; delete base.action; delete base.noshell; delete base.app; delete base.id; delete base.stay; delete base.n; delete base.sw;
    if (base.signup !== '1') delete base.name;            // نام صرف نئے اکاؤنٹ کی بھری ہوئی معلومات (signup) میں رہنے دیں
    if (CFG.standalone) base.installed = '1';
    if (fresh) {
      p.userId = s.u; p.tenantSheetId = s.t;
      var last = null; try { last = JSON.parse(sessionStorage.getItem(LASTK) || 'null'); } catch (e) {}
      if (!opt.home && last && last.userId === s.u && last.tenantSheetId === s.t) p = last;
    } else if (has && base.rs !== '1' && base.signup !== '1') { p.page = 'login'; p.tab = 'login'; if (phone) p.phone = phone; }
    return open(p);
  }

  /* ----------------- پیشگی محفوظ کرنا: سب صفحے ایک بار، تاکہ نیٹ بند ہونے پر ہر صفحہ کھل سکے ----------------- */
  function schedulePrefetch(params, p) {
    if (isDemoParams(params) || !params.userId || !params.tenantSheetId || netDown) return;
    var key = params.userId + '|' + p.build;
    if (prefetching || prefetchedFor === key) return;
    prefetchedFor = key;
    setTimeout(function () { prefetchAll(params.userId, params.tenantSheetId, p.build); }, 5000);
  }
  function prefetchAll(uid, tid, build) {
    if (prefetching) return;
    prefetching = true;
    var list = PAGES.slice(), n = 0;
    function next() {
      if (!list.length || netDown || navigator.onLine === false) { prefetching = false; if (n) lsSet('ledger_prefetched_' + NS, JSON.stringify({ at: Date.now(), build: build })); return; }
      var pg = list.shift();
      idbGet(partsKey(pg, uid)).then(function (rec) {
        if (rec && rec.build === build && Date.now() - (rec.at || 0) < PREFETCH_MIN_AGE && cache[pg] && cache[pg].html) return null;
        var have = {}; Object.keys(cache).forEach(function (k) { have[k] = cache[k].build; });
        return post({ action: 'openPage', params: { page: pg, userId: uid, tenantSheetId: tid }, have: have }, 30000).then(function (d) {
          if (!d || d.status !== 'success' || !d.parts || !d.parts.page) return;
          var p = d.parts;
          if (!p.html) { if (cache[p.page] && cache[p.page].build === p.build) p.html = cache[p.page].html; }
          if (p.html || cache[p.page]) { saveParts(p, { userId: uid, tenantSheetId: tid }); n++; }
        });
      }).catch(function () {}).then(function () { setTimeout(next, PREFETCH_GAP); });
    }
    next();
  }

  /* ------------------------------ نیٹ کی نگرانی (ping) ------------------------------ */
  function setDown(v) {
    if (v === netDown) { paintNet(); return; }
    netDown = v; window.__netDown = v;
    if (v) { wasDown = true; try { if (cur && cur.contentWindow) cur.contentWindow.dispatchEvent(new Event('offline')); } catch (e) {} }
    else if (wasDown) {
      wasDown = false;
      // نیٹ واپس: صفحے کا اپنا قطار بھیجنے والا کوڈ "online" سن کر چلتا ہے
      try { if (cur && cur.contentWindow) cur.contentWindow.dispatchEvent(new Event('online')); } catch (e) {}
    }
    paintNet();
  }
  function ping() {
    if (document.visibilityState === 'hidden') return;
    if (navigator.onLine === false) { pingFails = 2; setDown(true); return; }
    var done = false, ctl = null;
    try { ctl = (typeof AbortController === 'function') ? new AbortController() : null; } catch (e) {}
    var t = setTimeout(function () { if (done) return; done = true; try { if (ctl) ctl.abort(); } catch (e) {} bad(); }, 5000);
    function bad() { pingFails++; if (pingFails >= 2) setDown(true); }
    var o = { cache: 'no-store' }; if (ctl) o.signal = ctl.signal;
    fetch('ping.txt?t=' + Date.now(), o).then(function (r) {
      if (done) return; done = true; clearTimeout(t);
      if (r && r.ok) { pingFails = 0; setDown(false); } else bad();
    }, function () { if (done) return; done = true; clearTimeout(t); bad(); });
  }

  /* ---------------------------- خرابی کی حالت ---------------------------- */
  function fail(params, er) {
    var fl = $('__fail'); if (!fl) return;
    failParams = params;
    fl.innerHTML = '';
    var m = document.createElement('div');
    var off = (netDown || navigator.onLine === false || (er && er.kind === 'net'));
    var isLogin = !!(params && String(params.page || '') === 'login');
    m.textContent = off
      ? (isLogin
          ? '📴 انٹرنیٹ نہیں ہے۔ آپ کا لاگ اِن پرانا ہو چکا ہے (30 دن سے استعمال نہیں ہوا) — لاگ اِن کے لیے ایک بار نیٹ چاہیے۔ نیٹ آتے ہی 🔄 دبائیں؛ آپ کا فون میں لکھا ہوا ڈیٹا محفوظ ہے، ضائع نہیں ہوگا۔'
          : '📴 انٹرنیٹ نہیں ہے۔ یہ صفحہ پہلے اس فون میں محفوظ نہیں ہوا — ایک بار نیٹ کے ساتھ کھول کر لاگ اِن کریں، پھر یہ بغیر نیٹ بھی کھلے گا۔')
      : '⚠️ صفحہ کھل نہیں سکا۔ دوبارہ کوشش کریں۔';
    var b1 = document.createElement('button'); b1.type = 'button'; b1.id = '__failRetry'; b1.textContent = '🔄 دوبارہ کوشش';
    b1.style.cssText = 'background:#1a8f35;color:#fff;';
    b1.onclick = function () { fl.style.display = 'none'; open(failParams || {}); };
    var b2 = document.createElement('button'); b2.type = 'button'; b2.textContent = '↗ پرانے طریقے سے کھولیں';
    b2.style.cssText = 'background:#eee;color:#333;';
    b2.onclick = function () { try { window.location.href = APP + qs(failParams || {}) + ((failParams && Object.keys(failParams).length) ? '&' : '?') + 'noshell=1'; } catch (e) {} };
    fl.appendChild(m); fl.appendChild(b1); fl.appendChild(b2);
    fl.style.display = 'block';
  }

  /* ----------------------------------- شیل کا اپنا API ----------------------------------- */
  window.__ledgerShell = {
    version: VERSION,
    offlineCapable: true,
    open: function (p) { return open(p); },
    ready: function (win) {
      if (pend && pend.f && pend.f.contentWindow === win) {
        pend.ok = true;
        var pp = pend; setTimeout(function () { if (pend === pp) pp.reveal(); }, 1500);
      }
    },
    shown: function (win) { if (pend && pend.f && pend.f.contentWindow === win) { pend.ok = true; pend.reveal(); } },
    isDown: function () { return netDown; },
    queueCount: queueCount,
    refresh: function () { return open(lastParams || {}); },
    switchApp: function (u) { return switchApp(u, lastParams); }
  };
  window.__netDown = false;

  window.addEventListener('online', function () { pingFails = 0; ping(); });
  window.addEventListener('offline', function () { pingFails = 2; setDown(true); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { ping(); paintNet(); } });
  setInterval(ping, 10000);
  setInterval(paintNet, 4000);
  window.addEventListener('storage', function () { paintNet(); });
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}

  var sb = $('__staleBtn'); if (sb) sb.onclick = function () { staleNote(false); open(lastParams || {}); };

  busy(true);
  ping();
  Promise.race([loadCache(), new Promise(function (r) { setTimeout(r, 2500); })]).then(function () { entry(); });
})();
