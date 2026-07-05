import { chromium } from 'playwright';
import { createClient } from '@supabase/supabase-js';
import 'dotenv/config';

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// خرائط انتقاء السعر لكل متجر (محددات CSS قابلة للتعديل عند تغيّر تصميم الموقع)
const SELECTORS = {
  amazon: { price: '.a-price .a-offscreen', stock: '#availability' },
  jarir:  { price: '.price, .product-price', stock: '.stock-status' },
  noon:   { price: '[data-qa="pdp-price-current"], .priceNow', stock: '.stockText' },
  extra:  { price: '.product-price-amount, .price', stock: '.availability' }
};

function parsePrice(txt) {
  if (!txt) return null;
  const n = parseFloat(txt.replace(/[^\d.]/g, ''));
  return isNaN(n) ? null : n;
}

async function scrapeStore(browser, store, url) {
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (compatible; PriceWatcherBot/1.0)',
    locale: 'ar-SA'
  });
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2000);
    const sel = SELECTORS[store];
    const priceText = await page.locator(sel.price).first().textContent().catch(() => null);
    const stockText = await page.locator(sel.stock).first().textContent().catch(() => '');
    return {
      price: parsePrice(priceText),
      in_stock: !/نفد|غير متوفر|out of stock/i.test(stockText || '')
    };
  } finally {
    await ctx.close();
  }
}

async function updateMedian(phone_id, store_key) {
  // متوسط 90 يوماً = الأساس الصادق لكشف الخصم الحقيقي
  const since = new Date(Date.now() - 90 * 864e5).toISOString();
  const { data } = await db.from('price_history')
    .select('price').eq('phone_id', phone_id).eq('store_key', store_key)
    .gte('recorded_at', since);
  const prices = (data || []).map(r => Number(r.price)).sort((a, b) => a - b);
  if (!prices.length) return {};
  const median = prices[Math.floor(prices.length / 2)];
  const min = prices[0];
  return { median_price_90d: median, true_min_price: min };
}

export async function collectAll() {
  const { data: offers } = await db.from('offers').select('*');
  const browser = await chromium.launch({ headless: true });
  console.log(`👁️ العين: بدء جمع ${offers.length} عرض...`);

  for (const o of offers) {
    try {
      const res = await scrapeStore(browser, o.store_key, o.product_url);
      if (res.price) {
        // 1) سجّل في التاريخ
        await db.from('price_history').insert({
          phone_id: o.phone_id, store_key: o.store_key, price: res.price
        });
        // 2) حدّث المتوسط والأرخص تاريخياً
        const stats = await updateMedian(o.phone_id, o.store_key);
        // 3) حدّث العرض الحالي
        await db.from('offers').update({
          current_price: res.price,
          in_stock: res.in_stock,
          last_checked: new Date().toISOString(),
          ...stats
        }).eq('id', o.id);
        console.log(`  ✓ ${o.store_key} | ${o.phone_id} = ${res.price}`);
      }
      await new Promise(r => setTimeout(r, 3000 + Math.random() * 4000)); // تأخير مؤدّب
    } catch (e) {
      console.warn(`  ✗ فشل ${o.store_key} ${o.phone_id}:`, e.message);
    }
  }
  await browser.close();
  console.log('👁️ العين: انتهى الجمع.');
}

if (import.meta.url === `file://${process.argv[1]}`) collectAll();
