/* ============================================================================
   SCALP PRO v9.4 — محرك الحساب في المتصفح (نسخة JS من السكريبت Pine)
   الملف النهائي: public/assets/js/scalp-pro-engine.js

   - بياخد شموع دقيقة حقيقية من Alpaca (عن طريق /bars في الـ worker) ويحسب:
     EMA9 / EMA21 / EMA200 / VWAP / ATR / RSI / MACD(مكوّناته) / RVOL / ADX-DMI
     + اختراق أعلى 40 شمعة + SPIKE + كل شروط الدخول الأربعة + السكور + الستوب
     والأهداف، بنفس أرقام Scalp Pro v9.4 (شراء بس).
   - مفيش أي مفتاح API هنا. المتصفح بيكلم الـ worker بس، والمفاتيح في env الـ worker.
   - الاستخدام:
       const r = await window.ScalpPro.computeLive('AAPL', baseUrl);
       // r.ok === true  => r.entryPrice / r.sl / r.tp1 / r.tp2 / r.score ...
============================================================================ */
(function (root) {
  'use strict';

  var VERSION = '1.0.0';

  // ---------------------------------------------------------------------------
  // إعدادات الاستراتيجية: نفس افتراضيات السكريبت (Aggressive + scoreOffset -10)
  // أي واحدة تتغير من هنا، أو تمرّرها كـ cfg في computeFromBars(sym, bars, cfg)
  // ---------------------------------------------------------------------------
  var DEFAULTS = {
    // الحساسية
    sens: 'Aggressive',        // Aggressive | Balanced | Strict
    scoreOffset: -10,          // -10 مع Aggressive = حد السكور 25
    longOnly: true,            // شراء بس (زي longOnly في Pine)
    cooldownBars: 0,

    // المتوسطات والاتجاه
    emaFastLen: 9, emaSlowLen: 21, emaTrendLen: 200,
    useEma200Filter: false, useHtfFilter: false, useVwapFilter: true, useSlope: false,
    minSpreadAtr: 0.02,
    htfMinutes: 5,             // الفريم الأعلى المستخدم في السكور

    // فلاتر الدخول
    useRvolFilter: false, rvolMin: 1.0,
    roomAtr: 0.30, breakLen: 5, useBreakout: true, useCross: true,
    extMult: 2.5,

    // المخاطرة والأهداف
    atrLen: 14, swingLen: 4, slBuf: 0.12, minRiskAtr: 0.40, maxRiskAtr: 2.00,
    tp1R: 1.0, tp2R: 1.8, tp3R: 3.0, tp1Pct: 50, moveToBE: true, maxHold: 20,

    // الاسبريد
    spreadPx: 0.05, minRiskSpr: 4.0,

    // Spike و Spike Retest
    useSpike: true, spikeRvol: 3.0,
    useSpikeRetest: false, spikeMode: 'Either', spikeBars: 3,
    spikePct: 3.0, spikeAtrMult: 2.5, retestMaxBars: 20, spikeShortToo: false,

    // الجلسة (مقفولة افتراضياً زي السكريبت)
    useSession: false, sessionStart: '09:30', sessionEnd: '16:00',
    sessionTz: 'America/New_York',

    // تفاصيل تقنية
    mintick: 0.0001,
    minBars: 60,               // أقل عدد شموع نقبل نحسب عليها
    barsLimit: 1000,           // عدد الشموع اللي بنطلبها من الـ worker
    feed: 'iex',               // iex مجاني | sip مدفوع
    cacheMs: 12000             // أقل فاصل بين طلبين لنفس السهم
  };

  // ---------------------------------------------------------------------------
  // أدوات عامة
  // ---------------------------------------------------------------------------
  var NY_DAY = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  var NY_HM = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false
  });

  function dayKey(ms) { try { return NY_DAY.format(new Date(ms)); } catch (e) { return ''; } }
  function hmKey(ms) { try { return NY_HM.format(new Date(ms)); } catch (e) { return ''; } }
  function isNum(x) { return x !== null && x !== undefined && x !== '' && Number.isFinite(Number(x)); }
  function nz(x, d) { return Number.isFinite(x) ? x : d; }
  function num(x) {
    if (x === null || x === undefined || x === '') return NaN;
    var v = Number(x);
    return Number.isFinite(v) ? v : NaN;
  }
  function round(x, d) { if (!Number.isFinite(x)) return null; var p = Math.pow(10, d); return Math.round(x * p) / p; }

  // ---------------------------------------------------------------------------
  // المؤشرات: نفس صياغة Pine (EMA/RMA بتبدأ بـ SMA زي ta.ema و ta.rma)
  // ---------------------------------------------------------------------------
  function ma(a, len, k) {
    var n = a.length, out = new Array(n), s = 0;
    for (var z = 0; z < n; z++) out[z] = NaN;
    while (s < n && !Number.isFinite(a[s])) s++;
    var sum = 0, prev = NaN;
    for (var i = s; i < n; i++) {
      var j = i - s;
      if (j < len - 1) sum += a[i];
      else if (j === len - 1) { sum += a[i]; prev = sum / len; out[i] = prev; }
      else { prev = k * a[i] + (1 - k) * prev; out[i] = prev; }
    }
    return out;
  }
  function ema(a, len) { return ma(a, len, 2 / (len + 1)); }
  function rma(a, len) { return ma(a, len, 1 / len); }

  function sma(a, len) {
    var n = a.length, out = new Array(n), sum = 0;
    for (var i = 0; i < n; i++) {
      out[i] = NaN;
      sum += a[i];
      if (i >= len) sum -= a[i - len];
      if (i >= len - 1) out[i] = sum / len;
    }
    return out;
  }

  function winMax(a, end, len) {
    if (end - len + 1 < 0) return NaN;
    var m = -Infinity;
    for (var j = end - len + 1; j <= end; j++) if (a[j] > m) m = a[j];
    return m;
  }
  function winMin(a, end, len) {
    if (end - len + 1 < 0) return NaN;
    var m = Infinity;
    for (var j = end - len + 1; j <= end; j++) if (a[j] < m) m = a[j];
    return m;
  }

  // RSI بنفس ta.rsi (RMA)
  function rsiCalc(c, len) {
    var n = c.length, up = new Array(n), dn = new Array(n);
    for (var i = 0; i < n; i++) { up[i] = NaN; dn[i] = NaN; }
    for (var j = 1; j < n; j++) { var d = c[j] - c[j - 1]; up[j] = Math.max(d, 0); dn[j] = Math.max(-d, 0); }
    var a = rma(up, len), b = rma(dn, len), out = new Array(n);
    for (var k = 0; k < n; k++) {
      if (!Number.isFinite(a[k]) || !Number.isFinite(b[k])) { out[k] = NaN; continue; }
      out[k] = b[k] === 0 ? 100 : 100 - 100 / (1 + a[k] / b[k]);
    }
    return out;
  }

  // DMI/ADX بنفس ta.dmi(len, len)
  function dmiCalc(h, l, tr, len) {
    var n = h.length, pd = new Array(n), md = new Array(n);
    for (var i = 0; i < n; i++) { pd[i] = 0; md[i] = 0; }
    for (var j = 1; j < n; j++) {
      var up = h[j] - h[j - 1], dn = l[j - 1] - l[j];
      pd[j] = (up > dn && up > 0) ? up : 0;
      md[j] = (dn > up && dn > 0) ? dn : 0;
    }
    var st = rma(tr, len), sp = rma(pd, len), sm = rma(md, len);
    var dip = new Array(n), dim = new Array(n), dx = new Array(n);
    for (var k = 0; k < n; k++) {
      dip[k] = st[k] > 0 ? 100 * sp[k] / st[k] : NaN;
      dim[k] = st[k] > 0 ? 100 * sm[k] / st[k] : NaN;
      var s = dip[k] + dim[k];
      dx[k] = (s === 0 || !Number.isFinite(s)) ? 0 : Math.abs(dip[k] - dim[k]) / s;
    }
    var adx = rma(dx, len), adxOut = new Array(n);
    for (var m = 0; m < n; m++) adxOut[m] = 100 * adx[m];
    return { dip: dip, dim: dim, adx: adxOut };
  }

  // MACD (12/26/9) — للسكور/العرض فقط، مش جزء من شروط الدخول في السكريبت
  function macdCalc(c) {
    var e12 = ema(c, 12), e26 = ema(c, 26), n = c.length, line = new Array(n);
    for (var i = 0; i < n; i++) line[i] = e12[i] - e26[i];
    var sig = ema(line, 9), hist = new Array(n);
    for (var j = 0; j < n; j++) hist[j] = line[j] - sig[j];
    return { line: line, signal: sig, hist: hist };
  }

  // ---------------------------------------------------------------------------
  // تطبيع الشموع: بيقبل {t,o,h,l,c,v} أو صيغة Alpaca الخام {t:"ISO", o,h,l,c,v}
  // ---------------------------------------------------------------------------
  function normalizeBars(raw) {
    if (!raw) return [];
    var list = raw;
    if (!Array.isArray(list) && Array.isArray(list.bars)) list = list.bars;
    if (!Array.isArray(list) && list.bars && typeof list.bars === 'object') {
      // صيغة Alpaca الأصلية: { bars: { AAPL: [...] } }
      var k = Object.keys(list.bars)[0];
      list = k ? list.bars[k] : [];
    }
    if (!Array.isArray(list)) return [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var b = list[i] || {};
      var t = typeof b.t === 'number' ? b.t : Date.parse(b.t);
      var o = num(b.o), h = num(b.h), l = num(b.l), c = num(b.c), v = num(b.v);
      if (!Number.isFinite(t) || !Number.isFinite(c) || c <= 0) continue;
      out.push({ t: t, o: Number.isFinite(o) ? o : c, h: Number.isFinite(h) ? h : c, l: Number.isFinite(l) ? l : c, c: c, v: Number.isFinite(v) && v > 0 ? v : 0 });
    }
    out.sort(function (a, b) { return a.t - b.t; });
    var dedup = [];
    for (var j = 0; j < out.length; j++) {
      if (j > 0 && out[j].t === out[j - 1].t) { dedup[dedup.length - 1] = out[j]; continue; }
      dedup.push(out[j]);
    }
    return dedup;
  }

  // ---------------------------------------------------------------------------
  // الحساب الأساسي: شموع دقيقة => نتيجة كاملة
  // ---------------------------------------------------------------------------
  function computeFromBars(symbol, rawBars, cfg) {
    var P = {};
    for (var kk in DEFAULTS) P[kk] = DEFAULTS[kk];
    if (cfg) for (var kk2 in cfg) if (cfg[kk2] !== undefined) P[kk2] = cfg[kk2];

    var sym = String(symbol || '').trim().toUpperCase();
    var bars = normalizeBars(rawBars);
    var now = Date.now();

    function fail(msg) {
      var e = { ok: false, symbol: sym, error: msg, bars: bars.length, engine: VERSION };
      lastError = e;
      return e;
    }
    if (!bars.length) return fail('مفيش شموع راجعة من Alpaca للسهم ده');
    if (bars.length < P.minBars) return fail('شموع قليلة (' + bars.length + ') — محتاج ' + P.minBars + ' شمعة على الأقل');

    var n = bars.length, o = [], h = [], l = [], c = [], v = [], ts = [];
    for (var i = 0; i < n; i++) { o.push(bars[i].o); h.push(bars[i].h); l.push(bars[i].l); c.push(bars[i].c); v.push(bars[i].v); ts.push(bars[i].t); }

    // عدد الشموع المكتملة (Pine بيشترط barstate.isconfirmed للدخول)
    var closedCount = 0;
    while (closedCount < n && ts[closedCount] + 60000 <= now) closedCount++;
    if (closedCount === 0) closedCount = 1;

    var e9 = ema(c, P.emaFastLen), e21 = ema(c, P.emaSlowLen), e200 = ema(c, P.emaTrendLen);
    var tr = new Array(n);
    for (var i2 = 0; i2 < n; i2++) {
      tr[i2] = i2 === 0 ? (h[0] - l[0]) : Math.max(h[i2] - l[i2], Math.abs(h[i2] - c[i2 - 1]), Math.abs(l[i2] - c[i2 - 1]));
    }
    var atrA = rma(tr, P.atrLen);
    var dm = dmiCalc(h, l, tr, 14);
    var rsiA = rsiCalc(c, 14);
    var vAvg = sma(v, 20);
    var macd = macdCalc(c);

    // VWAP بيرجع من أول كل يوم بتوقيت نيويورك (زي ta.vwap)
    var vw = new Array(n), cumPV = 0, cumV = 0, curD = null;
    for (var i3 = 0; i3 < n; i3++) {
      var d3 = dayKey(ts[i3]);
      if (d3 !== curD) { curD = d3; cumPV = 0; cumV = 0; }
      cumPV += ((h[i3] + l[i3] + c[i3]) / 3) * v[i3];
      cumV += v[i3];
      vw[i3] = cumV > 0 ? cumPV / cumV : NaN;
    }

    // الفريم الأعلى (5 دقايق افتراضياً): تجميع من شموع الدقيقة
    var htfMs = Math.max(1, P.htfMinutes) * 60000;
    var gIdx = new Array(n), gClose = [], lastKey = null;
    for (var i4 = 0; i4 < n; i4++) {
      var key = Math.floor(ts[i4] / htfMs);
      if (key !== lastKey) { gClose.push(c[i4]); lastKey = key; }
      else gClose[gClose.length - 1] = c[i4];
      gIdx[i4] = gClose.length - 1;
    }
    var gEma = ema(gClose, 21);
    function htfBullAt(i) { var g = gIdx[i] - 1; return g >= 0 && gClose[g] > gEma[g]; }
    function htfBearAt(i) { var g = gIdx[i] - 1; return g >= 0 && gClose[g] < gEma[g]; }

    // أعلى/أدنى اليوم السابق (PDH / PDL)
    var dayHi = {}, dayLo = {}, days = [];
    for (var i5 = 0; i5 < n; i5++) {
      var dd = dayKey(ts[i5]);
      if (!(dd in dayHi)) { dayHi[dd] = h[i5]; dayLo[dd] = l[i5]; days.push(dd); }
      else { if (h[i5] > dayHi[dd]) dayHi[dd] = h[i5]; if (l[i5] < dayLo[dd]) dayLo[dd] = l[i5]; }
    }
    var prevOf = {};
    for (var q = 0; q < days.length; q++) prevOf[days[q]] = days[q - 1];

    function inSessionAt(ms) {
      if (!P.useSession) return true;
      var hm = hmKey(ms);
      return hm >= P.sessionStart && hm < P.sessionEnd;
    }

    // حدود السكور حسب الحساسية (نفس Pine)
    var minScore = (P.sens === 'Aggressive' ? 35 : P.sens === 'Balanced' ? 45 : 60) + Number(P.scoreOffset || 0);
    var adxMin = P.sens === 'Aggressive' ? 12 : P.sens === 'Balanced' ? 15 : 20;
    var pctTp1 = Number(P.tp1Pct) / 100;

    // ---- حالة المحاكاة ----
    var dir = 0, entry = NaN, slP = NaN, tp1 = NaN, tp2 = NaN, riskV = NaN, entryBar = -1, tp1Hit = false, riskAtEntry = NaN;
    var wins = 0, losses = 0, bes = 0, totalR = 0, lastSig = -1e9, lastSigBar = null;
    var waitRetestL = false, waitRetestS = false, spikeBarL = null, spikeBarS = null;
    var signals = [], lastClosed = null, openPos = null;

    for (var i = 0; i < n; i++) {
      var atr = atrA[i];
      var confirmed = i < closedCount;

      // 1) إدارة الصفقة المفتوحة (قبل أي دخول جديد، زي ترتيب السكريبت)
      var exitR = NaN, exitReason = '', evTp1 = false;
      if (dir !== 0 && i > entryBar) {
        var slHit = dir === 1 ? l[i] <= slP : h[i] >= slP;
        var tp1Now = dir === 1 ? h[i] >= tp1 : l[i] <= tp1;
        var tp2Now = dir === 1 ? h[i] >= tp2 : l[i] <= tp2;
        if (slHit) {
          var booked = tp1Hit ? pctTp1 * P.tp1R : 0;
          var restW = tp1Hit ? 1 - pctTp1 : 1;
          exitR = booked + restW * (dir * (slP - entry) / riskV);
          exitReason = tp1Hit ? (P.moveToBE ? 'BE' : 'SL بعد TP1') : 'SL';
        } else if (tp2Now) {
          if (!tp1Hit) { evTp1 = true; }
          exitR = pctTp1 * P.tp1R + (1 - pctTp1) * P.tp2R;
          exitReason = 'TP2';
        } else {
          if (tp1Now && !tp1Hit) { tp1Hit = true; evTp1 = true; if (P.moveToBE) slP = entry; }
          if (i - entryBar >= P.maxHold) {
            var booked2 = tp1Hit ? pctTp1 * P.tp1R : 0;
            var restW2 = tp1Hit ? 1 - pctTp1 : 1;
            exitR = booked2 + restW2 * (dir * (c[i] - entry) / riskV);
            exitReason = 'TIME';
          }
        }
      }
      var justClosed = Number.isFinite(exitR);
      if (justClosed) {
        exitR = exitR - P.spreadPx / riskV;   // تكلفة الاسبريد مرة واحدة لكل صفقة
        totalR += exitR;
        if (exitR > 0.0001) wins++; else if (exitR < -0.0001) losses++; else bes++;
        dir = 0; tp1Hit = false;
      }

      if (!(atr > 0) || !Number.isFinite(atr)) continue;

      var rng = Math.max(h[i] - l[i], P.mintick);
      var body = Math.abs(c[i] - o[i]);
      var volAvg = vAvg[i];
      var rvol = volAvg > 0 ? v[i] / volAvg : 1;
      var vwOk = Number.isFinite(vw[i]);
      var vwBull = !P.useVwapFilter || !vwOk || c[i] > vw[i];
      var vwBear = !P.useVwapFilter || !vwOk || c[i] < vw[i];
      var htfBull = htfBullAt(i), htfBear = htfBearAt(i);

      var slopeOkL = !P.useSlope || (i >= 2 && e21[i] > e21[i - 2]);
      var slopeOkS = !P.useSlope || (i >= 2 && e21[i] < e21[i - 2]);
      var ema200OkL = !P.useEma200Filter || (c[i] > e200[i] && e21[i] > e200[i]);
      var ema200OkS = !P.useEma200Filter || (c[i] < e200[i] && e21[i] < e200[i]);
      var htfOkL = !P.useHtfFilter || htfBull;
      var htfOkS = !P.useHtfFilter || htfBear;

      var bullStack = vwBull && e9[i] > e21[i] && c[i] > e21[i] && slopeOkL && ema200OkL && htfOkL;
      var bearStack = vwBear && e9[i] < e21[i] && c[i] < e21[i] && slopeOkS && ema200OkS && htfOkS;
      var spreadOk = Math.abs(e9[i] - e21[i]) >= atr * P.minSpreadAtr;

      // المساحة للمستوى التالي
      var swingHi = winMax(h, i - 1, 40);
      var swingLo = winMin(l, i - 1, 40);
      var pdKey = prevOf[dayKey(ts[i])];
      var pdh = pdKey ? dayHi[pdKey] : NaN;
      var pdl = pdKey ? dayLo[pdKey] : NaN;
      var nextRes = Math.min(swingHi > c[i] ? swingHi : 1e10, pdh > c[i] ? pdh : 1e10);
      var nextSup = Math.max(swingLo < c[i] ? swingLo : -1, pdl < c[i] ? pdl : -1);
      var roomLong = !Number.isFinite(nextRes) || nextRes >= 1e10 || (nextRes - c[i]) >= atr * P.roomAtr;
      var roomShort = !Number.isFinite(nextSup) || nextSup < 0 || (c[i] - nextSup) >= atr * P.roomAtr;

      // السكور من 100
      var volPts = volAvg <= 0 ? 10 : rvol >= 2 ? 20 : rvol >= 1.5 ? 16 : rvol >= 1.2 ? 12 : rvol >= 1 ? 8 : rvol >= 0.8 ? 4 : 0;
      var candleLongOk = (c[i] - l[i]) / rng >= 0.50 && body >= atr * 0.20 && c[i] > o[i];
      var candleShortOk = (h[i] - c[i]) / rng >= 0.50 && body >= atr * 0.20 && c[i] < o[i];
      var e200Rising = i >= 10 && Number.isFinite(e200[i]) && Number.isFinite(e200[i - 10]) && e200[i] > e200[i - 10];
      var e200Falling = i >= 10 && Number.isFinite(e200[i]) && Number.isFinite(e200[i - 10]) && e200[i] < e200[i - 10];
      var adxOkL = Number.isFinite(dm.adx[i]) && dm.adx[i] >= adxMin && dm.dip[i] > dm.dim[i];
      var adxOkS = Number.isFinite(dm.adx[i]) && dm.adx[i] >= adxMin && dm.dim[i] > dm.dip[i];
      var scoreLong = (adxOkL ? 25 : 0) + volPts + (e200Rising ? 10 : 0) + (htfBull ? 10 : 0) + (roomLong ? 15 : 0) + (candleLongOk ? 15 : 0) + (rsiA[i] > 50 && rsiA[i] < 78 ? 5 : 0);
      var scoreShort = (adxOkS ? 25 : 0) + volPts + (e200Falling ? 10 : 0) + (htfBear ? 10 : 0) + (roomShort ? 15 : 0) + (candleShortOk ? 15 : 0) + (rsiA[i] < 50 && rsiA[i] > 22 ? 5 : 0);

      // المخاطرة
      var swingLowN = winMin(l, i, P.swingLen), swingHighN = winMax(h, i, P.swingLen);
      var riskLongRaw = c[i] - (swingLowN - atr * P.slBuf);
      var riskShortRaw = (swingHighN + atr * P.slBuf) - c[i];
      var riskOkL = riskLongRaw > 0 && riskLongRaw <= atr * P.maxRiskAtr && Math.max(riskLongRaw, atr * P.minRiskAtr) >= P.spreadPx * P.minRiskSpr;
      var riskOkS = riskShortRaw > 0 && riskShortRaw <= atr * P.maxRiskAtr && Math.max(riskShortRaw, atr * P.minRiskAtr) >= P.spreadPx * P.minRiskSpr;
      var riskL = Math.max(riskLongRaw, atr * P.minRiskAtr);
      var riskS = Math.max(riskShortRaw, atr * P.minRiskAtr);

      // Spike Retest
      var moveUp = i >= P.spikeBars ? c[i] - c[i - P.spikeBars] : NaN;
      var moveDn = i >= P.spikeBars ? c[i - P.spikeBars] - c[i] : NaN;
      var base = i >= P.spikeBars ? c[i - P.spikeBars] : NaN;
      var spikeUpPct = base > 0 && (moveUp / base * 100) >= P.spikePct;
      var spikeDnPct = base > 0 && (moveDn / base * 100) >= P.spikePct;
      var atrPrev = i >= 1 ? atrA[i - 1] : NaN;
      var spikeUpAtr = Number.isFinite(atrPrev) && moveUp >= atrPrev * P.spikeAtrMult;
      var spikeDnAtr = Number.isFinite(atrPrev) && moveDn >= atrPrev * P.spikeAtrMult;
      var spikeUpNow = P.spikeMode === 'Percent' ? spikeUpPct : P.spikeMode === 'ATR' ? spikeUpAtr : (spikeUpPct || spikeUpAtr);
      var spikeDnNow = P.spikeMode === 'Percent' ? spikeDnPct : P.spikeMode === 'ATR' ? spikeDnAtr : (spikeDnPct || spikeDnAtr);
      var retestL = l[i] <= e9[i] && c[i] > e9[i];
      var retestS = h[i] >= e9[i] && c[i] < e9[i];
      if (P.useSpikeRetest) {
        if (spikeUpNow) { waitRetestL = true; spikeBarL = i; }
        else if (waitRetestL && (retestL || i - spikeBarL > P.retestMaxBars)) waitRetestL = false;
        if (P.spikeShortToo) {
          if (spikeDnNow) { waitRetestS = true; spikeBarS = i; }
          else if (waitRetestS && (retestS || i - spikeBarS > P.retestMaxBars)) waitRetestS = false;
        } else waitRetestS = false;
      } else { waitRetestL = false; waitRetestS = false; }
      var spikeOkL = !waitRetestL, spikeOkS = !waitRetestS;

      // شروط الدخول الأربعة
      var touchedL = l[i] <= e9[i] || (i >= 1 && l[i - 1] <= e9[i - 1]);
      var touchedS = h[i] >= e9[i] || (i >= 1 && h[i - 1] >= e9[i - 1]);
      var holdL = winMin(c, i, 3) >= e21[i] - atr * 0.45;
      var holdS = winMax(c, i, 3) <= e21[i] + atr * 0.45;
      var pullbackL = touchedL && holdL && c[i] > e9[i] && c[i] > o[i];
      var pullbackS = touchedS && holdS && c[i] < e9[i] && c[i] < o[i];

      var reclaimL = vwOk && i >= 1 && c[i] > vw[i] && c[i - 1] <= vw[i - 1] && c[i] > o[i] && c[i] > e9[i] && c[i] > e21[i];
      var reclaimS = vwOk && i >= 1 && c[i] < vw[i] && c[i - 1] >= vw[i - 1] && c[i] < o[i] && c[i] < e9[i] && c[i] < e21[i];

      var recentHi = winMax(h, i - 1, P.breakLen), recentLo = winMin(l, i - 1, P.breakLen);
      var breakL = P.useBreakout && c[i] > recentHi && c[i] > o[i] && body >= atr * 0.30 && (c[i] - l[i]) / rng >= 0.60;
      var breakS = P.useBreakout && c[i] < recentLo && c[i] < o[i] && body >= atr * 0.30 && (h[i] - c[i]) / rng >= 0.60;

      var crossL = P.useCross && i >= 1 && e9[i] > e21[i] && e9[i - 1] <= e21[i - 1] && c[i] > o[i] && c[i] > e21[i];
      var crossS = P.useCross && i >= 1 && e9[i] < e21[i] && e9[i - 1] >= e21[i - 1] && c[i] < o[i] && c[i] < e21[i];

      var notExtendedL = (c[i] - e21[i]) <= atr * P.extMult;
      var notExtendedS = (e21[i] - c[i]) <= atr * P.extMult;

      var triggerL = pullbackL || reclaimL || breakL || crossL;
      var triggerS = pullbackS || reclaimS || breakS || crossS;

      var cooldownOk = lastSigBar === null || (i - lastSigBar >= P.cooldownBars);
      var rvolOk = !P.useRvolFilter || rvol >= P.rvolMin;
      var canTrade = dir === 0 && cooldownOk && inSessionAt(ts[i]) && confirmed && rvolOk && !justClosed;

      var longSig = canTrade && spikeOkL && bullStack && spreadOk && riskOkL && triggerL && notExtendedL && scoreLong >= minScore;
      var shortSig = !P.longOnly && canTrade && spikeOkS && bearStack && spreadOk && riskOkS && triggerS && notExtendedS && scoreShort >= minScore;

      if (longSig) {
        dir = 1; entry = c[i]; riskV = riskL;
        slP = c[i] - riskL; tp1 = c[i] + riskL * P.tp1R; tp2 = c[i] + riskL * P.tp2R;
        tp1Hit = false; entryBar = i; lastSig = i; lastSigBar = i;
        riskAtEntry = riskL;
        signals.push({ t: ts[i], side: 'BUY', entry: entry, sl: slP, tp1: tp1, tp2: tp2, risk: riskL, score: scoreLong, why: pullbackL ? 'Pullback' : breakL ? 'Breakout' : crossL ? 'Cross' : 'VWAP' });
      }
      if (shortSig) {
        dir = -1; entry = c[i]; riskV = riskS;
        slP = c[i] + riskS; tp1 = c[i] - riskS * P.tp1R; tp2 = c[i] - riskS * P.tp2R;
        tp1Hit = false; entryBar = i; lastSig = i; lastSigBar = i;
        riskAtEntry = riskS;
        signals.push({ t: ts[i], side: 'SELL', entry: entry, sl: slP, tp1: tp1, tp2: tp2, risk: riskS, score: scoreShort, why: pullbackS ? 'Pullback' : breakS ? 'Breakout' : crossS ? 'Cross' : 'VWAP' });
      }

      // حالة الصفقة المفتوحة
      openPos = dir !== 0 ? { dir: dir, entry: entry, sl: slP, tp1: tp1, tp2: tp2, risk: riskAtEntry, tp1Hit: tp1Hit, bars: i - entryBar } : null;

      // التقاط حالة آخر شمعة مكتملة (اللي المستخدم بيشوفها)
      if (i === closedCount - 1) {
        var spikeFlag = P.useSpike && Number.isFinite(swingHi) && c[i] > swingHi && rvol >= P.spikeRvol && (c[i] - l[i]) / rng >= 0.60 && c[i] > o[i] && vwBull;
        var status;
        if (longSig) status = 'إشارة شراء الآن';
        else if (dir !== 0) status = 'صفقة مفتوحة';
        else if (!cooldownOk) status = 'انتظار (Cooldown)';
        else if (!inSessionAt(ts[i])) status = 'خارج الجلسة';
        else if (!rvolOk) status = 'الفوليوم ضعيف';
        else if (waitRetestL || waitRetestS) status = 'مستني Retest على EMA 9 بعد سبايك';
        else if (!(bullStack || bearStack)) status = 'مفيش اتجاه واضح';
        else if (!spreadOk) status = 'EMA 9/21 قريبين';
        else if (!triggerL) status = 'مستني نقطة دخول';
        else if (!riskOkL) status = 'الستوب بعيد أو صغير قدام الاسبريد';
        else if (scoreLong < minScore) status = 'السكور قليل';
        else status = 'جاهز';

        lastClosed = {
          i: i, t: ts[i], price: c[i],
          trend: bullStack ? 'BULL' : bearStack ? 'BEAR' : 'NONE',
          score: scoreLong, scoreShort: scoreShort, scoreMin: minScore, adxMin: adxMin,
          signalNow: longSig, signalShort: shortSig, spike: !!spikeFlag, status: status,
          ema9: e9[i], ema21: e21[i], ema200: e200[i], vwap: vw[i], atr: atr,
          rsi: rsiA[i], adx: dm.adx[i], diPlus: dm.dip[i], diMinus: dm.dim[i],
          rvol: rvol, macd: macd.line[i], macdSignal: macd.signal[i], macdHist: macd.hist[i],
          spreadOk: spreadOk, riskOk: riskOkL, trigger: triggerL, notExtended: notExtendedL,
          bullStack: bullStack, bearStack: bearStack, htfBull: htfBull,
          roomLong: roomLong, pdh: Number.isFinite(pdh) ? pdh : null, pdl: Number.isFinite(pdl) ? pdl : null,
          swingHi: Number.isFinite(swingHi) ? swingHi : null,
          why: pullbackL ? 'Pullback' : breakL ? 'Breakout' : crossL ? 'Cross' : reclaimL ? 'VWAP' : null
        };
      }
    }

    if (!lastClosed) return fail('مفيش شمعة مكتملة نحسب عليها');

    var L = lastClosed;
    var dirNow = openPos ? openPos.dir : 0;
    var riskNow = (openPos && openPos.risk > 0) ? openPos.risk : (L.atr * P.minRiskAtr);
    var sign = dirNow === -1 ? -1 : 1;
    var entryPrice = dirNow !== 0 ? openPos.entry : L.price;
    var slNow = dirNow !== 0 ? openPos.sl : (L.price - riskNow);
    var tp1Now2 = dirNow !== 0 ? openPos.tp1 : (L.price + sign * riskNow * P.tp1R);
    var tp2Now2 = dirNow !== 0 ? openPos.tp2 : (L.price + sign * riskNow * P.tp2R);
    var tp3Now = entryPrice + sign * riskNow * P.tp3R;

    var label = L.signalNow ? '🟢 BUY' : L.signalShort ? '🔴 SELL' : L.trend === 'BEAR' ? '🔴 اتجاه هابط' : '⚪ لا إشارة';

    var result = {
      ok: true, engine: VERSION, symbol: sym, dataSource: 'alpaca-' + P.feed,
      bars: n, closedBars: closedCount, lastBarTime: L.t,
      lastBarAgeSec: Math.max(0, Math.round((now - L.t) / 1000)),
      price: L.price, emaFast: L.ema9, emaSlow: L.ema21, ema200: L.ema200, vwap: L.vwap,
      atr: L.atr, rsi: L.rsi, adx: L.adx, diPlus: L.diPlus, diMinus: L.diMinus, rvol: L.rvol,
      macd: L.macd, macdSignal: L.macdSignal, macdHist: L.macdHist,
      trend: L.trend, bullStack: L.bullStack, bearStack: L.bearStack, htfBull: L.htfBull,
      score: L.score, scoreShort: L.scoreShort, scoreMin: L.scoreMin,
      signalNow: L.signalNow, spike: L.spike, status: L.status, why: L.why,
      isLong: L.trend === 'BULL' || L.signalNow, label: label,
      setupName: 'Scalp Pro v9.4 — شموع 1m (EMA9/21/200 + VWAP + ATR + RSI + ADX + RVOL)',
      entryPrice: entryPrice, sl: slNow, tp1: tp1Now2, tp2: tp2Now2, tp3: tp3Now,
      risk: riskNow, dir: dirNow, tp1Hit: openPos ? openPos.tp1Hit : false,
      position: openPos,
      pdh: L.pdh, pdl: L.pdl, swingHi: L.swingHi,
      stats: { wins: wins, losses: losses, bes: bes, totalR: totalR, trades: wins + losses + bes },
      signals: signals.slice(-30),
      checks: {
        spreadOk: L.spreadOk, riskOk: L.riskOk, trigger: L.trigger, notExtended: L.notExtended,
        roomLong: L.roomLong, vwapAbove: Number.isFinite(L.vwap) ? L.price > L.vwap : null
      },
      config: { sens: P.sens, minScore: minScore, adxMin: adxMin, feed: P.feed, tp1R: P.tp1R, tp2R: P.tp2R, spreadPx: P.spreadPx, longOnly: P.longOnly },
      updatedAt: now
    };
    result.decimals = result.price < 1 ? 4 : 2;
    lastError = null;
    return result;
  }

  // ---------------------------------------------------------------------------
  // الشبكة: شموع من الـ worker (المفاتيح هناك في env، مش هنا)
  // ---------------------------------------------------------------------------
  var lastError = null;
  var cache = {};      // sym -> { at, result }
  var inflight = {};   // sym -> Promise

  function baseUrl(base) {
    var b = String(base || '').trim().replace(/\/+$/, '');
    if (!b) return '';
    if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
    return b;
  }

  function barsUrl(base, symbol, cfg) {
    var P = cfg || DEFAULTS;
    var q = 'symbol=' + encodeURIComponent(symbol) + '&feed=' + encodeURIComponent(P.feed) + '&limit=' + encodeURIComponent(P.barsLimit);
    return baseUrl(base) + '/bars?' + q;
  }

  function fetchBars(symbol, base, cfg) {
    var url = barsUrl(base, symbol, cfg);
    if (!url) return Promise.reject(new Error('رابط الـ worker فاضي'));
    return fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' }).then(function (res) {
      return res.text().then(function (txt) {
        var j = null;
        try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = null; }
        if (!res.ok) {
          var msg = (j && (j.error || j.message)) ? (j.error || j.message) : ('HTTP ' + res.status);
          throw new Error(msg);
        }
        if (!j) throw new Error('رد الـ worker مش JSON — اتأكد إن /bars متضاف ومتعمل له deploy');
        if (j.error) throw new Error(j.error);
        return j;
      });
    });
  }

  function computeLive(symbol, base, cfg) {
    var sym = String(symbol || '').trim().toUpperCase();
    var P = cfg || DEFAULTS;
    if (!sym) return Promise.resolve({ ok: false, symbol: '', error: 'مفيش رمز سهم' });

    var c = cache[sym];
    if (c && (Date.now() - c.at) < P.cacheMs) return Promise.resolve(c.result);
    if (inflight[sym]) return inflight[sym];

    inflight[sym] = fetchBars(sym, base, P)
      .then(function (j) {
        var r = computeFromBars(sym, j, P);
        if (r && r.ok) {
          r.feed = (j && j.feed) || P.feed;
          r.barsFrom = (j && j.count) || r.bars;
        }
        cache[sym] = { at: Date.now(), result: r };
        return r;
      })
      .catch(function (err) {
        var e = { ok: false, symbol: sym, error: (err && err.message) ? err.message : String(err), engine: VERSION };
        lastError = e;
        return e;
      })
      .then(function (r) {
        delete inflight[sym];
        try {
          root.dispatchEvent(new CustomEvent('scalp-pro:update', { detail: r }));
        } catch (e2) { /* متصفح قديم */ }
        return r;
      });

    return inflight[sym];
  }

  function getLast(symbol) {
    var c = cache[String(symbol || '').trim().toUpperCase()];
    return c ? c.result : null;
  }

  function clearCache(symbol) {
    if (symbol) delete cache[String(symbol).trim().toUpperCase()];
    else cache = {};
  }

  var API = {
    VERSION: VERSION,
    DEFAULTS: DEFAULTS,
    computeFromBars: computeFromBars,
    computeLive: computeLive,
    fetchBars: fetchBars,
    normalizeBars: normalizeBars,
    getLast: getLast,
    clearCache: clearCache,
    lastError: function () { return lastError; },
    indicators: { ema: ema, sma: sma, rma: rma, rsi: rsiCalc, dmi: dmiCalc, macd: macdCalc }
  };

  root.ScalpPro = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;

})(typeof window !== 'undefined' ? window : this);
