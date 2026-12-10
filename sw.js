/* service worker (v11 — Cloudflare Pages جیسے ہوسٹ پر بھی ٹھیک: وہاں /index.html اور /make.html خود بخود (redirect) صاف پتے پر جاتے ہیں، اور redirect والا جواب ہمیشہ کے لیے محفوظ کرنا آف لائن کھلنے کو توڑ دیتا ہے — اس لیے محفوظ کرتے وقت صاف نقل بنتی ہے): ایپ (shell.js) اور انسٹالر کی فائلیں فون میں محفوظ رکھتا ہے تاکہ نیٹ کے بغیر بھی آئیکن سے ایپ کھلے۔
   اس کے علاوہ ایپ کے صفحات جو بیرونی لائبریریاں/فونٹ مانگتے ہیں (آئیکن فونٹ، PDF بنانے والی لائبریریاں، اردو فونٹ) وہ بھی ایک بار آنے کے بعد محفوظ ہو جاتی ہیں۔
   ایپ کا اصل ڈیٹا (Apps Script / Google Sheet) یہاں کبھی کیش نہیں ہوتا — صفحے خود shell.js اپنی IndexedDB میں رکھتا ہے۔ */
var CACHE = 'ledger-app-v11';
var EXT = 'ledger-ext-v9';
var FILES = ['./', './shell.js', './manifest.json', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './favicon-32.png'];
var OPTIONAL_FILES = ['./index.html', './make.html'];   // نہ ملیں تو انسٹال نہ رکے

// redirect کے بعد آنے والے جواب کی صاف نقل (redirected=false) — ورنہ نیویگیشن پر براؤزر ایرر دیتا ہے
function cleanResp(r) {
  if (!r || !r.redirected) return Promise.resolve(r);
  return r.blob().then(function (b) { return new Response(b, { status: 200, statusText: 'OK', headers: r.headers }); });
}
function precache(c) {
  function one(u, must) {
    return fetch(new Request(u, { cache: 'reload' })).then(function (r) {
      if (!r || !r.ok) { if (must) throw new Error('precache ' + u); return; }
      return cleanResp(r).then(function (cr) { return c.put(new Request(u), cr); });
    }).catch(function (e) { if (must) throw e; });
  }
  return Promise.all(FILES.map(function (u) { return one(u, true); }).concat(OPTIONAL_FILES.map(function (u) { return one(u, false); })));
}
var EXT_HOSTS = { 'cdnjs.cloudflare.com': 1, 'fonts.googleapis.com': 1, 'fonts.gstatic.com': 1 };
var EXT_PRELOAD = [
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js',
  'https://fonts.googleapis.com/css2?family=Noto+Nastaliq+Urdu&family=Noto+Naskh+Arabic&display=swap'
];

// بیرونی CSS کے اندر کے فونٹ (url(...)) بھی محفوظ کریں — صرف woff2
function preloadExt(url) {
  return caches.open(EXT).then(function (c) {
    return fetch(url, { mode: 'cors' }).then(function (r) {
      if (!r || !r.ok) return;
      var copy = r.clone();
      return c.put(url, copy).then(function () {
        if (!/\.css|css2/.test(url)) return;
        return r.text().then(function (t) {
          var out = [], re = /url\(\s*['"]?([^'")]+\.woff2[^'")]*)['"]?\s*\)/g, m;
          while ((m = re.exec(t)) && out.length < 40) { try { out.push(new URL(m[1], url).href); } catch (e) {} }
          return Promise.all(out.map(function (u) {
            return c.match(u).then(function (hit) {
              if (hit) return;
              return fetch(u, { mode: 'cors' }).then(function (fr) { if (fr && fr.ok) return c.put(u, fr); }).catch(function () {});
            });
          }));
        });
      });
    }).catch(function () {});
  });
}

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(precache)
      .then(function () { return Promise.all(EXT_PRELOAD.map(preloadExt)); })
      .then(function () { return self.skipWaiting(); })
  );
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE && k !== EXT; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (er) { return; }
  // نیٹ کی جانچ (ping) ہمیشہ اصل نیٹ ورک سے — کیش سے جھوٹی کامیابی نہ ملے
  if (url.origin === self.location.origin && /\/ping\.txt$/.test(url.pathname)) return;
  if (url.origin === self.location.origin) {
    // نیٹ ورک پہلے (نیا ورژن فوراً ملے)، نہ ملے تو محفوظ نقل
    e.respondWith(fetch(req).then(function (r) {
      if (r && r.ok) { var copy = r.clone(); cleanResp(copy).then(function (cc) { return caches.open(CACHE).then(function (c) { return c.put(req, cc); }); }).catch(function () {}); }
      return r;
    }).catch(function () {
      return caches.match(req, { ignoreSearch: true }).then(function (m) { return m || caches.match('./'); });
    }));
    return;
  }
  if (EXT_HOSTS[url.hostname]) {
    // بیرونی لائبریری/فونٹ: محفوظ ہو تو وہی، ورنہ نیٹ سے لا کر محفوظ کریں
    e.respondWith(caches.open(EXT).then(function (c) {
      return c.match(req).then(function (hit) {
        if (hit) return hit;
        return fetch(req).then(function (r) {
          if (r && (r.ok || r.type === 'opaque')) { try { c.put(req, r.clone()); } catch (x) {} }
          return r;
        });
      });
    }));
  }
});
