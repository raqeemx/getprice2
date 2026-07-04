/* ============================================================
 * محرّك القرار — "العقل"
 * السعر عين، المحرك عقل. يحلّل كل عرض ويقرّر:
 *  - هل الخصم حقيقي أم وهمي؟ (بالرجوع لتاريخ السعر لا للسعر المعلن)
 *  - هل وصل السعر تحت هدف المستخدم؟
 *  - هل هو أرخص سعر تاريخي جديد؟
 *  - هل هو فرصة كبيرة تستحق الانتباه تلقائياً؟
 * ============================================================ */

const RSPM = {
  STORE_NAMES: { amazon: 'أمازون', jarir: 'جرير', noon: 'نون', extra: 'إكسترا' },
  STORE_COLORS: { amazon: '#ff9900', jarir: '#e4002b', noon: '#feee00', extra: '#00447c' },

  // العتبات التي يستخدمها العقل
  AUTO_DEAL_THRESHOLD: 40,     // نسبة الخصم الحقيقي التي تُعتبر "فرصة تلقائية" تستحق تنبيهاً
  FAKE_TOLERANCE: 3,           // % من التذبذب المسموح قبل اعتبار الخصم وهمياً
  fmt(n) { return new Intl.NumberFormat('ar-SA').format(Math.round(n)); },

  /**
   * الأساس المرجعي الصادق للسعر = أعلى قيمة موثوقة بين:
   *  - متوسط السعر خلال 90 يوماً (median_price_90d)
   * لأن السعر "الأصلي المعلن" من المتجر قابل للتلاعب.
   * نستخدم المتوسط الحقيقي كمرجع لحساب الخصم الحقيقي.
   */
  realBaseline(offer) {
    // نعتمد المتوسط التاريخي كمرجع صادق
    return offer.median_price_90d || offer.listed_original_price || offer.current_price;
  },

  // نسبة الخصم الحقيقية (مقارنة بالمتوسط التاريخي، وليس السعر المعلن)
  realDiscountPercent(offer) {
    const base = this.realBaseline(offer);
    if (!base || base <= 0) return 0;
    return ((base - offer.current_price) / base) * 100;
  },

  // نسبة الخصم المعلنة من المتجر (قد تكون وهمية)
  advertisedDiscountPercent(offer) {
    const base = offer.listed_original_price || offer.current_price;
    if (!base || base <= 0) return 0;
    return ((base - offer.current_price) / base) * 100;
  },

  /**
   * كشف الخصم الوهمي:
   * إذا كان السعر "الأصلي المعلن" أعلى بكثير من المتوسط التاريخي الحقيقي،
   * فهذا يعني أن المتجر ضخّم السعر الأصلي ليبدو الخصم أكبر مما هو.
   * كما نكشف الحالة التي يكون فيها "الخصم" لا يخفض السعر فعلياً تحت المتوسط.
   */
  detectFakeDiscount(offer) {
    const advertised = this.advertisedDiscountPercent(offer);
    const real = this.realDiscountPercent(offer);
    const base = this.realBaseline(offer);
    const inflation = ((offer.listed_original_price - base) / base) * 100;

    // خصم معلن كبير لكن الخصم الحقيقي ضعيف أو معدوم
    const isFake =
      (advertised >= 15 && real < advertised - 15) ||   // فجوة كبيرة بين المعلن والحقيقي
      (offer.current_price >= base - (base * this.FAKE_TOLERANCE / 100)); // السعر ليس أرخص فعلاً من المتوسط

    return {
      isFake,
      advertised,
      real,
      inflation,                      // نسبة تضخيم السعر الأصلي
      base,
    };
  },

  /**
   * الحكم الشامل على عرض واحد لهاتف مراقَب.
   * يُرجع كائن قرار كامل جاهز للتنبيه.
   */
  evaluateOffer(offer, phone, watch) {
    const fake = this.detectFakeDiscount(offer);
    const real = fake.real;
    const isNewLow = offer.current_price < offer.true_min_price;
    const belowTarget = watch && watch.target_price && offer.current_price <= watch.target_price;

    let verdict = 'عادي';
    let verdictClass = 'normal';
    let reasons = [];
    let alertType = null;
    let severity = Math.max(0, Math.min(100, Math.round(real * 1.6)));

    if (fake.isFake) {
      verdict = 'خصم وهمي';
      verdictClass = 'fake';
      reasons.push(`المتجر يعلن خصم ${Math.round(fake.advertised)}% لكن السعر الحقيقي لم ينخفض إلا ${Math.round(real)}% عن متوسط 90 يوماً. السعر الأصلي مُضخّم بنسبة ~${Math.round(fake.inflation)}%.`);
      alertType = 'fake_discount';
      severity = 10;
    } else if (real >= this.AUTO_DEAL_THRESHOLD) {
      verdict = 'صفقة قوية';
      verdictClass = 'deal';
      reasons.push(`خصم حقيقي ${Math.round(real)}% مقارنة بمتوسط السعر التاريخي (${this.fmt(fake.base)} ﷼).`);
    } else if (real >= 15) {
      verdict = 'خصم جيد';
      verdictClass = 'good';
      reasons.push(`انخفاض حقيقي ${Math.round(real)}% عن المتوسط التاريخي.`);
    }

    if (belowTarget) {
      reasons.push(`السعر (${this.fmt(offer.current_price)} ﷼) نزل تحت هدفك (${this.fmt(watch.target_price)} ﷼).`);
      if (!alertType || alertType === 'fake_discount') alertType = 'target_hit';
      severity = Math.max(severity, 70);
    }
    if (isNewLow && watch && watch.notify_below_min) {
      reasons.push(`سعر جديد هو الأرخص تاريخياً (أقل من ${this.fmt(offer.true_min_price)} ﷼ سابقاً).`);
      if (!alertType || alertType === 'target_hit') alertType = 'new_low';
      severity = Math.max(severity, 85);
    }

    return {
      offer, phone, watch,
      real, fake, isNewLow, belowTarget,
      verdict, verdictClass, reasons, alertType, severity,
    };
  },

  /**
   * اكتشاف الفرص التلقائي — "العقل" يمسح كل الهواتف (حتى غير المراقَبة)
   * ويلتقط أي خصم حقيقي ≥ العتبة، لأنه قد يغيّر قرار الشراء.
   */
  discoverAutoDeals(offers, phonesById, watchedIds) {
    const deals = [];
    offers.forEach(offer => {
      if (!offer.in_stock) return;
      const fake = this.detectFakeDiscount(offer);
      if (fake.isFake) return;
      const real = fake.real;
      if (real >= this.AUTO_DEAL_THRESHOLD) {
        deals.push({
          offer,
          phone: phonesById[offer.phone_id],
          real,
          base: fake.base,
          isWatched: watchedIds.has(offer.phone_id),
          severity: Math.min(100, Math.round(real * 1.6)),
        });
      }
    });
    return deals.sort((a, b) => b.real - a.real);
  },

  // أفضل (أرخص) عرض لهاتف عبر كل المتاجر
  bestOffer(offers) {
    const inStock = offers.filter(o => o.in_stock);
    const pool = inStock.length ? inStock : offers;
    return pool.reduce((best, o) => (!best || o.current_price < best.current_price) ? o : best, null);
  },
};

if (typeof module !== 'undefined') module.exports = RSPM;
