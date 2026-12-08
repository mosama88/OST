/* ============================================================
   PROFIT CALCULATOR, SECTOR CLASSIFIER & SHARIA SCREENING
============================================================ */
const CACHE_SYM_KEY = 'mh_cached_symbol';
const CACHE_QUOTE_KEY = 'mh_cached_quote_data';

const numVal = id => parseFloat($(id).value);
const fNum = (x, d = 2) => isFinite(x) ? Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
const fBig = n => {
  if (!isFinite(n) || n === null) return '—';
  n = Number(n);
  const a = Math.abs(n);
  if (a >= 1e12) return (n / 1e12).toFixed(2) + 'T';
  if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return n.toLocaleString('en-US');
};
const sg = (x, d = 2) => (x > 0 ? '+' : '') + fNum(x, d);

/* ============================================================
   1. قاموس ترجمة وتصنيف القطاعات + الفحص الشرعي للأسهم
============================================================ */
const KNOWN_TICKERS_META = {
  AAPL: { sectorAr: 'تكنولوجيا وأجهزة ذكية', sharia: 'halal', reason: 'النشاط مباح ونسبة الديون للقيمة السوقية أقل من 30%' },
  MSFT: { sectorAr: 'تكنولوجيا وبرمجيات', sharia: 'halal', reason: 'النشاط مباح ونسبة الديون منخفضة' },
  NVDA: { sectorAr: 'تكنولوجيا وأشباه موصلات', sharia: 'halal', reason: 'النشاط مباح ونسبة الديون أقل من 30%' },
  AMD:  { sectorAr: 'تكنولوجيا وأشباه موصلات', sharia: 'halal', reason: 'النشاط مباح ونسبة الديون منخفضة' },
  TSLA: { sectorAr: 'سيارات كهربائية وتكنولوجيا', sharia: 'halal', reason: 'النشاط مباح ونسبة الديون منخفضة' },
  AMZN: { sectorAr: 'تجارة إلكترونية وحوسبة سحابية', sharia: 'doubtful', reason: 'النشاط الأساسي مباح مع وجود إيرادات فرعية مختلطة تحتاج تطهير' },
  GOOGL:{ sectorAr: 'تكنولوجيا وخدمات إنترنت', sharia: 'doubtful', reason: 'النشاط التقني مباح مع وجود إيرادات إعلانية مختلطة' },
  GOOG: { sectorAr: 'تكنولوجيا وخدمات إنترنت', sharia: 'doubtful', reason: 'النشاط التقني مباح مع وجود إيرادات إعلانية مختلطة' },
  META: { sectorAr: 'تكنولوجيا ووسائل تواصل', sharia: 'doubtful', reason: 'إيرادات الإعلانات مختلطة وتحتاج مراجعة وتطهير' },
  NFLX: { sectorAr: 'ترفيه وبث مرئي', sharia: 'haram', reason: 'النشاط الأساسي يعتمد على محتوى ترفيهي غير متوافق شرعاً' },
  DIS:  { sectorAr: 'ترفيه وإعلام', sharia: 'haram', reason: 'النشاط الأساسي في السينما والترفيه غير المتوافق شرعاً' },
  JPM:  { sectorAr: 'بنوك وخدمات مالية', sharia: 'haram', reason: 'بنك تقليدي يعتمد على الفوائد الربوية' },
  BAC:  { sectorAr: 'بنوك وخدمات مالية', sharia: 'haram', reason: 'بنك تقليدي يعتمد على الفوائد الربوية' },
  WFC:  { sectorAr: 'بنوك وخدمات مالية', sharia: 'haram', reason: 'بنك تقليدي يعتمد على الفوائد الربوية' },
  C:    { sectorAr: 'بنوك وخدمات مالية', sharia: 'haram', reason: 'بنك تقليدي يعتمد على الفوائد الربوية' },
  GS:   { sectorAr: 'بنوك واستثمار مالي', sharia: 'haram', reason: 'مؤسسة مالية تقليدية تعتمد على الفوائد' },
  PFE:  { sectorAr: 'أدوية ورعاية صحية', sharia: 'halal', reason: 'قطاع الأدوية والرعاية الصحية مباح شرعاً' },
  MRNA: { sectorAr: 'أدوية وتكنولوجيا حيوية', sharia: 'halal', reason: 'قطاع الأدوية والتكنولوجيا الحيوية مباح شرعاً' },
  JNJ:  { sectorAr: 'أدوية ومستلزمات طبية', sharia: 'halal', reason: 'قطاع الأدوية والمستلزمات الطبية مباح شرعاً' },
  LLY:  { sectorAr: 'أدوية ورعاية صحية', sharia: 'halal', reason: 'قطاع الأدوية والرعاية الصحية مباح شرعاً' },
  ABBV: { sectorAr: 'أدوية وتكنولوجيا حيوية', sharia: 'halal', reason: 'قطاع الأدوية والتكنولوجيا الحيوية مباح' },
  XOM:  { sectorAr: 'طاقة ونفط وغاز', sharia: 'halal', reason: 'قطاع الطاقة والنفط مباح ونسبة الديون مقبولة' },
  CVX:  { sectorAr: 'طاقة ونفط وغاز', sharia: 'halal', reason: 'قطاع الطاقة والنفط مباح ونسبة الديون مقبولة' }
};

function translateSectorToArabic(rawSector, rawIndustry, companyName, sym) {
  const cleanSym = String(sym || '').toUpperCase();
  if (KNOWN_TICKERS_META[cleanSym] && KNOWN_TICKERS_META[cleanSym].sectorAr) {
    return KNOWN_TICKERS_META[cleanSym].sectorAr;
  }
  const text = `${rawSector || ''} ${rawIndustry || ''} ${companyName || ''}`.toLowerCase();
  if (!text.trim()) return 'غير محدد';
  if (/pharma|biotech|drug|therapeutics|medical|health|hospital|clinic|diagnostics|bioscience|life science|oncology|gene|vaccine/.test(text)) return 'أدوية ورعاية صحية';
  if (/semiconductor|chip|software|cloud|cyber|tech|computer|electronic|artificial intelligence|information technology|internet|saas|data|digital/.test(text)) return 'تكنولوجيا وبرمجيات';
  if (/bank|financial|finance|lending|credit|mortgage|insurance|reinsurance|capital market|brokerage|investment/.test(text)) return 'بنوك وخدمات مالية';
  if (/oil|gas|petroleum|energy|solar|wind|renewable|drilling|pipeline|fuel/.test(text)) return 'طاقة ونفط';
  if (/auto|vehicle|car|ev |motor|truck|aviation|aerospace|airline|shipping|transport|logistics|freight|marine/.test(text)) return 'سيارات ونقل ولوجستيات';
  if (/retail|e-commerce|store|supermarket|consumer|apparel|fashion|footwear|food|beverage|restaurant|household/.test(text)) return 'تجزئة وسلع استهلاكية';
  if (/mining|gold|silver|copper|steel|aluminum|chemical|materials|metal|lithium/.test(text)) return 'تعدين ومواد أساسية';
  if (/real estate|reit|property|construction|building|housing/.test(text)) return 'عقارات وإنشاءات';
  if (/telecom|wireless|5g|communication|media|entertainment|gaming|broadcast/.test(text)) return 'اتصالات وإعلام';
  if (/industrial|machinery|manufacturing|engineering|defense|robotics|equipment/.test(text)) return 'صناعات ومعدات';
  if (/utility|utilities|electric|water|power/.test(text)) return 'مرافق وخدمات عامة';
  return rawSector || rawIndustry || 'شركات عامة';
}

function evaluateShariaCompliance(data) {
  const cleanSym = String(data.sym || '').toUpperCase();
  const combinedText = `${data.activity || ''} ${data.industry || ''} ${data.name || ''}`.toLowerCase();

  if (KNOWN_TICKERS_META[cleanSym]) {
    const preset = KNOWN_TICKERS_META[cleanSym];
    if (preset.sharia === 'halal') return { status: 'halal', label: '✅ حلال (متوافق شرعاً)', badgeClass: 'bg-success text-white', reason: preset.reason };
    if (preset.sharia === 'haram') return { status: 'haram', label: '🚫 حرام (غير متوافق)', badgeClass: 'bg-danger text-white', reason: preset.reason };
    return { status: 'doubtful', label: '⚠️ مختلط (يحتاج تطهير)', badgeClass: 'bg-warning text-dark', reason: preset.reason };
  }

  const haramPatterns = [
    { rx: /bank|bancorp|lending|mortgage|credit services|thrift|interest|loan|saving/i, reason: 'نشاط بنكي أو تمويلي ربوي' },
    { rx: /insurance|reinsurance|life insurance|underwriting/i, reason: 'نشاط تأمين تجاري تقليدي غير متوافق شرعاً' },
    { rx: /casino|gambling|betting|lottery|wagering|resort & casino/i, reason: 'نشاط قمار ومراهنات' },
    { rx: /alcohol|brewery|brewing|distiller|winery|wine|liquor|spirits|beer/i, reason: 'إنتاج أو بيع المشروبات الكحولية' },
    { rx: /tobacco|cigarette|cigar|vape|nicotine/i, reason: 'صناعة التبغ والسجائر' },
    { rx: /pork|swine|bacon/i, reason: 'منتجات لحم الخنزير' },
    { rx: /adult entertainment|nightclub/i, reason: 'ترفيه غير متوافق مع الشريعة' },
    { rx: /weapons|ammunition|firearms/i, reason: 'صناعة أسلحة هجومية' }
  ];
  for (const item of haramPatterns) {
    if (item.rx.test(combinedText)) {
      return { status: 'haram', label: '🚫 حرام (نشاط محرم)', badgeClass: 'bg-danger text-white', reason: item.reason };
    }
  }

  const doubtfulPatterns = [
    { rx: /hotel|resort|cruise|hospitality/i, reason: 'قطاع فنادق ومنتجعات قد يتضمن إيرادات غير متوافقة' },
    { rx: /movie|cinema|broadcasting|music|streaming|entertainment/i, reason: 'نشاط إعلامي وترفيهي مختلط يحتاج مراجعة القوائم المالية' },
    { rx: /financial|capital|asset management|brokerage|exchange/i, reason: 'خدمات مالية تحتاج التحقق من خلوها من الفوائد الربوية' }
  ];
  for (const item of doubtfulPatterns) {
    if (item.rx.test(combinedText)) {
      return { status: 'doubtful', label: '⚠️ مشبوه / مختلط', badgeClass: 'bg-warning text-dark', reason: item.reason };
    }
  }

  if (isFinite(data.totalDebt) && isFinite(data.mc) && data.mc > 0) {
    const debtRatio = (data.totalDebt / data.mc) * 100;
    if (debtRatio > 33) return { status: 'haram', label: `🚫 غير متوافق (الديون ${debtRatio.toFixed(0)}%)`, badgeClass: 'bg-danger text-white', reason: `نسبة الديون (${debtRatio.toFixed(1)}%) تتجاوز الحد الشرعي (33%)` };
    if (debtRatio > 28) return { status: 'doubtful', label: `⚠️ مختلط (ديون ${debtRatio.toFixed(0)}%)`, badgeClass: 'bg-warning text-dark', reason: `نسبة الديون (${debtRatio.toFixed(1)}%) قريبة من الحد الشرعي (33%)` };
  }

  if (combinedText.trim().length > 0 && data.sectorAr !== 'غير محدد') {
    return { status: 'halal', label: '✅ حلال (النشاط مباح)', badgeClass: 'bg-success text-white', reason: 'نشاط الشركة الأساسي مباح شرعاً (يُنصح بمراجعة نسبة الديون الربع سنوية)' };
  }

  return { status: 'unknown', label: '❓ غير مؤكد (راجع القوائم)', badgeClass: 'bg-secondary text-white', reason: 'لم تتوفر بيانات كافية عن نشاط الشركة' };
}

/* ============================================================
   2. حاسبة الأرباح والعمولات
============================================================ */
function calc() {
  const msg = $('msg'), res = $('res'), sc = $('scen');
  msg.textContent = ''; res.innerHTML = ''; sc.hidden = true;

  const p = numVal('buy'), s = numVal('sell'), fb = numVal('fbf') || 0, pb = numVal('fbp') || 0, fs = numVal('fsf') || 0, ps = numVal('fsp') || 0;
  if (!(p > 0)) { msg.textContent = 'اكتب سعر الشراء أو اضغط على سهم من الاسكانر.'; return }

  let sh = $('mode').value === 'budget' ? (numVal('budget') - fb) / (p * (1 + pb / 100)) : numVal('shares');
  if (!isFinite(sh)) sh = 0;
  sh = Math.floor(sh);
  if (!(sh > 0)) { msg.textContent = 'المبلغ غير كافٍ لشراء سهم واحد بعد العمولة.'; return }

  const val = sh * p, cb = fb + val * pb / 100, inn = val + cb;
  const out = (sp) => { const rev = sh * sp, cs = fs + rev * ps / 100, net = rev - cs - inn; return { rev, cs, net, pct: net / inn * 100 } };
  const be = (inn + fs) / (sh * (1 - ps / 100));
  const dec = p < 1 ? 4 : 2;

  const box = (l, v, c, bgClass = '') => `<div class="col-6 col-md-4 col-lg-3"><div class="stat-box ${bgClass}"><span class="stat-label">${l}</span><b class="stat-value ${c || ''}">${v}</b></div></div>`;

  let h = box('عدد الأسهم', fNum(sh, 0), '', 'highlight')
    + box('قيمة الشراء', '$' + fNum(val, 2))
    + box('إجمالي التكلفة بالعمولة', '$' + fNum(inn, 2))
    + box('سعر التعادل (Break-even)', '$' + fNum(be, 4));

  if ($('mode').value === 'budget') h += box('المتبقي من المبلغ', '$' + fNum(numVal('budget') - inn, 2));

  if (s > 0) {
    const r = out(s);
    h += box('إجمالي البيع', '$' + fNum(r.rev, 2))
      + box('صافي الربح / الخسارة', sg(r.net, 2) + ' $', '', r.net >= 0 ? 'up' : 'dn')
      + box('نسبة العائد (ROI)', sg(r.pct, 2) + '%', '', r.net >= 0 ? 'up' : 'dn');
  }
  res.innerHTML = h;

  sc.querySelector('tbody').innerHTML = [-15, -10, -5, -2, 0, 2, 5, 10, 20, 35].map(x => {
    const sp = p * (1 + x / 100), r = out(sp), c = r.net >= 0 ? 'up' : 'dn';
    return `<tr><td dir="ltr" class="text-start">$${fNum(sp, dec)}</td><td dir="ltr" class="text-start">${x > 0 ? '+' : ''}${x}%</td><td class="${c} fw-bold" dir="ltr" class="text-start">${sg(r.net, 2)} $</td><td class="${c}" dir="ltr" class="text-start">${sg(r.pct, 2)}%</td></tr>`;
  }).join('');
  sc.hidden = false;
}

if ($('mode')) {
  ['buy', 'sell', 'budget', 'shares', 'fbf', 'fbp', 'fsf', 'fsp', 'frac', 'mode'].forEach(id => {
    const el = $(id);
    if (el) el.addEventListener('input', calc);
  });
  $('mode').addEventListener('change', () => { const b = $('mode').value === 'budget'; $('bw').hidden = !b; $('sw').hidden = b; calc() });
  document.querySelectorAll('[data-b]').forEach(b => b.addEventListener('click', () => { $('mode').value = 'budget'; $('bw').hidden = false; $('sw').hidden = true; $('budget').value = b.dataset.b; calc() }));
}

/* ---------- Deep Object Extractor ---------- */
function dig(o, keys, isStr) {
  const q = [o];
  while (q.length) {
    const x = q.shift();
    if (x && typeof x === 'object') {
      for (const k of keys) {
        if (k in x && x[k] != null) {
          let v = x[k];
          if (typeof v === 'object' && 'raw' in v) v = v.raw;
          if (typeof v === 'object' && 'fmt' in v && isStr) v = v.fmt;
          if (isStr) {
            if (typeof v === 'string' && v.trim()) return v.trim();
          } else {
            const nv = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
            if (isFinite(nv)) return nv;
          }
        }
      }
      q.push(...Object.values(x));
    }
  }
  return null;
}

/* ---------- Render Stock Quote Card ---------- */
function renderQuoteCard(data) {
  const q = $('q');
  q.className = 'alert alert-secondary mb-3 p-3';
  const chgCls = (data.chg || 0) >= 0 ? 'up' : 'dn';
  const priceDec = data.price < 1 ? 4 : 2;
  const pcDec = (data.pc && data.pc < 1) ? 4 : 2;

  const sectorAr = translateSectorToArabic(data.activity, data.industry, data.name, data.sym);
  data.sectorAr = sectorAr;
  const sharia = evaluateShariaCompliance(data);

  q.innerHTML = `
    <div class="d-flex flex-wrap justify-content-between align-items-center border-bottom pb-2 mb-2 gap-2">
      <div class="d-flex flex-wrap align-items-center gap-2">
        <span class="h5 fw-bold text-primary mb-0">${data.sym}</span>
        <span class="fw-semibold">${data.name || ''}</span>
        <span class="badge bg-info text-dark" title="${data.activity || ''}">🏢 التصنيف: ${sectorAr}</span>
        <span class="badge ${sharia.badgeClass}" title="${sharia.reason}" style="cursor:help;">
          ⚖️ الشرعية: ${sharia.label}
        </span>
      </div>
      <div class="fs-5 fw-bold" dir="ltr">
        $${fNum(data.price, priceDec)}
        ${data.chg != null ? `<span class="ms-2 fs-6 ${chgCls}">(${sg(data.chg, 2)}%)</span>` : ''}
      </div>
    </div>
    <div class="small text-body-secondary mb-2">
      <small>📌 <b>تفاصيل الحكم الشرعي:</b> ${sharia.reason}</small>
    </div>
    <div class="row g-2 small">
      <div class="col-6 col-sm-4 col-md-2"><span class="text-body-secondary d-block">إغلاق أمس:</span><b dir="ltr">${data.pc != null ? '$' + fNum(data.pc, pcDec) : '—'}</b></div>
      <div class="col-6 col-sm-4 col-md-2"><span class="text-body-secondary d-block">الفوليوم:</span><b dir="ltr">${data.vol != null ? fBig(data.vol) : '—'}</b></div>
      <div class="col-6 col-sm-4 col-md-3"><span class="text-body-secondary d-block">الأسهم الحرة:</span><b class="text-warning" dir="ltr">${data.floatShares != null ? fBig(data.floatShares) + (data.floatPct ? ` (${fNum(data.floatPct, 1)}%)` : '') : '—'}</b></div>
      <div class="col-6 col-sm-4 col-md-2"><span class="text-body-secondary d-block">القيمة السوقية:</span><b dir="ltr">${data.mc != null ? '$' + fBig(data.mc) : '—'}</b></div>
      <div class="col-12 col-sm-8 col-md-3"><span class="text-body-secondary d-block">Bid / Ask:</span><b dir="ltr">Bid: ${data.bid != null ? '$' + fNum(data.bid, priceDec) : '—'} | Ask: ${data.ask != null ? '$' + fNum(data.ask, priceDec) : '—'}</b></div>
    </div>
  `;
}

function saveStockToCache(data) {
  try {
    localStorage.setItem(CACHE_SYM_KEY, data.sym);
    localStorage.setItem(CACHE_QUOTE_KEY, JSON.stringify(data));
    $('cacheBadge').hidden = false;
  } catch (e) { }
}

/* ============================================================
   ✅ Fetch Quote + Supplemental Scan Data (FIXED)
   - tries /, /quote, /?ticker, /SYM (all alias to /quote on Worker)
   - falls back to /scan (TradingView) if missing sector/float
   - finally tries /quotes (batch) for live bid/ask
   - throws ONLY after all attempts
============================================================ */
async function fetchFullStockData(sym) {
  const base = $('api').value.trim().replace(/\/+$/, '');
  const s = encodeURIComponent(sym);
  const urls = [
    base + '/?symbol=' + s,
    base + '/quote?symbol=' + s,
    base + '/?ticker=' + s,
    base + '/' + s
  ];

  let quoteJson = null, price = null, lastErr = '';
  for (const u of urls) {
    try {
      const r = await fetch(u);
      if (!r.ok) { lastErr = 'HTTP ' + r.status; continue; }
      const j = await r.json();
      const p = dig(j, ['price', 'regularMarketPrice', 'last', 'lastPrice', 'currentPrice', 'c', 'close']);
      if (p != null) { price = p; quoteJson = j; break; }
    } catch (e) { lastErr = e.message; }
  }

  let data = {
    sym: sym,
    price: price,
    name: quoteJson ? dig(quoteJson, ['shortName', 'longName', 'name', 'companyName', 'description'], true) : null,
    activity: quoteJson ? dig(quoteJson, ['sector', 'category', 'sectorDisp', 'finnhubIndustry', 'sic_description'], true) : null,
    industry: quoteJson ? dig(quoteJson, ['industry', 'industryDisp', 'subIndustry'], true) : null,
    pc: quoteJson ? dig(quoteJson, ['previousClose', 'regularMarketPreviousClose', 'pc', 'prevClose', 'prev_close']) : null,
    chg: quoteJson ? dig(quoteJson, ['changePercent', 'regularMarketChangePercent', 'dp', 'change_percent', 'changePct']) : null,
    vol: quoteJson ? dig(quoteJson, ['volume', 'regularMarketVolume', 'v', 'vol']) : null,
    floatShares: quoteJson ? dig(quoteJson, ['floatShares', 'float_shares', 'freeFloat', 'sharesFloat', 'float', 'shares_float']) : null,
    floatPct: quoteJson ? dig(quoteJson, ['floatPct', 'float_pct']) : null,
    mc: quoteJson ? dig(quoteJson, ['marketCap', 'market_cap', 'market_cap_basic']) : null,
    totalDebt: quoteJson ? dig(quoteJson, ['totalDebt', 'total_debt']) : null,
    bid: quoteJson ? dig(quoteJson, ['bid', 'bidPrice']) : null,
    ask: quoteJson ? dig(quoteJson, ['ask', 'askPrice']) : null
  };

  // ---- Fallback 1: /scan (TradingView full snapshot) ----
  if (data.price == null || data.floatShares == null || !data.activity || data.pc == null) {
    try {
      const scanRes = await fetch(base + '/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filters: [{ left: 'name', operation: 'equal', right: sym }],
          range: [0, 5]
        })
      });
      if (scanRes.ok) {
        const sj = await scanRes.json();
        const row = (sj.data || []).find(item => String(item.symbol || item.s || '').toUpperCase().endsWith(sym));
        if (row) {
          if (data.price == null) data.price = row.price ?? row.close;
          if (!data.name) data.name = row.description || row.name;
          if (!data.activity) data.activity = row.sector || row.industry || null;
          if (!data.industry) data.industry = row.industry || null;
          if (data.vol == null) data.vol = row.volume;
          if (data.chg == null) data.chg = row.changePct ?? row.change;
          if (data.floatShares == null) data.floatShares = row.floatShares ?? row.float_shares_outstanding;
          if (data.floatPct == null) data.floatPct = row.floatPct;
          if (data.mc == null) data.mc = row.marketCap ?? row.market_cap_basic;
          if (data.totalDebt == null) data.totalDebt = row.totalDebt ?? row.total_debt;
          if (data.pc == null && data.price != null && data.chg != null) {
            data.pc = data.price / (1 + (data.chg / 100));
          }
        }
      }
    } catch (e) { }
  }

  // derive prev close if still missing
  if (data.pc == null && data.price != null && data.chg != null) {
    data.pc = data.price / (1 + (data.chg / 100));
  }

  // ---- Fallback 2: /quotes (batch — array format) ----
  // ✅ FIX: data is an ARRAY, find by symbol. Field is previousClose.
  // Useful for bid/ask that /quote sometimes returns null (TradingView).
  try {
    const qRes = await fetch(base + '/quotes?symbols=' + s);
    if (qRes.ok) {
      const qj = await qRes.json();
      const arr = Array.isArray(qj.data) ? qj.data : [];
      const q = arr.find(item => String(item.symbol || '').toUpperCase() === sym);
      if (q) {
        if (q.price > 0) data.price = q.price;
        if (q.previousClose > 0) {
          data.pc = q.previousClose;
          data.chg = (q.price / q.previousClose - 1) * 100;
        }
        if (q.bid != null && q.bid > 0) data.bid = q.bid;
        if (q.ask != null && q.ask > 0) data.ask = q.ask;
        if (data.vol == null && q.volume > 0) data.vol = q.volume;
        if (data.mc == null && q.marketCap > 0) data.mc = q.marketCap;
        if (data.floatShares == null && q.floatShares > 0) data.floatShares = q.floatShares;
      }
    }
  } catch (e) { console.warn('live quote failed', e); }

  // ---- Final validation (ONLY after all attempts) ----
  if (data.price == null) {
    throw new Error(lastErr || 'لم يتم العثور على بيانات السهم في أي مصدر');
  }
  return data;
}

/* ---------- Events for Stock Fetcher & Clear Button ---------- */
if ($('sym')) {
  $('sym').addEventListener('input', () => {
    const val = $('sym').value.trim().toUpperCase();
    if (val) {
      localStorage.setItem(CACHE_SYM_KEY, val);
      $('cacheBadge').hidden = false;
    }
  });
}

if ($('get')) {
  $('get').addEventListener('click', async () => {
    const sym = $('sym').value.trim().toUpperCase();
    const q = $('q'), b = $('get');
    if (!sym) {
      q.className = 'alert alert-warning mb-3 p-2';
      q.textContent = '⚠️ اكتب رمز السهم أولاً.';
      return;
    }
    b.disabled = true;
    b.textContent = '⏳ جاري الجلب...';
    try {
      const data = await fetchFullStockData(sym);
      renderQuoteCard(data);
      saveStockToCache(data);
      $('buy').value = (data.ask != null && data.ask > 0) ? data.ask : data.price;
      if (data.bid != null && data.bid > 0) $('sell').value = data.bid;
      calc();
    } catch (e) {
      q.className = 'alert alert-danger mb-3 p-2';
      q.innerHTML = `❌ تعذر جلب السعر (${e.message}). تأكد من الرمز أو رابط الـ Worker.`;
    }
    b.disabled = false;
    b.textContent = '🔍 هات السعر والبيانات';
  });
}

if ($('sym')) $('sym').addEventListener('keydown', e => { if (e.key === 'Enter') $('get').click(); });

if ($('clearCache')) {
  $('clearCache').addEventListener('click', () => {
    try {
      localStorage.removeItem(CACHE_SYM_KEY);
      localStorage.removeItem(CACHE_QUOTE_KEY);
    } catch (e) { }
    $('sym').value = '';
    $('buy').value = '';
    $('sell').value = '';
    $('q').className = 'alert alert-secondary d-none mb-3 p-3';
    $('q').innerHTML = '';
    $('res').innerHTML = '';
    $('scen').hidden = true;
    $('msg').textContent = '';
    $('cacheBadge').hidden = true;
  });
}

/* ============================================================
   ✅ Restore Cache with API URL migration
   - if localStorage has old API URL (small-disk), force-swap
   - to the new merged Worker (falling-wildflower)
============================================================ */
(function restoreCache() {
  try {
    const NEW_BASE = 'https://falling-wildflower-192ebid-ask.osamaanit.workers.dev';
    const apiInput = $('api');
    if (apiInput) {
      const savedApi = localStorage.getItem('mh_api');
      const isOld = savedApi && !savedApi.includes('falling-wildflower');
      if (isOld) {
        localStorage.setItem('mh_api', NEW_BASE);
        apiInput.value = NEW_BASE;
      } else if (savedApi) {
        apiInput.value = savedApi;
      } else {
        apiInput.value = NEW_BASE;
      }
      apiInput.addEventListener('change', () => localStorage.setItem('mh_api', apiInput.value.trim()));
    }

    const savedSym = localStorage.getItem(CACHE_SYM_KEY);
    const savedQuote = localStorage.getItem(CACHE_QUOTE_KEY);
    if (savedSym) {
      $('sym').value = savedSym;
      $('cacheBadge').hidden = false;
    }
    if (savedQuote) {
      const data = JSON.parse(savedQuote);
      if (data && data.sym) {
        renderQuoteCard(data);
        $('buy').value = (data.ask != null && data.ask > 0) ? data.ask : data.price;
        if (data.bid != null && data.bid > 0) $('sell').value = data.bid;
        calc();
      }
    }
  } catch (e) { }
})();
