import { deepEqual, equal, throws } from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildReport, openWeeklyReport, recordWeeklyDelta, reportWeekStart, serializeWeeklyReport,
} from './ingest.mjs';

const row = (amount, fields = {}) => ({
  name: '시험단지', umdNm: '시험동', jibun: '1', year: 2026, month: 12, day: 1,
  amount, area: 84.6, floor: 5, buildYear: 2000, dealingGbn: '중개거래', ...fields,
});
const base = row(51000, { day: 1 });
const incoming = row(63000, { day: 2 });
const extra = row(71000, { day: 3 });
const apt0 = [base];
const apt1 = [base, incoming];
const offi0 = [base];
const offi1 = [base, incoming];
const rh0 = [base];
const rh1 = [base, incoming];
const week1 = '2026-12-07';
const before = '2026-11-30';

function load(previousDate = before, state = null, week = week1) {
  return openWeeklyReport(week, previousDate, state);
}
function changes(weekly, a, b, type = 'apt') {
  recordWeeklyDelta(weekly, '11680', type, a, b);
}
function report(weekly, apt, rh = [], offi = []) {
  return buildReport({ 강남구: { apt, rh, offi } }, null, null, null, null, null, weekly);
}

test('월요일 한국시간 경계에서 주간 기준이 바뀐다', () => {
  equal(reportWeekStart(new Date('2026-12-06T14:59:59Z')), before);
  equal(reportWeekStart(new Date('2026-12-06T15:00:00Z')), week1);
  equal(reportWeekStart(new Date('2026-12-13T15:00:00Z')), '2026-12-14');
});

test('같은 날·같은 주 무변경 재수집이 01·03과 첫 화면 집계를 보존한다', () => {
  const first = load();
  changes(first, apt0, apt1);
  changes(first, rh0, rh1, 'rh');
  changes(first, offi0, offi1, 'offi');
  const initial = report(first, apt1, rh1, offi1);
  equal(initial.meta.targetCount, 3);
  equal(initial.apt.target, 1);
  equal(initial.apt.counts.high, 1);
  equal(initial.nonApt.rh.target, 1);
  equal(initial.nonApt.offi.target, 1);
  for (const date of [week1, '2026-12-10']) {
    const persisted = JSON.parse(JSON.stringify(serializeWeeklyReport(first)));
    const replay = load(date, persisted);
    changes(replay, apt1, [...apt1].reverse());
    changes(replay, rh1, rh1, 'rh');
    changes(replay, offi1, offi1, 'offi');
    deepEqual(report(replay, apt1, rh1, offi1), initial);
    deepEqual(serializeWeeklyReport(replay), persisted);
  }
});

test('추가, 같은 키의 복수 건, 신규 계약 해제·복원, 기존 계약 해제를 구별한다', () => {
  const weekly = load();
  changes(weekly, apt0, apt1);
  const doubled = [...apt1, { ...base }, extra];
  changes(weekly, apt1, doubled);
  equal(report(weekly, doubled).apt.target, 3);
  const cancelled = [...doubled, { ...incoming, cdealType: 'O' }, { ...base, cdealType: 'O' }];
  changes(weekly, doubled, cancelled);
  equal(report(weekly, cancelled).apt.target, 1);
  changes(weekly, cancelled, doubled);
  equal(report(weekly, doubled).apt.target, 3);
  const restored = [...apt0, extra];
  changes(weekly, doubled, restored);
  equal(report(weekly, restored).apt.target, 1);
});

test('다음 주는 새 기준선, 빈 캐시 초회 수집은 유입으로 오인하지 않는다', () => {
  const week = load();
  changes(week, apt0, apt1);
  const next = load('2026-12-10', serializeWeeklyReport(week), '2026-12-14');
  changes(next, apt1, [...apt1, extra]);
  changes(next, undefined, offi1, 'offi');
  const actual = report(next, [...apt1, extra], [], offi1);
  equal(actual.meta.target, '최근 신고분(12/10 이후)');
  equal(actual.meta.targetCount, 1);
  equal(actual.nonApt.offi.target, 0);
});

test('현재 주의 손상된 비교 기준은 거부한다', () => {
  throws(() => load(week1, { weekStart: week1, schemaVersion: 1, originalCounts: [['x', -1]] }));
});
