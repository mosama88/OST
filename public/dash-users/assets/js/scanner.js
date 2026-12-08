/* ============================================================================
   global-scanner.js — اسكانر السوق (أسهم أمريكية من TradingView → Scalp Pro)
   ----------------------------------------------------------------------------
   الخطوات في كل دورة:
     1) TradingView screener على /scan في stock-proxy: فلتر السوق (سعر، فوليوم،
        تغير%، النوع=stock) وترتيب بالنسبة المئوية → لغاية 25 مرشح.
     2) المرشحين على /api/scan في worker الـ Scalp Pro (نفس حسابات watchlist-pro)
        بدفعات صغيرة ومتوازية عشان الرد يرجع كامل في ثانية تقريباً.
     3) بيعرض بس اللي عدّى شروط Scalp Pro: إشارة الآن، أو صفقة مفتوحة، أو سكور
        >= العتبة (افتراضي 55). حد أقصى 10 صفوف مرتبين بالإشارة ثم السكور.

   حالات منفصلة عشان الفشل مايتلبسش على "مفيش إشارات":
     ok        = مسح ناجح وفيه صفوف
     empty-ok  = مسح ناجح ومفيش ولا سهم عدّى (حالة سليمة)
     error     = نداء سكانر السوق أو الـ worker فشل
     stale     = آخر نتيجة ناجحة قديمة (أكبر من 3 دقايق)
     nodata    = المصدر رجّع "مفيش بيانات كفاية" لكل المرشحين
     partial   = المسح لسه ناقص (مرشحين لسه بيتحسبوا على الـ worker)
     never     = لسه مفيش مسح ناجح من أول ما الصفحة اتفتحت

   - الكاش (localStorage) بيتحمّل كـ "بيانات قديمة" ومابيتكتبش فوقه نتيجة فاشلة.
   - مفيش أي مفتاح API هنا؛ الحساب كله في الـ workers.
   - الضغط على أي صف بيفتح السهم في الشارت (updateLiveChart من chart.js).
============================================================================ */
(function () {
  "use strict";

  var SCREENER_BASE = 'https://small-disk-18d3stock-proxy.osamaanit.workers.dev';
  var SCALP_DEFAULT = 'https://falling-wildflower-192ebid-ask.osamaanit.workers.dev';

  var K_FILTERS = 'mh_global_scan_filters_v2';
  var K_LAST = 'mh_global_scan_last_v1';
  var K_MODE = 'mh_global_scan_mode_v2';   // signals | all
  var K_ALERT = 'mh_global_scan_alert_v1'; // 1 | 0

  var POLL_MS = 60000;       // دورة التحديث
  var STALE_MS = 180000;     // بعد كده النتيجة تعتبر قديمة
  var MAX_CANDIDATES = 100;   // أقصى مرشحين من سكانر السوق
  var MAX_ROWS = 15;         // أقصى صفوف في الجدول
  var GROUP = 3;             // رموز في الطلب الواحد للـ /api/scan
  var PARALLEL = 4;          // طلبات متوازية
  var RETRY_MS = 1800;       // مهلة إعادة محاولة اللي لسه بيتحسب
  var MAX_RETRIES = 2;

  var DEFAULTS = { priceMin: 1, priceMax: 50, volMin: 500000, chgMin: 3, scoreMin: 55 };

  var S = {
    filters: DEFAULTS,
    rows: {},         // sym -> صف من /api/scan
    info: {},         // sym -> { chg, vol } من سكانر السوق
    totalCand: 0,     // عدد اللي عدّى فلتر السوق في المصدر
    askedCand: 0,     // عدد اللي طلبناهم فعلاً
    computedCount: 0, // عدد اللي رجعوا بحساب كامل في آخر مسح ناجح
    pending: 0,
    noData: 0,
    busy: false,
    again: false,
    timer: null,
    lastErr: '',
    lastOk: 0,        // وقت آخر مسح ناجح (ms)
    firstSnap: true,
    mode: 'all',        // يبدأ بعرض المرشحين والإشارات بدل إخفاء الفرص المبكرة
    alertOn: true,     // صوت + إشعار لما تظهر إشارة دخول جديدة
    passingCount: 0,
    seen: {},         // sym -> وقت آخر إشارة اتنبهنا عليها
    flash: {}         // sym -> آخر لحظة نضيء فيها الصف
  };

  // ------------------------------- أدوات -------------------------------
  function $(id) { return document.getElementById(id); }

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
      .replace(/^.*:/, '')                 // NASDAQ:CRE -> CRE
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

  // 08/12 16:48:30 — التاريخ والوقت بتوقيت جهاز المستخدم
  function stamp(ms) {
    if (!ms) return '—';
    var d = new Date(ms);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getDate()) + '/' + p(d.getMonth() + 1) + ' '
      + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function wait(ms) {
    return new Promise(function (ok) { setTimeout(ok, Math.max(0, ms)); });
  }

  function uniq(arr) {
    var seen = {}, out = [];
    (arr || []).forEach(function (x) { if (x && !seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }

  // عنوان worker الـ Scalp Pro — نفس منطق watchlist-pro و chart.js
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
    var f = null;
    try { f = JSON.parse(localStorage.getItem(K_FILTERS) || 'null'); } catch (e) { f = null; }
    S.filters = mergeFilters(f);
    fillFilterInputs();
  }

  function fillFilterInputs() {
    var map = {
      gsPriceMin: 'priceMin', gsPriceMax: 'priceMax', gsVolMin: 'volMin',
      gsChgMin: 'chgMin', gsScoreMin: 'scoreMin'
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
    el.textContent = '$' + f.priceMin + '–' + f.priceMax
      + ' · فوليوم ' + fmtBig(f.volMin) + '+'
      + ' · تغير ' + f.chgMin + '%+'
      + ' · سكور ' + f.scoreMin + '+';
  }

  function readFilterInputs() {
    function v(id) { return num($(id) ? $(id).value : null); }
    S.filters = mergeFilters({
      priceMin: v('gsPriceMin'), priceMax: v('gsPriceMax'),
      volMin: v('gsVolMin'), chgMin: v('gsChgMin'), scoreMin: v('gsScoreMin')
    });
    // لو الحد الأدنى أكبر من الأقصى، نبدّلهم بدل ما الفلتر يفضى
    if (S.filters.priceMin > S.filters.priceMax) {
      var t = S.filters.priceMin;
      S.filters.priceMin = S.filters.priceMax;
      S.filters.priceMax = t;
    }
    try { localStorage.setItem(K_FILTERS, JSON.stringify(S.filters)); } catch (e) {}
    fillFilterInputs();
    return S.filters;
  }

  // فلتر TradingView — نفس أسماء الحقول اللي في سكانر MOMO
  function buildFilters(f) {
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
    var cMin = num(f.chgMin);
    if (cMin !== null) out.push({ left: 'change', operation: 'greater', right: cMin });
    out.push({ left: 'type', operation: 'equal', right: 'stock' });
    return out;
  }

  // --------------------------- 1) سكانر السوق ---------------------------
  function marketCandidates(f) {
    var body = {
      filters: buildFilters(f),
      sort: { sortBy: 'change', sortOrder: 'desc' },
      range: [0, MAX_CANDIDATES]
    };
    return fetch(SCREENER_BASE + '/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(body)
    })
      .then(readJSON)
      .then(function (j) {
        if (j && j.ok === false) throw new Error(j.error || 'سكانر السوق رفض الطلب');
        var arr = (j && (j.data || j.rows)) || [];
        var seen = {}, list = [];
        arr.forEach(function (r) {
          if (!r) return;
          var sym = normSym(r.symbol || r.name || r.ticker);
          if (!sym || seen[sym]) return;
          var p = num(r.price);
          if (p === null || p <= 0) return;
          seen[sym] = 1;
          list.push({ symbol: sym, price: p, chg: num(r.changePct), vol: num(r.volume) });
        });
        return { list: list.slice(0, MAX_CANDIDATES), total: num(j && j.totalAvailable) || list.length };
      });
  }

  // --------------------- 2) حساب Scalp Pro للمرشحين ---------------------
  function chunksOf(syms, size) {
    var out = [];
    for (var i = 0; i < syms.length; i += size) out.push(syms.slice(i, i + size));
    return out;
  }

  function scalpScan(syms) {
    var rows = {}, noData = [], pending = [], errs = [], retryWait = RETRY_MS;

    function one(group) {
      var url = scalpBase() + '/api/scan?symbols=' + encodeURIComponent(group.join(','));
      return fetch(url, { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store' })
        .then(readJSON)
        .then(function (j) {
          if (j && j.error) throw new Error(j.error);
          (j.rows || []).forEach(function (r) { if (r && r.sym) rows[normSym(r.sym)] = r; });
          (j.failed || []).forEach(function (f) { if (f && f.sym) noData.push(normSym(f.sym)); });
          (j.pending || []).forEach(function (s) { if (s) pending.push(normSym(s)); });
          var ra = num(j.retryAfterMs);
          if (ra !== null && ra > 0) retryWait = Math.max(1200, Math.min(2200, ra / 8));
        })
        .catch(function (e) {
          errs.push((e && e.message) ? e.message : String(e));
        });
    }

    // موجة: PARALLEL شغالين، كل واحد بياخد المجموعة اللي بعده
    function wave(groups) {
      var i = 0, workers = [];
      function next() {
        if (i >= groups.length) return Promise.resolve();
        var g = groups[i++];
        return one(g).then(next);
      }
      for (var w = 0; w < Math.min(PARALLEL, groups.length); w++) workers.push(next());
      return Promise.all(workers);
    }

    var tries = 0;
    function again() {
      var rest = uniq(pending);
      pending = [];
      if (!rest.length || tries >= MAX_RETRIES) return Promise.resolve();
      tries++;
      return wait(retryWait).then(function () {
        return wave(chunksOf(rest, GROUP));
      }).then(again);
    }

    return wave(chunksOf(syms, GROUP))
      .then(again)
      .then(function () {
        if (!Object.keys(rows).length && errs.length) throw new Error(errs[0]);
        var nod = uniq(noData).filter(function (s) { return !rows[s]; });
        return { rows: rows, noData: nod, pending: uniq(pending), errs: errs };
      });
  }

  // ------------------------------ الدورة ------------------------------
  function scan(force) {
    if (S.busy) { S.again = true; return; }
    // مفيش قفلة لما التاب يبقى في الخلفية — لازم يفضل بيسكان عشان التنبيه يشتغل

    var f = readFilterInputs();
    S.busy = true;
    S.lastErr = '';
    paint();

    marketCandidates(f)
      .then(function (res) {
        S.totalCand = res.total;
        S.askedCand = res.list.length;
        S.info = {};
        res.list.forEach(function (c) { S.info[c.symbol] = { chg: c.chg, vol: c.vol }; });
        if (!res.list.length) {
          S.rows = {}; S.pending = 0; S.noData = 0; S.computedCount = 0;
          S.lastOk = Date.now();
          return null;
        }
        return scalpScan(res.list.map(function (c) { return c.symbol; })).then(function (out) {
          S.rows = out.rows;
          S.computedCount = Object.keys(out.rows).length;
          S.pending = out.pending.length;
          S.noData = out.noData.length;
          if (out.errs && out.errs.length && !S.computedCount) throw new Error(out.errs[0]);
          S.lastOk = Date.now();
        });
      })
      .catch(function (e) {
        // الفشل مابيمسحش نتيجة قديمة ناجحة — بس بيتعلّم إنها قديمة
        S.lastErr = (e && e.message) ? e.message : String(e);
      })
      .then(function () {
        S.busy = false;
        detectNewSignals();
        if (!S.lastErr && S.computedCount > 0) saveLast();
        render();
        schedule(POLL_MS);
        if (S.again) { S.again = false; scan(true); }
      });
  }

  function schedule(ms) {
    if (S.timer) clearTimeout(S.timer);
    S.timer = setTimeout(function () {
      S.timer = null;
      scan(false);   // بيسكان حتى لو التاب في الخلفية — عشان التنبيه يوصل
    }, Math.max(15000, ms || POLL_MS));
  }

  // --------------------------- التنبيه ---------------------------
  var audioCtx = null;
  var titleTimer = null;
  var titleBase = '';

  function loadAlert() {
    try {
      var v = localStorage.getItem(K_ALERT);
      if (v === '0') S.alertOn = false;
      else if (v === '1') S.alertOn = true;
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

  function beep() {
    var ctx = audio();
    if (!ctx) return;
    [0, 0.22, 0.44].forEach(function (t, i) {
      try {
        var o = ctx.createOscillator();
        var g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = i === 2 ? 1180 : 880;
        g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
        g.gain.exponentialRampToValueAtTime(0.35, ctx.currentTime + t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.16);
        o.connect(g);
        g.connect(ctx.destination);
        o.start(ctx.currentTime + t);
        o.stop(ctx.currentTime + t + 0.18);
      } catch (e) {}
    });
  }

  function flashTitle(fresh) {
    if (titleTimer || typeof document === 'undefined') return;
    titleBase = document.title;
    var on = false;
    titleTimer = setInterval(function () {
      on = !on;
      document.title = on ? '🔔 ' + fresh.join(' ') + ' — إشارة دخول' : titleBase;
    }, 1200);
    setTimeout(function () {
      if (titleTimer) {
        clearInterval(titleTimer);
        titleTimer = null;
        document.title = titleBase;
      }
    }, 60000);
  }

  function notify(fresh) {
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      var n = new Notification('إشارة دخول: ' + fresh.join(' · '), {
        body: 'Scalp Pro · ' + new Date().toLocaleTimeString('en-GB', { hour12: false }),
        tag: 'gs-signal'
      });
      setTimeout(function () { try { n.close(); } catch (e) {} }, 20000);
    } catch (e) {}
  }

  function alertNew(fresh) {
    if (!S.alertOn || !fresh || !fresh.length) return;
    beep();
    flashTitle(fresh);
    notify(fresh);
  }

  function paintAlertBtn() {
    var b = $('gsAlertBtn');
    if (!b) return;
    b.textContent = S.alertOn ? '🔔 تنبيه شغال' : '🔕 تنبيه مقفول';
    b.className = 'btn btn-sm fw-semibold ' + (S.alertOn ? 'btn-outline-warning' : 'btn-outline-secondary');
  }

  // --------------------------- إشارات جديدة ---------------------------
  function detectNewSignals() {
    var fresh = [];
    Object.keys(S.rows).forEach(function (sym) {
      var r = S.rows[sym];
      if (r && r.signalNow) {
        if (S.seen[sym] !== r.t) {
          S.seen[sym] = r.t;
          if (!S.firstSnap) fresh.push(sym);
        }
      } else if (S.seen[sym] !== undefined) {
        delete S.seen[sym];
      }
    });
    if (S.firstSnap) S.firstSnap = false;
    if (fresh.length) {
      var until = Date.now() + 90000;
      fresh.forEach(function (s) { S.flash[s] = until; });
      alertNew(fresh);
    }
  }

  // ------------------------------ الاختيار ------------------------------
  function rank(r, f) {
    if (!r) return 9;
    if (r.signalNow) return 0;
    if (num(r.dir) > 0) return 1;
    var sc = num(r.score);
    if (sc !== null && sc >= f.scoreMin) return 2;
    return 9;
  }

  function passes(r, f) {
    if (!r || !r.sym) return false;
    var p = num(r.price);
    if (p !== null) {
      if (f.priceMin !== null && p < f.priceMin) return false;
      if (f.priceMax !== null && p > f.priceMax) return false;
    }
    if (r.signalNow) return true;
    if (num(r.dir) > 0) return true;
    var sc = num(r.score);
    return sc !== null && sc >= f.scoreMin;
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
      return (num(ib.chg) || 0) - (num(ia.chg) || 0);
    });
    return out.slice(0, max || MAX_ROWS);
  }

  // ------------------------------ الحالة ------------------------------
  // الفرق بين "مسح ناجح ومفيش حاجة" و"مش قادر أسكان" و"بيانات قديمة"
  function computeState(shown) {
    var haveRows = Object.keys(S.rows).length > 0;
    if (S.lastErr) return 'error';
    if (!S.lastOk) return 'never';
    if (Date.now() - S.lastOk > STALE_MS) return 'stale';
    if (!S.askedCand) return 'no-candidates';
    if (!S.computedCount) return S.pending ? 'partial' : 'nodata';
    if (S.mode !== 'all' && !shown.length && S.passingCount > 0) return 'empty-signals';
    if (!shown.length) return 'empty-ok';
    if (S.pending) return 'partial';
    return 'ok';
  }

  var STATE_UI = {
    'ok': { badge: 'محدّث', cls: 'bg-success', tone: 'success' },
    'empty-ok': { badge: 'مسح ناجح · مفيش عدّى', cls: 'bg-success-subtle text-success border border-success-subtle', tone: 'success' },
    'empty-signals': { badge: 'مفيش إشارة دلوقتي', cls: 'bg-info-subtle text-info border border-info-subtle', tone: 'info' },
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
    if (state === 'empty-ok') {
      return 'مسح ناجح الساعة ' + okAt + ' · اتحسب ' + counts
        + (S.noData ? ' (' + S.noData + ' رجعوا بدون بيانات كفاية)' : '')
        + ' — مفيش ولا واحد عدّى شروط العرض (إشارة، أو صفقة مفتوحة، أو سكور ' + f.scoreMin + '+).';
    }
    if (state === 'empty-signals') {
      return 'مسح ناجح الساعة ' + okAt + ' · اتحسب ' + counts
        + (S.noData ? ' (' + S.noData + ' رجعوا بدون بيانات كفاية)' : '')
        + ' — مفيش إشارة دخول لحد دلوقتي. فيه ' + S.passingCount + ' مرشح عدّى السكور ومستني (دوس "عرض المرشحين").';
    }
    if (state === 'error') {
      var old = Object.keys(S.rows).length
        ? ' الجدول اللي تحت من آخر مسح ناجح (' + okAt + ')، مش من دلوقتي.'
        : '';
      return 'مش قادر أسكان دلوقتي: ' + S.lastErr + ' · آخر مسح ناجح: ' + okAt + '.' + old;
    }
    if (state === 'stale') {
      var mins = Math.max(1, Math.round((Date.now() - S.lastOk) / 60000));
      return 'بيانات قديمة: آخر مسح ناجح ' + okAt + ' (من ' + mins + ' دقايق). الجدول مش محدّث.';
    }
    if (state === 'nodata') {
      return 'المصدر رجّع "مفيش بيانات كفاية" لكل ' + S.askedCand
        + ' مرشح — ده نقص شموع من المصدر، مش معناها إن مفيش إشارات. جرّب "سكان الآن" تاني.';
    }
    if (state === 'partial') {
      return 'المسح لسه ناقص: ' + S.pending + ' مرشح ما اتحسبوش لسه على الـ worker — الجدول ممكن ينقصه أسهم، وهيتكمّل في الدورة الجاية.';
    }
    if (state === 'no-candidates') {
      return 'سكانر السوق رجّع صفر مرشحين بالفلاتر دي — وسّع السعر أو قلّل الفوليوم/التغير.';
    }
    if (state === 'never') {
      return 'لسه مفيش مسح ناجح — بيتمسح السوق دلوقتي…';
    }
    return '';
  }

  // ------------------------------ العرض ------------------------------
  function isSignal(r) {
    return !!(r && r.sym && (r.signalNow || num(r.dir) > 0));
  }

  function paintModeBtn() {
    var btn = $('gsModeBtn');
    if (btn) {
      if (S.mode === 'all') {
        btn.textContent = '⚡ الإشارات بس';
        btn.className = 'btn btn-sm btn-outline-success fw-semibold';
      } else {
        btn.textContent = '👀 عرض المرشحين (' + S.passingCount + ')';
        btn.className = 'btn btn-sm btn-outline-secondary fw-semibold';
      }
    }
    var hint = $('gsTableHint');
    if (hint) {
      hint.textContent = S.mode === 'all'
        ? 'الجدول: كل اللي عدّى شروط Scalp Pro (حد أقصى 10 صفوف)'
        : 'الجدول: الإشارات بس (حد أقصى 10 صفوف)';
    }
  }

  function sigCell(r) {
    if (!r) return '<span class="text-body-secondary">…</span>';
    if (r.signalNow) return '<span class="badge bg-warning text-dark fw-bold">شراء الآن</span>';
    if (num(r.dir) > 0) return '<span class="badge bg-success-subtle text-success border border-success-subtle">LONG' + (r.tp1Hit ? ' · TP1' : '') + '</span>';
    if (r.spike) return '<span class="badge bg-warning-subtle text-warning border border-warning-subtle">SPIKE</span>';
    return '<span class="text-body-secondary">—</span>';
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
    if (wrap) {
      if (showTable) wrap.classList.remove('d-none');
      else wrap.classList.add('d-none');
    }
    var hint = $('gsTableHint');
    if (hint) {
      if (showTable) hint.classList.remove('d-none');
      else hint.classList.add('d-none');
    }

    if (!list.length) {
      if (state === 'empty-ok') {
        body.innerHTML = '<tr><td colspan="8" class="text-center text-body-secondary py-4">مفيش حاجة عدّت الشروط دلوقتي</td></tr>';
      } else if (state === 'empty-signals') {
        body.innerHTML = '<tr><td colspan="8" class="text-center text-body-secondary py-4">مفيش إشارة دلوقتي — ' + S.passingCount + ' مرشح مستني</td></tr>';
      } else {
        body.innerHTML = '';
      }
    } else {
      body.innerHTML = list.map(function (r) {
        var info = S.info[r.sym] || {};
        var open = !!(r.signalNow || num(r.dir) > 0);
        var cls = [];
        if (r.signalNow) cls.push('gs-sig');
        else if (num(r.dir) > 0) cls.push('gs-pos');
        if (r.signalNow && S.flash[r.sym] && S.flash[r.sym] > Date.now()) cls.push('gs-new');
        if (state === 'error' || state === 'stale') cls.push('gs-old');

        var chg = num(info.chg);
        var chgTxt = chg === null ? '' : (chg > 0 ? '+' : '') + chg.toFixed(1) + '%';
        var sub = [chgTxt, info.vol ? fmtBig(info.vol) : ''].filter(Boolean).join(' · ');

        return '<tr class="' + cls.join(' ') + '" data-gs-sym="' + esc(r.sym) + '">'
          + '<td><span class="fw-bold" dir="ltr">' + esc(r.sym) + '</span>'
          + (sub ? '<div class="gs-sub" dir="ltr">' + esc(sub) + '</div>' : '')
          + '</td>'
          + '<td class="text-end gs-num"><span dir="ltr">' + fmt(r.price) + '</span></td>'
          + '<td class="text-end gs-num ' + (num(r.score) !== null && num(r.score) >= f.scoreMin ? 'fw-bold' : 'text-body-secondary') + '">'
          + (num(r.score) === null ? '—' : r.score) + '</td>'
          + '<td>' + sigCell(r) + '</td>'
          + '<td class="text-end gs-num"><span dir="ltr">' + (open ? fmt(r.entry) : '—') + '</span></td>'
          + '<td class="text-end gs-num text-danger"><span dir="ltr">' + (open ? fmt(r.sl) : '—') + '</span></td>'
          + '<td class="text-end gs-num text-success"><span dir="ltr">' + (open ? fmt(r.tp1) : '—') + '</span></td>'
          + '<td class="text-end gs-num text-success"><span dir="ltr">' + (open ? fmt(r.tp2) : '—') + '</span></td>'
          + '</tr>';
      }).join('');
    }

    var meta = $('gsMeta');
    if (meta) {
      var parts = [];
      if (S.totalCand) parts.push(S.totalCand + ' عدّوا فلتر السوق');
      if (S.askedCand) parts.push('اتحسب ' + S.computedCount + '/' + S.askedCand);
      if (S.pending) parts.push('لسه بيتحسب ' + S.pending);
      if (S.noData) parts.push(S.noData + ' بدون بيانات كفاية');
      if (S.busy) parts.push('بيمسح السوق…');
      meta.textContent = parts.length ? parts.join(' · ') : '—';
    }

    paintModeBtn();
    paintAlertBtn();

    var lastOk = $('gsLastOk');
    if (lastOk) lastOk.textContent = S.lastOk ? stamp(S.lastOk) : '—';

    var scanned = $('gsScanned');
    if (scanned) {
      scanned.textContent = 'أسهم أمريكية (ناسداك/نيويورك/أمكس + OTC) من مصدر TradingView — مش كل بورصات العالم';
    }
  }

  function render() { paint(); }

  // كاش آخر نتيجة ناجحة — بيتحمّل كـ "قديمة" ومابيتكتبش فوقه نتيجة فاشلة
  function saveLast() {
    try {
      var rows = Object.keys(S.rows).map(function (k) { return S.rows[k]; });
      localStorage.setItem(K_LAST, JSON.stringify({
        ts: S.lastOk, info: S.info, rows: rows,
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
      S.totalCand = c.total || 0;
      S.askedCand = c.asked || 0;
      S.noData = c.noData || 0;
      S.computedCount = Object.keys(S.rows).length;
      S.lastOk = Number(c.ts) || 0;
      Object.keys(S.rows).forEach(function (s) { if (S.rows[s].signalNow) S.seen[s] = S.rows[s].t; });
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
    if (typeof window.updateLiveChart === 'function') {
      window.updateLiveChart(sym, true);
      return;
    }
    if (typeof window.renderLiveChart === 'function') {
      window.renderLiveChart(sym, true);
      return;
    }
    var section = document.getElementById('chartSection');
    if (section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ------------------------------ الأحداث ------------------------------
  function init() {
    if (!$('gsSection')) return;

    loadFilters();
    loadMode();
    loadAlert();
    loadLast();

    var debounce = null;
    ['gsPriceMin', 'gsPriceMax', 'gsVolMin', 'gsChgMin', 'gsScoreMin'].forEach(function (id) {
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

    var btn = $('gsScanBtn');
    if (btn) {
      btn.addEventListener('click', function () {
        btn.disabled = true;
        btn.textContent = '⏳ جاري المسح…';
        scan(true);
        setTimeout(function () {
          btn.disabled = false;
          btn.textContent = '🔍 سكان الآن';
        }, 4000);
      });
    }

    var scanBtn = $('gsScanBtn');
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
        saveAlert();
        if (S.alertOn) {
          audio();
          beep();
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
        var tr = e.target.closest('tr[data-gs-sym]');
        if (!tr) return;
        openChart(tr.getAttribute('data-gs-sym'));
      });
    }

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && !S.busy && Date.now() - S.lastOk > POLL_MS) scan(true);
    });

    paint();
    scan(true);
  }

  // للتجربة البرمجية فقط (node) — مش بيتفعّل في الصفحة
  if (typeof window !== 'undefined' && window.__GS_TEST__) {
    window.__GS = {
      buildFilters: buildFilters,
      marketCandidates: marketCandidates,
      scalpScan: scalpScan,
      passes: passes,
      ordered: ordered,
      isSignal: isSignal,
      alertNew: alertNew,
      beep: beep,
      paintModeBtn: paintModeBtn,
      rank: rank,
      mergeFilters: mergeFilters,
      computeState: computeState,
      noticeText: noticeText,
      paint: paint,
      scan: scan,
      saveLast: saveLast,
      loadLast: loadLast,
      state: S,
      DEFAULTS: DEFAULTS
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
