/* ============================================================
 * راصد الأسعار الذكي — التطبيق
 * يجمع: العين (تحميل الأسعار) + العقل (RSPM engine) + الصوت (التنبيهات)
 * ============================================================ */

const State = {
  phones: [],
  phonesById: {},
  offers: [],
  offersByPhone: {},
  watchlist: [],
  watchedIds: new Set(),
  alerts: [],
};

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const fmt = n => RSPM.fmt(n);
const store = k => RSPM.STORE_NAMES[k] || k;

/* ---------- تحميل البيانات (العين) ---------- */
async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok && res.status !== 204) throw new Error('API ' + res.status);
  if (res.status === 204) return null;
  return res.json();
}

async function loadAll() {
  const [phones, offers, watch, alerts] = await Promise.all([
    api('tables/phones?limit=100'),
    api('tables/offers?limit=200'),
    api('tables/watchlist?limit=100'),
    api('tables/alerts?limit=200&sort=created_ts'),
  ]);

  State.phones = phones.data;
  State.offers = offers.data;
  State.watchlist = watch.data;
  State.alerts = (alerts.data || []).sort((a, b) => (b.created_ts || 0) - (a.created_ts || 0));

  State.phonesById = {};
  State.phones.forEach(p => State.phonesById[p.id] = p);

  State.offersByPhone = {};
  State.offers.forEach(o => {
    (State.offersByPhone[o.phone_id] ||= []).push(o);
  });

  State.watchedIds = new Set(State.watchlist.map(w => w.phone_id));
}

/* ---------- محرك التوليد: يفحص السوق ويولّد التنبيهات ---------- */
async function runMarketScan(announce = true) {
  const generated = [];
  const now = Date.now();

  // 1) الهواتف المراقَبة: هدف السعر + الأرخص تاريخياً + خصم وهمي
  State.watchlist.forEach(w => {
    const offers = State.offersByPhone[w.phone_id] || [];
    const phone = State.phonesById[w.phone_id];
    offers.forEach(o => {
      const d = RSPM.evaluateOffer(o, phone, w);
      if (d.alertType && d.alertType !== 'fake_discount') {
        generated.push(buildAlert(d, now));
      } else if (d.fake.isFake) {
        generated.push(buildAlert(d, now)); // ننبّه المستخدم أن ما يراه خصم وهمي
      }
    });
  });

  // 2) الاكتشاف التلقائي: أي خصم حقيقي كبير على أي هاتف
  const deals = RSPM.discoverAutoDeals(State.offers, State.phonesById, State.watchedIds);
  deals.forEach(deal => {
    const w = State.watchlist.find(x => x.phone_id === deal.offer.phone_id);
    const d = RSPM.evaluateOffer(deal.offer, deal.phone, w);
    // نتجنّب التكرار مع تنبيه سبق توليده لنفس العرض في هذه الجولة
    if (!generated.some(g => g.phone_id === deal.offer.phone_id && g.store_key === deal.offer.store_key && (g.alert_type === 'target_hit' || g.alert_type === 'new_low'))) {
      const a = buildAlert({ ...d, alertType: 'auto_deal' }, now);
      a.reason = `${deal.isWatched ? '' : 'فرصة لم تكن تتابعها! '}خصم حقيقي ${Math.round(deal.real)}% مقارنة بمتوسط 90 يوماً (${fmt(deal.base)} ﷼).`;
      generated.push(a);
    }
  });

  // إزالة التكرار مقابل التنبيهات الموجودة (نفس الهاتف/المتجر/النوع/السعر)
  const existingKeys = new Set(State.alerts.map(a => `${a.phone_id}|${a.store_key}|${a.alert_type}|${a.new_price}`));
  const fresh = generated.filter(g => {
    const k = `${g.phone_id}|${g.store_key}|${g.alert_type}|${g.new_price}`;
    if (existingKeys.has(k)) return false;
    existingKeys.add(k);
    return true;
  });

  // كتابة التنبيهات الجديدة إلى قاعدة البيانات
  for (const a of fresh) {
    try {
      const saved = await api('tables/alerts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(a),
      });
      State.alerts.unshift(saved);
    } catch (e) { console.warn('alert save failed', e); }
  }

  if (announce && fresh.length) {
    fresh.slice(0, 3).forEach(a => showToast(a));
  } else if (announce && !fresh.length) {
    showInfoToast('لا فرص جديدة الآن — العين مستمرة في المراقبة.');
  }

  return fresh.length;
}

function buildAlert(d, now) {
  const verdictMap = { deal: 'صفقة قوية', good: 'خصم جيد', normal: 'عادي', fake: 'خصم وهمي' };
  return {
    id: 'al-' + Math.random().toString(36).slice(2, 10),
    phone_id: d.offer.phone_id,
    phone_name: d.phone ? d.phone.name : d.offer.phone_id,
    store: store(d.offer.store_key),
    store_key: d.offer.store_key,
    alert_type: d.alertType || (d.fake.isFake ? 'fake_discount' : 'auto_deal'),
    old_price: Math.round(d.fake.base),
    new_price: d.offer.current_price,
    discount_percent: Math.round(d.real),
    verdict: verdictMap[d.verdictClass] || d.verdict,
    reason: d.reasons.join(' '),
    product_url: d.offer.product_url,
    is_read: false,
    severity: d.severity,
    created_ts: now,
  };
}

/* ============================================================
 * الصوت — التنبيهات (Toast + Drawer)
 * ============================================================ */
const TYPE_META = {
  target_hit:   { icon: 'fa-bullseye', color: 'text-brand',  label: 'وصل لهدفك' },
  new_low:      { icon: 'fa-arrow-trend-down', color: 'text-deal', label: 'أرخص سعر تاريخي' },
  auto_deal:    { icon: 'fa-bolt', color: 'text-gold', label: 'فرصة مكتشفة تلقائياً' },
  fake_discount:{ icon: 'fa-triangle-exclamation', color: 'text-danger', label: 'خصم وهمي!' },
};

function showToast(a) {
  const meta = TYPE_META[a.alert_type] || TYPE_META.auto_deal;
  const wrap = document.createElement('div');
  wrap.className = 'toast fixed top-20 left-1/2 -translate-x-1/2 z-[60] w-[92%] max-w-md card p-4 shadow-2xl';
  wrap.innerHTML = `
    <div class="flex items-start gap-3">
      <div class="w-10 h-10 rounded-xl bg-white/5 grid place-items-center ${meta.color}"><i class="fa-solid ${meta.icon}"></i></div>
      <div class="flex-1 min-w-0">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-bold ${meta.color}">${meta.label}</span>
          <span class="store-badge store-${a.store_key}">${a.store}</span>
        </div>
        <p class="font-bold text-sm mt-1 truncate">${a.phone_name}</p>
        <p class="text-xs text-slate-300 mt-0.5">
          <span class="line-through text-slate-500">${fmt(a.old_price)}</span>
          <span class="mx-1">←</span>
          <span class="text-white font-bold">${fmt(a.new_price)} ﷼</span>
          ${a.alert_type!=='fake_discount' ? `<span class="text-deal font-bold">(-${a.discount_percent}%)</span>` : ''}
        </p>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  setTimeout(() => { wrap.style.opacity = '0'; wrap.style.transition = 'opacity .4s'; }, 5000);
  setTimeout(() => wrap.remove(), 5500);
}
function showInfoToast(msg) {
  const wrap = document.createElement('div');
  wrap.className = 'toast fixed top-20 left-1/2 -translate-x-1/2 z-[60] card px-4 py-3 text-sm text-slate-200';
  wrap.innerHTML = `<i class="fa-solid fa-circle-check text-brand ml-1"></i> ${msg}`;
  document.body.appendChild(wrap);
  setTimeout(() => { wrap.style.opacity = '0'; wrap.style.transition = 'opacity .4s'; }, 3000);
  setTimeout(() => wrap.remove(), 3500);
}

function renderAlertsDrawer() {
  const list = $('#alerts-list');
  const unread = State.alerts.filter(a => !a.is_read).length;
  const badge = $('#bell-count');
  if (unread > 0) { badge.textContent = unread; badge.classList.remove('hidden'); $('#bell-btn').classList.add('pulse-ring'); }
  else { badge.classList.add('hidden'); $('#bell-btn').classList.remove('pulse-ring'); }

  if (!State.alerts.length) {
    list.innerHTML = `<div class="text-center text-slate-400 py-16"><i class="fa-solid fa-bell-slash text-3xl mb-3"></i><p>لا تنبيهات بعد.<br>اضغط "افحص السوق الآن".</p></div>`;
    return;
  }
  list.innerHTML = State.alerts.map(a => {
    const meta = TYPE_META[a.alert_type] || TYPE_META.auto_deal;
    return `
    <div class="card p-3 ${a.is_read ? '' : 'alert-unread'}" data-alert="${a.id}">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-bold ${meta.color}"><i class="fa-solid ${meta.icon} ml-1"></i>${meta.label}</span>
        <span class="store-badge store-${a.store_key}">${a.store}</span>
      </div>
      <p class="font-bold text-sm mt-1.5">${a.phone_name}</p>
      <div class="flex items-center gap-2 mt-1 text-sm">
        <span class="line-through text-slate-500">${fmt(a.old_price)}</span>
        <i class="fa-solid fa-arrow-left-long text-slate-500 text-xs"></i>
        <span class="text-white font-black">${fmt(a.new_price)} ﷼</span>
        ${a.alert_type!=='fake_discount' ? `<span class="verdict-deal text-[11px] px-1.5 py-0.5 rounded">-${a.discount_percent}%</span>` : `<span class="verdict-fake text-[11px] px-1.5 py-0.5 rounded">احذر</span>`}
      </div>
      <p class="text-[12px] text-slate-400 mt-1.5 leading-relaxed">${a.reason || ''}</p>
      <div class="flex items-center gap-2 mt-2.5">
        <a href="${a.product_url}" target="_blank" rel="noopener" class="flex-1 text-center bg-brand text-ink text-xs font-bold py-2 rounded-lg hover:brightness-110">
          <i class="fa-solid fa-cart-shopping ml-1"></i> اشترِ الآن من ${a.store}
        </a>
        <button class="del-alert w-9 h-9 rounded-lg bg-white/5 hover:bg-danger/20 hover:text-danger grid place-items-center text-slate-400" data-id="${a.id}"><i class="fa-solid fa-trash text-xs"></i></button>
      </div>
    </div>`;
  }).join('');
}

/* ============================================================
 * لوحة القيادة
 * ============================================================ */
function renderDashboard() {
  const deals = RSPM.discoverAutoDeals(State.offers, State.phonesById, State.watchedIds);
  const fakeCount = State.offers.filter(o => RSPM.detectFakeDiscount(o).isFake).length;
  const watchedHits = State.watchlist.reduce((acc, w) => {
    const offers = State.offersByPhone[w.phone_id] || [];
    return acc + offers.filter(o => RSPM.evaluateOffer(o, State.phonesById[w.phone_id], w).belowTarget).length;
  }, 0);

  const stats = [
    { icon: 'fa-mobile-screen-button', label: 'هواتف مُراقَبة', val: State.offers.length, sub: 'عرض عبر 4 متاجر', color: 'text-brand2' },
    { icon: 'fa-bolt', label: 'فرص قوية مكتشفة', val: deals.length, sub: `خصم ≥ ${RSPM.AUTO_DEAL_THRESHOLD}% حقيقي`, color: 'text-gold' },
    { icon: 'fa-bullseye', label: 'وصلت لهدفك', val: watchedHits, sub: 'من قائمة مراقبتك', color: 'text-brand' },
    { icon: 'fa-triangle-exclamation', label: 'خصومات وهمية مكشوفة', val: fakeCount, sub: 'أسعار مضخّمة', color: 'text-danger' },
  ];

  const topDeals = deals.slice(0, 3);

  const panel = $('#tab-dashboard');
  panel.innerHTML = `
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
      ${stats.map(s => `
        <div class="card p-4">
          <div class="flex items-center justify-between">
            <span class="text-xs text-slate-400">${s.label}</span>
            <i class="fa-solid ${s.icon} ${s.color}"></i>
          </div>
          <p class="text-3xl font-black mt-2 ${s.color}">${s.val}</p>
          <p class="text-[11px] text-slate-500 mt-0.5">${s.sub}</p>
        </div>`).join('')}
    </div>

    <div class="card p-5 deal-glow">
      <div class="flex items-center justify-between mb-3">
        <h2 class="font-black text-lg"><i class="fa-solid fa-fire text-gold ml-1"></i> أبرز الفرص التي يقترحها العقل</h2>
        <button class="text-xs text-brand hover:underline" onclick="switchTab('radar')">عرض الكل <i class="fa-solid fa-angle-left"></i></button>
      </div>
      ${topDeals.length ? `<div class="grid sm:grid-cols-3 gap-3">${topDeals.map(dealCard).join('')}</div>`
        : `<p class="text-slate-400 text-sm text-center py-6">لا توجد فرص كبيرة الآن. العين تراقب باستمرار.</p>`}
    </div>

    <div class="grid lg:grid-cols-2 gap-4">
      <div class="card p-5">
        <h3 class="font-black mb-3"><i class="fa-solid fa-store text-brand2 ml-1"></i> أرخص سعر لكل هاتف مراقَب</h3>
        <div class="space-y-2">
          ${State.watchlist.map(w => {
            const p = State.phonesById[w.phone_id];
            const best = RSPM.bestOffer(State.offersByPhone[w.phone_id] || []);
            if (!best) return '';
            const d = RSPM.evaluateOffer(best, p, w);
            return `
            <div class="flex items-center gap-3 p-2 rounded-lg hover:bg-white/5 cursor-pointer" onclick="openPhone('${p.id}')">
              <img src="${p.image}" class="w-10 h-10 rounded-lg object-cover bg-white/10" onerror="this.style.visibility='hidden'">
              <div class="flex-1 min-w-0">
                <p class="text-sm font-bold truncate">${p.name}</p>
                <p class="text-[11px] text-slate-400">أرخص عرض: <span class="store-badge store-${best.store_key}">${store(best.store_key)}</span></p>
              </div>
              <div class="text-left">
                <p class="font-black">${fmt(best.current_price)} <span class="text-[11px] text-slate-400">﷼</span></p>
                <span class="verdict-${d.verdictClass} text-[10px] px-1.5 py-0.5 rounded">${d.verdict}</span>
              </div>
            </div>`;
          }).join('') || '<p class="text-slate-400 text-sm">قائمة المراقبة فارغة.</p>'}
        </div>
      </div>

      <div class="card p-5">
        <h3 class="font-black mb-3"><i class="fa-solid fa-chart-line text-brand ml-1"></i> توزيع الخصومات الحقيقية</h3>
        <div style="height:230px"><canvas id="discountChart"></canvas></div>
      </div>
    </div>`;

  drawDiscountChart();
}

function dealCard(deal) {
  const p = deal.phone;
  return `
  <div class="card card-hover p-3 cursor-pointer" onclick="openPhone('${p.id}')">
    <div class="flex items-center gap-2 mb-2">
      <img src="${p.image}" class="w-12 h-12 rounded-lg object-cover bg-white/10" onerror="this.style.visibility='hidden'">
      <div class="min-w-0">
        <p class="text-xs font-bold truncate">${p.name}</p>
        <span class="store-badge store-${deal.offer.store_key}">${store(deal.offer.store_key)}</span>
      </div>
    </div>
    <div class="flex items-end justify-between">
      <div>
        <p class="text-[11px] text-slate-500 line-through">${fmt(deal.base)} ﷼</p>
        <p class="text-xl font-black text-deal">${fmt(deal.offer.current_price)} ﷼</p>
      </div>
      <div class="text-center bg-deal/20 text-deal rounded-lg px-2 py-1">
        <p class="text-lg font-black leading-none">${Math.round(deal.real)}%</p>
        <p class="text-[9px]">خصم حقيقي</p>
      </div>
    </div>
  </div>`;
}

let discountChart;
function drawDiscountChart() {
  const ctx = $('#discountChart'); if (!ctx) return;
  const rows = State.offers.map(o => ({ name: State.phonesById[o.phone_id]?.name || '', store: store(o.store_key), real: RSPM.realDiscountPercent(o), fake: RSPM.detectFakeDiscount(o).isFake }))
    .filter(r => r.real > 5).sort((a, b) => b.real - a.real).slice(0, 8);
  if (discountChart) discountChart.destroy();
  discountChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: rows.map(r => r.name.replace(/^Apple |^Samsung |^Xiaomi |^Google |^Honor |^Oppo |^OnePlus |^Nothing /, '') + ' • ' + r.store),
      datasets: [{
        label: 'خصم حقيقي %',
        data: rows.map(r => Math.round(r.real)),
        backgroundColor: rows.map(r => r.fake ? '#ef4444' : (r.real >= 40 ? '#22c55e' : '#0ea5e9')),
        borderRadius: 6,
      }],
    },
    options: {
      indexAxis: 'y', responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(255,255,255,.05)' } },
        y: { ticks: { color: '#cbd5e1', font: { size: 10 } }, grid: { display: false } },
      },
    },
  });
}

/* ============================================================
 * رادار الصفقات — الاكتشاف التلقائي
 * ============================================================ */
function renderRadar() {
  const deals = RSPM.discoverAutoDeals(State.offers, State.phonesById, State.watchedIds);
  const fakes = State.offers.filter(o => RSPM.detectFakeDiscount(o).isFake);

  const panel = $('#tab-radar');
  panel.innerHTML = `
    <div class="card p-4">
      <h2 class="font-black text-lg"><i class="fa-solid fa-satellite-dish text-gold ml-1"></i> رادار الصفقات — العقل يمسح كل السوق</h2>
      <p class="text-sm text-slate-400 mt-1">يلتقط تلقائياً أي خصم حقيقي ≥ ${RSPM.AUTO_DEAL_THRESHOLD}% على أي هاتف — حتى الذي لا تتابعه — لأنه قد يغيّر قرار شرائك.</p>
    </div>

    ${deals.length ? `
    <div class="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
      ${deals.map(radarCard).join('')}
    </div>` : `<div class="card p-10 text-center text-slate-400"><i class="fa-solid fa-magnifying-glass text-3xl mb-3"></i><p>لا صفقات قوية حالياً.</p></div>`}

    ${fakes.length ? `
    <div class="card p-5 border-danger/30">
      <h3 class="font-black mb-3 text-danger"><i class="fa-solid fa-triangle-exclamation ml-1"></i> خصومات وهمية كشفها العقل</h3>
      <div class="space-y-2">
        ${fakes.map(o => {
          const f = RSPM.detectFakeDiscount(o); const p = State.phonesById[o.phone_id];
          return `<div class="flex items-center gap-3 p-2 rounded-lg bg-danger/5">
            <img src="${p.image}" class="w-10 h-10 rounded-lg object-cover bg-white/10" onerror="this.style.visibility='hidden'">
            <div class="flex-1 min-w-0">
              <p class="text-sm font-bold truncate">${p.name} <span class="store-badge store-${o.store_key}">${store(o.store_key)}</span></p>
              <p class="text-[11px] text-slate-400">يعلن خصم ${Math.round(f.advertised)}% (من ${fmt(o.listed_original_price)}﷼) لكن الخصم الحقيقي ${Math.round(f.real)}% فقط.</p>
            </div>
            <span class="verdict-fake text-[11px] px-2 py-1 rounded font-bold">وهمي</span>
          </div>`;
        }).join('')}
      </div>
    </div>` : ''}`;
}

function radarCard(deal) {
  const p = deal.phone;
  const badge = deal.isWatched ? '<span class="text-[10px] bg-brand/20 text-brand px-1.5 py-0.5 rounded">في قائمتك</span>' : '<span class="text-[10px] bg-gold/20 text-gold px-1.5 py-0.5 rounded">فرصة جديدة!</span>';
  return `
  <div class="card card-hover p-4">
    <div class="flex items-start justify-between gap-2 mb-3">
      <div class="flex gap-2 min-w-0">
        <img src="${p.image}" class="w-14 h-14 rounded-xl object-cover bg-white/10" onerror="this.style.visibility='hidden'">
        <div class="min-w-0">
          <p class="text-sm font-bold leading-tight">${p.name}</p>
          <div class="flex items-center gap-1.5 mt-1">${badge}<span class="store-badge store-${deal.offer.store_key}">${store(deal.offer.store_key)}</span></div>
        </div>
      </div>
      <div class="text-center bg-deal/20 text-deal rounded-xl px-2.5 py-1.5 shrink-0">
        <p class="text-2xl font-black leading-none">${Math.round(deal.real)}<span class="text-xs">%</span></p>
        <p class="text-[9px]">حقيقي</p>
      </div>
    </div>
    <div class="flex items-end justify-between mb-3">
      <div>
        <p class="text-[11px] text-slate-500">متوسط 90 يوم: <span class="line-through">${fmt(deal.base)} ﷼</span></p>
        <p class="text-2xl font-black text-white">${fmt(deal.offer.current_price)} <span class="text-sm text-slate-400">﷼</span></p>
      </div>
    </div>
    <div class="severity-bar mb-3"><div class="severity-fill" style="width:${deal.severity}%"></div></div>
    <div class="flex gap-2">
      <a href="${deal.offer.product_url}" target="_blank" rel="noopener" class="flex-1 text-center bg-brand text-ink text-xs font-bold py-2.5 rounded-lg hover:brightness-110"><i class="fa-solid fa-cart-shopping ml-1"></i> اشترِ الآن</a>
      <button onclick="openPhone('${p.id}')" class="px-3 rounded-lg bg-white/5 hover:bg-white/10 text-xs"><i class="fa-solid fa-chart-simple"></i></button>
    </div>
  </div>`;
}

/* ============================================================
 * قائمة المراقبة
 * ============================================================ */
function renderWatchlist() {
  const panel = $('#tab-watchlist');
  panel.innerHTML = `
    <div class="card p-4 flex items-center justify-between flex-wrap gap-3">
      <div>
        <h2 class="font-black text-lg"><i class="fa-solid fa-star text-brand ml-1"></i> قائمة المراقبة الشخصية</h2>
        <p class="text-sm text-slate-400">هواتف تتابعها العين خصيصاً لك، وتنبّهك عند نزولها تحت هدفك أو دون أرخص سعر تاريخي.</p>
      </div>
      <button id="add-watch-btn" class="bg-brand text-ink font-bold text-sm px-4 py-2 rounded-xl hover:brightness-110"><i class="fa-solid fa-plus ml-1"></i> أضف هاتفاً</button>
    </div>
    ${State.watchlist.length ? `<div class="grid md:grid-cols-2 gap-3">${State.watchlist.map(watchCard).join('')}</div>`
      : `<div class="card p-10 text-center text-slate-400"><i class="fa-solid fa-star text-3xl mb-3"></i><p>قائمتك فارغة. أضف هاتفاً لتبدأ المراقبة.</p></div>`}`;

  $('#add-watch-btn')?.addEventListener('click', openAddWatch);
}

function watchCard(w) {
  const p = State.phonesById[w.phone_id];
  if (!p) return '';
  const offers = (State.offersByPhone[w.phone_id] || []).slice().sort((a, b) => a.current_price - b.current_price);
  const best = offers[0];
  const d = best ? RSPM.evaluateOffer(best, p, w) : null;
  const progress = best ? Math.min(100, Math.round((w.target_price / best.current_price) * 100)) : 0;
  return `
  <div class="card p-4">
    <div class="flex items-start gap-3">
      <img src="${p.image}" class="w-16 h-16 rounded-xl object-cover bg-white/10" onerror="this.style.visibility='hidden'">
      <div class="flex-1 min-w-0">
        <div class="flex items-start justify-between gap-2">
          <p class="font-bold leading-tight">${p.name}</p>
          <button class="del-watch text-slate-500 hover:text-danger" data-id="${w.id}"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <p class="text-[11px] text-slate-400 mt-0.5">${p.spec_summary}</p>
        <div class="flex items-center gap-2 mt-2 text-xs">
          <span class="text-slate-400">هدفك:</span>
          <span class="font-bold text-brand">${fmt(w.target_price)} ﷼</span>
          ${w.notify_below_min ? '<span class="text-[10px] bg-deal/15 text-deal px-1.5 py-0.5 rounded">+ تنبيه أرخص سعر</span>' : ''}
        </div>
      </div>
    </div>
    <div class="mt-3 grid grid-cols-4 gap-1.5">
      ${['amazon','jarir','noon','extra'].map(sk => {
        const o = offers.find(x => x.store_key === sk);
        return `<div class="text-center rounded-lg bg-white/5 p-1.5">
          <p class="store-badge store-${sk} block mb-1">${store(sk)}</p>
          ${o ? `<p class="text-sm font-bold ${o===best?'text-deal':''}">${fmt(o.current_price)}</p>${!o.in_stock?'<p class="text-[9px] text-danger">نفد</p>':''}` : '<p class="text-xs text-slate-600">—</p>'}
        </div>`;
      }).join('')}
    </div>
    ${d ? `<div class="mt-3 flex items-center justify-between">
      <span class="verdict-${d.verdictClass} text-xs px-2 py-1 rounded">${d.verdict}${d.belowTarget?' • تحت هدفك':''}</span>
      <a href="${best.product_url}" target="_blank" rel="noopener" class="text-xs bg-brand text-ink font-bold px-3 py-1.5 rounded-lg"><i class="fa-solid fa-cart-shopping ml-1"></i> اشترِ من ${store(best.store_key)}</a>
    </div>` : ''}
    <div class="severity-bar mt-2"><div class="severity-fill" style="width:${progress}%"></div></div>
  </div>`;
}

function openAddWatch() {
  const notWatched = State.phones.filter(p => !State.watchedIds.has(p.id));
  const html = `
    <div class="p-5">
      <div class="flex items-center justify-between mb-4">
        <h3 class="font-black text-lg">إضافة هاتف للمراقبة</h3>
        <button class="close-modal w-9 h-9 rounded-lg bg-white/5 grid place-items-center"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <label class="text-sm text-slate-300">اختر الهاتف</label>
      <select id="w-phone" class="w-full mt-1 mb-3 bg-ink border border-white/10 rounded-xl px-3 py-2.5 text-sm">
        ${notWatched.map(p => `<option value="${p.id}">${p.name}</option>`).join('') || '<option>كل الهواتف مُراقَبة</option>'}
      </select>
      <label class="text-sm text-slate-300">السعر المستهدف (﷼)</label>
      <input id="w-target" type="number" placeholder="مثال: 4300" class="w-full mt-1 mb-3 bg-ink border border-white/10 rounded-xl px-3 py-2.5 text-sm">
      <label class="flex items-center gap-2 text-sm text-slate-300 mb-4">
        <input id="w-min" type="checkbox" checked class="w-4 h-4 accent-brand"> نبّهني أيضاً عند نزوله عن أرخص سعر تاريخي
      </label>
      <button id="w-save" class="w-full bg-brand text-ink font-bold py-2.5 rounded-xl hover:brightness-110">حفظ وبدء المراقبة</button>
    </div>`;
  showModal(html);
  $('#w-save').addEventListener('click', async () => {
    const pid = $('#w-phone').value;
    const target = parseFloat($('#w-target').value) || Math.round((State.phonesById[pid]?.reference_price || 1000) * 0.9);
    const row = { id: 'wl-' + Math.random().toString(36).slice(2, 8), phone_id: pid, target_price: target, notify_below_min: $('#w-min').checked, created_at_note: 'أُضيف يدوياً' };
    try {
      const saved = await api('tables/watchlist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(row) });
      State.watchlist.push(saved); State.watchedIds.add(pid);
      closeModal(); renderWatchlist();
      await runMarketScan(true); renderAlertsDrawer(); renderDashboard();
    } catch (e) { alert('تعذّر الحفظ'); }
  });
}

/* ============================================================
 * كل الهواتف (السوق)
 * ============================================================ */
function renderMarket() {
  const panel = $('#tab-market');
  panel.innerHTML = `
    <div class="card p-4 flex items-center gap-3 flex-wrap">
      <div class="relative flex-1 min-w-[200px]">
        <i class="fa-solid fa-magnifying-glass absolute right-3 top-1/2 -translate-y-1/2 text-slate-500"></i>
        <input id="market-search" placeholder="ابحث عن هاتف..." class="w-full bg-ink border border-white/10 rounded-xl pr-10 pl-3 py-2.5 text-sm">
      </div>
      <select id="market-sort" class="bg-ink border border-white/10 rounded-xl px-3 py-2.5 text-sm">
        <option value="deal">الأعلى خصماً</option>
        <option value="price-asc">الأرخص</option>
        <option value="price-desc">الأغلى</option>
        <option value="rating">الأعلى تقييماً</option>
      </select>
    </div>
    <div id="market-grid" class="grid sm:grid-cols-2 lg:grid-cols-3 gap-3"></div>`;

  const draw = () => {
    const q = ($('#market-search').value || '').trim();
    const sort = $('#market-sort').value;
    let rows = State.phones.map(p => {
      const best = RSPM.bestOffer(State.offersByPhone[p.id] || []);
      const real = best ? RSPM.realDiscountPercent(best) : 0;
      return { p, best, real };
    }).filter(r => r.best);
    if (q) rows = rows.filter(r => (r.p.name + r.p.brand).toLowerCase().includes(q.toLowerCase()));
    rows.sort((a, b) => {
      if (sort === 'deal') return b.real - a.real;
      if (sort === 'price-asc') return a.best.current_price - b.best.current_price;
      if (sort === 'price-desc') return b.best.current_price - a.best.current_price;
      if (sort === 'rating') return (b.p.rating || 0) - (a.p.rating || 0);
      return 0;
    });
    $('#market-grid').innerHTML = rows.map(r => marketCard(r)).join('') || '<p class="text-slate-400 col-span-full text-center py-8">لا نتائج.</p>';
  };
  draw();
  $('#market-search').addEventListener('input', draw);
  $('#market-sort').addEventListener('change', draw);
}

function marketCard({ p, best, real }) {
  const watched = State.watchedIds.has(p.id);
  return `
  <div class="card card-hover p-4 cursor-pointer" onclick="openPhone('${p.id}')">
    <div class="flex gap-3">
      <img src="${p.image}" class="w-20 h-20 rounded-xl object-cover bg-white/10" onerror="this.style.visibility='hidden'">
      <div class="flex-1 min-w-0">
        <p class="font-bold text-sm leading-tight">${p.name}</p>
        <p class="text-[11px] text-slate-400 mt-0.5">${p.storage} • ${p.ram}</p>
        <div class="flex items-center gap-1 mt-1 text-gold text-xs">
          <i class="fa-solid fa-star"></i><span class="text-slate-300">${p.rating}</span>
          ${watched ? '<span class="text-[10px] bg-brand/20 text-brand px-1.5 py-0.5 rounded mr-1">مراقَب</span>' : ''}
        </div>
      </div>
    </div>
    <div class="flex items-end justify-between mt-3">
      <div>
        <p class="text-[11px] text-slate-400">أرخص عرض • <span class="store-badge store-${best.store_key}">${store(best.store_key)}</span></p>
        <p class="text-xl font-black">${fmt(best.current_price)} <span class="text-xs text-slate-400">﷼</span></p>
      </div>
      ${real >= 15 ? `<span class="verdict-${real>=40?'deal':'good'} text-xs px-2 py-1 rounded font-bold">-${Math.round(real)}%</span>` : ''}
    </div>
  </div>`;
}

/* ============================================================
 * نافذة تفاصيل الهاتف + رسم تاريخ السعر
 * ============================================================ */
function openPhone(pid) {
  const p = State.phonesById[pid];
  const offers = (State.offersByPhone[pid] || []).slice().sort((a, b) => a.current_price - b.current_price);
  const best = offers[0];
  const w = State.watchlist.find(x => x.phone_id === pid);

  const rows = offers.map(o => {
    const f = RSPM.detectFakeDiscount(o);
    const d = RSPM.evaluateOffer(o, p, w);
    return `
    <tr class="border-b border-white/5">
      <td class="py-2"><span class="store-badge store-${o.store_key}">${store(o.store_key)}</span></td>
      <td class="py-2 font-bold ${o===best?'text-deal':''}">${fmt(o.current_price)} ﷼ ${o===best?'<i class="fa-solid fa-crown text-gold text-[10px]"></i>':''}</td>
      <td class="py-2 text-slate-400 text-xs line-through">${fmt(o.listed_original_price)}</td>
      <td class="py-2"><span class="verdict-${d.verdictClass} text-[10px] px-1.5 py-0.5 rounded">${d.verdict}</span></td>
      <td class="py-2 text-left">${o.in_stock ? `<a href="${o.product_url}" target="_blank" rel="noopener" class="text-brand hover:underline text-xs font-bold">شراء <i class="fa-solid fa-arrow-up-left-from-square text-[9px]"></i></a>` : '<span class="text-danger text-xs">نفد</span>'}</td>
    </tr>`;
  }).join('');

  const html = `
    <div class="p-5">
      <div class="flex items-start justify-between mb-4">
        <div class="flex gap-3">
          <img src="${p.image}" class="w-20 h-20 rounded-xl object-cover bg-white/10" onerror="this.style.visibility='hidden'">
          <div>
            <h3 class="font-black text-lg leading-tight">${p.name}</h3>
            <p class="text-xs text-slate-400 mt-1">${p.spec_summary}</p>
            <div class="flex items-center gap-2 mt-1 text-xs"><i class="fa-solid fa-star text-gold"></i>${p.rating} • ${p.storage} • ${p.ram}</div>
          </div>
        </div>
        <button class="close-modal w-9 h-9 rounded-lg bg-white/5 grid place-items-center"><i class="fa-solid fa-xmark"></i></button>
      </div>

      <div class="grid grid-cols-3 gap-2 mb-4">
        <div class="card p-3 text-center"><p class="text-[10px] text-slate-400">أرخص الآن</p><p class="font-black text-deal">${fmt(best.current_price)}</p></div>
        <div class="card p-3 text-center"><p class="text-[10px] text-slate-400">أرخص تاريخياً</p><p class="font-black">${fmt(best.true_min_price)}</p></div>
        <div class="card p-3 text-center"><p class="text-[10px] text-slate-400">متوسط 90 يوم</p><p class="font-black text-slate-300">${fmt(best.median_price_90d)}</p></div>
      </div>

      <div class="card p-3 mb-4">
        <p class="text-xs font-bold mb-2"><i class="fa-solid fa-chart-line text-brand ml-1"></i> تاريخ السعر (90 يوماً) — أساس كشف الخصم الحقيقي</p>
        <div style="height:200px"><canvas id="histChart"></canvas></div>
      </div>

      <p class="text-xs font-bold mb-2"><i class="fa-solid fa-store ml-1"></i> مقارنة المتاجر</p>
      <table class="w-full text-sm">
        <thead><tr class="text-[11px] text-slate-500 text-right"><th class="pb-1">المتجر</th><th>السعر</th><th>معلن</th><th>الحكم</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>

      <div class="mt-4">
        ${w ? '<p class="text-center text-xs text-brand"><i class="fa-solid fa-check ml-1"></i>هذا الهاتف في قائمة مراقبتك</p>'
          : `<button id="quick-watch" data-pid="${pid}" class="w-full bg-white/5 hover:bg-brand hover:text-ink text-brand border border-brand/30 font-bold py-2.5 rounded-xl transition"><i class="fa-solid fa-star ml-1"></i> أضف لقائمة المراقبة</button>`}
      </div>
    </div>`;
  showModal(html);
  drawHistChart(pid, best);
  $('#quick-watch')?.addEventListener('click', async (e) => {
    const id = e.currentTarget.dataset.pid;
    const target = Math.round((State.phonesById[id].reference_price) * 0.9);
    const row = { id: 'wl-' + Math.random().toString(36).slice(2, 8), phone_id: id, target_price: target, notify_below_min: true, created_at_note: 'من النافذة' };
    const saved = await api('tables/watchlist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(row) });
    State.watchlist.push(saved); State.watchedIds.add(id);
    closeModal(); renderWatchlist(); renderMarket(); renderDashboard();
    await runMarketScan(true); renderAlertsDrawer();
  });
}

let histChart;
// نولّد منحنى تاريخي واقعي من المتوسط والأرخص والسعر الحالي (تمثيل بصري لمصدر البيانات)
function drawHistChart(pid, best) {
  const ctx = $('#histChart'); if (!ctx) return;
  const days = 90;
  const labels = [], data = [];
  const median = best.median_price_90d, low = best.true_min_price, cur = best.current_price, high = best.listed_original_price;
  // بذرة ثابتة لكل هاتف حتى لا يتغير المنحنى بين الفتحات
  let seed = pid.split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  for (let i = days; i >= 0; i--) {
    labels.push(i === 0 ? 'اليوم' : `-${i}ي`);
    let v;
    if (i === 0) v = cur;
    else {
      const wobble = (rnd() - 0.5) * (high - low) * 0.35;
      v = median + wobble;
      if (i < 10) v = median + (cur - median) * ((10 - i) / 10) + wobble * 0.4; // انحدار نحو السعر الحالي
      v = Math.max(low * 0.98, Math.min(high, v));
    }
    data.push(Math.round(v));
  }
  if (histChart) histChart.destroy();
  histChart = new Chart(ctx, {
    type: 'line',
    data: { labels, datasets: [
      { label: 'السعر', data, borderColor: '#00d4a0', backgroundColor: 'rgba(0,212,160,.12)', fill: true, tension: .35, pointRadius: 0, borderWidth: 2 },
      { label: 'متوسط 90 يوم', data: labels.map(() => median), borderColor: '#f59e0b', borderDash: [5,4], pointRadius: 0, borderWidth: 1.5 },
    ]},
    options: { responsive: true, maintainAspectRatio: false,
      plugins: { legend: { labels: { color: '#94a3b8', boxWidth: 12, font: { size: 10 } } } },
      scales: { x: { ticks: { color: '#64748b', maxTicksLimit: 6, font: { size: 9 } }, grid: { display: false } },
                y: { ticks: { color: '#94a3b8', font: { size: 10 } }, grid: { color: 'rgba(255,255,255,.05)' } } } },
  });
}

/* ---------- المودال العام ---------- */
function showModal(html) {
  $('#modal-content').innerHTML = html;
  $('#phone-modal').classList.remove('hidden');
  $$('.close-modal').forEach(b => b.addEventListener('click', closeModal));
}
function closeModal() { $('#phone-modal').classList.add('hidden'); if (histChart) { histChart.destroy(); histChart = null; } }

/* ---------- التبويبات ---------- */
function switchTab(name) {
  $$('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab-panel').forEach(p => p.classList.add('hidden'));
  $('#tab-' + name).classList.remove('hidden');
  if (name === 'dashboard') renderDashboard();
  if (name === 'radar') renderRadar();
  if (name === 'watchlist') renderWatchlist();
  if (name === 'market') renderMarket();
}

/* ---------- درج التنبيهات فتح/إغلاق ---------- */
function openAlerts() {
  $('#alerts-overlay').classList.remove('hidden');
  requestAnimationFrame(() => $('#alerts-drawer').style.transform = 'translateX(0)');
  renderAlertsDrawer();
}
function closeAlertsDrawer() {
  $('#alerts-drawer').style.transform = 'translateX(-100%)';
  setTimeout(() => $('#alerts-overlay').classList.add('hidden'), 300);
}

/* ---------- التهيئة ---------- */
async function init() {
  try {
    await loadAll();
    // فحص أولي صامت لتوليد التنبيهات إن لم تكن موجودة
    if (!State.alerts.length) await runMarketScan(false);
  } catch (e) {
    console.error(e);
    $('#loading').innerHTML = '<p class="text-danger">تعذّر تحميل البيانات. حدّث الصفحة.</p>';
    return;
  }
  $('#loading').classList.add('hidden');
  switchTab('dashboard');
  renderAlertsDrawer();

  // الأحداث
  $$('.tab-btn').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  $('#bell-btn').addEventListener('click', openAlerts);
  $('#close-alerts').addEventListener('click', closeAlertsDrawer);
  $('#alerts-backdrop').addEventListener('click', closeAlertsDrawer);
  $('#modal-backdrop').addEventListener('click', closeModal);

  const scan = async (btn) => {
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> يفحص...'; }
    const n = await runMarketScan(true);
    renderAlertsDrawer();
    switchTab($$('.tab-btn.active')[0]?.dataset.tab || 'dashboard');
    if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-satellite-dish"></i> افحص السوق'; }
  };
  $('#scan-btn').addEventListener('click', () => scan($('#scan-btn')));
  $('#scan-fab').addEventListener('click', () => scan($('#scan-fab')));

  // تفويض أحداث الدرج والقوائم
  document.addEventListener('click', async (e) => {
    const del = e.target.closest('.del-alert');
    if (del) {
      await api('tables/alerts/' + del.dataset.id, { method: 'DELETE' });
      State.alerts = State.alerts.filter(a => a.id !== del.dataset.id);
      renderAlertsDrawer(); return;
    }
    const dw = e.target.closest('.del-watch');
    if (dw) {
      await api('tables/watchlist/' + dw.dataset.id, { method: 'DELETE' });
      const rec = State.watchlist.find(w => w.id === dw.dataset.id);
      State.watchlist = State.watchlist.filter(w => w.id !== dw.dataset.id);
      if (rec) State.watchedIds.delete(rec.phone_id);
      renderWatchlist(); renderDashboard(); return;
    }
  });

  $('#mark-all-read').addEventListener('click', async () => {
    for (const a of State.alerts.filter(x => !x.is_read)) {
      a.is_read = true;
      try { await api('tables/alerts/' + a.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ is_read: true }) }); } catch (_) {}
    }
    renderAlertsDrawer();
  });
}

window.openPhone = openPhone;
window.switchTab = switchTab;
document.addEventListener('DOMContentLoaded', init);
