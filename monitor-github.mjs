import fs from "node:fs";
import path from "node:path";

const JOURNAL_PATH = path.resolve(process.cwd(), "data", "journal.json");
const KG_FACTOR = 32.1507;

// Targets in $/oz (1 kg = 32.1507 oz)
const PROFIT_DAILY_12_OZ = 0.37;  // +$12/kg (smaller daily move)
const PROFIT_DAILY_29_OZ = 0.90;  // +$29/kg (full daily target)
const PROFIT_WEEKLY_45_OZ = 1.40; // +$45/kg (standard weekly TP1)
const PROFIT_WEEKLY_75_OZ = 2.35; // +$75/kg (standard weekly TP2)

// Anti-spam cooldowns & spacing
const DAILY_COOLDOWN_MS = 2 * 60 * 60 * 1000;   // 2 hr
const WEEKLY_COOLDOWN_MS = 8 * 60 * 60 * 1000;  // 8 hr
const MIN_GAP_DAILY = 0.35;
const MIN_GAP_WEEKLY = 0.85;

// USD High-Impact News blackout (±35 min)
const NEWS_VETO_MS = 35 * 60 * 1000;
const NEWS_CACHE_TTL_MS = 30 * 60 * 1000; // Refresh every 30 min so Actual updates quickly!

function getBaghdadNow() { return new Date(Date.now() + 3 * 3600 * 1000); }
function getBaghdadDateStr() { return getBaghdadNow().toISOString().slice(0, 10); }
function getBaghdadTimeStr() { return getBaghdadNow().toISOString().slice(11, 16); }
function getBaghdadHour() { return getBaghdadNow().getUTCHours(); }
function getBaghdadMinute() { return getBaghdadNow().getUTCMinutes(); }
function getBaghdadDayOfWeek() { return getBaghdadNow().getUTCDay(); }
function getBaghdadWeekKey() {
  const d = getBaghdadNow();
  const jan1 = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const days = Math.floor((d - jan1) / 86400000);
  const wk = Math.ceil((days + jan1.getUTCDay() + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(wk).padStart(2, "0")}`;
}
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

// ---------- LIVE SPOT & MULTI-TIMEFRAME CANDLES ----------

async function fetchLiveSilverPrice() {
  const sources = [
    async () => {
      const r = await fetchWithTimeout("https://api.gold-api.com/price/XAG");
      const d = await r.json();
      return d && typeof d.price === "number" && d.price > 10 ? d.price : null;
    },
    async () => {
      const r = await fetchWithTimeout("https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAG/USD");
      const d = await r.json();
      const p = d?.[0]?.spreadProfilePrices?.[0];
      return p && typeof p.bid === "number" && typeof p.ask === "number" ? (p.bid + p.ask) / 2 : null;
    }
  ];
  for (const fn of sources) {
    try {
      const val = await fn();
      if (val && val > 10) return +val.toFixed(2);
    } catch {}
  }
  return null;
}

async function fetchYahooCandles(interval, range) {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/SI=F?interval=${interval}&range=${range}`;
    const r = await fetchWithTimeout(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) return null;
    const d = await r.json();
    const res = d?.chart?.result?.[0];
    const q = res?.indicators?.quote?.[0];
    const ts = res?.timestamp;
    if (!q || !ts || ts.length < 20) return null;
    const out = [];
    for (let i = 0; i < ts.length; i++) {
      const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
      if (o == null || h == null || l == null || c == null) continue;
      out.push({ t: ts[i] * 1000, o: +o, h: +h, l: +l, c: +c });
    }
    return out.length >= 20 ? out : null;
  } catch { return null; }
}

function alignCandlesToSpot(candles, spot) {
  if (!candles || candles.length === 0 || !spot) return { candles, basis: 0 };
  const rawBasis = spot - candles[candles.length - 1].c;
  const basis = Math.abs(rawBasis) <= 2.50 ? +rawBasis.toFixed(4) : 0;
  if (basis === 0) return { candles, basis: 0 };
  return {
    basis,
    candles: candles.map(x => ({
      t: x.t, o: +(x.o + basis).toFixed(4), h: +(x.h + basis).toFixed(4),
      l: +(x.l + basis).toFixed(4), c: +(x.c + basis).toFixed(4)
    }))
  };
}

function resampleTo4H(candles1h) {
  if (!candles1h || candles1h.length < 8) return [];
  const buckets = new Map();
  const ms4h = 4 * 3600 * 1000;
  for (const c of candles1h) {
    const k = Math.floor(c.t / ms4h) * ms4h;
    const prev = buckets.get(k);
    if (!prev) buckets.set(k, { t: k, o: c.o, h: c.h, l: c.l, c: c.c });
    else { prev.h = Math.max(prev.h, c.h); prev.l = Math.min(prev.l, c.l); prev.c = c.c; }
  }
  return Array.from(buckets.values()).sort((a, b) => a.t - b.t);
}

// ---------- INDICATORS & CONFIRMATION CANDLE ENGINE ----------

function calcEMA(values, period) {
  if (!values || values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
  return ema;
}

function calcRSI(closes, period = 14) {
  if (!closes || closes.length <= period) return 50;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + (gains / period) / (losses / period));
}

function calcATR(candles, period = 14) {
  if (!candles || candles.length < period + 2) return null;
  const end = candles.length - 1;
  const start = Math.max(1, end - period);
  let sum = 0, count = 0;
  for (let i = start; i < end; i++) {
    const cur = candles[i], prev = candles[i - 1];
    sum += Math.max(cur.h - cur.l, Math.abs(cur.h - prev.c), Math.abs(cur.l - prev.c));
    count++;
  }
  return count > 0 ? +(sum / count).toFixed(4) : null;
}

function inspectCandle(candles) {
  if (!candles || candles.length < 5) {
    return { bullish: false, bearish: false, strongGreen: false, strongRed: false, breakoutUp: false, breakdownDown: false, nameKu: "داتا بەس نییە", simpleKu: "هێشتا داتای تەواو نییە." };
  }
  const c = candles[candles.length - 2];  // last CLOSED candle
  const p = candles[candles.length - 3];
  const p2 = candles[candles.length - 4];

  const body = Math.abs(c.c - c.o);
  const range = Math.max(c.h - c.l, 0.0001);
  const upperWick = c.h - Math.max(c.o, c.c);
  const lowerWick = Math.min(c.o, c.c) - c.l;
  const isGreen = c.c > c.o, isRed = c.c < c.o;

  const isHammer = lowerWick >= body * 1.5 && lowerWick >= range * 0.45 && upperWick <= range * 0.25;
  const isShootingStar = upperWick >= body * 1.5 && upperWick >= range * 0.45 && lowerWick <= range * 0.25;
  const isBullEngulf = isGreen && p.c < p.o && c.c > p.o && c.o <= p.c;
  const isBearEngulf = isRed && p.c > p.o && c.c < p.o && c.o >= p.c;
  const strongGreen = isGreen && body >= range * 0.55;
  const strongRed = isRed && body >= range * 0.55;
  const breakoutUp = strongGreen && c.c > Math.max(p.h, p2.h);
  const breakdownDown = strongRed && c.c < Math.min(p.l, p2.l);
  const greenConfirm = isGreen && c.c > p.c && lowerWick >= upperWick;
  const redConfirm = isRed && c.c < p.c && upperWick >= lowerWick;

  let nameKu = "کاندڵی بێلایان";
  let simpleKu = "لەم کاندڵەدا هێزی کڕیار و فرۆشیار یەکسانە — باشترە چاوەڕێی کۆنفێرمەیشن بیت.";
  if (breakoutUp) { nameKu = "شکاندنی بەهێزی سەرەوە (Breakout)"; simpleKu = "کڕیاران دوو لووتکەی پێشوویان بە هێز شکاندووە — هێزی شکان بەرەو سەرەوە زاڵە."; }
  else if (breakdownDown) { nameKu = "شکاندنی بەهێزی خوارەوە (Breakdown)"; simpleKu = "فرۆشیاران دوو بنکەی پێشوویان بە هێز شکاندووە — هێزی شکان بەرەو خوارەوە زاڵە."; }
  else if (isHammer) { nameKu = "چەکووش / ڕەتکردنەوەی خوارەوە"; simpleKu = "فرۆشیاران نرخیان بردە خوارەوە بەڵام کڕیاران بە هێز گەڕاندییانەوە — هێزی گەڕانەوە بۆ سەرەوە."; }
  else if (isBullEngulf) { nameKu = "قوتدانی کڕیاران (Bull Engulf)"; simpleKu = "کاندڵێکی سەوزی گەورە فرۆشیارانی پێشووی داپۆشی — کۆنفێرمەیشنێکی باشە بۆ کڕین."; }
  else if (isShootingStar) { nameKu = "ئەستێرەی دابەزین / ڕەتکردنەوەی سەرەوە"; simpleKu = "نرخ لە سەرەوە ڕەتکرایەوە و گەڕایەوە خوارەوە — هێزی گەڕانەوە بەرەو خوارەوە."; }
  else if (isBearEngulf) { nameKu = "قوتدانی فرۆشیاران (Bear Engulf)"; simpleKu = "کاندڵێکی سووری گەورە کڕیارانی پێشووی داپۆشی — کۆنفێرمەیشنێکی باشە بۆ فرۆشتن."; }
  else if (strongGreen) { nameKu = "کاندڵی سەوزی بەهێز"; simpleKu = "پاڵنانی بەهێزی کڕیاران لەم کاندڵەدا دیارە."; }
  else if (strongRed) { nameKu = "کاندڵی سووری بەهێز"; simpleKu = "فشاری بەهێزی فرۆشیاران لەم کاندڵەدا دیارە."; }
  else if (greenConfirm) { nameKu = "پشتڕاستکردنەوەی سەوز"; simpleKu = "کاندڵی سەوز بەرزتر لە پێشوو داخراوە — نیشانەی ئەرێنی بۆ سەرەوە."; }
  else if (redConfirm) { nameKu = "پشتڕاستکردنەوەی سوور"; simpleKu = "کاندڵی سوور نزمتر لە پێشوو داخراوە — نیشانەی ئەرێنی بۆ خوارەوە."; }

  return {
    bullish: isHammer || isBullEngulf || breakoutUp || (greenConfirm && !isShootingStar),
    bearish: isShootingStar || isBearEngulf || breakdownDown || (redConfirm && !isHammer),
    strongGreen, strongRed, breakoutUp, breakdownDown, nameKu, simpleKu
  };
}

// ---------- TOP 4 CONFLUENT ZONES (2 RESISTANCE + 2 SUPPORT) ----------

function findSwingLevels(candles, lookback = 2, maxLevels = 6) {
  if (!candles || candles.length < lookback * 2 + 5) return [];
  const out = [];
  for (let i = lookback; i < candles.length - 2 - lookback; i++) {
    let hi = true, lo = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (candles[j].h >= candles[i].h) hi = false;
      if (candles[j].l <= candles[i].l) lo = false;
    }
    if (hi) out.push({ price: +candles[i].h.toFixed(2), role: "RESISTANCE" });
    if (lo) out.push({ price: +candles[i].l.toFixed(2), role: "SUPPORT" });
  }
  return out.slice(-maxLevels);
}

function computeDailyPivots(candles1d) {
  if (!candles1d || candles1d.length < 3) return [];
  const p = candles1d[candles1d.length - 2];
  const pp = (p.h + p.l + p.c) / 3;
  return [
    { price: +p.h.toFixed(2), label: "PDH (لووتکەی دوێنێ)" },
    { price: +p.l.toFixed(2), label: "PDL (بنکەی دوێنێ)" },
    { price: +pp.toFixed(2), label: "Pivot (ناوەندی دوێنێ)" },
    { price: +(2 * pp - p.l).toFixed(2), label: "R1 (بەرگریی دوێنێ)" },
    { price: +(2 * pp - p.h).toFixed(2), label: "S1 (پاڵپشتیی دوێنێ)" }
  ];
}

function pickTop4Zones(rawList, half, spot) {
  if (!rawList || rawList.length === 0) return [];
  const sorted = [...rawList].sort((a, b) => a.price - b.price);
  const clusters = [];
  for (const item of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(item.price - last.avg) <= half * 1.6) {
      last.items.push(item);
      last.avg = last.items.reduce((s, x) => s + x.price, 0) / last.items.length;
    } else {
      clusters.push({ items: [item], avg: item.price });
    }
  }
  const merged = clusters.map(cl => {
    const primary = cl.items[0];
    return {
      price: +cl.avg.toFixed(2),
      low: +(cl.avg - half).toFixed(2),
      high: +(cl.avg + half).toFixed(2),
      label: cl.items.length > 1 ? `${primary.label} (+${cl.items.length - 1} بەهێزتر)` : primary.label,
      role: cl.avg >= spot ? "RESISTANCE" : "SUPPORT",
      strength: cl.items.length
    };
  });
  const res = merged.filter(z => z.price >= spot).sort((a, b) => a.price - b.price);
  const sup = merged.filter(z => z.price < spot).sort((a, b) => b.price - a.price);
  const picked = [...res.slice(0, 2), ...sup.slice(0, 2)];
  if (picked.length < 4) {
    const rest = merged.filter(z => !picked.includes(z)).sort((a, b) => b.strength - a.strength || Math.abs(a.price - spot) - Math.abs(b.price - spot));
    for (const z of rest) { if (picked.length >= 4) break; picked.push(z); }
  }
  return picked.map(({ strength, ...z }) => z).sort((a, b) => b.price - a.price);
}

// ---------- DYNAMIC USD ECONOMIC NEWS (WITH ACTUAL VS FORECAST VERDICT) ----------

function parseNumericVal(str) {
  if (!str) return null;
  const cleaned = String(str).replace(/[,%$KMBkmb\s]/g, "");
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

// For most USD indicators (CPI, NFP, PMI, Retail Sales, GDP, ISM): Higher Actual = Stronger USD = Bearish for Silver
// Exception: Jobless Claims / Unemployment Rate: Higher Actual = Weaker USD = Bullish for Silver
function judgeSilverImpact(title, actualStr, forecastStr) {
  if (!actualStr || actualStr === "-" || !forecastStr || forecastStr === "-") return "WAIT";
  const a = parseNumericVal(actualStr);
  const f = parseNumericVal(forecastStr);
  if (a == null || f == null || Math.abs(a - f) < 0.0001) return "NEUTRAL";
  const t = String(title).toLowerCase();
  const higherIsBullishForSilver = t.includes("unemployment") || t.includes("jobless") || t.includes("claims");
  if (higherIsBullishForSilver) return a > f ? "BULLISH" : "BEARISH";
  return a < f ? "BULLISH" : "BEARISH";
}

async function getUsdNews(state) {
  const now = Date.now();
  if (state.newsCache && Array.isArray(state.newsCache.events) && (now - (state.newsCache.fetchedAt || 0)) < NEWS_CACHE_TTL_MS) {
    return state.newsCache.events;
  }
  try {
    const r = await fetchWithTimeout("https://nfs.faireconomy.media/ff_calendar_thisweek.json", { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) return state.newsCache?.events || [];
    const data = await r.json();
    if (!Array.isArray(data)) return state.newsCache?.events || [];
    const events = data
      .filter(ev => ev && ev.country === "USD" && (ev.impact === "High" || ev.impact === "Medium") && ev.date)
      .map(ev => ({
        title: String(ev.title || "USD News"),
        impact: String(ev.impact || "Medium"),
        forecast: ev.forecast ? String(ev.forecast) : "-",
        previous: ev.previous ? String(ev.previous) : "-",
        actual: ev.actual ? String(ev.actual) : "-",
        ts: Date.parse(ev.date)
      }))
      .filter(ev => Number.isFinite(ev.ts))
      .sort((a, b) => a.ts - b.ts);
    state.newsCache = { fetchedAt: now, events };
    return events;
  } catch { return state.newsCache?.events || []; }
}

function isHighImpactNewsNow(events, nowMs = Date.now()) {
  return (events || []).some(ev => ev.impact === "High" && Math.abs(ev.ts - nowMs) <= NEWS_VETO_MS);
}

// ---------- ZONE + CONFIRMATION VERDICT (NO BLIND SIGNALS!) ----------

function evaluateZoneConfirmation(spot, zones, patFast, patSlow, trendCode, opts = {}) {
  const proximity = opts.proximity || 0;
  const requireSlow = opts.requireSlow !== false; // Weekly stays strict (true); Daily uses softer 15m (false)
  const activeZone = (zones || []).find(z => spot >= (z.low - proximity) && spot <= (z.high + proximity)) || null;
  if (!activeZone) {
    return {
      inZone: false,
      activeZone: null,
      verdict: "WAIT",
      verdictKu: "چاوەڕێی گەیشتن بە زۆن بە",
      side: null,
      pct: 0
    };
  }
  const isRes = activeZone.role === "RESISTANCE";
  const isSup = activeZone.role === "SUPPORT";
  const slowBullOk = !requireSlow || patSlow.bullish;
  const slowBearOk = !requireSlow || patSlow.bearish;

  // Rejection (Reversal) vs Breakout/Breakdown inside/near the zone!
  if (isSup) {
    if (patFast.bullish && slowBullOk && trendCode !== "BEARISH") {
      return { inZone: true, activeZone, verdict: "REJECTION_BUY", verdictKu: "هێزی گەڕانەوە بۆ سەرەوە زیاترە (کۆنفێرمەیشنی کڕین ✓)", side: "BUY", pct: requireSlow ? 85 : 78 };
    }
    if (patFast.breakdownDown && slowBearOk) {
      return { inZone: true, activeZone, verdict: "BREAKDOWN_SELL", verdictKu: "هێزی شکان بەرەو خوارەوە زیاترە (کۆنفێرمەیشنی فرۆشتن ✓)", side: "SELL", pct: requireSlow ? 82 : 76 };
    }
    return { inZone: true, activeZone, verdict: "WAIT_CONFIRM", verdictKu: "لە نزیک/ناو زۆنی پاڵپشتیدایە — چاوەڕێی کۆنفێرمەیشنی کاندڵ بە", side: null, pct: 0 };
  }

  if (isRes) {
    if (patFast.bearish && slowBearOk && trendCode !== "BULLISH") {
      return { inZone: true, activeZone, verdict: "REJECTION_SELL", verdictKu: "هێزی گەڕانەوە بۆ خوارەوە زیاترە (کۆنفێرمەیشنی فرۆشتن ✓)", side: "SELL", pct: requireSlow ? 85 : 78 };
    }
    if (patFast.breakoutUp && slowBullOk) {
      return { inZone: true, activeZone, verdict: "BREAKOUT_BUY", verdictKu: "هێزی شکان بەرەو سەرەوە زیاترە (کۆنفێرمەیشنی کڕین ✓)", side: "BUY", pct: requireSlow ? 82 : 76 };
    }
    return { inZone: true, activeZone, verdict: "WAIT_CONFIRM", verdictKu: "لە نزیک/ناو زۆنی بەرگریدایە — چاوەڕێی کۆنفێرمەیشنی کاندڵ بە", side: null, pct: 0 };
  }

  return { inZone: true, activeZone, verdict: "WAIT_CONFIRM", verdictKu: "چاوەڕێی کۆنفێرمەیشنی کاندڵ بە", side: null, pct: 0 };
}

function isCoolingDown(signals, side, spot, cooldownMs, minGap) {
  const now = Date.now();
  return (signals || []).some(s => {
    if (s.side !== side || s.status === "CANCELLED") return false;
    return (s.id && (now - s.id) < cooldownMs) || (Math.abs(s.entry - spot) < minGap && s.status === "PENDING");
  });
}

// ---------- STATS, TELEGRAM REPLY THREADING & REPORTS ----------

function calcStats(list) {
  const total = list.length;
  const hits = list.filter(s => s.status === "HIT").length;
  const cancelled = list.filter(s => s.status === "CANCELLED").length;
  const pending = total - hits - cancelled;
  const closed = hits + cancelled;
  return { total, hits, cancelled, pending, closed, winRate: closed > 0 ? Math.round((hits / closed) * 100) : 0 };
}

async function sendTelegramAlert(text, replyToMessageId = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return null;
  try {
    const payload = { chat_id: chatId, text, parse_mode: "HTML" };
    if (replyToMessageId) {
      payload.reply_to_message_id = replyToMessageId;
      payload.allow_sending_without_reply = true;
    }
    const r = await fetchWithTimeout(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
    });
    const d = await r.json().catch(() => null);
    return d?.result?.message_id ?? null;
  } catch { return null; }
}

async function sendTelegramDocument(filename, htmlContent, caption) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", caption);
    form.append("document", new Blob([htmlContent], { type: "text/html;charset=utf-8" }), filename);
    await fetchWithTimeout(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form });
  } catch {}
}

function buildReportHtml(title, meta, rows, st) {
  const bodyRows = rows.length === 0
    ? `<tr><td colspan="6" style="text-align:center;padding:16px;color:#64748b;">هیچ سیگناڵێک تۆمار نەکراوە.</td></tr>`
    : rows.map(s => `<tr>
      <td>${s.date || ""}</td><td>${s.group}</td><td>${s.time}</td>
      <td>${s.side === "BUY" ? "کڕین BUY" : "فرۆشتن SELL"} (${s.pct}%)</td>
      <td dir="ltr">$${s.entry.toFixed(2)} → $${s.target.toFixed(2)} (${s.profitLabel}) / Stop: $${(s.stopPrice || 0).toFixed(2)}</td>
      <td>${s.status === "HIT" ? `✓ پێکرا ($${(s.hitPrice || s.target).toFixed(2)})` : (s.status === "CANCELLED" ? `✗ هەڵوەشایەوە ($${(s.cancelPrice || s.stopPrice || 0).toFixed(2)})` : "⏳ کراوەیە")}</td>
    </tr>`).join("");
  return `<!DOCTYPE html><html lang="ckb" dir="rtl"><head><meta charset="UTF-8"/><title>${title}</title>
  <style>body{font-family:Tahoma,Arial,sans-serif;padding:24px;color:#0f172a}table{width:100%;border-collapse:collapse;font-size:12px}th,td{border:1px solid #cbd5e1;padding:7px 9px;text-align:right}th{background:#f1f5f9}.btn{background:#0f172a;color:#fff;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;margin-bottom:14px}@media print{.btn{display:none}}</style></head>
  <body><button class="btn" onclick="window.print()">داگرتن / چاپکردن وەک PDF</button>
  <h1>${title}</h1><p>${meta}</p>
  <p><b>سیگناڵ:</b> ${st.total} | <b>✓ پێکرا:</b> ${st.hits} | <b>✗ هەڵوەشاوە:</b> ${st.cancelled} | <b>⏳ کراوە:</b> ${st.pending} | <b>Win Rate:</b> ${st.winRate}%</p>
  <table><thead><tr><th>بەروار</th><th>بەش</th><th>کات</th><th>بڕیار</th><th>داغڵبوون / تارگێت / ستۆپ</th><th>ئەنجام</th></tr></thead><tbody>${bodyRows}</tbody></table></body></html>`;
}

// ---------- MAIN ENGINE ----------

export async function runMonitorCycle() {
  const today = getBaghdadDateStr();
  const timeStr = getBaghdadTimeStr();
  const hourBaghdad = getBaghdadHour();
  const minBaghdad = getBaghdadMinute();
  const dayOfWeek = getBaghdadDayOfWeek();

  let state = null;
  try {
    if (fs.existsSync(JOURNAL_PATH)) state = JSON.parse(fs.readFileSync(JOURNAL_PATH, "utf-8"));
  } catch {}
  if (!state || !state.date) {
    state = { date: today, lastSpot: 41.80, lastChecked: timeStr, lastReportDate: "", lastWeeklyReportDate: "", dailySignals: [], weeklySignals: [], prevArchive: [], newsCache: null };
  }
  if (!Array.isArray(state.dailySignals)) state.dailySignals = [];
  if (!Array.isArray(state.weeklySignals)) state.weeklySignals = [];
  if (!Array.isArray(state.prevArchive)) state.prevArchive = [];

  if (state.date !== today) {
    if (state.dailySignals.length > 0 || state.weeklySignals.length > 0) {
      state.prevArchive.unshift({ date: state.date, dailySignals: state.dailySignals, weeklySignals: state.weeklySignals });
      if (state.prevArchive.length > 30) state.prevArchive = state.prevArchive.slice(0, 30);
    }
    state.date = today;
    state.dailySignals = [];
    state.weeklySignals = [];
  }

  const [spotRaw, raw15m, raw1h, raw1d, usdEvents] = await Promise.all([
    fetchLiveSilverPrice(),
    fetchYahooCandles("15m", "5d"),
    fetchYahooCandles("1h", "1mo"),
    fetchYahooCandles("1d", "6mo"),
    getUsdNews(state)
  ]);

  const spot = spotRaw || (raw15m ? +raw15m[raw15m.length - 1].c.toFixed(2) : null);
  if (!spot) return state;

  const { candles: candles15m, basis } = alignCandlesToSpot(raw15m, spot);
  const { candles: candles1h } = alignCandlesToSpot(raw1h, spot);
  const { candles: candles1d } = alignCandlesToSpot(raw1d, spot);
  const candles4h = resampleTo4H(candles1h);

  const last1hClose = candles1h && candles1h.length >= 2 ? candles1h[candles1h.length - 2].c : spot;
  const last4hClose = candles4h && candles4h.length >= 2 ? candles4h[candles4h.length - 2].c : last1hClose;

  const atr1h = calcATR(candles1h, 14) || 0.30;
  const atr1d = calcATR(candles1d, 14) || 1.10;
  const dailyHalf = +clamp(atr1h * 0.25, 0.08, 0.18).toFixed(2);
  const weeklyHalf = +clamp(atr1d * 0.18, 0.18, 0.40).toFixed(2);

  const toZone = (center, half, label, role) => ({
    price: +center.toFixed(2), low: +(center - half).toFixed(2), high: +(center + half).toFixed(2), label, role
  });

  // LOCKED zones: Daily locks once per day; Weekly locks once per week (no moving goalposts!)
  if (!state.lockedZones) state.lockedZones = { dailyDate: "", daily: [], weeklyKey: "", weekly: [] };
  const weekKey = getBaghdadWeekKey();

  if (state.lockedZones.dailyDate !== today || !Array.isArray(state.lockedZones.daily) || state.lockedZones.daily.length === 0) {
    state.lockedZones.daily = pickTop4Zones([
      ...computeDailyPivots(candles1d).map(x => toZone(x.price, dailyHalf, x.label, x.price >= spot ? "RESISTANCE" : "SUPPORT")),
      ...findSwingLevels(candles1h, 2, 6).map(x => toZone(x.price, dailyHalf, x.role === "SUPPORT" ? "پاڵپشتیی 1H" : "بەرگریی 1H", x.role))
    ], dailyHalf, spot);
    state.lockedZones.dailyDate = today;
  }

  let ema20_1d = spot, ema50_1d = spot;
  if (candles1d && candles1d.length >= 10) {
    ema20_1d = calcEMA(candles1d.map(x => x.c), 20) || spot;
    ema50_1d = calcEMA(candles1d.map(x => x.c), Math.min(50, candles1d.length)) || ema20_1d;
    if (state.lockedZones.weeklyKey !== weekKey || !Array.isArray(state.lockedZones.weekly) || state.lockedZones.weekly.length === 0) {
      const prevWk = candles1d.slice(-6, -1);
      const pwh = Math.max(...prevWk.map(c => c.h));
      const pwl = Math.min(...prevWk.map(c => c.l));
      state.lockedZones.weekly = pickTop4Zones([
        toZone(pwh, weeklyHalf, "PWH (لووتکەی هەفتەی پێشوو)", "RESISTANCE"),
        toZone(pwl, weeklyHalf, "PWL (بنکەی هەفتەی پێشوو)", "SUPPORT"),
        toZone(ema20_1d, weeklyHalf, "1D EMA20", ema20_1d >= spot ? "RESISTANCE" : "SUPPORT"),
        toZone(ema50_1d, weeklyHalf, "1D EMA50", ema50_1d >= spot ? "RESISTANCE" : "SUPPORT"),
        ...findSwingLevels(candles1d, 2, 4).map(x => toZone(x.price, weeklyHalf, x.role === "SUPPORT" ? "پاڵپشتیی 1D" : "بەرگریی 1D", x.role))
      ], weeklyHalf, spot);
      state.lockedZones.weeklyKey = weekKey;
    }
  }

  // Flip ONLY the role (SUPPORT <-> RESISTANCE) if a closed candle clearly breaks the locked zone; boundaries stay fixed!
  const dailyZones = (state.lockedZones.daily || []).map(z => {
    let role = z.role;
    if (z.role === "SUPPORT" && last1hClose < z.low - 0.05) role = "RESISTANCE";
    else if (z.role === "RESISTANCE" && last1hClose > z.high + 0.05) role = "SUPPORT";
    return { ...z, role };
  });
  const weeklyZones = (state.lockedZones.weekly || []).map(z => {
    let role = z.role;
    if (z.role === "SUPPORT" && last4hClose < z.low - 0.10) role = "RESISTANCE";
    else if (z.role === "RESISTANCE" && last4hClose > z.high + 0.10) role = "SUPPORT";
    return { ...z, role };
  });

  const ema20_4h = candles4h.length >= 10 ? (calcEMA(candles4h.map(x => x.c), 20) || calcEMA(candles4h.map(x => x.c), 10) || spot) : spot;
  const trend4h = spot > ema20_4h ? "BULLISH" : "BEARISH";
  const trend1d = (spot > ema20_1d && ema20_1d >= ema50_1d) ? "BULLISH" : ((spot < ema20_1d && ema20_1d <= ema50_1d) ? "BEARISH" : "NEUTRAL");

  const pat15 = inspectCandle(candles15m);
  const pat1h = inspectCandle(candles1h);
  const pat4h = inspectCandle(candles4h);
  const pat1d = inspectCandle(candles1d);

  // Daily: softer 15m confirmation + ±$0.08/oz zone proximity (1H still used for invalidation!)
  const dailyConf = evaluateZoneConfirmation(spot, dailyZones, pat15, pat1h, trend4h, { proximity: 0.08, requireSlow: false });
  // Weekly: stays strict (4H + 1D confirmation inside exact zone)
  const weeklyConf = evaluateZoneConfirmation(spot, weeklyZones, pat4h, pat1d, trend1d, { proximity: 0, requireSlow: true });
  const newsBlocked = isHighImpactNewsNow(usdEvents);

  const nowMs = Date.now();
  const formattedNews = (usdEvents || [])
    .filter(ev => ev.ts >= nowMs - 12 * 3600 * 1000 && ev.ts <= nowMs + 72 * 3600 * 1000)
    .slice(0, 8)
    .map(ev => {
      const bag = new Date(ev.ts + 3 * 3600 * 1000);
      return {
        title: ev.title, impact: ev.impact, forecast: ev.forecast, previous: ev.previous, actual: ev.actual,
        silverImpact: judgeSilverImpact(ev.title, ev.actual, ev.forecast),
        dateStr: bag.toISOString().slice(5, 10), timeStr: bag.toISOString().slice(11, 16), ts: ev.ts
      };
    });

  state.marketData = {
    updatedAt: `${today} ${timeStr}`, basis, newsBlocked,
    daily: {
      zones: dailyZones,
      confirmation: { verdict: dailyConf.verdict, verdictKu: dailyConf.verdictKu, inZone: dailyConf.inZone },
      candles: {
        trendKu: trend4h === "BULLISH" ? "بەرەو سەرەوە ↗" : "بەرەو خوارەوە ↘",
        trendCode: trend4h, rsi15: Math.round(calcRSI((candles15m || []).map(x => x.c), 14)), atr1h: +atr1h.toFixed(2),
        c15m: { nameKu: pat15.nameKu, simpleKu: pat15.simpleKu, bull: pat15.bullish, bear: pat15.bearish },
        c1h: { nameKu: pat1h.nameKu, simpleKu: pat1h.simpleKu, bull: pat1h.bullish, bear: pat1h.bearish }
      }
    },
    weekly: {
      zones: weeklyZones,
      confirmation: { verdict: weeklyConf.verdict, verdictKu: weeklyConf.verdictKu, inZone: weeklyConf.inZone },
      candles: {
        trendKu: trend1d === "BULLISH" ? "بەرەو سەرەوە ↗" : (trend1d === "BEARISH" ? "بەرەو خوارەوە ↘" : "ئاسۆیی ↔"),
        trendCode: trend1d, rsi1d: Math.round(calcRSI((candles1d || []).map(x => x.c), 14)), rsi4h: Math.round(calcRSI((candles4h || []).map(x => x.c), 14)), atr1d: +atr1d.toFixed(2),
        c4h: { nameKu: pat4h.nameKu, simpleKu: pat4h.simpleKu, bull: pat4h.bullish, bear: pat4h.bearish },
        c1d: { nameKu: pat1d.nameKu, simpleKu: pat1d.simpleKu, bull: pat1d.bullish, bear: pat1d.bearish }
      }
    },
    news: formattedNews
  };

  state.lastSpot = spot;
  state.lastChecked = `${today} ${timeStr} (سلێمانی${newsBlocked ? " | هەواڵی USD" : ""})`;
  const pendingAlerts = [];

  // 1. Check open PENDING signals with WIDER, CALM invalidation (NO premature cancellation!)
  //    Daily -> closed 1H candle beyond ATR(1H)*1.8 | Weekly -> closed 4H candle beyond ATR(1D)*1.2
  const labelMap = { dailySignals: "ڕۆژانە ($12–$29/kg)", weeklySignals: "هەفتانە ($45–$75/kg)" };
  for (const listName of ["dailySignals", "weeklySignals"]) {
    const checkClose = listName === "weeklySignals" ? last4hClose : last1hClose;
    const tfLbl = listName === "weeklySignals" ? "4H" : "1H";

    for (const sig of state[listName]) {
      if (sig.status !== "PENDING") continue;
      if (!sig.stopPrice) {
        const buf = listName === "weeklySignals" ? clamp(atr1d * 1.2, 1.00, 1.80) : clamp(atr1h * 1.8, 0.45, 0.85);
        sig.stopPrice = sig.side === "BUY" ? +(sig.entry - buf).toFixed(2) : +(sig.entry + buf).toFixed(2);
      }
      const hitBuy = sig.side === "BUY" && spot >= sig.target;
      const hitSell = sig.side === "SELL" && spot <= sig.target;
      const cancelBuy = sig.side === "BUY" && checkClose <= sig.stopPrice;
      const cancelSell = sig.side === "SELL" && checkClose >= sig.stopPrice;

      if (hitBuy || hitSell) {
        sig.status = "HIT"; sig.hitTime = timeStr; sig.hitPrice = spot;
        pendingAlerts.push({
          replyTo: sig.telegramMessageId || null,
          text: `✅ <b>تارگێت پێکرا! (${labelMap[listName]})</b>\n• <b>${sig.side === "BUY" ? "کڕین BUY" : "فرۆشتن SELL"}</b>\n• داغڵبوون: <b>$${sig.entry.toFixed(2)}</b> → تارگێت: <b>$${sig.target.toFixed(2)}</b> (${sig.profitLabel})\n• نرخی پێکان: <b>$${spot.toFixed(2)}</b> (${timeStr})`
        });
      } else if (cancelBuy || cancelSell) {
        sig.status = "CANCELLED"; sig.cancelTime = timeStr; sig.cancelPrice = +checkClose.toFixed(2);
        pendingAlerts.push({
          replyTo: sig.telegramMessageId || null,
          text: `⚠️ <b>سیگناڵ هەڵوەشایەوە (${labelMap[listName]})</b>\n• هۆکار: داخستنی کاندڵی ${tfLbl} لە پشت سنووری هەڵوەشانەوە (<b>$${checkClose.toFixed(2)}</b>)\n• خاڵی هەڵوەشانەوە: <b>$${sig.stopPrice.toFixed(2)}</b>`
        });
      }
    }
  }

  // 2. Daily Signal (ONLY on Zone + Confirmation + NOT during High USD news!)
  if (!newsBlocked && dailyConf.side && !isCoolingDown(state.dailySignals, dailyConf.side, spot, DAILY_COOLDOWN_MS, MIN_GAP_DAILY)) {
    const use29 = atr1h >= 0.34;
    const tpOz = use29 ? PROFIT_DAILY_29_OZ : PROFIT_DAILY_12_OZ;
    const tpLbl = use29 ? "+$29/kg" : "+$12/kg";
    const stopBuf = +clamp(atr1h * 1.8, 0.45, 0.85).toFixed(2);
    const target = dailyConf.side === "BUY" ? +(spot + tpOz).toFixed(2) : +(spot - tpOz).toFixed(2);
    const stopPrice = dailyConf.side === "BUY" ? +(spot - stopBuf).toFixed(2) : +(spot + stopBuf).toFixed(2);
    const sig = { id: Date.now(), time: timeStr, side: dailyConf.side, pct: dailyConf.pct, entry: spot, target, stopPrice, profitLabel: tpLbl, status: "PENDING", hitTime: null, telegramMessageId: null };
    state.dailySignals.unshift(sig);
    pendingAlerts.push({
      sigRef: sig,
      text: `🔔 <b>سیگناڵی ڕۆژانە — Zone + Confirmation (${dailyConf.pct}%)</b>\n• بڕیار: <b>${sig.side === "BUY" ? "کڕین BUY" : "فرۆشتن SELL"}</b>\n• داغڵبوون: <b>$${spot.toFixed(2)}</b> ($${Math.round(spot * KG_FACTOR).toLocaleString()}/kg)\n• تارگێت: <b>$${target.toFixed(2)}</b> (${tpLbl})\n• هەڵوەشانەوە (داخستنی 1H): <b>$${stopPrice.toFixed(2)}</b>\n• زۆن: <b>${dailyConf.activeZone.label}</b>\n• ${dailyConf.verdictKu}`
    });
  }

  // 3. Weekly Signal (ONLY on Zone + 4H/1D Confirmation!)
  if (weeklyConf.side && !isCoolingDown(state.weeklySignals, weeklyConf.side, spot, WEEKLY_COOLDOWN_MS, MIN_GAP_WEEKLY)) {
    const use75 = atr1d >= 1.30;
    const tpOz = use75 ? PROFIT_WEEKLY_75_OZ : PROFIT_WEEKLY_45_OZ;
    const tpLbl = use75 ? "+$75/kg" : "+$45/kg";
    const stopBuf = +clamp(atr1d * 1.2, 1.00, 1.80).toFixed(2);
    const target = weeklyConf.side === "BUY" ? +(spot + tpOz).toFixed(2) : +(spot - tpOz).toFixed(2);
    const stopPrice = weeklyConf.side === "BUY" ? +(spot - stopBuf).toFixed(2) : +(spot + stopBuf).toFixed(2);
    const sig = { id: Date.now() + 1, time: timeStr, side: weeklyConf.side, pct: weeklyConf.pct, entry: spot, target, stopPrice, profitLabel: tpLbl, status: "PENDING", hitTime: null, telegramMessageId: null };
    state.weeklySignals.unshift(sig);
    pendingAlerts.push({
      sigRef: sig,
      text: `🚨 <b>سیگناڵی هەفتانە — Zone + Confirmation (${weeklyConf.pct}%)</b>\n• بڕیار: <b>${sig.side === "BUY" ? "کڕینی هەفتە BUY" : "فرۆشتنی هەفتە SELL"}</b>\n• داغڵبوون: <b>$${spot.toFixed(2)}</b> ($${Math.round(spot * KG_FACTOR).toLocaleString()}/kg)\n• تارگێت: <b>$${target.toFixed(2)}</b> (${tpLbl})\n• هەڵوەشانەوە (داخستنی 4H): <b>$${stopPrice.toFixed(2)}</b>\n• زۆن: <b>${weeklyConf.activeZone.label}</b>\n• ${weeklyConf.verdictKu}`
    });
  }

  // 4. Nightly 11:30 PM & Friday 11:45 PM Reports
  if (hourBaghdad === 23 && minBaghdad >= 30 && state.lastReportDate !== today) {
    const rows = [...state.dailySignals.map(s => ({ ...s, date: today, group: "ڕۆژانە" })), ...state.weeklySignals.map(s => ({ ...s, date: today, group: "هەفتانە" }))];
    const st = calcStats(rows);
    await sendTelegramAlert(`📊 <b>ڕاپۆرتی کۆتایی ڕۆژ (${today})</b>\nسیگناڵ: <b>${st.total}</b> | ✓ پێکرا: <b>${st.hits}</b> | ✗ هەڵوەشاوە: <b>${st.cancelled}</b> | ⏳ کراوە: <b>${st.pending}</b> | Win Rate: <b>${st.winRate}%</b>`);
    await sendTelegramDocument(`silver-report-${today}.html`, buildReportHtml(`ڕاپۆرتی زیو — ${today}`, `دوایین نرخ: $${spot.toFixed(2)}/oz`, rows, st), `ڕاپۆرتی ڕۆژانەی ${today}`);
    state.lastReportDate = today;
  }

  if (dayOfWeek === 5 && hourBaghdad === 23 && minBaghdad >= 45 && state.lastWeeklyReportDate !== today) {
    const days = [{ date: today, dailySignals: state.dailySignals, weeklySignals: state.weeklySignals }, ...(state.prevArchive || []).slice(0, 6)];
    const rows = days.flatMap(d => [...(d.dailySignals || []).map(s => ({ ...s, date: d.date, group: "ڕۆژانە" })), ...(d.weeklySignals || []).map(s => ({ ...s, date: d.date, group: "هەفتانە" }))]);
    const st = calcStats(rows);
    await sendTelegramAlert(`🗓 <b>ڕاپۆرتی هەفتانە (${today})</b>\nسیگناڵ: <b>${st.total}</b> | ✓ پێکرا: <b>${st.hits}</b> | ✗ هەڵوەشاوە: <b>${st.cancelled}</b> | ⏳ کراوە: <b>${st.pending}</b> | Win Rate: <b>${st.winRate}%</b>`);
    await sendTelegramDocument(`silver-weekly-${today}.html`, buildReportHtml(`ڕاپۆرتی هەفتانەی زیو — ${today}`, `دوایین نرخ: $${spot.toFixed(2)}/oz`, rows, st), `ڕاپۆرتی هەفتانەی ${today}`);
    state.lastWeeklyReportDate = today;
  }

  for (const a of pendingAlerts) {
    const mid = await sendTelegramAlert(a.text, a.replyTo || null);
    if (a.sigRef && mid) a.sigRef.telegramMessageId = mid;
  }

  fs.mkdirSync(path.dirname(JOURNAL_PATH), { recursive: true });
  fs.writeFileSync(JOURNAL_PATH, JSON.stringify(state, null, 2), "utf-8");
  return state;
}

runMonitorCycle()
  .then(() => { console.log("Clean Zone+Confirmation cycle done."); process.exit(0); })
  .catch(err => { console.error(err); process.exit(1); });
