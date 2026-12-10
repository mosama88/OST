/* ============================================================================
   global-scanner.js — اسكانر السوق (TradingView → Scalp Pro) + مستويات ودعم/مقاومة
   v3 (10 ديسمبر 2026)
   ----------------------------------------------------------------------------
   الخطوات في كل دورة:
     1) سكانر السوق على /scan في stock-proxy — فلتر: سعر 2–20، فوليوم > 1M،
        free float < 10M، والتغير ±10% أو أكتر (صاعد وهابط، نداءين متوازيين
        وبعدهم دمج)، والنوع = stock.
     2) المرشحين على /api/scan في worker الـ Scalp Pro (نفس حسابات watchlist-pro).
     3) شموع كل سهم من /bars (شموع دقيقة واحدة) → حساب الدعوم والمقاومات
        (قيعان وقمم سابقة + قمم/قيعان الجلسة السابقة + بيفوت + VWAP).
     4) الجدول بيعرض كل اللي عدّى الفلاتر + مستوياته، والتنبيهات الصوتية
        (بريك أوت / سبايك صعودي / قرب من الدعم / إشارة دخول) بتتسجل في جدول.

   نفس الـ ids ونفس الـ endpoints القديمة زي ما هي، فمفيش أي تغيير في الـ blade.
   الجديد بس: خانة فلاتر الـ float (بتتحقن بالجافاسكريبت) + بانل التنبيهات.

   حالات منفصلة عشان الفشل مايتلبسش على "مفيش إشارات":
     ok / empty-ok / empty-signals / warn / error / stale / nodata / partial /
     no-candidates / never
============================================================================ */
(function () {
  "use strict";

  var SCREENER_BASE = 'https://small-disk-18d3stock-proxy.osamaanit.workers.dev';
  var SCALP_DEFAULT = 'https://falling-wildflower-192ebid-ask.osamaanit.workers.dev';

  var K_FILTERS = 'mh_global_scan_filters_v2';   // نفس المفتاح + علامة إصدار جواة
  var K_LAST = 'mh_global_scan_last_v1';
  var K_MODE = 'mh_global_scan_mode_v2';
  var K_ALERT = 'mh_global_scan_alert_v1';
  var K_LOG = 'mh_global_scan_alerts_v1';        // سجل التنبيهات الصوتية
  var FILTERS_V = 3;                             // إصدار شكل الفلاتر

  var POLL_MS = 60000;
  var STALE_MS = 180000;
  var MAX_CANDIDATES = 100;
  var MAX_ROWS = 15;
  var GROUP = 3;
  var PARALLEL = 4;
  var RETRY_MS = 1800;
  var MAX_RETRIES = 2;
  var MAX_RETRY_SYMS = 30;
  var MARKET_TIMEOUT_MS = 10000;
  var SCALP_TIMEOUT_MS = 12000;
  var BARS_TIMEOUT_MS = 12000;
  var BUSY_MAX_MS = 45000;
  var RETRY_MARKET_MS = 1200;
  var FLASH_MS = 90000;

  // مستويات: شموع الدقيقة الواحدة
  var BARS_LIMIT = 420;        // أقصى شموع نطلبها للسهم (دقيقة واحدة)
  var BARS_DAYS = 3;           // نافذة الأيام اللي بنطلب منها الشموع
  var BARS_PARALLEL = 3;       // كام سهم في نفس الوقت
  var MAX_BARS_SYMS = 10;      // أقصى أسهم نجيب لها شموع في الدورة
  var BARS_CACHE_MS = 45000;   // الشموع تتحفظ دقيقة تقريباً
  var PIVOT_K = 3;             // قمم/قيعان سابقة: 3 شموع على كل ناحية
  var SWING_WINDOW = 60;       // نافذة البريك أوت (60 شمعة دقيقة ≈ ساعة)
  var SPIKE_PCT = 0.03;        // سبايك صعودي: 3% في 6 شموع
  var SPIKE_BARS = 6;
  var NEAR_PCT = 0.006;        // "قريب من الدعم": 0.6% أو أقل
  var COOLDOWN_MS = 10 * 60000; // مفيش نفس التنبيه لنفس السهم قبل 10 دقايق
  var LOG_MAX = 60;

  // الفلاتر اللي طلبها (2–20 دولار، فوليوم مليون+، فلوت أقل من 10M، تغير ±10%)
  var DEFAULTS = {
    priceMin: 2, priceMax: 20, volMin: 1000000,
    chgMin: 10, floatMax: 10000000, scoreMin: 55
  };

  var S = {
    filters: DEFAULTS,
    rows: {},
    info: {},
    levels: {},        // sym -> نتيجة حساب المستويات من الشموع
    barsMeta: {},      // sym -> { ts, bars }
    prevPrice: {},     // sym -> آخر سعر شفناه
    cool: {},          // sym:tipo -> آخر وقت تنبيه
    nearFlag: {},      // sym -> جوه منطقة الدعم؟
    tags: {},          // sym -> { breakout|spike|support|signal: آخر وقت }
    log: [],           // سجل التنبيهات الصوتية
    totalCand: 0,
    askedCand: 0,
    computedCount: 0,
    pending: 0,
    noData: 0,
    noRowCount: 0,
    failed: 0,
    busy: false,
    busySince: 0,
    cycle: 0,
    again: false,
    timer: null,
    lastErr: '',
    lastErrAt: 0,
    lastOk: 0,
    firstSnap: true,
    mode: 'all',
    alertOn: true,
    voiceOn: true,
    passingCount: 0,
    alertCount: 0,
    seen: {},
    flash: {},
    levelsNote: ''
  };

  // ------------------------------- أدوات -------------------------------
  function $(id) { return document.getElementById(id); }

  function msgOf(e) { return (e && e.message) ? String(e.message) : String(e); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    var x = Number(v);
    return isFinite(x) ? x : null;
  }

  function normSym(v) {
    return String(v == null ? '' : v).trim().toUpperCase()
      .replace(/^.*:/, '')
      .replace(/[^A-Z0-9.\-]/g, '')
      .slice(0, 10);
  }

  function fmt(n, dec) {
    var x = num(n);
    if (x === null) return '—';
    var d = dec != null ? dec : (Math.abs(x) < 1 ? 4 : 2);
    return x.toFixed(d);
  }

  function fmtBig(n) {
    var x = num(n);
    if (x === null) return '—';
    if (Math.abs(x) >= 1e9) return (x / 1e9).toFixed(2) + 'B';
    if (Math.abs(x) >= 1e6) return (x / 1e6).toFixed(1) + 'M';
    if (Math.abs(x) >= 1e3) return (x / 1e3).toFixed(0) + 'K';
    return String(Math.round(x));
  }

  function stamp(ms) {
    if (!ms) return '—';
    var d = new Date(ms);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getDate()) + '/' + p(d.getMonth() + 1) + ' '
      + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function clock(ms) {
    var d = new Date(ms || Date.now());
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function wait(ms) {
    return new Promise(function (ok) { setTimeout(ok, Math.max(0, ms)); });
  }

  function uniq(arr) {
    var seen = {}, out = [];
    (arr || []).forEach(function (x) { if (x && !seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }

  function scalpBase() {
    var inp = $('scalpApi');
    var b = (inp && inp.value ? inp.value : '').trim().replace(/\/+$/, '');
    if (!b) b = localStorage.getItem('mh_scalp_api') || SCALP_DEFAULT;
    if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
    return b;
  }

  function readJSON(res) {
    return res.text().then(function (txt) {
      var j = null;
      try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = null; }
      if (!res.ok) {
        throw new Error((j && (j.error || j.message)) ? (j.error || j.message) : ('HTTP ' + res.status));
      }
      if (!j) throw new Error('الرد مش JSON — اتأكد إن المسار شغال على الـ worker');
      return j;
    });
  }

  function fetchJSON(url, opts, timeoutMs) {
    var ms = num(timeoutMs) || MARKET_TIMEOUT_MS;
    var o = {}, ctrl = null, timer = null, settled = false;
    Object.keys(opts || {}).forEach(function (k) { o[k] = opts[k]; });
    o.cache = 'no-store';
    if (typeof AbortController === 'function') {
      try { ctrl = new AbortController(); o.signal = ctrl.signal; } catch (e) { ctrl = null; }
    }
    return new Promise(function (resolve, reject) {
      function done(fn, v) {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        fn(v);
      }
      if (ctrl) {
        timer = setTimeout(function () {
          try { ctrl.abort(); } catch (e) {}
          done(reject, new Error('مفيش رد من الـ worker بعد ' + Math.round(ms / 1000) + ' ثانية'));
        }, ms);
      }
      fetch(url, o).then(readJSON).then(
        function (j) { done(resolve, j); },
        function (e) {
          var m = msgOf(e);
          if (/abort/i.test(m)) m = 'مفيش رد من الـ worker بعد ' + Math.round(ms / 1000) + ' ثانية';
          done(reject, new Error(m));
        }
      );
    });
  }

  // ------------------------------ الفلاتر ------------------------------
  function mergeFilters(f) {
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) {
      var v = f && f[k] !== undefined ? num(f[k]) : null;
      out[k] = v === null ? DEFAULTS[k] : v;
    });
    return out;
  }

  function loadFilters() {
    var raw = null, f = null;
    try { raw = JSON.parse(localStorage.getItem(K_FILTERS) || 'null'); } catch (e) { raw = null; }
    // فلتر محفوظ من إصدار قديم (شكل تاني) بيتشال مرة واحدة عشان الفلاتر الجديدة تتفعّل
    if (raw && raw.__v === FILTERS_V) f = raw;
    S.filters = mergeFilters(f);
    if (raw && raw.__v !== FILTERS_V) saveFilters();
    fillFilterInputs();
  }

  function saveFilters() {
    try {
      var o = { __v: FILTERS_V };
      Object.keys(DEFAULTS).forEach(function (k) { o[k] = S.filters[k]; });
      localStorage.setItem(K_FILTERS, JSON.stringify(o));
    } catch (e) {}
  }

  function fillFilterInputs() {
    var map = {
      gsPriceMin: 'priceMin', gsPriceMax: 'priceMax', gsVolMin: 'volMin',
      gsChgMin: 'chgMin', gsFloatMax: 'floatMax', gsScoreMin: 'scoreMin'
    };
    Object.keys(map).forEach(function (id) {
      var el = $(id);
      if (el) el.value = S.filters[map[id]];
    });
    paintFilterSummary();
  }

  function paintFilterSummary() {
    var el = $('gsFilterSummary');
    if (!el) return;
    var f = S.filters;
    el.textContent = '$' + fmt(f.priceMin, 2) + '–' + fmt(f.priceMax, 2)
      + ' · فوليوم ' + fmtBig(f.volMin) + '+'
      + ' · فلوت < ' + fmtBig(f.floatMax)
      + ' · تغير ±' + f.chgMin + '%'
      + ' · سكور ' + f.scoreMin + '+';
  }

  function readFilterInputs() {
    function v(id) { return num($(id) ? $(id).value : null); }
    S.filters = mergeFilters({
      priceMin: v('gsPriceMin'), priceMax: v('gsPriceMax'),
      volMin: v('gsVolMin'), chgMin: v('gsChgMin'),
      floatMax: v('gsFloatMax'), scoreMin: v('gsScoreMin')
    });
    if (S.filters.priceMin > S.filters.priceMax) {
      var t = S.filters.priceMin;
      S.filters.priceMin = S.filters.priceMax;
      S.filters.priceMax = t;
    }
    S.filters.chgMin = Math.abs(S.filters.chgMin);
    saveFilters();
    fillFilterInputs();
    return S.filters;
  }

  // فلتر TradingView — نفس أسماء الحقول اللي في سكانر MOMO،
  // وfloat_shares_outstanding هو اسم حقل الفري فلوت عند TradingView (متأكد منه بالاختبار)
  function buildFilters(f, dir, withFloat) {
    var out = [];
    var pMin = num(f.priceMin), pMax = num(f.priceMax);
    if (pMin !== null && pMax !== null) {
      out.push({ left: 'close', operation: 'in_range', right: [pMin, pMax] });
    } else if (pMin !== null) {
      out.push({ left: 'close', operation: 'greater', right: pMin });
    } else if (pMax !== null) {
      out.push({ left: 'close', operation: 'less', right: pMax });
    }
    var vMin = num(f.volMin);
    if (vMin !== null && vMin > 0) out.push({ left: 'volume', operation: 'greater', right: vMin });
    var fMax = num(f.floatMax);
    if (withFloat !== false && fMax !== null && fMax > 0) {
      out.push({ left: 'float_shares_outstanding', operation: 'less', right: fMax });
    }
    var c = num(f.chgMin);
    if (c !== null && c > 0) {
      if (dir === 'down') out.push({ left: 'change', operation: 'less', right: -Math.abs(c) });
      else out.push({ left: 'change', operation: 'greater', right: Math.abs(c) });
    }
    out.push({ left: 'type', operation: 'equal', right: 'stock' });
    return out;
  }

  // --------------------------- 1) سكانر السوق ---------------------------
  function marketOnce(f, dir, withFloat) {
    var body = {
      filters: buildFilters(f, dir, withFloat),
      sort: { sortBy: 'change', sortOrder: dir === 'down' ? 'asc' : 'desc' },
      range: [0, MAX_CANDIDATES]
    };
    return fetchJSON(SCREENER_BASE + '/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    }, MARKET_TIMEOUT_MS).then(function (j) {
      if (j && j.ok === false) throw new Error(j.error || 'سكانر السوق رفض الطلب');
      var arr = (j && (j.data || j.rows)) || [];
      if (!Array.isArray(arr)) arr = [];
      var seen = {}, list = [];
      arr.forEach(function (r) {
        if (!r) return;
        var sym = normSym(r.symbol || r.name || r.ticker);
        if (!sym || seen[sym]) return;
        var p = num(r.price);
        if (p === null || p <= 0) return;
        seen[sym] = 1;
        var chg = num(r.changePct);
        var prevClose = num(r.previousClose);
        if (prevClose === null && chg !== null && chg !== -100) {
          prevClose = p / (1 + chg / 100);
        }
        list.push({
          symbol: sym, price: p, chg: chg,
          vol: num(r.volume), float: num(r.floatShares),
          high: num(r.dayHigh), low: num(r.dayLow), open: num(r.open),
          prevClose: prevClose, atr: num(r.atr), vwap: num(r.vwap),
          rvol: num(r.relativeVolume), mcap: num(r.marketCap),
          dir: dir
        });
      });
      var total = num(j && j.totalAvailable);
      if (total === null || total < list.length) total = list.length;
      return { list: list, total: total };
    });
  }

  function clientGuard(list, f) {
    return (list || []).filter(function (c) {
      if (!c || !c.symbol) return false;
      if (f.priceMin !== null && c.price < f.priceMin) return false;
      if (f.priceMax !== null && c.price > f.priceMax) return false;
      if (f.volMin !== null && c.vol !== null && c.vol < f.volMin) return false;
      if (f.floatMax !== null && c.float !== null && c.float > f.floatMax) return false;
      if (f.chgMin !== null && c.chg !== null && Math.abs(c.chg) < f.chgMin) return false;
      return true;
    });
  }

  // نداءين متوازيين: صاعد وهابط — عشان التغير ±10% يبقى الاتجاهين في نفس الدورة
  function marketCandidates(f) {
    function round() {
      return Promise.all([
        marketOnce(f, 'up', true).catch(function (e) { return { list: [], total: 0, err: msgOf(e) }; }),
        marketOnce(f, 'down', true).catch(function (e) { return { list: [], total: 0, err: msgOf(e) }; })
      ]).then(function (res) {
        var up = res[0] || {}, down = res[1] || {};
        var list = (up.list || []).concat(down.list || []);
        var seen = {}, merged = [];
        list.forEach(function (c) { if (c && !seen[c.symbol]) { seen[c.symbol] = 1; merged.push(c); } });
        return {
          list: merged,
          total: (up.total || 0) + (down.total || 0),
          bothFailed: !!up.err && !!down.err,
          err: up.err || down.err || ''
        };
      });
    }
    return round().then(function (r) {
      if (r.bothFailed) {
        return wait(RETRY_MARKET_MS).then(round).then(function (r2) {
          if (r2.bothFailed) throw new Error(r2.err || 'سكانر السوق فشل');
          return finish(r2);
        });
      }
      return finish(r);
    });

    function finish(r) {
      var list = clientGuard(r.list, f);
      // لو فلتر الفلوت رجّع صفر مع إن في مرشحين بالسعر والفوليوم،
      // يبقى اسم الحقل اتغير عند المصدر — نجيب من غير فلتر فلوت ونفلتر هنا
      if (!list.length && f.floatMax && r.list.length === 0) {
        return Promise.all([
          marketOnce(f, 'up', false).catch(function () { return { list: [], total: 0 }; }),
          marketOnce(f, 'down', false).catch(function () { return { list: [], total: 0 }; })
        ]).then(function (res) {
          var l = (res[0].list || []).concat(res[1].list || []);
          var seen = {}, m = [];
          l.forEach(function (c) { if (c && !seen[c.symbol]) { seen[c.symbol] = 1; m.push(c); } });
          m = clientGuard(m, f);
          return {
            list: m, total: m.length,
            note: 'فلتر الفلوت على المصدر رجّع صفر — اتحسب هنا من بيانات الأسهم'
          };
        });
      }
      return { list: list, total: r.total, note: '' };
    }
  }

  // --------------------- 2) حساب Scalp Pro للمرشحين ---------------------
  function chunksOf(syms, size) {
    var out = [];
    for (var i = 0; i < syms.length; i += size) out.push(syms.slice(i, i + size));
    return out;
  }

  function scalpScan(syms) {
    var rows = {}, noData = [], pending = [], errs = [], noReply = [];
    var failedGroups = [];
    var retryWait = RETRY_MS;

    function one(group) {
      var url = scalpBase() + '/api/scan?symbols=' + encodeURIComponent(group.join(','));
      return fetchJSON(url, { method: 'GET', headers: { Accept: 'application/json' } }, SCALP_TIMEOUT_MS)
        .then(function (j) {
          if (j && j.error) throw new Error(j.error);
          var got = {}, said = {};
          (j.rows || []).forEach(function (r) {
            if (!r) return;
            var s = normSym(r.sym || r.symbol || r.ticker);
            if (!s) return;
            if (!r.sym) r.sym = s;
            rows[s] = r;
            got[s] = 1;
          });
          (j.failed || []).forEach(function (f) {
            var s = f && (f.sym || f.symbol);
            if (!s) return;
            s = normSym(s);
            noData.push(s);
            said[s] = 1;
          });
          (j.pending || []).forEach(function (s) {
            if (!s) return;
            s = normSym(s);
            pending.push(s);
            said[s] = 1;
          });
          group.forEach(function (s) { if (!got[s] && !said[s]) pending.push(s); });
          var ra = num(j.retryAfterMs);
          if (ra !== null && ra > 0) retryWait = Math.max(1200, Math.min(2200, ra / 8));
        }, function (e) {
          failedGroups.push({ group: group.slice(), msg: msgOf(e) });
        });
    }

    function runBatches(list, size, parallel) {
      var groups = chunksOf(list, size), i = 0, workers = [];
      function next() {
        if (i >= groups.length) return Promise.resolve();
        var g = groups[i++];
        return one(g).then(next);
      }
      var n = Math.max(1, Math.min(parallel || PARALLEL, groups.length));
      for (var w = 0; w < n; w++) workers.push(next());
      return Promise.all(workers);
    }

    function retryRound(attempt) {
      var rest = uniq(pending).filter(function (s) { return !rows[s]; });
      pending = [];
      var fromFailed = [], rate = false;
      var thisRound = failedGroups;
      failedGroups = [];
      thisRound.forEach(function (fg) {
        if (/\b429\b|too many|rate.?limit/i.test(fg.msg)) rate = true;
        fg.group.forEach(function (s) { if (!rows[s]) fromFailed.push(s); });
      });
      var list = uniq(rest.concat(fromFailed));
      if (!list.length) return Promise.resolve();
      if (attempt > MAX_RETRIES) {
        thisRound.forEach(function (fg) { errs.push(fg.msg); });
        list.forEach(function (s) { noReply.push(s); });
        return Promise.resolve();
      }
      if (rate) retryWait = Math.max(retryWait, 4000);
      var batch = list.slice(0, MAX_RETRY_SYMS);
      list.slice(MAX_RETRY_SYMS).forEach(function (s) { noReply.push(s); });
      return wait(retryWait * attempt).then(function () {
        return runBatches(batch, 1, Math.min(2, PARALLEL));
      }).then(function () { return retryRound(attempt + 1); });
    }

    return runBatches(syms, GROUP, PARALLEL)
      .then(function () { return retryRound(1); })
      .then(function () {
        var nod = uniq(noData).filter(function (s) { return !rows[s]; });
        return {
          rows: rows,
          noData: nod,
          pending: uniq(pending).filter(function (s) { return !rows[s]; }),
          errs: uniq(errs),
          noReply: uniq(noReply).filter(function (s) { return !rows[s]; }),
          failed: errs.length
        };
      });
  }

  // ------------------- 3) شموع السهم (للدعوم والمقاومات) -------------------
  // /bars على worker الـ Scalp Pro بيرجّع شموع دقيقة واحدة (فوليوم + قمم وقيعان).
  // من غير الشموع دي مفيش دعوم ومقاومات حقيقية — الأرقام دي مش من السكور.
  function barsCache(sym) {
    var c = S.barsMeta[sym];
    if (c && c.bars && (Date.now() - c.ts) < BARS_CACHE_MS) return Promise.resolve(c.bars);
    var url = scalpBase() + '/bars?symbol=' + encodeURIComponent(sym)
      + '&limit=' + BARS_LIMIT + '&days=' + BARS_DAYS;
    return fetchJSON(url, { method: 'GET', headers: { Accept: 'application/json' } }, BARS_TIMEOUT_MS)
      .then(function (j) {
        var bars = (j && j.bars) || [];
        bars = bars.filter(function (b) {
          return b && num(b.h) !== null && num(b.l) !== null && num(b.c) !== null;
        }).map(function (b) {
          return { t: b.t, o: num(b.o), h: num(b.h), l: num(b.l), c: num(b.c), v: num(b.v) || 0 };
        });
        S.barsMeta[sym] = { ts: Date.now(), bars: bars };
        return bars;
      })
      .catch(function (e) {
        S.barsMeta[sym] = { ts: Date.now(), bars: [], err: msgOf(e) };
        return [];
      });
  }

  // كل الشموع لكل الأسهم المعروضة، بدفعات صغيرة
  function loadBars(syms) {
    var list = uniq(syms).slice(0, MAX_BARS_SYMS);
    var i = 0, out = 0, errs = 0;
    function next() {
      if (i >= list.length) return Promise.resolve();
      var s = list[i++];
      return barsCache(s).then(function (bars) {
        out++;
        if (!bars.length) errs++;
        return next();
      });
    }
    var workers = [];
    for (var w = 0; w < Math.min(BARS_PARALLEL, list.length); w++) workers.push(next());
    return Promise.all(workers).then(function () {
      S.levelsNote = list.length
        ? (errs ? (errs + ' من ' + list.length + ' سهم من غير شموع') : '')
        : '';
      return out;
    });
  }

  // --------------------------- 4) مستويات الدعم والمقاومة ---------------------------
  function roundTick(x) {
    if (x === null) return null;
    if (Math.abs(x) < 1) return Math.round(x * 10000) / 10000;
    if (Math.abs(x) < 10) return Math.round(x * 100) / 100;
    return Math.round(x * 100) / 100;
  }

  function etDate(iso) {
    var d = new Date(iso);
    try {
      return d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    } catch (e) {
      return iso.slice(0, 10);
    }
  }

  function atrOf(bars, n) {
    var len = Math.min(bars.length, n || 14);
    if (len < 2) return null;
    var sum = 0, cnt = 0;
    for (var i = bars.length - len; i < bars.length; i++) {
      var b = bars[i], p = bars[i - 1];
      var tr = Math.max(b.h - b.l, p ? Math.abs(b.h - p.c) : 0, p ? Math.abs(b.l - p.c) : 0);
      if (isFinite(tr)) { sum += tr; cnt++; }
    }
    return cnt ? sum / cnt : null;
  }

  // قمم وقيعان سابقة (swing pivots) من الشموع نفسها
  function pivotsOf(bars, k) {
    var highs = [], lows = [];
    for (var i = k; i < bars.length - k; i++) {
      var b = bars[i], isH = true, isL = true;
      for (var j = 1; j <= k; j++) {
        if (bars[i - j].h >= b.h || bars[i + j].h > b.h) isH = false;
        if (bars[i - j].l <= b.l || bars[i + j].l < b.l) isL = false;
      }
      if (isH) highs.push({ p: b.h, t: b.t, v: b.v });
      if (isL) lows.push({ p: b.l, t: b.t, v: b.v });
    }
    return highs.concat(lows);
  }

  // تجميع المستويات القريبة من بعض في مستوى واحد (كل ما يتلمس أكتر يبقى أقوى)
  function clusterLevels(points, tol) {
    points.sort(function (a, b) { return a.p - b.p; });
    var out = [], cur = null;
    points.forEach(function (pt) {
      if (!cur || pt.p - cur.hi > tol) {
        if (cur) out.push(cur);
        cur = { lo: pt.p, hi: pt.p, sum: pt.p, n: 1, vol: pt.v || 0, last: pt.t };
      } else {
        cur.hi = pt.p;
        cur.sum += pt.p;
        cur.n++;
        cur.vol += (pt.v || 0);
        cur.last = pt.t;
      }
    });
    if (cur) out.push(cur);
    return out.map(function (c) {
      return { price: c.sum / c.n, touches: c.n, vol: c.vol, last: c.last };
    });
  }

  function levelsFromBars(sym, bars, price, extra) {
    if (!bars || bars.length < 10 || !(price > 0)) return null;
    var atr = atrOf(bars, 14);
    var tol = Math.max((atr || 0) * 0.35, price * 0.0025);
    var swings = pivotsOf(bars, PIVOT_K);
    var clusters = clusterLevels(swings, tol);

    // جلسات: شموع آخر جلسة و اللي قبلها (بتوقيت نيويورك)
    var byDay = {}, days = [];
    bars.forEach(function (b) {
      var d = etDate(b.t);
      if (!byDay[d]) { byDay[d] = []; days.push(d); }
      byDay[d].push(b);
    });
    days.sort();
    var today = days.length ? byDay[days[days.length - 1]] : [];
    var prev = days.length > 1 ? byDay[days[days.length - 2]] : null;
    function hl(list) {
      if (!list || !list.length) return null;
      var h = -Infinity, l = Infinity, v = 0;
      list.forEach(function (b) { h = Math.max(h, b.h); l = Math.min(l, b.l); v += b.v; });
      return { h: h, l: l, c: list[list.length - 1].c, v: v };
    }
    var dayS = hl(today), prevS = prev ? hl(prev) : null;

    var levels = [];
    function add(price2, touches, tag, weight) {
      var p = num(price2);
      if (p === null || !(p > 0)) return;
      levels.push({ price: p, touches: touches || 1, tag: tag || '', weight: weight || 0 });
    }
    clusters.forEach(function (c) {
      if (c.touches >= 2) add(roundTick(c.price), c.touches, 'قمم/قيعان', c.touches >= 3 ? 2 : 0);
    });
    if (dayS) { add(roundTick(dayS.h), 2, 'قمّة اليوم', 2); add(roundTick(dayS.l), 2, 'قاع اليوم', 2); }
    if (prevS) {
      add(roundTick(prevS.h), 2, 'قمّة أمس', 3);
      add(roundTick(prevS.l), 2, 'قاع أمس', 3);
      add(roundTick(prevS.c), 2, 'إغلاق أمس', 3);
      var P = (prevS.h + prevS.l + prevS.c) / 3;
      add(roundTick(P), 1, 'بيفوت', 1);
      add(roundTick(2 * P - prevS.l), 1, 'R1', 1);
      add(roundTick(2 * P - prevS.h), 1, 'S1', 1);
      add(roundTick(P + (prevS.h - prevS.l)), 1, 'R2', 1);
      add(roundTick(P - (prevS.h - prevS.l)), 1, 'S2', 1);
    }
    if (extra) {
      if (num(extra.vwap) !== null) add(roundTick(extra.vwap), 1, 'VWAP', 1);
      if (num(extra.prevClose) !== null) add(roundTick(extra.prevClose), 2, 'إغلاق سابق', 2);
    }
    // دمج المتكرر: نفس السعر من أكتر من مصدر = مستوى أقوى
    var merged = {};
    levels.forEach(function (l) {
      var key = roundTick(l.price);
      var near = null;
      Object.keys(merged).forEach(function (k) {
        if (Math.abs(Number(k) - key) <= tol) near = k;
      });
      if (near) {
        var m = merged[near];
        m.touches += 1;
        m.weight += l.weight + 1;
        if (m.tag.indexOf(l.tag) < 0) m.tag += ' + ' + l.tag;
      } else {
        merged[key] = { price: key, touches: l.touches, weight: l.weight + 1, tag: l.tag };
      }
    });
    var all = Object.keys(merged).map(function (k) { return merged[k]; });

    var supports = all.filter(function (l) { return l.price < price * 0.9992; })
      .sort(function (a, b) { return b.price - a.price; });
    var resists = all.filter(function (l) { return l.price > price * 1.0008; })
      .sort(function (a, b) { return a.price - b.price; });

    function pack(l, side) {
      if (!l) return null;
      return {
        price: l.price, touches: l.touches, weight: l.weight, tag: l.tag, side: side,
        dist: (l.price - price) / price
      };
    }
    var hiN = -Infinity, loN = Infinity, loS = Infinity, volRecent = 0, volBase = 0, cntBase = 0;
    var prior = bars.slice(0, Math.max(0, bars.length - 1));
    prior.slice(-SWING_WINDOW).forEach(function (b, idx, arr) {
      hiN = Math.max(hiN, b.h);
      loN = Math.min(loN, b.l);
      volBase += b.v;
      cntBase++;
      if (idx >= arr.length - 3) volRecent += b.v;
    });
    // أقل قاع في آخر شموع قليلة — ده أساس السبايك (مش قاع اليوم كله)
    prior.slice(-SPIKE_BARS).forEach(function (b) { loS = Math.min(loS, b.l); });

    return {
      sym: sym,
      price: price,
      atr: atr,
      bars: bars.length,
      lastBar: bars.length ? bars[bars.length - 1].t : null,
      s1: pack(supports[0], 'support'),
      s2: pack(supports[1], 'support'),
      r1: pack(resists[0], 'resistance'),
      r2: pack(resists[1], 'resistance'),
      supports: supports.slice(0, 4).map(function (l) { return pack(l, 'support'); }),
      resists: resists.slice(0, 4).map(function (l) { return pack(l, 'resistance'); }),
      hiN: isFinite(hiN) ? hiN : null,
      loN: isFinite(loN) ? loN : null,
      loS: isFinite(loS) ? loS : null,
      volRatio: (cntBase && volBase > 0) ? (volRecent / Math.max(1, volBase / cntBase)) : null,
      dayHigh: dayS ? dayS.h : null,
      dayLow: dayS ? dayS.l : null,
      prevHigh: prevS ? prevS.h : null,
      prevLow: prevS ? prevS.l : null,
      prevClose: prevS ? prevS.c : null
    };
  }

  function computeLevels(sym, price, extra) {
    var c = S.barsMeta[sym];
    var bars = (c && c.bars) || [];
    var lv = levelsFromBars(sym, bars, price, extra);
    if (lv) S.levels[sym] = lv;
    else delete S.levels[sym];
    // متاحة لأي حاجة تانية في الصفحة (شارت أو غيره) تقرا المستويات من غير ما تلمس الملف ده
    try { window.gsLevels = S.levels; } catch (e) {}
    return lv;
  }

  // ------------------------------ الصوت ------------------------------
  var audioCtx = null;
  var titleTimer = null;
  var titleBase = '';
  var voicePick = null;
  var speechReady = false;

  function loadAlert() {
    try {
      var v = localStorage.getItem(K_ALERT);
      if (v === '0') { S.alertOn = false; S.voiceOn = false; }
      else if (v === '1') { S.alertOn = true; S.voiceOn = true; }
    } catch (e) {}
  }

  function saveAlert() {
    try { localStorage.setItem(K_ALERT, S.alertOn ? '1' : '0'); } catch (e) {}
  }

  function audio() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume();
      return audioCtx;
    } catch (e) { return null; }
  }

  // نغمة واحدة
  function tone(ctx, freq, at, dur, vol, type) {
    try {
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      o.type = type || 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      g.gain.exponentialRampToValueAtTime(vol || 0.32, ctx.currentTime + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + (dur || 0.16));
      o.connect(g);
      g.connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + (dur || 0.16) + 0.02);
    } catch (e) {}
  }

  // كل نوع تنبيه له نغمة مختلفة، عشان تعرف نوع التنبيه من غير ما تبص
  function beepPattern(kind) {
    var ctx = audio();
    if (!ctx) return;
    if (kind === 'breakout') {
      tone(ctx, 660, 0, 0.14, 0.3);
      tone(ctx, 880, 0.16, 0.14, 0.34);
      tone(ctx, 1180, 0.32, 0.22, 0.36);
    } else if (kind === 'spike') {
      tone(ctx, 1200, 0, 0.1, 0.34, 'square');
      tone(ctx, 1200, 0.14, 0.1, 0.34, 'square');
      tone(ctx, 1500, 0.28, 0.14, 0.3, 'square');
    } else if (kind === 'support') {
      tone(ctx, 520, 0, 0.22, 0.28, 'triangle');
      tone(ctx, 440, 0.26, 0.26, 0.26, 'triangle');
    } else {
      tone(ctx, 880, 0, 0.18, 0.35);
      tone(ctx, 880, 0.22, 0.18, 0.35);
      tone(ctx, 1180, 0.44, 0.2, 0.35);
    }
  }

  function beep() { beepPattern('signal'); }

  // ------------------------- الكلام (اسم السهم بالصوت) -------------------------
  function arabicVoice() {
    try {
      if (typeof speechSynthesis === 'undefined') return null;
      if (voicePick) return voicePick;
      var vs = speechSynthesis.getVoices() || [];
      if (!vs.length) return null;
      var ar = null, en = null;
      for (var i = 0; i < vs.length; i++) {
        var l = String(vs[i].lang || '').toLowerCase();
        if (!ar && l.indexOf('ar') === 0) ar = vs[i];
        if (!en && l.indexOf('en') === 0) en = vs[i];
      }
      voicePick = ar || en || vs[0];
      return voicePick;
    } catch (e) { return null; }
  }

  function hasArabicVoice() {
    var v = arabicVoice();
    return !!(v && String(v.lang || '').toLowerCase().indexOf('ar') === 0);
  }

  var PHRASE = {
    breakout: { ar: 'بريك أوت', en: 'breakout' },
    spike: { ar: 'سبايك صعودي', en: 'up spike' },
    support: { ar: 'قرب من الدعم', en: 'near support' },
    signal: { ar: 'إشارة دخول', en: 'buy signal' }
  };

  function phraseFor(kind, level) {
    var p = PHRASE[kind] || PHRASE.signal;
    var ar = hasArabicVoice();
    var words = ar ? p.ar : p.en;
    if (level && (kind === 'breakout' || kind === 'support')) {
      words += ' ' + fmt(level);
    }
    return words;
  }

  // بينطق: اسم السهم + نوع التنبيه. لو مفيش صوت عربي في الجهاز بينطق إنجليزي.
  function speak(sym, kind, level) {
    if (!S.voiceOn) return;
    try {
      if (typeof speechSynthesis === 'undefined' || !window.SpeechSynthesisUtterance) return;
      var v = arabicVoice();
      var u = new SpeechSynthesisUtterance(sym + ' ' + phraseFor(kind, level));
      if (v) { u.voice = v; u.lang = v.lang || 'ar-EG'; } else { u.lang = 'en-US'; }
      u.rate = 0.95;
      u.volume = 1;
      u.pitch = 1;
      try { speechSynthesis.resume(); } catch (e) {}
      speechSynthesis.speak(u);
      speechReady = true;
    } catch (e) {}
  }

  // كروم بيفصل الصوت بعد فترة سكوت — ده بيفضل يصحّيه
  function primeSpeech() {
    try {
      if (typeof speechSynthesis === 'undefined') return;
      arabicVoice();
      if (!speechReady) { speechSynthesis.resume(); }
    } catch (e) {}
  }

  function flashTitle(fresh) {
    if (titleTimer || typeof document === 'undefined') return;
    titleBase = document.title;
    var on = false;
    titleTimer = setInterval(function () {
      on = !on;
      document.title = on ? '🔔 ' + fresh.join(' ') : titleBase;
    }, 1200);
    setTimeout(function () {
      if (titleTimer) {
        clearInterval(titleTimer);
        titleTimer = null;
        document.title = titleBase;
      }
    }, 60000);
  }

  function notify(title, body, tag) {
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      var n = new Notification(title, { body: body, tag: tag || 'gs-alert' });
      setTimeout(function () { try { n.close(); } catch (e) {} }, 20000);
    } catch (e) {}
  }

  // ------------------------- سجل التنبيهات + البانل -------------------------
  var KIND_UI = {
    breakout: { label: 'بريك أوت', cls: 'bg-success text-white', icon: '🚀' },
    spike: { label: 'سبايك صعودي', cls: 'bg-warning text-dark', icon: '⚡' },
    support: { label: 'قرب من الدعم', cls: 'bg-info text-dark', icon: '🛡' },
    signal: { label: 'إشارة دخول', cls: 'bg-primary text-white', icon: '🎯' }
  };

  function loadLog() {
    try {
      var a = JSON.parse(localStorage.getItem(K_LOG) || '[]');
      if (Array.isArray(a)) S.log = a.slice(0, LOG_MAX);
    } catch (e) { S.log = []; }
  }

  function saveLog() {
    try { localStorage.setItem(K_LOG, JSON.stringify(S.log.slice(0, LOG_MAX))); } catch (e) {}
  }

  function logAlert(kind, sym, price, level, extra) {
    var item = {
      id: 'a' + Date.now() + '-' + sym + '-' + kind,
      ts: Date.now(), kind: kind, sym: sym,
      price: num(price), level: num(level), note: extra || ''
    };
    S.log.unshift(item);
    if (S.log.length > LOG_MAX) S.log.length = LOG_MAX;
    S.alertCount++;
    saveLog();
    paintLog();
    toast(item);
    return item;
  }

  function ensurePanel() {
    if ($('gsAlertPanel')) return $('gsAlertPanel');
    var host = $('gsSection');
    if (!host || !host.parentNode) return null;
    var style = document.createElement('style');
    style.id = 'gsAlertStyle';
    style.textContent = '#gsAlertPanel .gs-lg-t td,#gsAlertPanel .gs-lg-t th{font-size:.82rem;vertical-align:middle}'
      + '#gsToastWrap{position:fixed;inset-inline-start:16px;bottom:16px;z-index:2147483000;display:flex;flex-direction:column;gap:8px;max-width:320px}'
      + '.gs-toast{box-shadow:0 6px 24px rgba(0,0,0,.28);border-radius:10px;padding:10px 12px;font-size:.85rem;font-weight:600;color:#fff}';
    if (!document.getElementById('gsAlertStyle')) document.head.appendChild(style);

    var wrap = document.createElement('div');
    wrap.id = 'gsAlertPanel';
    wrap.className = 'card mt-3';
    wrap.innerHTML = '<div class="card-body p-3">'
      + '<div class="d-flex flex-wrap align-items-center gap-2 mb-2">'
      + '<span class="fw-bold">🔔 سجل التنبيهات الصوتية</span>'
      + '<span id="gsAlertCount" class="badge bg-secondary">0</span>'
      + '<span id="gsVoiceState" class="badge bg-secondary-subtle text-secondary border">جاري التحقق من الصوت…</span>'
      + '<div class="ms-auto d-flex gap-2">'
      + '<button type="button" id="gsVoiceBtn" class="btn btn-sm btn-outline-secondary fw-semibold">🔊 جرّب الصوت</button>'
      + '<button type="button" id="gsLogClear" class="btn btn-sm btn-outline-secondary fw-semibold">🧹 تفريغ السجل</button>'
      + '</div></div>'
      + '<div id="gsAlertEmpty" class="text-body-secondary small py-2">لسه مفيش تنبيه. أول ما يحصل بريك أوت أو سبايك أو قرب من دعم، هيتكتب هنا وبيتنطق بالصوت.</div>'
      + '<div id="gsAlertTableWrap" class="table-responsive d-none"><table class="table table-sm table-hover gs-lg-t mb-0">'
      + '<thead><tr><th style="width:78px">الوقت</th><th>السهم</th><th>النوع</th>'
      + '<th class="text-end">السعر</th><th class="text-end">المستوى</th><th class="text-end">المسافة</th><th></th></tr></thead>'
      + '<tbody id="gsAlertBody"></tbody></table></div>'
      + '</div>';
    host.parentNode.insertBefore(wrap, host.nextSibling);

    var vbtn = $('gsVoiceBtn');
    if (vbtn) {
      vbtn.addEventListener('click', function () {
        S.voiceOn = true;
        audio();
        beep();
        var v = arabicVoice();
        speak('TEST', 'breakout', null);
        var st = $('gsVoiceState');
        if (st) {
          st.className = 'badge bg-success-subtle text-success border border-success-subtle';
          st.textContent = v ? ('الصوت: ' + (v.name || v.lang)) : 'مفيش صوت متاح في المتصفح';
        }
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
          try { Notification.requestPermission(); } catch (e) {}
        }
      });
    }
    var clr = $('gsLogClear');
    if (clr) {
      clr.addEventListener('click', function () {
        S.log = [];
        saveLog();
        paintLog();
      });
    }
    return wrap;
  }

  function paintLog() {
    var body = $('gsAlertBody');
    if (!body) return;
    var cnt = $('gsAlertCount');
    if (cnt) cnt.textContent = String(S.log.length);
    var empty = $('gsAlertEmpty');
    var tw = $('gsAlertTableWrap');
    if (!S.log.length) {
      if (empty) empty.classList.remove('d-none');
      if (tw) tw.classList.add('d-none');
      body.innerHTML = '';
      return;
    }
    if (empty) empty.classList.add('d-none');
    if (tw) tw.classList.remove('d-none');
    body.innerHTML = S.log.slice(0, 25).map(function (a) {
      var ui = KIND_UI[a.kind] || KIND_UI.signal;
      var dist = '';
      if (a.level && a.price) dist = ((a.level - a.price) / a.price * 100).toFixed(2) + '%';
      return '<tr>'
        + '<td dir="ltr" class="text-body-secondary">' + clock(a.ts) + '</td>'
        + '<td><span class="fw-bold" dir="ltr">' + esc(a.sym) + '</span></td>'
        + '<td><span class="badge ' + ui.cls + '">' + ui.icon + ' ' + ui.label + '</span></td>'
        + '<td class="text-end" dir="ltr">' + fmt(a.price) + '</td>'
        + '<td class="text-end" dir="ltr">' + (a.level ? fmt(a.level) : '—') + '</td>'
        + '<td class="text-end" dir="ltr">' + (dist || '—') + '</td>'
        + '<td class="text-end"><button type="button" class="btn btn-sm btn-link p-0" data-gs-say="'
        + esc(a.sym) + '" data-gs-kind="' + esc(a.kind) + '">🔊</button></td>'
        + '</tr>';
    }).join('');
  }

  function toast(item) {
    var ui = KIND_UI[item.kind] || KIND_UI.signal;
    var host = $('gsToastWrap');
    if (!host) {
      host = document.createElement('div');
      host.id = 'gsToastWrap';
      document.body.appendChild(host);
    }
    var el = document.createElement('div');
    el.className = 'gs-toast';
    el.style.background = item.kind === 'breakout' ? '#198754'
      : item.kind === 'spike' ? '#b8860b'
        : item.kind === 'support' ? '#0d6efd' : '#0a58ca';
    el.textContent = ui.icon + ' ' + item.sym + ' — ' + ui.label + ' · ' + fmt(item.price);
    host.appendChild(el);
    setTimeout(function () { try { el.remove(); } catch (e) {} }, 9000);
    while (host.children.length > 3) host.removeChild(host.firstChild);
  }

  // --------------------------- كشف التنبيهات ---------------------------
  function inCooldown(sym, kind) {
    var t = S.cool[sym + ':' + kind];
    return !!(t && (Date.now() - t) < COOLDOWN_MS);
  }

  function markCool(sym, kind) {
    S.cool[sym + ':' + kind] = Date.now();
  }

  function tag(sym, kind) {
    if (!S.tags[sym]) S.tags[sym] = {};
    S.tags[sym][kind] = Date.now();
  }

  function liveTag(sym, kind) {
    var t = S.tags[sym] && S.tags[sym][kind];
    return !!(t && (Date.now() - t) < 30 * 60000);
  }

  // بيرجّع مصفوفة تنبيهات لسهم واحد: بريك أوت / سبايك صعودي / قرب من الدعم
  function detectFor(sym, price, row, lv, firstSnap) {
    var fires = [];
    var prev = num(S.prevPrice[sym]);
    if (!(price > 0)) return fires;

    if (lv) {
      // 1) بريك أوت: السعر عدّى أعلى قمة في آخر SWING_WINDOW شمعة (أو قمة أمس)
      var bars = (lv.hiN && prev !== null && prev <= lv.hiN * 1.0005 && price > lv.hiN * 1.0005);
      var yday = (lv.prevHigh && prev !== null && prev <= lv.prevHigh * 1.0005 && price > lv.prevHigh * 1.0005);
      if ((bars || yday) && !inCooldown(sym, 'breakout') && !firstSnap) {
        var lvl = yday ? lv.prevHigh : lv.hiN;
        var okVol = (lv.volRatio === null || lv.volRatio >= 1.1);
        if (okVol) {
          markCool(sym, 'breakout');
          tag(sym, 'breakout');
          fires.push({ kind: 'breakout', level: lvl });
        }
      }

      // 2) سبايك صعودي: 3% في 6 شموع (أو الـ worker نفسه قال spike)
      var base = num(lv.loS) || num(lv.loN);
      var spikePct = (base && base > 0) ? (price / base - 1) : null;
      var workerSpike = !!(row && row.spike);
      var rising = (prev === null || price > prev);
      var enoughMove = (!lv.atr || !base || (price - base) >= lv.atr * 0.5);
      var quick = (spikePct !== null && spikePct >= SPIKE_PCT && rising && enoughMove
        && (lv.volRatio === null || lv.volRatio >= 1.15));
      if ((workerSpike || quick) && !inCooldown(sym, 'spike') && !firstSnap) {
        markCool(sym, 'spike');
        tag(sym, 'spike');
        fires.push({ kind: 'spike', level: null, pct: spikePct });
      }

      // 3) قرب من الدعم: المسافة لأقرب دعم 0.6% أو أقل — تنبيه مرة واحدة عند الدخول
      var inZone = false;
      if (lv.s1 && lv.s1.price > 0) {
        var dist = (price - lv.s1.price) / price;
        inZone = (dist <= NEAR_PCT && dist >= -0.0025);
        if (inZone && !S.nearFlag[sym] && !inCooldown(sym, 'support') && !firstSnap) {
          markCool(sym, 'support');
          tag(sym, 'support');
          fires.push({ kind: 'support', level: lv.s1.price });
        }
        if (!inZone && dist > NEAR_PCT * 2) S.nearFlag[sym] = false;
        else if (inZone) S.nearFlag[sym] = true;
      } else {
        S.nearFlag[sym] = false;
      }
    }

    if (row && row.signalNow && !inCooldown(sym, 'signal') && !firstSnap) {
      markCool(sym, 'signal');
      tag(sym, 'signal');
      fires.push({ kind: 'signal', level: num(row.entry) });
    }
    return fires;
  }

  function raiseAlerts(fires) {
    if (!fires.length || !S.alertOn) return;
    var beeps = 0;
    fires.slice(0, 4).forEach(function (f) {
      logAlert(f.kind, f.sym, f.price, f.level, '');
      if (beeps < 2) { beepPattern(f.kind); beeps++; }
      speak(f.sym, f.kind, f.level);
    });
    var names = uniq(fires.map(function (f) { return f.sym; }));
    flashTitle(names);
    var ui = KIND_UI[fires[0].kind] || KIND_UI.signal;
    notify('🔔 ' + names.join(' · '), ui.label + ' — ' + new Date().toLocaleTimeString('en-GB', { hour12: false }), 'gs-alert');
  }

  // ------------------------------ الاختيار ------------------------------
  function rank(r, f) {
    if (!r) return 9;
    if (r.sym && (liveTag(r.sym, 'breakout') || liveTag(r.sym, 'spike') || liveTag(r.sym, 'support'))) return 0;
    if (r.signalNow) return 1;
    if (num(r.dir) > 0) return 2;
    var sc = num(r.score);
    if (sc !== null && sc >= f.scoreMin) return 3;
    return 5;
  }

  function passes(r, f) {
    if (!r || !r.sym) return false;
    var p = num(r.price);
    if (p !== null) {
      if (f.priceMin !== null && p < f.priceMin) return false;
      if (f.priceMax !== null && p > f.priceMax) return false;
    }
    return true;
  }

  function ordered(rows, info, f, max) {
    var out = [];
    (rows || []).forEach(function (r) {
      if (r && r.sym && passes(r, f)) out.push(r);
    });
    out.sort(function (a, b) {
      var d = rank(a, f) - rank(b, f);
      if (d) return d;
      var sa = num(a.score), sb = num(b.score);
      d = (sb === null ? -1 : sb) - (sa === null ? -1 : sa);
      if (d) return d;
      var ia = (info && info[a.sym]) || {}, ib = (info && info[b.sym]) || {};
      return Math.abs(num(ib.chg) || 0) - Math.abs(num(ia.chg) || 0);
    });
    return out.slice(0, max || MAX_ROWS);
  }

  // ------------------------------ الحالة ------------------------------
  function computeState(shown) {
    var fresh = !!S.lastOk && (Date.now() - S.lastOk <= STALE_MS);
    if (!S.lastOk) return S.lastErr ? 'error' : 'never';
    if (S.lastErr) return fresh ? 'warn' : 'error';
    if (!fresh) return 'stale';
    if (!S.askedCand) return 'no-candidates';
    if (!S.computedCount && S.pending) return 'partial';
    if (S.mode !== 'all' && !shown.length && S.passingCount > 0) return 'empty-signals';
    if (!shown.length) return 'empty-ok';
    if (S.pending) return 'partial';
    return 'ok';
  }

  var STATE_UI = {
    'ok': { badge: 'محدّث', cls: 'bg-success', tone: 'success' },
    'empty-ok': { badge: 'مسح ناجح · مفيش عدّى', cls: 'bg-success-subtle text-success border border-success-subtle', tone: 'success' },
    'empty-signals': { badge: 'مفيش إشارة دلوقتي', cls: 'bg-info-subtle text-info border border-info-subtle', tone: 'info' },
    'warn': { badge: 'دورة فشلت · البيانات طازة', cls: 'bg-warning text-dark', tone: 'warning' },
    'error': { badge: 'مش قادر أسكان', cls: 'bg-danger', tone: 'danger' },
    'stale': { badge: 'بيانات قديمة', cls: 'bg-warning text-dark', tone: 'warning' },
    'nodata': { badge: 'نقص بيانات من المصدر', cls: 'bg-warning text-dark', tone: 'warning' },
    'partial': { badge: 'مسح ناقص', cls: 'bg-warning text-dark', tone: 'warning' },
    'no-candidates': { badge: 'مفيش مرشحين', cls: 'bg-secondary', tone: 'secondary' },
    'never': { badge: 'بيتمسح…', cls: 'bg-secondary', tone: 'secondary' }
  };

  function noticeText(state, shown) {
    var f = S.filters;
    var okAt = stamp(S.lastOk);
    var counts = S.computedCount + ' من ' + S.askedCand + ' مرشح';
    var extra = (S.noData ? ' (' + S.noData + ' رجعوا بدون بيانات كفاية)' : '')
      + (S.failed ? ' (' + S.failed + ' طلب فشل)' : '');
    if (state === 'empty-ok') {
      return 'مسح ناجح الساعة ' + okAt + ' · ' + counts + extra
        + ' — مفيش سهم عدّى الفلاتر دلوقتي ($' + fmt(f.priceMin, 2) + '–' + fmt(f.priceMax, 2)
        + ' · فوليوم ' + fmtBig(f.volMin) + '+ · فلوت < ' + fmtBig(f.floatMax)
        + ' · تغير ±' + f.chgMin + '%).';
    }
    if (state === 'empty-signals') {
      return 'مسح ناجح الساعة ' + okAt + ' · ' + counts + extra
        + ' — مفيش إشارة دخول لحد دلوقتي. فيه ' + S.passingCount + ' سهم عدّى الفلاتر (دوس "عرض الكل").';
    }
    if (state === 'warn') {
      var secs = Math.max(1, Math.round((Date.now() - S.lastOk) / 1000));
      return 'آخر دورة فشلت: ' + S.lastErr + ' · الجدول من آخر مسح ناجح الساعة ' + okAt
        + ' (من ' + secs + ' ثانية)، وبيتحدّث لوحده في الدورة الجاية.';
    }
    if (state === 'error') {
      var old = Object.keys(S.rows).length
        ? ' الجدول اللي تحت من آخر مسح ناجح (' + okAt + ')، مش من دلوقتي.' : '';
      return 'مش قادر أسكان دلوقتي: ' + S.lastErr + ' · آخر مسح ناجح: ' + okAt + '.' + old;
    }
    if (state === 'stale') {
      var mins = Math.max(1, Math.round((Date.now() - S.lastOk) / 60000));
      return 'بيانات قديمة: آخر مسح ناجح ' + okAt + ' (من ' + mins + ' دقايق). الجدول مش محدّث.';
    }
    if (state === 'nodata') {
      return 'المصدر رجّع "مفيش بيانات كفاية" لكل ' + S.askedCand + ' مرشح — ده نقص شموع من المصدر، مش معناها إن مفيش إشارات.';
    }
    if (state === 'partial') {
      return 'المسح لسه ناقص: ' + S.pending + ' مرشح ما اتحسبوش لسه على الـ worker — الجدول ممكن ينقصه أسهم، وهيتكمّل في الدورة الجاية.';
    }
    if (state === 'no-candidates') {
      return 'سكانر السوق رجّع صفر أسهم بالفلاتر دي — قلّل التغير أو وسّع السعر/الفوليوم أو ارفع سقف الفلوت.';
    }
    if (state === 'never') {
      return 'لسه مفيش مسح ناجح — بيتمسح السوق دلوقتي…';
    }
    return '';
  }

  // ------------------------------ الدورة ------------------------------
  function scan(force) {
    if (S.busy) {
      if (S.busySince && Date.now() - S.busySince <= BUSY_MAX_MS) { S.again = true; return; }
    }
    var f = readFilterInputs();
    var my = ++S.cycle;
    S.busy = true;
    S.busySince = Date.now();
    S.lastErr = '';
    paint();

    var firstSnap = S.firstSnap;

    marketCandidates(f)
      .then(function (res) {
        if (my !== S.cycle) return null;
        S.totalCand = res.total;
        S.askedCand = res.list.length;
        S.info = {};
        res.list.forEach(function (c) {
          S.info[c.symbol] = {
            chg: c.chg, vol: c.vol, float: c.float, rvol: c.rvol,
            atr: c.atr, vwap: c.vwap, prevClose: c.prevClose, dir: c.dir
          };
        });
        if (!res.list.length) {
          S.rows = {}; S.pending = 0; S.noData = 0; S.failed = 0; S.computedCount = 0;
          S.lastOk = Date.now();
          return null;
        }
        return scalpScan(res.list.map(function (c) { return c.symbol; })).then(function (out) {
          if (my !== S.cycle) return;
          var real = Object.keys(out.rows).length;
          // أي سهم عدّى الفلاتر لازم يبان في الجدول، حتى لو الـ worker مالوش فيه إشارة
          res.list.forEach(function (c) {
            if (!out.rows[c.symbol]) {
              out.rows[c.symbol] = {
                sym: c.symbol, price: c.price, score: null, signalNow: false,
                spike: false, dir: 0, trend: null, status: 'لسه بيتحسب',
                entry: null, sl: null, tp1: null, tp2: null, noRow: true
              };
            }
          });
          S.rows = out.rows;
          S.computedCount = real;                                   // اللي الـ worker حلّلهم فعلاً
          S.noRowCount = Object.keys(out.rows).length - real;       // اللي عدّى الفلاتر بس من غير تحليل
          S.pending = out.pending.length;
          S.noData = out.noData.length + out.noReply.length;
          S.failed = out.failed;
          if (out.errs && out.errs.length && !S.computedCount) throw new Error(out.errs[0]);
          S.lastOk = Date.now();
        });
      })
      .then(function () {
        if (my !== S.cycle) return null;
        // الشموع والمستويات للأسهم اللي هتتعرض
        var shown = ordered(Object.keys(S.rows).map(function (k) { return S.rows[k]; }), S.info, f, MAX_ROWS);
        if (!shown.length) return null;
        return loadBars(shown.map(function (r) { return r.sym; })).then(function () {
          if (my !== S.cycle) return;
          var fires = [];
          shown.forEach(function (r) {
            var info = S.info[r.sym] || {};
            var lv = computeLevels(r.sym, num(r.price), info);
            var fs = detectFor(r.sym, num(r.price), r, lv, firstSnap);
            fs.forEach(function (x) { x.sym = r.sym; x.price = num(r.price); fires.push(x); });
            S.prevPrice[r.sym] = num(r.price);
          });
          raiseAlerts(fires);
        });
      })
      .catch(function (e) {
        if (my !== S.cycle) return;
        S.lastErr = msgOf(e);
        S.lastErrAt = Date.now();
      })
      .then(function () {
        if (my !== S.cycle) return;
        S.busy = false;
        S.busySince = 0;
        try { detectNewSignals(); } catch (e) {}
        try { if (!S.lastErr && S.computedCount > 0) saveLast(); } catch (e) {}
        try {
          render();
        } catch (e) {
          if (!S.lastErr) { S.lastErr = 'خطأ في الرسم: ' + msgOf(e); S.lastErrAt = Date.now(); }
        }
        schedule(POLL_MS);
        if (S.again) { S.again = false; scan(true); }
      });
  }

  function schedule(ms) {
    if (S.timer) clearTimeout(S.timer);
    S.timer = setTimeout(function () {
      S.timer = null;
      scan(false);
    }, Math.max(15000, ms || POLL_MS));
  }

  // إشارة Scalp Pro (الإشارة الأصلية) — بقت بتتسجل في نفس سجل التنبيهات
  function sigKey(r) {
    if (!r) return '';
    if (r.t !== undefined && r.t !== null && r.t !== '') return 't:' + String(r.t);
    return 'p:' + String(r.entry) + '|' + String(r.sl) + '|' + String(r.tp1);
  }

  function detectNewSignals() {
    var fresh = [];
    Object.keys(S.rows).forEach(function (sym) {
      var r = S.rows[sym];
      if (r && r.signalNow) {
        var k = sigKey(r);
        if (S.seen[sym] !== k) {
          S.seen[sym] = k;
          if (!S.firstSnap) fresh.push(sym);
        }
      } else if (S.seen[sym] !== undefined) {
        delete S.seen[sym];
      }
    });
    var now = Date.now();
    Object.keys(S.flash).forEach(function (s) { if (!(S.flash[s] > now)) delete S.flash[s]; });
    if (fresh.length) {
      var until = now + FLASH_MS;
      fresh.forEach(function (s) { S.flash[s] = until; });
    }
  }

  // ------------------------------ العرض ------------------------------
  var COLS = 11;              // 8 أعمدة أصلية + دعم + مقاومة + المستويات
  var HEAD_EXTRA = ['دعم', 'مقاومة', 'المستويات'];

  function isSignal(r) {
    return !!(r && r.sym && (r.signalNow || num(r.dir) > 0));
  }

  // بنزوّد رؤوس الأعمدة الجديدة على الـ thead اللي في الـ blade (مفيش لمسة في الـ blade)
  function syncHead() {
    var body = $('gsScanBody');
    var table = body ? body.closest('table') : null;
    if (!table || !table.tHead || !table.tHead.rows.length) return;
    var row = table.tHead.rows[table.tHead.rows.length - 1];
    var added = num(row.getAttribute('data-gs-extra')) || 0;
    var base = row.cells.length - added;
    for (var i = 0; i < added; i++) row.deleteCell(row.cells.length - 1);
    var need = Math.max(0, COLS - base);
    for (var j = 0; j < need; j++) {
      var th = document.createElement('th');
      th.className = j >= 2 ? '' : 'text-end';
      th.textContent = HEAD_EXTRA[j] || '';
      row.appendChild(th);
    }
    row.setAttribute('data-gs-extra', String(need));
  }

  function paintModeBtn() {
    var btn = $('gsModeBtn');
    if (btn) {
      if (S.mode === 'all') {
        btn.textContent = '⚡ الإشارات بس';
        btn.className = 'btn btn-sm btn-outline-success fw-semibold';
      } else {
        btn.textContent = '👀 عرض الكل (' + S.passingCount + ')';
        btn.className = 'btn btn-sm btn-outline-secondary fw-semibold';
      }
    }
    var hint = $('gsTableHint');
    if (hint) {
      hint.textContent = S.mode === 'all'
        ? 'الجدول: كل اللي عدّى الفلاتر + مستوياته (حد أقصى ' + MAX_ROWS + ' صفوف)'
        : 'الجدول: الإشارات بس (حد أقصى ' + MAX_ROWS + ' صفوف)';
    }
  }

  function paintScanBtn() {
    var b = $('gsScanBtn');
    if (!b) return;
    if (S.busy) { b.disabled = true; b.textContent = '⏳ جاري المسح…'; }
    else { b.disabled = false; b.textContent = '🔍 سكان الآن'; }
  }

  function paintAlertBtn() {
    var b = $('gsAlertBtn');
    if (!b) return;
    b.textContent = S.alertOn ? '🔔 صوت شغال' : '🔕 الصوت مقفول';
    b.className = 'btn btn-sm fw-semibold ' + (S.alertOn ? 'btn-outline-warning' : 'btn-outline-secondary');
    var st = $('gsVoiceState');
    if (st) {
      var v = arabicVoice();
      if (v) {
        st.className = 'badge bg-success-subtle text-success border border-success-subtle';
        st.textContent = 'الصوت: ' + (v.name || v.lang);
      } else {
        st.className = 'badge bg-warning-subtle text-warning border border-warning-subtle';
        st.textContent = 'مفيش صوت متاح — دوس "جرّب الصوت"';
      }
    }
  }

  function sigCell(r) {
    if (!r) return '<span class="text-body-secondary">…</span>';
    if (r.signalNow) return '<span class="badge bg-warning text-dark fw-bold">شراء الآن</span>';
    if (num(r.dir) > 0) return '<span class="badge bg-success-subtle text-success border border-success-subtle">LONG' + (r.tp1Hit ? ' · TP1' : '') + '</span>';
    if (r.spike) return '<span class="badge bg-warning-subtle text-warning border border-warning-subtle">SPIKE</span>';
    if (r.noRow) return '<span class="text-body-secondary small">—</span>';
    return '<span class="text-body-secondary">—</span>';
  }

  // رسم صغير: مكان السعر بين الدعوم والمقاومات
  function ladder(lv, price) {
    if (!lv || !(price > 0)) return '<span class="text-body-secondary small">—</span>';
    var pts = [price];
    [lv.s1, lv.s2, lv.r1, lv.r2].forEach(function (x) { if (x && x.price > 0) pts.push(x.price); });
    var lo = Math.min.apply(null, pts), hi = Math.max.apply(null, pts);
    if (!(hi > lo)) { lo = price * 0.985; hi = price * 1.015; }
    var pad = (hi - lo) * 0.15;
    lo -= pad; hi += pad;
    var W = 64, H = 40;
    function y(v) { return (H - 5) - ((v - lo) / (hi - lo)) * (H - 10); }
    var out = ['<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">'];
    out.push('<line x1="18" y1="5" x2="18" y2="' + (H - 5) + '" stroke="#adb5bd" stroke-width="1.5"/>');
    function tick(l, color, label) {
      if (!l || !(l.price > 0)) return;
      var yy = y(l.price).toFixed(1);
      out.push('<line x1="11" y1="' + yy + '" x2="30" y2="' + yy + '" stroke="' + color + '" stroke-width="2"/>');
      out.push('<text x="32" y="' + (Number(yy) + 3).toFixed(1) + '" font-size="8" fill="' + color + '">' + label + '</text>');
    }
    tick(lv.s2, '#0a7f3f', 'S2');
    tick(lv.s1, '#198754', 'S1');
    tick(lv.r1, '#dc3545', 'R1');
    tick(lv.r2, '#a71d2a', 'R2');
    var py = y(price).toFixed(1);
    out.push('<circle cx="18" cy="' + py + '" r="3.4" fill="#ffc107" stroke="#212529" stroke-width="1"/>');
    out.push('</svg>');
    return out.join('');
  }

  function tagsCell(sym, lv, price) {
    var parts = [];
    if (liveTag(sym, 'breakout')) parts.push('<span class="badge bg-success">🚀 بريك أوت</span>');
    if (liveTag(sym, 'spike')) parts.push('<span class="badge bg-warning text-dark">⚡ سبايك</span>');
    if (liveTag(sym, 'support')) {
      var d = '';
      if (lv && lv.s1 && price) d = ' ' + ((price - lv.s1.price) / price * 100).toFixed(2) + '%';
      parts.push('<span class="badge bg-info text-dark">🛡 دعم' + d + '</span>');
    }
    if (liveTag(sym, 'signal')) parts.push('<span class="badge bg-primary">🎯 إشارة</span>');
    if (lv && !lv.r1 && price) parts.push('<span class="badge bg-body-secondary text-body-secondary border">فوق كل المقاومات</span>');
    return '<div class="d-flex align-items-center gap-1 flex-wrap">' + ladder(lv, price)
      + '<div class="d-flex flex-column gap-1">' + (parts.join('') || '<span class="text-body-secondary small">—</span>') + '</div></div>';
  }

  function levelCell(l, price, cls) {
    if (!l || !(l.price > 0)) return '<td class="text-end gs-num text-body-secondary">—</td>';
    var d = price ? ((l.price - price) / price * 100) : null;
    var dTxt = d === null ? '' : (d > 0 ? '+' : '') + d.toFixed(2) + '%';
    return '<td class="text-end gs-num ' + cls + '">'
      + '<span dir="ltr">' + fmt(l.price) + '</span>'
      + (dTxt ? '<div class="gs-sub" dir="ltr">' + dTxt + '</div>' : '')
      + '</td>';
  }

  function paint() {
    var body = $('gsScanBody');
    if (!body) return;

    var f = S.filters;
    var all = ordered(Object.keys(S.rows).map(function (k) { return S.rows[k]; }), S.info, f, 999);
    S.passingCount = all.length;
    var list = (S.mode === 'all' ? all : all.filter(isSignal)).slice(0, MAX_ROWS);
    var state = computeState(list);
    var ui = STATE_UI[state] || STATE_UI.never;

    var badge = $('gsCountBadge');
    if (badge) badge.textContent = S.mode === 'all' ? (list.length + ' سهم') : (list.length + ' إشارة');

    var stateBadge = $('gsStateBadge');
    if (stateBadge) {
      stateBadge.className = 'badge ' + ui.cls;
      stateBadge.textContent = ui.badge;
    }

    var notice = $('gsNotice');
    var txt = noticeText(state, list);
    if (notice) {
      if (txt) {
        notice.className = 'alert py-2 px-3 small mb-2 alert-' + ui.tone;
        notice.innerHTML = esc(txt);
        notice.classList.remove('d-none');
      } else {
        notice.classList.add('d-none');
        notice.innerHTML = '';
      }
    }

    var wrap = $('gsTableWrap');
    var showTable = list.length > 0 || state === 'empty-ok' || state === 'empty-signals';
    if (wrap) { if (showTable) wrap.classList.remove('d-none'); else wrap.classList.add('d-none'); }
    var hint = $('gsTableHint');
    if (hint) { if (showTable) hint.classList.remove('d-none'); else hint.classList.add('d-none'); }

    if (!list.length) {
      if (state === 'empty-ok') {
        body.innerHTML = '<tr><td colspan="' + COLS + '" class="text-center text-body-secondary py-4">مفيش سهم عدّى الفلاتر دلوقتي</td></tr>';
      } else if (state === 'empty-signals') {
        body.innerHTML = '<tr><td colspan="' + COLS + '" class="text-center text-body-secondary py-4">مفيش إشارة دلوقتي — ' + S.passingCount + ' سهم مستني</td></tr>';
      } else {
        body.innerHTML = '';
      }
    } else {
      body.innerHTML = list.map(function (r) {
        var info = S.info[r.sym] || {};
        var lv = S.levels[r.sym] || null;
        var price = num(r.price) || num(info.price);
        var open = !!(r.signalNow || num(r.dir) > 0);
        var cls = [];
        if (r.signalNow) cls.push('gs-sig');
        else if (num(r.dir) > 0) cls.push('gs-pos');
        if (S.flash[r.sym] && S.flash[r.sym] > Date.now()) cls.push('gs-new');
        if (liveTag(r.sym, 'breakout') || liveTag(r.sym, 'spike') || liveTag(r.sym, 'support')) cls.push('gs-hot');
        if (state === 'error' || state === 'stale') cls.push('gs-old');

        var chg = num(info.chg);
        var chgTxt = chg === null ? '' : (chg > 0 ? '+' : '') + chg.toFixed(1) + '%';
        var sub = [chgTxt, info.vol ? fmtBig(info.vol) : '',
          info.float ? ('فلوت ' + fmtBig(info.float)) : ''].filter(Boolean).join(' · ');

        return '<tr class="' + cls.join(' ') + '" data-gs-sym="' + esc(r.sym) + '"'
          + ' role="button" tabindex="0" style="cursor:pointer"'
          + ' title="دوس تفتح ' + esc(r.sym) + ' في الشارت">'
          + '<td><span class="fw-bold" dir="ltr">' + esc(r.sym) + '</span>'
          + (sub ? '<div class="gs-sub" dir="ltr">' + esc(sub) + '</div>' : '')
          + '</td>'
          + '<td class="text-end gs-num"><span dir="ltr">' + fmt(price) + '</span></td>'
          + '<td class="text-end gs-num ' + (num(r.score) !== null && num(r.score) >= f.scoreMin ? 'fw-bold' : 'text-body-secondary') + '">'
          + (num(r.score) === null ? '—' : r.score) + '</td>'
          + '<td>' + sigCell(r) + '</td>'
          + '<td class="text-end gs-num"><span dir="ltr">' + (open ? fmt(r.entry) : '—') + '</span></td>'
          + '<td class="text-end gs-num text-danger"><span dir="ltr">' + (open ? fmt(r.sl) : '—') + '</span></td>'
          + '<td class="text-end gs-num text-success"><span dir="ltr">' + (open ? fmt(r.tp1) : '—') + '</span></td>'
          + '<td class="text-end gs-num text-success"><span dir="ltr">' + (open ? fmt(r.tp2) : '—') + '</span></td>'
          + levelCell(lv && lv.s1, price, 'text-success')
          + levelCell(lv && lv.r1, price, 'text-danger')
          + '<td>' + tagsCell(r.sym, lv, price) + '</td>'
          + '</tr>';
      }).join('');
    }
    syncHead();

    var meta = $('gsMeta');
    if (meta) {
      var parts = [];
      if (S.totalCand) parts.push(S.totalCand + ' عدّوا فلتر السوق');
      if (S.askedCand) parts.push('اتحسب ' + S.computedCount + '/' + S.askedCand);
      if (S.pending) parts.push('لسه بيتحسب ' + S.pending);
      if (S.noData) parts.push(S.noData + ' بدون بيانات كفاية');
      if (S.noRowCount) parts.push(S.noRowCount + ' من غير تحليل Scalp');
      if (S.failed) parts.push(S.failed + ' طلب فشل');
      if (S.levelsNote) parts.push(S.levelsNote);
      if (S.busy) parts.push('بيمسح السوق…');
      meta.textContent = parts.length ? parts.join(' · ') : '—';
    }

    paintModeBtn();
    paintAlertBtn();
    paintScanBtn();
    paintLog();

    var lastOk = $('gsLastOk');
    if (lastOk) lastOk.textContent = S.lastOk ? stamp(S.lastOk) : '—';

    var scanned = $('gsScanned');
    if (scanned) {
      scanned.textContent = 'أسهم أمريكية (ناسداك/نيويورك/أمكس + OTC) — فلاتر على TradingView، ومستويات من شموع الدقيقة';
    }
  }

  function render() { paint(); }

  // كاش آخر نتيجة ناجحة — بيتحمّل كـ "قديمة" ومابيتكتبش فوقه نتيجة فاشلة
  function saveLast() {
    try {
      var rows = Object.keys(S.rows).map(function (k) { return S.rows[k]; });
      localStorage.setItem(K_LAST, JSON.stringify({
        ts: S.lastOk, info: S.info, rows: rows, levels: S.levels,
        total: S.totalCand, asked: S.askedCand, noData: S.noData
      }));
    } catch (e) {}
  }

  function loadLast() {
    try {
      var c = JSON.parse(localStorage.getItem(K_LAST) || 'null');
      if (!c || !c.ts || !c.rows || !c.rows.length) return;
      c.rows.forEach(function (r) { if (r && r.sym) S.rows[normSym(r.sym)] = r; });
      S.info = c.info || {};
      S.levels = c.levels || {};
      S.totalCand = c.total || 0;
      S.askedCand = c.asked || 0;
      S.noData = c.noData || 0;
      S.computedCount = Object.keys(S.rows).length;
      S.lastOk = Number(c.ts) || 0;
      Object.keys(S.rows).forEach(function (s) {
        if (S.rows[s].signalNow) S.seen[s] = sigKey(S.rows[s]);
      });
    } catch (e) {}
  }

  function loadMode() {
    try {
      var m = localStorage.getItem(K_MODE);
      if (m === 'all' || m === 'signals') S.mode = m;
    } catch (e) {}
  }

  function saveMode() {
    try { localStorage.setItem(K_MODE, S.mode); } catch (e) {}
  }

  function openChart(sym) {
    if (typeof window.updateLiveChart === 'function') { window.updateLiveChart(sym, true); return; }
    if (typeof window.renderLiveChart === 'function') { window.renderLiveChart(sym, true); return; }
    var section = document.getElementById('chartSection');
    if (section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ------------------------------ الأحداث ------------------------------
  // خانة الفلوت مش موجودة في الـ blade — بنحقنها بالجافاسكريبت بنفس شكل باقي الفلاتر
  function ensureFloatInput() {
    if ($('gsFloatMax')) return;
    var anchor = $('gsChgMin') || $('gsVolMin') || $('gsPriceMin');
    if (!anchor || !anchor.parentNode) return;
    var col = anchor.parentNode;
    var host = col.parentNode || col;
    var block = document.createElement('div');
    block.className = col.className || '';
    block.id = 'gsFloatBlock';
    block.innerHTML = '<label class="form-label small mb-1" for="gsFloatMax">فري فلوت ≤</label>';
    var inp = document.createElement('input');
    inp.type = 'number';
    inp.id = 'gsFloatMax';
    inp.className = anchor.className || 'form-control form-control-sm';
    inp.min = '0';
    inp.step = '100000';
    inp.title = 'أقل من كام سهم فري فلوت (10,000,000 = 10M)';
    inp.value = S.filters.floatMax;
    block.appendChild(inp);
    var note = document.createElement('div');
    note.className = 'small text-body-secondary';
    note.textContent = 'مثال: 10000000 = 10M';
    block.appendChild(note);
    if (host && host.insertBefore) host.insertBefore(block, col.nextSibling);
    else col.appendChild(block);
  }

  function init() {
    if (!$('gsSection')) return;

    loadFilters();
    loadMode();
    loadAlert();
    loadLog();
    loadLast();
    ensureFloatInput();
    fillFilterInputs();

    var notice = $('gsNotice');
    if (notice && notice.setAttribute) notice.setAttribute('aria-live', 'polite');

    var debounce = null;
    ['gsPriceMin', 'gsPriceMax', 'gsVolMin', 'gsChgMin', 'gsFloatMax', 'gsScoreMin'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('change', function () {
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(function () { scan(true); }, 600);
      });
    });

    var reset = $('gsResetBtn');
    if (reset) {
      reset.addEventListener('click', function () {
        try { localStorage.removeItem(K_FILTERS); } catch (e) {}
        S.filters = mergeFilters(null);
        fillFilterInputs();
        scan(true);
      });
    }

    var scanBtn = $('gsScanBtn');
    if (scanBtn) scanBtn.addEventListener('click', function () { scan(true); });

    if (scanBtn && scanBtn.parentNode && !$('gsModeBtn')) {
      var modeBtn = document.createElement('button');
      modeBtn.type = 'button';
      modeBtn.id = 'gsModeBtn';
      modeBtn.className = 'btn btn-sm btn-outline-secondary fw-semibold';
      modeBtn.addEventListener('click', function () {
        S.mode = S.mode === 'all' ? 'signals' : 'all';
        saveMode();
        paint();
      });
      scanBtn.parentNode.insertBefore(modeBtn, scanBtn);
    }

    if (scanBtn && scanBtn.parentNode && !$('gsAlertBtn')) {
      var bell = document.createElement('button');
      bell.type = 'button';
      bell.id = 'gsAlertBtn';
      bell.className = 'btn btn-sm fw-semibold btn-outline-warning';
      bell.addEventListener('click', function () {
        S.alertOn = !S.alertOn;
        S.voiceOn = S.alertOn;
        saveAlert();
        if (S.alertOn) {
          audio();
          beep();
          primeSpeech();
          try {
            if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission();
          } catch (e) {}
        }
        paintAlertBtn();
      });
      scanBtn.parentNode.insertBefore(bell, scanBtn);
    }

    var body = $('gsScanBody');
    if (body) {
      body.addEventListener('click', function (e) {
        var t = e.target;
        var tr = (t && t.closest) ? t.closest('tr[data-gs-sym]') : null;
        if (!tr) return;
        openChart(tr.getAttribute('data-gs-sym'));
      });
      body.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        var t = e.target;
        var tr = (t && t.closest) ? t.closest('tr[data-gs-sym]') : null;
        if (!tr) return;
        e.preventDefault();
        openChart(tr.getAttribute('data-gs-sym'));
      });
    }

    // زرار 🔊 في سجل التنبيهات بيعيد نطق نفس التنبيه
    var panel = ensurePanel();
    if (panel) {
      panel.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('[data-gs-say]') : null;
        if (!b) return;
        S.voiceOn = true;
        audio();
        speak(b.getAttribute('data-gs-say'), b.getAttribute('data-gs-kind') || 'signal', null);
      });
    }

    // المتصفحات بتمنع الصوت قبل أول لمسة من المستخدم — أول كليك بيفتح الصوت
    var primed = false;
    function primeOnce() {
      if (primed) return;
      primed = true;
      audio();
      primeSpeech();
      try { arabicVoice(); } catch (e) {}
      paintAlertBtn();
      document.removeEventListener('click', primeOnce, true);
      document.removeEventListener('keydown', primeOnce, true);
    }
    document.addEventListener('click', primeOnce, true);
    document.addEventListener('keydown', primeOnce, true);
    if (typeof speechSynthesis !== 'undefined' && speechSynthesis.onvoiceschanged !== undefined) {
      speechSynthesis.onvoiceschanged = function () { voicePick = null; paintAlertBtn(); };
    }

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && !S.busy && Date.now() - S.lastOk > POLL_MS) scan(true);
    });

    paint();
    paintLog();
    scan(true);
  }

  // للتجربة البرمجية فقط (node) — مش بيتفعّل في الصفحة
  if (typeof window !== 'undefined' && window.__GS_TEST__) {
    window.__GS = {
      buildFilters: buildFilters,
      marketOnce: marketOnce,
      marketCandidates: marketCandidates,
      clientGuard: clientGuard,
      scalpScan: scalpScan,
      barsCache: barsCache,
      loadBars: loadBars,
      levelsFromBars: levelsFromBars,
      computeLevels: computeLevels,
      detectFor: detectFor,
      raiseAlerts: raiseAlerts,
      logAlert: logAlert,
      speak: speak,
      phraseFor: phraseFor,
      beepPattern: beepPattern,
      passes: passes,
      ordered: ordered,
      isSignal: isSignal,
      rank: rank,
      mergeFilters: mergeFilters,
      computeState: computeState,
      noticeText: noticeText,
      detectNewSignals: detectNewSignals,
      sigKey: sigKey,
      fetchJSON: fetchJSON,
      paint: paint,
      scan: scan,
      saveLast: saveLast,
      loadLast: loadLast,
      state: S,
      DEFAULTS: DEFAULTS,
      MAX_ROWS: MAX_ROWS
    };
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})();
