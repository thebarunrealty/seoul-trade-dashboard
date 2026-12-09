/**
 * ingest-market.mjs — 3개 시장 확장분 수집·집계 (2026-12-08 신설)
 *
 * 기존 ingest.mjs 는 주택 매매 4종(apt/rh/sh/offi)을 원본 그대로 캐시한다.
 * 이 모듈은 그 옆에 두 가지를 더한다.
 *
 *   1) 상업업무용 매매(NrgTrade)  — 구분상가(집합) / 상가건물·빌딩(일반)
 *   2) 주택 전월세 4종(Apt/RH/SH/Offi Rent) — 전세·월세 비율
 *
 * ── 원본을 저장하지 않는 이유 ─────────────────────────────
 * 전월세 원본은 13개월에 235MB 였다(2026-12 로컬 실측). 2022-01 부터면 1GB 안팎이라
 * 공개 git 저장소에 넣을 수 없다. 그래서 **구×월×유형 집계만** 저장한다.
 * 개별 거래가 필요한 신고가 같은 리포트는 이 모듈의 몫이 아니다.
 *
 * ── 캐시 형태 ────────────────────────────────────────────
 * .cache/market/{kind}_{YYYYMM}.json  (kind = rent | nrg)
 *   { schemaVersion, kind, ym, fetchedAt, byDistrict: { 법정동코드: {...집계} } }
 * 한 달의 25개 구가 **전부** 성공했을 때만 파일을 쓴다. 하나라도 실패하면 그 달은
 * 이전 파일을 그대로 두고(있으면) `stale` 로 표시한다. 거래량(①~⑥) 발행을 막지 않는다.
 *
 * ── 계약 ─────────────────────────────────────────────────
 * 네트워크 속도 조절은 ingest.mjs 의 pacer 를 주입받아 쓴다(같은 한도·간격 공유).
 * 집계 함수(aggregateRent·aggregateNrg·buildMarketsBlock)는 순수 함수다.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const MARKET_CACHE_DIR = join(__dirname, '.cache', 'market');
// v2 (2026-12-08): 상업용 해제 짝 제거 — 해제 행과 같은 계약의 원거래 행도 뺀다.
export const MARKET_SCHEMA_VERSION = 2;
/** 계약월 말일 + 이 일수가 지난 뒤 받은 캐시만 "확정"으로 재사용한다(신고 기한 30일 + 여유). */
const SETTLE_DAYS = 45;
const PAGE_SIZE = 1000;
const MAX_RETRY = 3;

export const RENT_ENDPOINTS = {
  apt:  'https://apis.data.go.kr/1613000/RTMSDataSvcAptRent/getRTMSDataSvcAptRent',
  rh:   'https://apis.data.go.kr/1613000/RTMSDataSvcRHRent/getRTMSDataSvcRHRent',
  sh:   'https://apis.data.go.kr/1613000/RTMSDataSvcSHRent/getRTMSDataSvcSHRent',
  offi: 'https://apis.data.go.kr/1613000/RTMSDataSvcOffiRent/getRTMSDataSvcOffiRent',
};
export const NRG_ENDPOINT =
  'https://apis.data.go.kr/1613000/RTMSDataSvcNrgTrade/getRTMSDataSvcNrgTrade';

// 상업용 용도 묶음. API 의 buildingUse 원문을 5개로 줄인다.
// 근린생활(1·2종) / 업무 / 판매 / 숙박 / 기타(공장·창고·의료·교육 등)
export function useGroup(u) {
  if (!u) return 'etc';
  if (u.includes('근린생활')) return 'retail';
  if (u.includes('업무')) return 'office';
  if (u.includes('판매')) return 'sales';
  if (u.includes('숙박')) return 'lodging';
  return 'etc';
}

// ════════════════════════════════════════════════
//  파싱 (순수 함수)
// ════════════════════════════════════════════════

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}>([^<]*)</${name}>`));
  if (!m) return null;
  const v = m[1].replace(/&amp;/g, '&').trim();
  return v === '' ? null : v;
}
function num(block, name) {
  const v = tag(block, name);
  if (v === null) return null;
  const n = parseFloat(v.replace(/[,\s]/g, ''));
  return isNaN(n) ? null : n;
}

/** resultCode 검사. 22 = 일일 한도 초과. */
export function checkCode(xml) {
  const m = xml.match(/<resultCode>\s*(\d+)\s*<\/resultCode>/);
  // 결과 코드가 없는 응답(HTML 오류 페이지 등)은 0건으로 통과시키지 않는다.
  if (!m) {
    // 게이트웨이 오류는 <returnReasonCode> 로 온다(22 = 한도 초과).
    const rc = (xml.match(/<returnReasonCode>\s*(\d+)\s*<\/returnReasonCode>/) || [])[1];
    const err = new Error(`응답 형식 오류 (resultCode 없음${rc ? `, returnReasonCode ${rc}` : ''})`);
    if (rc === '22' || /LIMITED_NUMBER_OF_SERVICE_REQUESTS/.test(xml)) err.isQuotaExceeded = true;
    throw err;
  }
  if (parseInt(m[1], 10) === 0) return;
  // 메시지는 로그로 나간다 — 혹시 들어 있을 주소(키 포함 가능)를 지우고 길이를 자른다.
  const msg = ((xml.match(/<resultMsg>\s*([\s\S]*?)\s*<\/resultMsg>/) || [])[1] || '알 수 없는 오류')
    .replace(/https?:\S+/g, '[주소 생략]').replace(/serviceKey=\S+/gi, '[키 생략]').slice(0, 80);
  const err = new Error(`API 오류 (resultCode ${m[1]}): ${msg}`);
  if (parseInt(m[1], 10) === 22) err.isQuotaExceeded = true;
  throw err;
}

export function parseBlocks(xml) {
  checkCode(xml);
  const out = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

export function totalCountOf(xml) {
  const m = xml.match(/<totalCount>\s*(\d+)\s*<\/totalCount>/);
  return m ? parseInt(m[1], 10) : null;   // 없으면 null — 호출부가 오류로 처리한다
}

// ════════════════════════════════════════════════
//  집계 (순수 함수)
// ════════════════════════════════════════════════

/**
 * 전월세 한 구·한 달·한 유형의 <item> 블록들을 집계한다.
 * 월세액 > 0 이면 월세(반전세 포함), 0 이면 전세.
 * 금액 단위는 API 그대로 만원.
 */
export function aggregateRent(blocks) {
  const a = { n: 0, jeonse: 0, wolse: 0, renew: 0, jDepSum: 0, wDepSum: 0, wRentSum: 0 };
  for (const b of blocks) {
    const dep = num(b, 'deposit') ?? 0;
    const rent = num(b, 'monthlyRent') ?? 0;
    a.n++;
    if (rent > 0) { a.wolse++; a.wDepSum += dep; a.wRentSum += rent; }
    else { a.jeonse++; a.jDepSum += dep; }
    if (tag(b, 'contractType') === '갱신') a.renew++;
  }
  return a;
}

/**
 * 상업업무용 매매 한 구·한 달의 <item> 블록들을 집계한다.
 * 해제(cdealType='O') 건은 거래량에서 빼고 cancelled 로만 센다.
 * buildingType: 집합 = 구분상가·구분사무실, 일반 = 건물 통매매.
 */
export function aggregateNrg(blocks) {
  const a = {
    n: 0, cancelled: 0, direct: 0, corpBuyer: 0,
    unit: 0, whole: 0, unitAmt: 0, wholeAmt: 0,
    // 중위값용 거래 금액 목록(만원). 큰 거래 몇 건이 평균을 크게 끌어올려
    // (2026-10 마포구 구분상가 평균 51억, 전월 5.7억) 화면에는 중위값을 쓴다.
    unitAmts: [], wholeAmts: [],
    use: { retail: 0, office: 0, sales: 0, lodging: 0, etc: 0 },
  };
  // 해제 짝 제거: API 는 해제 행('O')과 같은 계약의 원래 행을 함께 줄 때가 있다
  // (2026-12-08 표본 256행 중 해제 28행, 그중 21행이 원거래 행과 짝). 원거래 행도 뺀다.
  const pairKey = b => ['umdNm', 'jibun', 'dealYear', 'dealMonth', 'dealDay', 'dealAmount',
    'buildingAr', 'plottageAr', 'floor', 'buildingType', 'buildingUse'].map(n => tag(b, n) ?? '').join('|');
  const cancelKeys = new Map();
  for (const b of blocks) if (tag(b, 'cdealType') === 'O') {
    const k = pairKey(b); cancelKeys.set(k, (cancelKeys.get(k) ?? 0) + 1);
  }
  for (const b of blocks) {
    if (tag(b, 'cdealType') === 'O') { a.cancelled++; continue; }
    const k = pairKey(b);
    if (cancelKeys.get(k) > 0) { cancelKeys.set(k, cancelKeys.get(k) - 1); continue; }
    a.n++;
    const amt = num(b, 'dealAmount') ?? 0;
    if (tag(b, 'buildingType') === '집합') { a.unit++; a.unitAmt += amt; a.unitAmts.push(amt); }
    else { a.whole++; a.wholeAmt += amt; a.wholeAmts.push(amt); }
    if (tag(b, 'dealingGbn') === '직거래') a.direct++;
    if (tag(b, 'buyerGbn') === '법인') a.corpBuyer++;
    a.use[useGroup(tag(b, 'buildingUse'))]++;
  }
  return a;
}

// ════════════════════════════════════════════════
//  캐시
// ════════════════════════════════════════════════

function cachePath(kind, ym) { return join(MARKET_CACHE_DIR, `${kind}_${ym}.json`); }

/** 그 달의 신고가 끝난 뒤 받은 캐시인가. 아니면 재수집 창 밖이어도 다시 받는다. */
export function isSettled(ym, fetchedAt) {
  if (!fetchedAt) return false;
  const y = +ym.slice(0, 4), m = +ym.slice(4, 6);
  const settle = new Date(Date.UTC(y, m, 0) + SETTLE_DAYS * 864e5).toISOString().slice(0, 10);
  return fetchedAt >= settle;
}

/** 25개 구·필수 유형이 모두 있는 캐시인가. */
function isComplete(c, codes, types) {
  const bd = c?.byDistrict;
  if (!bd) return false;
  // 상업용은 중위값용 금액 목록까지 있어야 완전하다(2026-12-09 이전 캐시는 목록이 없어 다시 받는다).
  return codes.every(code => bd[code] && (c.kind === 'nrg'
    ? Number.isFinite(bd[code].n) && Array.isArray(bd[code].unitAmts) && Array.isArray(bd[code].wholeAmts)
    : types.every(t => Number.isFinite(bd[code][t]?.n))));
}

export function loadMarketCache(kind, ym) {
  const p = cachePath(kind, ym);
  if (!existsSync(p)) return null;
  try {
    const c = JSON.parse(readFileSync(p, 'utf8'));
    return c.schemaVersion === MARKET_SCHEMA_VERSION ? c : null;
  } catch { return null; }
}

function saveMarketCache(kind, ym, byDistrict, fetchedAt) {
  mkdirSync(MARKET_CACHE_DIR, { recursive: true });
  // 키 순서를 고정해 같은 내용이면 바이트까지 같게 쓴다(불필요한 diff 방지).
  const sorted = Object.fromEntries(Object.keys(byDistrict).sort().map(k => [k, byDistrict[k]]));
  writeFileSync(cachePath(kind, ym),
    JSON.stringify({ schemaVersion: MARKET_SCHEMA_VERSION, kind, ym, fetchedAt, byDistrict: sorted }) + '\n',
    'utf8');
}

// ════════════════════════════════════════════════
//  네트워크
// ════════════════════════════════════════════════

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchAllBlocks(serviceKey, endpoint, lawdCd, ym, paced) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try {
      const blocks = [];
      let total = 0;
      for (let page = 1; ; page++) {
        const url = new URL(endpoint);
        url.searchParams.set('serviceKey', serviceKey);
        url.searchParams.set('LAWD_CD', lawdCd);
        url.searchParams.set('DEAL_YMD', ym);
        url.searchParams.set('pageNo', String(page));
        url.searchParams.set('numOfRows', String(PAGE_SIZE));
        const xml = await paced(async () => {
          const res = await fetch(url.toString());
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.text();
        });
        const got = parseBlocks(xml);
        const tc = totalCountOf(xml);
        if (tc === null) throw new Error('응답 형식 오류 (totalCount 없음)');
        if (page === 1) total = tc;
        else if (tc !== total) throw new Error(`페이지 사이 totalCount 변동 (${total} → ${tc})`);
        blocks.push(...got);
        if (blocks.length >= total || got.length < PAGE_SIZE) break;
      }
      if (blocks.length !== total) throw new Error(`totalCount 불일치 (${total} vs ${blocks.length})`);
      return blocks;
    } catch (err) {
      if (err.isQuotaExceeded) throw err;
      lastErr = err;
      if (attempt < MAX_RETRY) await sleep(1000 * 2 ** (attempt - 1));
    }
  }
  throw lastErr;
}

/**
 * 시장 확장분을 수집한다. 캐시가 있고 재수집 창 밖인 달은 부르지 않는다.
 *
 * @param {object} o
 * @param {string}   o.serviceKey
 * @param {{name:string,code:string}[]} o.districts
 * @param {string[]} o.dealYmdList   YYYYMM 목록 (당월 포함)
 * @param {Set<string>} o.recentYmds 재수집 창
 * @param {boolean}  o.useCache
 * @param {Function} o.paced         ingest.mjs 의 pacer
 * @param {Function} o.runPool       ingest.mjs 의 워커 풀
 * @param {number}   o.workers
 * @param {string}   o.fetchedAt     YYYY-MM-DD
 * @returns {Promise<{caches:{rent:Object,nrg:Object}, stats:Object}>}
 */
export async function collectMarkets(o) {
  const stats = { calls: 0, hits: 0, failedMonths: [], quota: false };
  const caches = { rent: {}, nrg: {} };
  const kinds = [
    { kind: 'rent', types: Object.entries(RENT_ENDPOINTS), agg: aggregateRent },
    { kind: 'nrg',  types: [['all', NRG_ENDPOINT]],       agg: aggregateNrg },
  ];

  const codes = o.districts.map(d => d.code);
  for (const { kind, types, agg } of kinds) {
    const months = [];
    for (const ym of o.dealYmdList) {
      let cached = loadMarketCache(kind, ym);
      if (cached && !isComplete(cached, codes, types.map(t => t[0]))) cached = null;   // 불완전 캐시는 없는 셈
      // 재사용 조건: 재수집 창 밖 + 신고 기한이 지난 뒤 받은 것. 마지막 기회에 실패한 달도 다음에 다시 받는다.
      if (cached && o.useCache && !o.recentYmds.has(ym) && isSettled(ym, cached.fetchedAt)) {
        caches[kind][ym] = cached; stats.hits++; continue;
      }
      months.push({ ym, cached });
    }
    if (months.length === 0) continue;
    console.log(`[market] ${kind}: ${months.length}개월 수집 (구 ${o.districts.length} × 유형 ${types.length})`);

    const tasks = [];
    for (const { ym } of months) for (const d of o.districts) for (const [t, ep] of types) tasks.push({ ym, d, t, ep });
    const fails = new Set();
    // 한도 초과는 종류(API)별로 따로 센다 — 전월세 4종·상업용은 각자 한도가 있다.
    // 한 번 걸리면 그 API 의 남은 요청은 보내지 않고, 이미 25구를 다 받은 달은 저장한다.
    const quotaHit = new Set();
    const results = await o.runPool(tasks, o.workers, async (x) => {
      if (quotaHit.has(x.ep)) { fails.add(x.ym); return null; }
      try {
        stats.calls++;
        return agg(await fetchAllBlocks(o.serviceKey, x.ep, x.d.code, x.ym, o.paced));
      } catch (err) {
        if (err.isQuotaExceeded) {
          if (!quotaHit.has(x.ep)) console.warn(`[market] ${kind}/${x.t}: 일일 한도 초과 — 남은 요청 중단, 다음 수집에서 이어 받음`);
          quotaHit.add(x.ep); stats.quota = true;
        } else {
          // 오류 문구에 URL·키를 넣지 않는다(공개 Actions 로그).
          console.warn(`  [market 실패] ${kind}/${x.d.code}/${x.ym}/${x.t}: ${err.message}`);
        }
        fails.add(x.ym);
        return null;
      }
    });

    const byYm = {};
    tasks.forEach((x, i) => {
      if (results[i] === null) return;
      ((byYm[x.ym] ??= {})[x.d.code] ??= {})[x.t] = results[i];
    });
    for (const { ym, cached } of months) {
      if (fails.has(ym)) {
        stats.failedMonths.push(`${kind}:${ym}`);
        if (cached) caches[kind][ym] = { ...cached, stale: true };
        continue;
      }
      const byDistrict = byYm[ym];
      // 상업용은 유형이 하나라 {all:{...}} 을 한 겹 벗긴다.
      if (kind === 'nrg') for (const c of Object.keys(byDistrict)) byDistrict[c] = byDistrict[c].all;
      caches[kind][ym] = { schemaVersion: MARKET_SCHEMA_VERSION, kind, ym, fetchedAt: o.fetchedAt, byDistrict, _dirty: true };
    }
  }
  return { caches, stats };
}

/** collectMarkets 가 새로 받은 달만 디스크에 쓴다. 거래량 캐시 저장과 같은 시점에 부른다. */
export function saveMarkets(caches) {
  let n = 0;
  for (const kind of Object.keys(caches)) {
    for (const [ym, c] of Object.entries(caches[kind])) {
      if (!c._dirty) continue;
      saveMarketCache(kind, ym, c.byDistrict, c.fetchedAt);
      n++;
    }
  }
  return n;
}

/** 디스크 캐시만으로 caches 를 만든다(네트워크 없음). 셀프테스트·재주입용. */
export function loadAllMarkets(dealYmdList) {
  const caches = { rent: {}, nrg: {} };
  for (const kind of ['rent', 'nrg']) for (const ym of dealYmdList) {
    const c = loadMarketCache(kind, ym);
    if (c) caches[kind][ym] = c;
  }
  return caches;
}

// ════════════════════════════════════════════════
//  data.js 블록 (순수 함수)
// ════════════════════════════════════════════════

const RENT_TYPES = ['apt', 'rh', 'sh', 'offi'];
const zeroRent = () => ({ n: 0, jeonse: 0, wolse: 0, renew: 0, jDepSum: 0, wDepSum: 0, wRentSum: 0 });
const zeroNrg = () => ({ n: 0, cancelled: 0, direct: 0, corpBuyer: 0, unit: 0, whole: 0, unitAmt: 0, wholeAmt: 0,
  unitAmts: [], wholeAmts: [], use: { retail: 0, office: 0, sales: 0, lodging: 0, etc: 0 } });

function addInto(dst, src) {
  for (const [k, v] of Object.entries(src)) {
    if (Array.isArray(v)) { if (Array.isArray(dst[k])) dst[k].push(...v); }
    else if (v && typeof v === 'object') addInto(dst[k], v);
    else dst[k] += v;
  }
}

/** 중위값(만원, 반올림). 목록이 없으면(옛 캐시) null — 화면은 '—' 로 보인다. */
export function median(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const s = [...list].sort((x, y) => x - y), h = s.length >> 1;
  return Math.round(s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2);
}

/** 전월세 한 칸을 화면용 압축 배열로: [건수, 전세, 월세, 갱신, 전세보증금평균, 월세보증금평균, 월세평균] */
function packRent(a) {
  return [a.n, a.jeonse, a.wolse, a.renew,
    a.jeonse ? Math.round(a.jDepSum / a.jeonse) : 0,
    a.wolse ? Math.round(a.wDepSum / a.wolse) : 0,
    a.wolse ? Math.round(a.wRentSum / a.wolse) : 0];
}
/** 상업용 한 칸: [건수, 구분상가, 건물, 구분상가중위액, 건물중위액, 직거래, 법인매수, 해제, 근생, 업무, 판매, 숙박, 기타]
 *  가격은 평균이 아니라 중위값이다 — 큰 거래 한두 건이 평균을 몇 배로 흔든다. */
function packNrg(a) {
  return [a.n, a.unit, a.whole,
    a.unit ? median(a.unitAmts) : null,
    a.whole ? median(a.wholeAmts) : null,
    a.direct, a.corpBuyer, a.cancelled,
    a.use.retail, a.use.office, a.use.sales, a.use.lodging, a.use.etc];
}

/**
 * data.js 의 `markets` 블록을 만든다. 월 축은 기존 periods.month 와 같다(완료월만).
 * 구별·서울합계 모두 압축 배열 시계열로 싣는다 — 25구 × 60개월이라 객체로 두면 무겁다.
 *
 * @param {{rent:Object,nrg:Object}} caches  collectMarkets/loadAllMarkets 결과
 * @param {{name:string,code:string}[]} districts
 * @param {string[]} monthPeriods  ["YYYY-MM", ...]
 */
export function buildMarketsBlock(caches, districts, monthPeriods) {
  const yms = monthPeriods.map(p => p.replace('-', ''));
  const missing = { rent: [], nrg: [] };
  const stale = { rent: [], nrg: [] };

  const rent = { seoul: {}, byDistrict: {} };
  const nrg = { seoul: [], byDistrict: {} };
  for (const t of RENT_TYPES) rent.seoul[t] = [];
  for (const d of districts) {
    rent.byDistrict[d.name] = Object.fromEntries(RENT_TYPES.map(t => [t, []]));
    nrg.byDistrict[d.name] = [];
  }

  for (const ym of yms) {
    const rc = caches.rent[ym];
    const nc = caches.nrg[ym];
    if (!rc) missing.rent.push(ym); else if (rc.stale) stale.rent.push(ym);
    if (!nc) missing.nrg.push(ym); else if (nc.stale) stale.nrg.push(ym);

    const rSeoul = Object.fromEntries(RENT_TYPES.map(t => [t, zeroRent()]));
    const nSeoul = zeroNrg();
    let noList = false;   // 금액 목록이 없는 옛 캐시가 섞이면 서울 중위값은 일부 구만의 값이 되므로 비운다
    for (const d of districts) {
      for (const t of RENT_TYPES) {
        const a = rc?.byDistrict?.[d.code]?.[t];
        rent.byDistrict[d.name][t].push(a ? packRent(a) : null);
        if (a) addInto(rSeoul[t], a);
      }
      const b = nc?.byDistrict?.[d.code];
      nrg.byDistrict[d.name].push(b ? packNrg(b) : null);
      if (b) { addInto(nSeoul, b); if (!Array.isArray(b.unitAmts) || !Array.isArray(b.wholeAmts)) noList = true; }
    }
    for (const t of RENT_TYPES) rent.seoul[t].push(rc ? packRent(rSeoul[t]) : null);
    if (noList) { nSeoul.unitAmts = null; nSeoul.wholeAmts = null; }
    nrg.seoul.push(nc ? packNrg(nSeoul) : null);
  }

  return {
    schema: {
      rent: ['n', 'jeonse', 'wolse', 'renew', 'jeonseDepAvg', 'wolseDepAvg', 'wolseRentAvg'],
      nrg: ['n', 'unit', 'whole', 'unitAmtMedian', 'wholeAmtMedian', 'direct', 'corpBuyer', 'cancelled',
        'useRetail', 'useOffice', 'useSales', 'useLodging', 'useEtc'],
      unit: '만원',
    },
    rentTypes: { apt: '아파트', rh: '연립·다세대', sh: '단독·다가구', offi: '오피스텔' },
    notes: {
      rent: '월세액이 있으면 월세(반전세 포함), 없으면 전세. 계약일 기준 월. 출처 국토교통부 RTMS 전월세 실거래',
      nrg: '상업업무용 매매. 구분상가 = 집합건물(구분 소유), 건물 = 일반건물 통매매. 해제 거래 제외. 가격은 중위값. 출처 국토교통부 RTMS',
      dosi: '도시형생활주택은 RTMS 에 별도 유형이 없어 연립·다세대(또는 아파트)에 포함된다',
    },
    missing, stale,
    rent, nrg,
  };
}

// ════════════════════════════════════════════════
//  셀프테스트 — node dashboard/ingest-market.mjs --selftest (네트워크 없음)
// ════════════════════════════════════════════════
function selfTest() {
  const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); };
  const rentXml = `<response><header><resultCode>000</resultCode></header><body><items>
    <item><deposit>140,000</deposit><monthlyRent>0</monthlyRent><contractType>갱신</contractType></item>
    <item><deposit>1,000</deposit><monthlyRent>95</monthlyRent><contractType> </contractType></item>
    <item><deposit>3,000</deposit><monthlyRent>105</monthlyRent><contractType>신규</contractType></item>
  </items><totalCount>3</totalCount></body></response>`;
  const r = aggregateRent(parseBlocks(rentXml));
  eq(r, { n: 3, jeonse: 1, wolse: 2, renew: 1, jDepSum: 140000, wDepSum: 4000, wRentSum: 200 }, '전월세 집계');
  eq(totalCountOf(rentXml), 3, 'totalCount');

  const nrgXml = `<response><header><resultCode>000</resultCode></header><body><items>
    <item><buildingType>일반</buildingType><buildingUse>업무</buildingUse><buyerGbn>법인</buyerGbn><cdealType> </cdealType><dealAmount>5,500,000</dealAmount><dealingGbn>중개거래</dealingGbn></item>
    <item><buildingType>집합</buildingType><buildingUse>제1종근린생활</buildingUse><buyerGbn>개인</buyerGbn><cdealType> </cdealType><dealAmount>54,000</dealAmount><dealingGbn>직거래</dealingGbn></item>
    <item><buildingType>집합</buildingType><buildingUse>판매</buildingUse><buyerGbn>개인</buyerGbn><cdealType>O</cdealType><dealAmount>10,000</dealAmount><dealingGbn>중개거래</dealingGbn></item>
  </items><totalCount>3</totalCount></body></response>`;
  const n = aggregateNrg(parseBlocks(nrgXml));
  eq([n.n, n.cancelled, n.unit, n.whole, n.unitAmt, n.wholeAmt, n.direct, n.corpBuyer], [2, 1, 1, 1, 54000, 5500000, 1, 1], '상업용 집계(해제 제외)');
  eq(n.use, { retail: 1, office: 1, sales: 0, lodging: 0, etc: 0 }, '용도 묶음');

  // 해제 짝: 원거래 행 + 해제 행이 함께 오면 둘 다 거래량에서 빠진다
  const pairXml = `<resultCode>000</resultCode><totalCount>3</totalCount>
    <item><umdNm>역삼동</umdNm><jibun>1**</jibun><dealDay>3</dealDay><dealAmount>30,000</dealAmount><buildingType>집합</buildingType><cdealType> </cdealType></item>
    <item><umdNm>역삼동</umdNm><jibun>1**</jibun><dealDay>3</dealDay><dealAmount>30,000</dealAmount><buildingType>집합</buildingType><cdealType>O</cdealType></item>
    <item><umdNm>역삼동</umdNm><jibun>2**</jibun><dealDay>3</dealDay><dealAmount>30,000</dealAmount><buildingType>집합</buildingType><cdealType> </cdealType></item>`;
  const pr = aggregateNrg(parseBlocks(pairXml));
  eq([pr.n, pr.cancelled, pr.unitAmt], [1, 1, 30000], '해제 짝 제거');

  // 결과 코드 없는 응답은 0건으로 통과하지 않는다
  let fmtErr = false;
  try { parseBlocks('<html>Service Unavailable</html>'); } catch { fmtErr = true; }
  eq(fmtErr, true, 'resultCode 없는 응답 거부');
  let gw = false;
  try { parseBlocks('<cmmMsgHeader><returnReasonCode>22</returnReasonCode></cmmMsgHeader>'); } catch (e) { gw = !!e.isQuotaExceeded; }
  eq(gw, true, '게이트웨이 한도 초과 신호');
  eq(totalCountOf('<resultCode>00</resultCode>'), null, 'totalCount 없음 = null');

  // 확정 판정: 10월분은 말일+45일(12-15) 이후 받은 것만 확정
  eq([isSettled('202610', '2026-12-14'), isSettled('202610', '2026-12-15'), isSettled('202610', undefined)], [false, true, false], '확정 판정');

  let quota = false;
  try { parseBlocks('<resultCode>22</resultCode><resultMsg>LIMIT</resultMsg>'); } catch (e) { quota = !!e.isQuotaExceeded; }
  eq(quota, true, '한도 초과 신호');

  const D = [{ name: '갑구', code: '1' }, { name: '을구', code: '2' }];
  const caches = {
    rent: { '202601': { byDistrict: { 1: { apt: r, rh: r, sh: r, offi: r }, 2: { apt: r, rh: r, sh: r, offi: r } } } },
    nrg: { '202601': { byDistrict: { 1: n, 2: n } }, '202602': { stale: true, byDistrict: { 1: n } } },
  };
  const b = buildMarketsBlock(caches, D, ['2026-01', '2026-02']);
  eq(b.rent.seoul.apt[0], [6, 2, 4, 2, 140000, 2000, 100], '서울 전월세 합산·평균');
  eq(b.rent.seoul.apt[1], null, '자료 없는 달은 null');
  eq(b.missing, { rent: ['202602'], nrg: [] }, 'missing');
  eq(b.stale, { rent: [], nrg: ['202602'] }, 'stale');
  eq(b.nrg.seoul[1][0], 2, '일부 구만 있는 달은 있는 구만 합산');
  eq(b.nrg.byDistrict['을구'][1], null, '빠진 구는 null');

  // 중위값: 홀수·짝수·빈 목록, 그리고 큰 거래 한 건에 흔들리지 않음
  eq([median([3, 1, 2]), median([1, 2, 3, 10]), median([]), median(undefined)], [2, 3, null, null], '중위값');
  eq(n.unitAmts, [54000], '구분상가 금액 목록(해제 제외)');
  eq(b.nrg.seoul[0].slice(3, 5), [54000, 5500000], '서울 중위값 = 구 목록을 합친 중위값');
  const big = { ...n, unit: 3, unitAmts: [30000, 40000, 5100000] };
  const b2 = buildMarketsBlock({ rent: {}, nrg: { '202601': { byDistrict: { 1: big, 2: n } } } }, D, ['2026-01']);
  // 서울 = [3억, 4억, 5.4억(을구), 510억] → 중위 4.7억. 평균이면 약 130억이 된다.
  eq(b2.nrg.seoul[0][3], 47000, '큰 거래 1건이 있어도 중위값은 흔들리지 않음');
  // 금액 목록이 없는 옛 캐시: 구도 서울도 가격 칸은 null
  const old = { ...n }; delete old.unitAmts; delete old.wholeAmts;
  const b3 = buildMarketsBlock({ rent: {}, nrg: { '202601': { byDistrict: { 1: old, 2: n } } } }, D, ['2026-01']);
  eq([b3.nrg.byDistrict['갑구'][0][3], b3.nrg.seoul[0][3], b3.nrg.seoul[0][1]], [null, null, 2], '옛 캐시는 가격만 비움');
  console.log('[market selftest] PASS');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1]) && process.argv.includes('--selftest')) selfTest();
