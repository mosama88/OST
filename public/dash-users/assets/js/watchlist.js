/* ============================================================================
   watchlist-pro.js — جدول توصيات Scalp Pro لعدد أسهم مفتوح (بلا حد أقصى)
   ----------------------------------------------------------------------------
   - بيدير قائمة الأسهم في localStorage (إضافة / حذف / ترتيب) بلا حد أقصى.
   - بينادي POST /api/scan في الـ Cloudflare Worker مرة واحدة لكل القائمة كل 30 ثانية.
   - بيرسم جدول: السهم، السعر، الاتجاه، السكور، الإشارة، الدخول، SL، TP1، TP2، W/L، R.
   - مرتب بالإشارة الحالية ثم السكور، وبيعلّم الإشارات الجديدة.
   - الضغط على أي صف بيفتح السهم في شارت chart.js.
   - مفيش أي مفتاح API هنا؛ الحساب كله في الـ Worker.
============================================================================ */
(function () {
  "use strict";

  var LIST_KEY = 'mh_scan_watchlist_v1';
  var ROWS_KEY = 'mh_scan_rows_v1';
  var API_KEY = 'mh_scalp_api';

  var POLL_MS = 30000;
  var RETRY_MS = 15000;
  var CHUNK = 150;
  var PARALLEL = 2;

  var DEFAULT_WORKER = 'https://falling-wildflower-192ebid-ask.osamaanit.workers.dev';

  var S = {
    list: [],
    rows: {},
    pending: 0,
    meta: null,
    sort: 'signal',
    busy: false,
    timer: null,
    lastErr: '',
    firstSnap: true,
    seen: {},
    flash: {},
    again: false
  };

  // ------------------------------- أدوات -------------------------------
  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function normSym(v) {
    return String(v == null ? '' : v).trim().toUpperCase().replace(/[^A-Z0-9.\-]/g, '').slice(0, 10);
  }

  function fmt(n, dec) {
    if (n === null || n === undefined || n === '' || !isFinite(Number(n))) return '—';
    var x = Number(n);
    var d = dec != null ? dec : (Math.abs(x) < 1 ? 4 : 2);
    return x.toFixed(d);
  }

  function etTime(t) {
    if (!t) return '';
    try {
      return new Date(t).toLocaleTimeString('en-GB', {
        timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit'
      });
    } catch (e) { return ''; }
  }

  function ageMin(t) {
    if (!t) return null;
    return Math.max(0, Math.round((Date.now() - t) / 60000));
  }

  function nowStr() {
    var d = new Date();
    return d.toTimeString().slice(0, 8);
  }

  // ✅ FIX #3: strip trailing slash من الـ default URL كمان
  function apiBase() {
    var inp = $('scalpApi');
    var raw = (inp && inp.value ? inp.value : '').trim();
    var b = raw ? raw : (localStorage.getItem(API_KEY) || DEFAULT_WORKER);
    b = b.replace(/\/+$/, '');   // ← بيشيل أي trailing slash من أي مصدر
    if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
    return b;
  }

  // --------------------------- القائمة المحفوظة ---------------------------
  function loadList() {
    var arr = null;
    try { arr = JSON.parse(localStorage.getItem(LIST_KEY) || 'null'); } catch (e) { arr = null; }
    if (!Array.isArray(arr)) {
      arr = ['AAPL', 'NVDA', 'TSLA', 'AMD', 'PLTR'].map(function (s, i) {
        return { sym: s, note: '', addedAt: Date.now() - (50 - i) * 1000 };
      });
    }
    S.list = arr
      .filter(function (x) { return x && normSym(x.sym); })
      .map(function (x) {
        return { sym: normSym(x.sym), note: String(x.note || ''), addedAt: Number(x.addedAt) || Date.now() };
      });
    saveList();
  }

  function saveList() {
    try { localStorage.setItem(LIST_KEY, JSON.stringify(S.list)); } catch (e) {}
    var badge = $('wpCountBadge');
    if (badge) badge.textContent = S.list.length + ' سهم';
  }

  function loadRowCache() {
    try {
      var c = JSON.parse(localStorage.getItem(ROWS_KEY) || 'null');
      if (!c || !c.ts || Date.now() - c.ts > 15 * 60000 || !Array.isArray(c.rows)) return;
      c.rows.forEach(function (r) { if (r && r.sym) S.rows[r.sym] = r; });
      S.meta = c.meta || null;
      Object.keys(S.rows).forEach(function (s) {
        var r = S.rows[s];
        if (r && r.signalNow) S.seen[s] = r.t;
      });
    } catch (e) {}
  }

  function saveRowCache() {
    try {
      var rows = Object.keys(S.rows).map(function (k) { return S.rows[k]; });
      localStorage.setItem(ROWS_KEY, JSON.stringify({ ts: Date.now(), meta: S.meta, rows: rows.slice(0, 400) }));
    } catch (e) {}
  }

  function symbols() {
    return S.list.map(function (x) { return x.sym; });
  }

  function has(sym) {
    return S.list.some(function (x) { return x.sym === sym; });
  }

  function addSym(sym, note) {
    var s = normSym(sym);
    if (!s) return;
    var found = S.list.filter(function (x) { return x.sym === s; })[0];
    if (found) {
      if (note) found.note = note;
    } else {
      S.list.unshift({ sym: s, note: note || '', addedAt: Date.now() });
    }
    saveList();
    render();
    poll(true);
  }

  function removeSym(sym) {
    S.list = S.list.filter(function (x) { return x.sym !== sym; });
    delete S.rows[sym];
    saveList();
    render();
  }

  function moveSym(sym, dir) {
    var i = S.list.map(function (x) { return x.sym; }).indexOf(sym);
    var j = i + dir;
    if (i < 0 || j < 0 || j >= S.list.length) return;
    var tmp = S.list[i];
    S.list[i] = S.list[j];
    S.list[j] = tmp;
    saveList();
    // ✅ FIX #9: لو الترتيب مش 'added'، حوّله عشان المستخدم يشوف التغيير
    if (S.sort !== 'added') {
      S.sort = 'added';
      var sortSel = $('wpSortSelect');
      if (sortSel) sortSel.value = 'added';
    }
    render();
  }

  // ------------------------------ النداء ------------------------------
  function postChunk(syms) {
    var url = apiBase() + '/api/scan?symbols=' + encodeURIComponent(syms.join(','));
    return fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    }).then(function (res) {
      return res.text().then(function (txt) {
        var j = null;
        try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = null; }
        if (!res.ok) {
          throw new Error((j && (j.error || j.message)) ? (j.error || j.message) : ('HTTP ' + res.status));
        }
        if (!j) throw new Error('رد الـ worker مش JSON — اتأكد إن /api/scan متضاف ومتعمل له deploy');
        if (j.error) throw new Error(j.error);
        return j;
      });
    });
  }

  function poll(force) {
    if (S.busy) { S.again = true; return; }
    if (document.hidden && !force) return;
    var syms = symbols();
    if (!syms.length) {
      S.rows = {};
      S.pending = 0;
      render();
      return;
    }

    S.busy = true;
    var chunks = [];
    for (var i = 0; i < syms.length; i += CHUNK) chunks.push(syms.slice(i, i + CHUNK));

    // ✅ FIX #2: كل chunk مستقل — لو واحد فشل مش بيضيع بيانات التاني
    var got = [], pending = 0, meta = null, chunkErrors = [];

    var tasks = chunks.map(function (chunk) {
      return postChunk(chunk)
        .then(function (j) {
          (j.rows || []).forEach(function (r) { got.push(r); });
          pending += (j.pendingCount || 0);
          if (!meta) meta = j;
          return { ok: true };
        })
        .catch(function (e) {
          chunkErrors.push((e && e.message) ? e.message : String(e));
          return { ok: false, error: e };
        });
    });

    // نستخدم allSettled عبر Promise.all على tasks اللي already-handled (بتـ resolve على الفشل)
    Promise.all(tasks).then(function () {
      if (got.length) {
        S.lastErr = '';
        got.forEach(function (r) { if (r && r.sym) S.rows[r.sym] = r; });
        S.meta = meta || S.meta;
        S.pending = pending;
        detectNewSignals(got);
        saveRowCache();
        render();
        var wait = pending ? RETRY_MS : POLL_MS;
        schedule(wait);
      } else {
        // كل الـ chunks فشلت
        S.lastErr = chunkErrors.join(' | ') || 'فشل كل الطلبات';
        setStatus('err', 'مش قادر أوصل للـ worker: ' + S.lastErr);
        render();
        schedule(POLL_MS);
      }
    }).then(function () {
      S.busy = false;
      if (S.again) { S.again = false; poll(true); }
    });
  }

  // ✅ FIX #1: شيك على wlAutoRefresh قبل جدولة الدورة الجديدة
  function schedule(ms) {
    if (S.timer) { clearTimeout(S.timer); S.timer = null; }
    var sw = $('wlAutoRefresh');
    if (sw && !sw.checked) return;   // ← auto-refresh مقفول → ما بجدولش
    S.timer = setTimeout(function () { poll(false); }, Math.max(5000, ms || POLL_MS));
  }

  // --------------------------- إشارات جديدة ---------------------------
  // ✅ FIX #7: AudioContext مشترك (مش بيستهلك instances)
  var sharedAudioCtx = null;
  function beep() {
    var sw = $('wlAlertSound');
    if (sw && !sw.checked) return;
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!sharedAudioCtx) sharedAudioCtx = new Ctx();
      if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(function () {});
      var ctx = sharedAudioCtx;
      [660, 880].forEach(function (f, i) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = f;
        o.connect(g); g.connect(ctx.destination);
        var at = ctx.currentTime + i * 0.16;
        g.gain.setValueAtTime(0.14, at);
        g.gain.exponentialRampToValueAtTime(0.001, at + 0.15);
        o.start(at); o.stop(at + 0.16);
      });
    } catch (e) {}
  }

  function detectNewSignals(rows) {
    var fresh = [];
    rows.forEach(function (r) {
      if (!r || !r.sym) return;
      if (r.signalNow) {
        if (S.seen[r.sym] !== r.t) {
          S.seen[r.sym] = r.t;
          if (!S.firstSnap) fresh.push(r);
        }
      } else if (S.seen[r.sym] !== undefined) {
        delete S.seen[r.sym];
      }
    });
    if (S.firstSnap) S.firstSnap = false;
    if (fresh.length) {
      beep();
      var until = Date.now() + 90000;
      fresh.forEach(function (r) { S.flash[r.sym] = until; });
    }
  }

  // ------------------------------ العرض ------------------------------
  function rank(r) {
    if (!r) return 4;
    if (r.signalNow) return 0;
    if (r.dir) return 1;
    if (r.trend === 'BULL') return 2;
    if (r.trend === 'BEAR') return 3;
    return 4;
  }

  function ordered() {
    var items = S.list.slice();
    if (S.sort === 'added') return items;
    if (S.sort === 'sym') {
      return items.sort(function (a, b) { return a.sym.localeCompare(b.sym); });
    }
    if (S.sort === 'score') {
      return items.sort(function (a, b) {
        var ra = S.rows[a.sym], rb = S.rows[b.sym];
        return ((rb && rb.score) || -1) - ((ra && ra.score) || -1);
      });
    }
    return items.sort(function (a, b) {
      var ra = S.rows[a.sym], rb = S.rows[b.sym];
      var d = rank(ra) - rank(rb);
      if (d) return d;
      return ((rb && rb.score) || -1) - ((ra && ra.score) || -1);
    });
  }

  function sigCell(r) {
    if (!r) return '<span class="text-body-secondary">…</span>';
    if (r.signalNow) return '<span class="badge bg-warning text-dark fw-bold">شراء الآن</span>';
    if (r.dir) return '<span class="badge bg-success-subtle text-success border border-success-subtle">LONG' + (r.tp1Hit ? ' · TP1 تم' : '') + '</span>';
    if (r.spike) return '<span class="badge bg-warning-subtle text-warning border border-warning-subtle">SPIKE</span>';
    return '<span class="text-body-secondary">—</span>';
  }

  function trendCell(r) {
    if (!r) return '<span class="text-body-secondary">…</span>';
    if (r.trend === 'BULL') return '<span class="text-success fw-semibold">BULL</span>';
    if (r.trend === 'BEAR') return '<span class="text-danger fw-semibold">BEAR</span>';
    return '<span class="text-body-secondary">—</span>';
  }

  // ✅ FIX #4: stats آمنة (isFinite check)
  function statsCells(r) {
    var st = r && r.stats;
    var hasW = st && isFinite(st.wins) && isFinite(st.losses);
    var hasR = st && isFinite(st.totalR);
    var wl = hasW ? (Number(st.wins) + '/' + Number(st.losses)) : '—';
    var rr = hasR ? ((Number(st.totalR) >= 0 ? '+' : '') + Number(st.totalR).toFixed(2) + 'R') : '—';
    var rrCls = hasR && st.totalR > 0 ? 'text-success' : (hasR && st.totalR < 0 ? 'text-danger' : '');
    return { wl: wl, rr: rr, rrCls: rrCls };
  }

  function render() {
    var body = $('wpScanBody');
    if (!body) return;

    var items = ordered();
    if (!items.length) {
      body.innerHTML = '<tr><td colspan="12" class="text-center text-body-secondary py-4">'
        + 'القائمة فاضية. ضيف رمز سهم من فوق أو اختار قائمة جاهزة.</td></tr>';
      setStatus('idle', '');
      updateMeta();
      return;
    }

    body.innerHTML = items.map(function (item) {
      var r = S.rows[item.sym];
      var open = !!(r && (r.dir || r.signalNow));
      var cls = [];
      if (r && r.signalNow) cls.push('wp-sig');
      else if (r && r.dir) cls.push('wp-pos');
      if (r && r.signalNow && S.flash[item.sym] && S.flash[item.sym] > Date.now()) cls.push('wp-new');

      var ageM = r && r.t ? ageMin(r.t) : null;
      var sub = r && r.t
        ? etTime(r.t) + ' ET' + (ageM > 0 ? ' · ' + ageM + 'm' : '')
        : (r ? '—' : 'لسه بيتحسب');

      var sc = statsCells(r);

      return '<tr class="' + cls.join(' ') + '" data-scan-sym="' + esc(item.sym) + '">'
        + '<td class="wp-sym"><span class="fw-bold" dir="ltr">' + esc(item.sym) + '</span>'
        + (item.note ? '<i class="wp-note" title="' + esc(item.note) + '">📝</i>' : '')
        + '<div class="wp-sub" dir="ltr">' + esc(sub) + '</div></td>'
        + '<td class="text-end wp-num"><span dir="ltr">' + (r ? fmt(r.price) : '—') + '</span></td>'
        + '<td>' + trendCell(r) + '</td>'
        + '<td class="text-end wp-num ' + (r && r.score >= 35 ? 'fw-bold' : 'text-body-secondary') + '">'
        + (r && r.score != null ? r.score : '—') + '</td>'
        + '<td>' + sigCell(r) + '</td>'
        + '<td class="text-end wp-num"><span dir="ltr">' + (open ? fmt(r.entry) : '—') + '</span></td>'
        + '<td class="text-end wp-num text-danger"><span dir="ltr">' + (open ? fmt(r.sl) : '—') + '</span></td>'
        + '<td class="text-end wp-num text-success"><span dir="ltr">' + (open ? fmt(r.tp1) : '—') + '</span></td>'
        + '<td class="text-end wp-num text-success"><span dir="ltr">' + (open ? fmt(r.tp2) : '—') + '</span></td>'
        + '<td class="text-end wp-num" title="ربح / خسارة من اختبار الاستراتيجية على الشموع"><span dir="ltr">' + sc.wl + '</span></td>'
        + '<td class="text-end wp-num ' + sc.rrCls + '"><span dir="ltr">' + sc.rr + '</span></td>'
        + '<td class="wp-actions text-nowrap">'
        + '<button type="button" class="btn btn-sm btn-link p-0 px-1 text-body-secondary" data-wp-act="up" title="لأعلى">↑</button>'
        + '<button type="button" class="btn btn-sm btn-link p-0 px-1 text-body-secondary" data-wp-act="down" title="لأسفل">↓</button>'
        + '<button type="button" class="btn btn-sm btn-link p-0 px-1 text-danger" data-wp-act="del" title="حذف من القائمة">✕</button>'
        + '</td>'
        + '</tr>';
    }).join('');

    updateMeta();
    setStatus(S.lastErr ? 'err' : 'ok', S.lastErr ? ('مش قادر أوصل للـ worker: ' + S.lastErr) : '');
  }

  // ✅ FIX #5: استخدم S.pending (مجموع دقيق) بدل m.pendingCount (أول chunk بس)
  function updateMeta() {
    var m = S.meta;
    var el = $('wpMeta');
    if (el) {
      if (!m) {
        el.textContent = S.list.length + ' سهم في القائمة';
      } else {
        var parts = [S.list.length + ' سهم', 'فيد ' + String(m.feed || 'iex').toUpperCase()];
        if (S.pending) parts.push('لسه بيتحسب ' + S.pending);
        if (m.failed && m.failed.length) parts.push('فشل ' + m.failed.length);
        if (m.ttl) parts.push('كاش ' + m.ttl + 'ث');
        el.textContent = parts.join(' · ');
      }
    }
    var upd = $('wpLastUpdate');
    if (upd) upd.textContent = m ? nowStr() : '--:--:--';
    var badge = $('wpCountBadge');
    if (badge) badge.textContent = S.list.length + ' سهم';
  }

  function setStatus(kind, text) {
    var el = $('wpStatus');
    if (!el) return;
    if (!text) {
      el.className = 'small text-body-secondary';
      el.textContent = S.pending ? ('جاري حساب ' + S.pending + ' سهم…') : 'متصل';
      return;
    }
    el.className = 'small ' + (kind === 'err' ? 'text-danger' : 'text-body-secondary');
    el.textContent = text;
  }

  // ------------------------------ الأحداث ------------------------------
  function init() {
    loadList();
    loadRowCache();

    var sortSel = $('wpSortSelect');
    if (sortSel) {
      S.sort = sortSel.value || 'signal';
      sortSel.addEventListener('change', function () {
        S.sort = sortSel.value;
        render();
      });
    }

    var addBtn = $('wpAddBtn'), symInp = $('wpSymInput'), noteInp = $('wpNoteInput');
    if (addBtn && symInp) {
      addBtn.addEventListener('click', function () {
        var s = normSym(symInp.value);
        if (!s) { symInp.focus(); return; }
        addSym(s, (noteInp && noteInp.value.trim()) || '');
        symInp.value = '';
        if (noteInp) noteInp.value = '';
      });
      symInp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); addBtn.click(); }
      });
    }

    var addCur = $('wpAddCurrentBtn');
    if (addCur) {
      addCur.addEventListener('click', function () {
        var cur = $('sym');
        var s = normSym(cur && cur.value);
        if (!s) { alert('اكتب رمز السهم في الحاسبة الأول أو اختار سهم من الجدول.'); return; }
        addSym(s, '');
      });
    }

    var refBtn = $('wpRefreshBtn');
    if (refBtn) {
      refBtn.addEventListener('click', function () {
        refBtn.disabled = true;
        refBtn.textContent = '⏳ جاري التحديث…';
        poll(true);
        setTimeout(function () {
          refBtn.disabled = false;
          refBtn.textContent = '🔄 تحديث الآن';
        }, 1500);
      });
    }

    var clearBtn = $('wpClearAllBtn');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        if (!S.list.length) return;
        if (!confirm('تمسح كل أسهم القائمة؟')) return;
        S.list = [];
        S.rows = {};
        S.seen = {};
        saveList();
        saveRowCache();
        render();
      });
    }

    document.querySelectorAll('.wp-preset').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tickers = String(btn.getAttribute('data-tickers') || '')
          .split(',').map(normSym).filter(Boolean);
        tickers.reverse().forEach(function (t) {
          if (!has(t)) S.list.unshift({ sym: t, note: '', addedAt: Date.now() });
        });
        saveList();
        render();
        poll(true);
      });
    });

    var body = $('wpScanBody');
    if (body) {
      body.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-wp-act]');
        var tr = e.target.closest('tr[data-scan-sym]');
        if (!tr) return;
        var sym = tr.getAttribute('data-scan-sym');
        if (btn) {
          e.stopPropagation();
          var act = btn.getAttribute('data-wp-act');
          if (act === 'del') removeSym(sym);
          else if (act === 'up') moveSym(sym, -1);
          else if (act === 'down') moveSym(sym, 1);
          return;
        }
        openChart(sym);
      });
    }

    var autoSw = $('wlAutoRefresh');
    if (autoSw) {
      autoSw.addEventListener('change', function () {
        if (autoSw.checked) {
          poll(true);
          // poll() نفسها هتجدول بعد ما تخلص
        } else if (S.timer) {
          clearTimeout(S.timer);
          S.timer = null;
        }
      });
    }

    render();
    poll(true);

    // ✅ FIX #8: ما نعملش poll مزدوج لو في timer موجود
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      if (!autoSw || !autoSw.checked) return;
      if (S.busy) return;
      if (S.timer) { clearTimeout(S.timer); S.timer = null; }
      poll(true);
    });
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

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
