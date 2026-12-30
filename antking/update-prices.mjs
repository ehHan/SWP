#!/usr/bin/env node
/**
 * 쪽방 개미왕전 가격 자동 갱신
 *
 * - 실행 기간: 베타테스트 2026-12-23 ~ 2026-12-29 (12/23 기준일, 12/29 판정), 본 대회 2027-01-04 ~ 2027-01-22
 *   (그 외에는 아무것도 하지 않고 종료)
 * - 기준 시각: 매일 06:00 · 12:00 · 20:00 KST (최종일 1/22도 20:00 통일)
 * - 가격 출처: 국내주식/ETF 네이버금융(애프터마켓 가격 우선),
 *              미국주식/ETF/금/환율 Yahoo Finance 분봉, 코인 업비트 분봉
 * - 조회 실패 종목은 직전 가격을 유지하고 로그를 남긴다.
 * - 종목 고르기 참고가(PRICE_SNAPSHOT 전체)도 실제 시세로 교체한다. 실패 종목은 예시값 유지(live 없음).
 *
 * 사용법:
 *   node antking/update-prices.mjs                 # 오늘(KST) 기준
 *   node antking/update-prices.mjs --dry-run --force --date=2026-12-21
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(HERE, "index.html");
const TEST_START = "2026-12-23"; /* 베타테스트 시작·기준일 */
const TEST_END = "2026-12-29"; /* 베타테스트 판정일 */
const START = "2027-01-04";
const END = "2027-01-22";
/* 본 대회 시작 기준가: 국내 1/4 20:00, 미장·코인·금·달러 1/4 24:00(자정) */
const BASE_MIDNIGHT_EPOCH = Math.floor(new Date("2027-01-05T00:00:00+09:00").getTime() / 1000);
const UA = "Mozilla/5.0 (compatible; antking-price-updater/1.0)";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const FORCE = args.includes("--force");
const dateArg = (args.find((a) => a.startsWith("--date=")) || "").split("=")[1];
const timeArg = (args.find((a) => a.startsWith("--time=")) || "").split("=")[1];

function kstToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
}
function kstHour() {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false }).format(new Date()));
}
const DATE = dateArg || kstToday();
const IS_TEST = DATE >= TEST_START && DATE <= TEST_END;
const IS_FINAL = DATE === END;
/* 갱신 슬롯 06/12/20시 중 현재 시각 이하 가장 최근 슬롯 (06시 전이면 전날 20시 가격으로 간주해 20:00) */
function slotTime() {
  if (timeArg) return timeArg;
  const h = kstHour();
  return h >= 20 ? "20:00" : h >= 12 ? "12:00" : h >= 6 ? "06:00" : "20:00";
}
const TARGET_TIME = slotTime();
const TARGET_EPOCH = Math.floor(new Date(`${DATE}T${TARGET_TIME}:00+09:00`).getTime() / 1000);

function log(...m) { console.log(`[antking ${DATE} ${TARGET_TIME} KST]`, ...m); }
function warn(...m) { console.warn(`[antking ${DATE}] ⚠️`, ...m); }

/* ---------- HTML 데이터 파싱 ---------- */
function parseMarked(html, marker, name) {
  const re = new RegExp(`/\\*DATA:${marker}:START\\*/const ${name}=([\\s\\S]*?);\\s*/\\*DATA:${marker}:END\\*/`);
  const m = html.match(re);
  if (!m) throw new Error(`${name} 데이터 마커를 찾지 못했습니다`);
  return Function(`"use strict";return (${m[1]});`)();
}
function parsePlain(html, name, endMarker) {
  const re = new RegExp(`const ${name}=([\\s\\S]*?);\\n${endMarker}`);
  const m = html.match(re);
  if (!m) throw new Error(`${name} 데이터를 찾지 못했습니다`);
  return Function(`"use strict";return (${m[1]});`)();
}
function replaceMarked(html, marker, name, value) {
  const re = new RegExp(`/\\*DATA:${marker}:START\\*/const ${name}=[\\s\\S]*?;\\s*/\\*DATA:${marker}:END\\*/`);
  const text = `/*DATA:${marker}:START*/const ${name}=${JSON.stringify(value)};\n/*DATA:${marker}:END*/`;
  if (!re.test(html)) throw new Error(`${name} 교체 마커를 찾지 못했습니다`);
  return html.replace(re, text);
}

/* ---------- 가격 조회 ---------- */
async function fetchJson(url) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}
const num = (v) => {
  const n = typeof v === "string" ? Number(v.replace(/,/g, "")) : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** 네이버금융: 애프터마켓 가격(overPrice) 우선, 없으면 종가 */
async function naverPrice(code) {
  const d = await fetchJson(`https://m.stock.naver.com/api/stock/${code}/basic`);
  return num(d?.overMarketPriceInfo?.overPrice) ?? num(d?.closePrice);
}

/** Yahoo Finance 분봉에서 기준 시각 이하 가장 최근 체결가 */
async function yahooPrice(symbol, epoch = TARGET_EPOCH) {
  const period1 = epoch - 3 * 86400;
  const period2 = epoch + 120;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?period1=${period1}&period2=${period2}&interval=1m&includePrePost=true`;
  const d = await fetchJson(url);
  const r = d?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo 응답 없음: ${symbol}`);
  const ts = r.timestamp || [];
  const closes = r.indicators?.quote?.[0]?.close || [];
  let best = null;
  for (let i = 0; i < ts.length; i++) {
    if (ts[i] <= epoch && num(closes[i]) != null) best = num(closes[i]);
  }
  return best ?? num(r.meta?.regularMarketPrice);
}

/** 업비트 1분봉: 기준 시각 이하 가장 최근 체결가 (원화) */
async function upbitPrice(code, date = DATE, time = TARGET_TIME) {
  const to = encodeURIComponent(`${date}T${time}:00+09:00`);
  const d = await fetchJson(`https://api.upbit.com/v1/candles/minutes/1?market=KRW-${code}&to=${to}&count=1`);
  const p = num(d?.[0]?.trade_price);
  if (p != null) return p;
  const t = await fetchJson(`https://api.upbit.com/v1/ticker?markets=KRW-${code}`);
  return num(t?.[0]?.trade_price);
}

async function fetchAssetPrice(code, asset, snap, fx, epoch = TARGET_EPOCH) {
  if (/^\d{6}$/.test(code)) return naverPrice(code);                    // 국내주식·국내 ETF (현재 표시가 = 직전 애프터마켓 마감가)
  if (code === "GOLD") {                                                 // 금선물 $/oz → 원/g
    const oz = await yahooPrice("GC=F", epoch);
    return oz != null && fx ? (oz * fx) / 31.1034768 : null;
  }
  if (snap?.cat === "코인") {                                            // 업비트 원화 → 달러 환산(페이지 표기 통화)
    const d = new Date(epoch * 1000);
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d);
    const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
    const krw = await upbitPrice(code, date, time);
    if (krw == null) return null;
    return asset?.currency === "KRW" ? krw : krw / fx;
  }
  return yahooPrice(code, epoch);                                        // 미국주식·미국 ETF
}

/* ---------- 종목 고르기 참고가 (전체 목록 실제 시세) ---------- */
async function naverQuote(code) {
  const d = await fetchJson(`https://m.stock.naver.com/api/stock/${code}/basic`);
  const over = d?.overMarketPriceInfo;
  const price = num(over?.overPrice) ?? num(d?.closePrice);
  const chgRaw = over?.overPrice != null ? over?.fluctuationsRatio : d?.fluctuationsRatio;
  const chg = chgRaw == null ? null : Number(String(chgRaw).replace(/,/g, ""));
  return { price, chg: Number.isFinite(chg) ? chg : null };
}
async function yahooQuote(symbol) {
  const period1 = TARGET_EPOCH - 3 * 86400;
  const period2 = TARGET_EPOCH + 120;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?period1=${period1}&period2=${period2}&interval=1m&includePrePost=true`;
  const d = await fetchJson(url);
  const r = d?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo 응답 없음: ${symbol}`);
  const ts = r.timestamp || [];
  const closes = r.indicators?.quote?.[0]?.close || [];
  let best = null;
  for (let i = 0; i < ts.length; i++) {
    if (ts[i] <= TARGET_EPOCH && num(closes[i]) != null) best = num(closes[i]);
  }
  const price = best ?? num(r.meta?.regularMarketPrice);
  const prev = num(r.meta?.previousClose) ?? num(r.meta?.chartPreviousClose);
  return { price, chg: price != null && prev ? (price / prev - 1) * 100 : null };
}
async function upbitQuotes(codes) {
  const parse = (d, out) => {
    for (const t of d || []) {
      const code = String(t.market || "").replace(/^KRW-/, "");
      const price = num(t.trade_price);
      if (price != null) out[code] = { price, chg: t.signed_change_rate != null ? t.signed_change_rate * 100 : null };
    }
    return out;
  };
  try {
    const markets = codes.map((c) => `KRW-${c}`).join(",");
    return parse(await fetchJson(`https://api.upbit.com/v1/ticker?markets=${markets}`), {});
  } catch (e) {
    /* 상장폐지 종목 하나가 일괄 조회를 404로 만들 수 있어 개별 조회로 폴백 */
    warn(`코인 일괄 조회 실패(${e.message}), 개별 조회로 전환`);
    const out = {};
    await Promise.all(codes.map(async (c) => {
      try { parse(await fetchJson(`https://api.upbit.com/v1/ticker?markets=KRW-${c}`), out); }
      catch (err) { warn(`코인 ${c} 조회 실패: ${err.message}`); }
    }));
    return out;
  }
}
const SRC_CONST = { "네이버금융/KRX": "SRC_KR", "Yahoo Finance": "SRC_US", "업비트": "SRC_COIN", "원/달러 환율": "SRC_FX" };
function serializeSnapshot(snapshot) {
  const lines = snapshot.map((a) => {
    const parts = [`id:${JSON.stringify(a.id)}`, `name:${JSON.stringify(a.name)}`, `cat:${JSON.stringify(a.cat)}`];
    if (a.tag) parts.push(`tag:${JSON.stringify(a.tag)}`);
    parts.push(`src:${SRC_CONST[a.src] || JSON.stringify(a.src)}`);
    parts.push(`price:${a.price}`, `unit:${JSON.stringify(a.unit)}`);
    parts.push(`chg:${a.chg == null ? "null" : Math.round(a.chg * 100) / 100}`);
    if (a.live) parts.push("live:1");
    return `{${parts.join(",")}}`;
  });
  const rows = [];
  for (let i = 0; i < lines.length; i += 2) rows.push(lines.slice(i, i + 2).join(","));
  return rows.join(",\n");
}
async function refreshSnapshot(snapshot, fx) {
  const coins = snapshot.filter((a) => a.cat === "코인").map((a) => a.id);
  let coinQuotes = {};
  try { coinQuotes = await upbitQuotes(coins); } catch (e) { warn(`코인 참고가 조회 실패: ${e.message}`); }
  const jobs = snapshot.filter((a) => a.id !== "CASH").map((a) => async () => {
    try {
      let q = null;
      if (/^\d{6}$/.test(a.id)) q = await naverQuote(a.id);
      else if (a.cat === "코인") q = coinQuotes[a.id] || null;
      else if (a.id === "GOLD") q = await yahooQuote("GC=F");
      else if (a.id === "USD") q = fx != null ? { price: fx, chg: null } : await yahooQuote("KRW=X");
      else q = await yahooQuote(a.id);
      if (q?.price != null) {
        a.price = Math.round(q.price * 10000) / 10000;
        if (q.chg != null) a.chg = Math.round(q.chg * 100) / 100;
        a.live = 1;
        return true;
      }
    } catch (e) { warn(`참고가 ${a.id} 조회 실패: ${e.message}`); }
    delete a.live; /* 실패 종목은 예시값 유지 + 페이지에 '예시' 표시 */
    return false;
  });
  let ok = 0;
  for (let i = 0; i < jobs.length; i += 10) {
    const rs = await Promise.all(jobs.slice(i, i + 10).map((f) => f()));
    ok += rs.filter(Boolean).length;
  }
  log(`종목 고르기 참고가 갱신: ${ok}/${jobs.length}개 실제 시세`);
  return ok;
}

/* ---------- 메인 ---------- */
async function main() {
  const inPeriod = IS_TEST || (DATE >= START && DATE <= END);
  if (!FORCE && !inPeriod) { log(`실행 기간(테스트 ${TEST_START}~${TEST_END} / 본 대회 ${START}~${END})이 아니라 종료합니다.`); return; }
  if (IS_TEST) log("🧪 베타테스트 기간 실행: 보유 종목 실제 가격을 오늘 날짜로 기록합니다. (12/23이 기준일)");

  let html = await readFile(HTML_PATH, "utf8");
  const assets = parseMarked(html, "ASSETS", "ASSETS");
  const prices = parseMarked(html, "PRICES", "PRICES");
  const participants = parsePlain(html, "PARTICIPANTS", "/\\*DATA:PRICES:START\\*/");
  /* PRICE_SNAPSHOT은 SRC_KR 등 상수를 참조하므로 상수 정의까지 함께 평가한다 */
  const snapMatch = html.match(/const SRC_KR=[\s\S]*?const PRICE_SNAPSHOT=([\s\S]*?);\nconst SNAPSHOT_AT=/);
  if (!snapMatch) throw new Error("PRICE_SNAPSHOT 데이터를 찾지 못했습니다");
  const srcConsts = html.match(/const SRC_KR=[\s\S]*?;\nconst PRICE_SNAPSHOT=/)[0]
    .replace(/;\nconst PRICE_SNAPSHOT=$/, ";");
  const snapshot = Function(`"use strict";${srcConsts}return (${snapMatch[1]});`)();
  const snapById = Object.fromEntries(snapshot.map((a) => [a.id, a]));

  const heldCodes = [...new Set(participants.flatMap((p) => p.holdings.map((h) => h.code)))];
  /* 1/4 20:05 실행 때는 제출(23:00 마감)이 아직 안 들어와 있을 수 있어 전 종목을 기준가 후보로 기록한다 */
  const codes = DATE === START
    ? [...new Set([...heldCodes, ...snapshot.map((a) => a.id)])]
    : heldCodes;
  log(`참가자 ${participants.length}명, 보유 종목 ${heldCodes.length}개, 기록 대상 ${codes.length}개`);

  /* 보유 종목이 ASSETS에 없으면 종목 목록(PRICE_SNAPSHOT)에서 보강 */
  let assetsChanged = false;
  for (const code of codes) {
    if (assets[code]) continue;
    const snap = snapById[code];
    if (!snap) { warn(`${code}: 종목 목록에도 없어 건너뜁니다.`); continue; }
    const currency = code === "CASH" ? "CASH" : code === "USD" ? "FX"
      : /^\d{6}$/.test(code) || code === "GOLD" ? "KRW" : "USD";
    assets[code] = { name: snap.name, type: snap.cat, currency };
    assetsChanged = true;
    log(`${code}: ASSETS에 ${snap.name}(${snap.cat}, ${currency}) 추가`);
  }

  /* 환율 먼저 (코인 달러 환산·금 원화 환산에 필요) */
  const prevFx = [...prices.dates].reverse().map((d) => prices.fx[d]).find((v) => v != null) ?? null;
  let fx = null;
  try { fx = await yahooPrice("KRW=X"); } catch (e) { warn(`환율 조회 실패: ${e.message}`); }
  if (fx == null) { fx = prevFx; warn(`환율은 직전 값 ${fx} 유지`); }
  log(`원/달러 환율: ${fx}`);

  prices.times = prices.times || {};
  prices.times[DATE] = TARGET_TIME;
  prices.fx[DATE] = Math.round(fx * 100) / 100;
  if (!prices.dates.includes(DATE)) prices.dates.push(DATE);
  prices.dates.sort();

  const prevPrice = (code) =>
    [...prices.dates].filter((d) => d < DATE).reverse()
      .map((d) => prices.close[code]?.[d]).find((v) => v != null) ?? null;

  for (const code of codes) {
    const asset = assets[code];
    if (!asset || asset.currency === "CASH" || asset.currency === "FX") continue;
    let price = null;
    try { price = await fetchAssetPrice(code, asset, snapById[code], fx); }
    catch (e) { warn(`${code} 조회 실패: ${e.message}`); }
    if (price == null) {
      price = prevPrice(code);
      warn(`${code}: 직전 가격 ${price} 유지`);
    } else {
      log(`${code} ${asset.name}: ${price}`);
    }
    if (price != null) {
      prices.close[code] = prices.close[code] || {};
      prices.close[code][DATE] = Math.round(price * 10000) / 10000;
    }
  }

  /* 날짜 순서대로 fx/close 키 정렬 (diff 가독성) */
  const sortByDate = (obj) => Object.fromEntries(
    Object.keys(obj).sort().map((k) => [k, obj[k]]));
  prices.times = sortByDate(prices.times);
  prices.fx = sortByDate(prices.fx);
  for (const code of Object.keys(prices.close)) prices.close[code] = sortByDate(prices.close[code]);

  /* 1/5 이후 첫 실행에서 1/4 시작 기준가를 확정한다:
     국내는 1/4 20:05에 기록된 값을 유지하고, 미장·코인·금·달러는 자정(1/5 00:00) 가격으로 덮어쓴다.
     제출 반영이 늦어져도 전 종목 기준가가 남아 있도록 snapshot 전 종목을 대상으로 한다. */
  if (DATE > START && DATE <= END && prices.times?.[START] !== "20:00/24:00") {
    let baseFx = null;
    try { baseFx = await yahooPrice("KRW=X", BASE_MIDNIGHT_EPOCH); } catch (e) { warn(`기준 환율 조회 실패: ${e.message}`); }
    if (baseFx != null) prices.fx[START] = Math.round(baseFx * 100) / 100;
    const fxForBase = baseFx ?? prices.fx[START] ?? fx;
    let filled = 0;
    for (const snap of snapshot) {
      const code = snap.id;
      if (code === "CASH" || code === "USD") continue;
      if (/^\d{6}$/.test(code) && prices.close[code]?.[START] != null) continue; // 국내 20:00 값 유지
      let asset = assets[code];
      if (!asset) {
        const currency = /^\d{6}$/.test(code) || code === "GOLD" ? "KRW" : "USD";
        asset = { name: snap.name, type: snap.cat, currency };
        assets[code] = asset; assetsChanged = true;
      }
      try {
        const price = await fetchAssetPrice(code, asset, snap, fxForBase, BASE_MIDNIGHT_EPOCH);
        if (price != null) {
          prices.close[code] = prices.close[code] || {};
          prices.close[code][START] = Math.round(price * 10000) / 10000;
          filled++;
        }
      } catch (e) { warn(`기준가 ${code} 조회 실패: ${e.message}`); }
    }
    if (!prices.dates.includes(START)) prices.dates.push(START);
    prices.dates.sort();
    prices.times[START] = "20:00/24:00";
    prices.times = sortByDate(prices.times);
    prices.fx = sortByDate(prices.fx);
    for (const code of Object.keys(prices.close)) prices.close[code] = sortByDate(prices.close[code]);
    log(`1/4 시작 기준가 확정: ${filled}개 종목 자정 가격 반영, 기준 환율 ${prices.fx[START]}`);
  }

  await refreshSnapshot(snapshot, fx);
  const snapAt = `${DATE} ${new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date())} KST`;

  if (DRY_RUN) { log("dry-run이라 파일을 쓰지 않습니다."); return; }

  let out = replaceMarked(html, "PRICES", "PRICES", prices);
  out = out.replace(/const PRICE_SNAPSHOT=\[[\s\S]*?\];\nconst SNAPSHOT_AT=/,
    `const PRICE_SNAPSHOT=[\n${serializeSnapshot(snapshot)}];\nconst SNAPSHOT_AT=`);
  out = out.replace(/const SNAPSHOT_AT="[^"]*";/, `const SNAPSHOT_AT=${JSON.stringify(snapAt)};`);
  if (assetsChanged) out = replaceMarked(out, "ASSETS", "ASSETS", assets);
  if (out === html) { log("변경 사항이 없습니다."); return; }
  await writeFile(HTML_PATH, out);
  log(`${HTML_PATH} 업데이트 완료`);
}

main().catch((e) => { console.error("[antking] 실패:", e); process.exit(1); });
