# 서울 부동산 거래량 대시보드

국토교통부 RTMS 실거래가 API에서 서울 25개 자치구의 주택 매매 건수를 수집·집계해
정적 페이지 하나로 만들고, GitHub Actions가 GitHub Pages에 발행한다. 주 1회 갱신.
라이브: https://stats.thebarunrealty.com/ (저장소: https://github.com/thebarunrealty/seoul-trade-dashboard)

**화면과 데이터는 분리돼 있다**(2026-08-12). `dashboard.html`이 `<script src="data.js">`로
`data.js`를 읽고, `data.js`는 `window.__DASHBOARD_DATA__`에 값을 담는다. `fetch`가 아니라
script 태그를 쓰는 이유는 `file://`로 열어도 동작하게 하기 위해서다.

## 폴더

- `dashboard/` — 제품 전체
  - `ingest.mjs` — 수집·집계·주입. API 4종(apt/rh/sh/offi) × 25구 × 2022-01(`START_YM`)~현재
  - `dashboard.html` — 화면. Chart.js와 Tailwind는 인라인(CDN 의존 없음)
  - `data.js` — 화면이 읽는 데이터. `window.__DASHBOARD_DATA__` 전역. `inject()`가 생성
  - `data.json` — 같은 내용의 표준 JSON. 다른 프로그램용 중간 재료 (gitignored)
  - `.cache/ingest/` — API 원본 응답 캐시 5,600개. **git 추적 대상이다**(러너와
    로컬이 같은 캐시를 봐야 한다)
  - `docs/실데이터_연동_가이드.md` — 운영 문서
  - `scripts/` — `run-ingest.sh` → `deploy.sh`. **수집 이관 후 평시에는 쓰지 않는다**
    (아래 규칙 참조). 로컬 디버깅용으로만 남겨 뒀다
- `.github/workflows/`
  - `pages.yml` — 화면·데이터가 푸시되면 두 파일만 `_site/`에 조립해 Pages로 발행
  - `freshness.yml` — 매일 라이브 수집일 확인, 7일 넘으면 실패 + 이슈 생성
  - `verify.yml` — 러너에서 `npm run verify` 통과 보장
  - `claude.yml` — 이슈·PR의 `@claude` 멘션으로 에이전트 실행
  - `ingest.yml` — **수집**. 매주 월 07:00 KST(`cron '0 22 * * 0'` UTC) + 수동 실행.
    성공했고 데이터가 바뀐 경우에만 PR 을 열어 병합하고 발행을 호출한다
  - `ingest-rebuild.yml` — **정비사업 수집**. 매월 2일 05:00 KST(`cron '0 20 1 * *'` UTC)
    + 수동 실행. `.cache/rebuild/` 만 갱신하고 PR 로 병합한다. 화면 반영은 다음
    월요일 `ingest.yml` 의 몫이다(발행을 직접 부르지 않는다)
  - `ingest-price.yml` — **가격 수집 + ⑥ 반영**. 한국부동산원 R-ONE 주간 아파트
    매매가격지수. 목 15:00 / 목 21:00 / 금 09:00 KST 세 번(`0 6 * * 4`,
    `0 12 * * 4`, `0 0 * * 5` UTC). 발표가 늦거나 예약이 밀려도 그 주를 놓치지
    않으려는 그물이다 — 아직 발표 전이면 아무것도 바꾸지 않고 **정상 종료**한다.
    `.cache/price/` 를 갱신한 뒤 **`ingest.mjs --price-only` 로 `data.js` 의 가격
    블록만 갈아 넣고**, 캐시·`data.js`·`dashboard.html` 을 한 PR 로 병합한 다음
    `report.yml` 을 불러 **06번 그림만** 다시 그린다(2026-10-09, PR #60).
    거래량과 `generatedAt` 은 건드리지 않는다 — RTMS 를 부르지 않는다.
    주입은 **캐시가 바뀌었는지와 무관하게 늘 돈다**(아래 규칙 참조)
  - `report.yml` — **리포트 PNG**. cron 없음. `ingest.yml`(월) 과
    `ingest-price.yml`(목) 이 부르거나 수동 실행. 장수가 고정이 아니다 —
    매주 4장, 정비사업(05)은 새 지정·해제가 생긴 수집에만, 가격(06)은 매주.
    목요일 호출에서는 06 만 바뀐다 — ①~⑤ 는 같은 `data.js` 를 읽어 PNG 가
    바이트까지 같아 커밋 diff 에 잡히지 않는다(2026-10-09 실측, PR #62)
- `.github/claude-ci-settings.json` — CI 전용 permissions. `ask`를 두지 않는다
  (CI엔 물어볼 사람이 없어 ask가 곧 거부가 된다). 훅 3개는 로컬과 동일하게 싣는다
- `docs/` — 기술 조사·작업 기록. 사업·기획 문서는 넣지 않는다(아래 참조)

## 실행

```sh
node dashboard/ingest.mjs            # 수집 (캐시 활용). RTMS_SERVICE_KEY 필요
node dashboard/ingest.mjs --fresh    # 캐시 무시 전체 재수집
node dashboard/ingest.mjs --selftest # 픽스처로 파이프라인 검증
npm run price-only                   # ⑥ 가격만 data.js 에 다시 주입 (키 불필요)
sh dashboard/scripts/deploy.sh       # 두 파일 커밋·푸시 후 라이브 반영 검증
npm run verify                       # puppeteer UI 품질 게이트
```

자동 실행: **GitHub Actions `ingest.yml`**, 매주 월 07:00 KST(거래량 전체).
가격만 목요일에 `ingest-price.yml` 이 따로 돈다. 로컬 LaunchAgent
`com.kuka.dashboard-ingest`는 2026-08-13 이관과 함께 내렸다(plist 는 `.disabled` 로
남겨 뒀다 — 되돌리는 법은 `docs/자동화-구축.md`).

## 손대면 안 되는 것

- `dashboard.html`의 `<script src="data.js?v=...">` 참조 — `ingest.mjs`의 `inject()`가
  정규식으로 존재를 검사하고, 없으면 **예외를 던져 수집이 실패한다**. 태그가 남아 있어도
  파일이 없으면 화면이 목데이터로 뜬다. `?v=`는 `data.js` 내용의 sha256 앞 8자로
  `inject()`가 자동 갱신한다(브라우저가 낡은 데이터를 쓰는 것을 막는다. 수집일 기준으로
  하면 같은 날 재수집 시 버전이 그대로라 무효화에 실패한다). 손으로 고치지 말 것.
- `dashboard.html`과 `data.js`는 **항상 함께** 다룬다(배포·전달·커밋). 하나만 최신이면
  화면과 데이터가 어긋난다. `deploy.sh`가 두 파일을 함께 올리고 각각 라이브 검증하며,
  `pages.yml`도 발행 전에 둘 다 있는지 점검한다.
- 배포는 **자기 저장소 Pages**다. 별도 배포 저장소도, 토큰도 없다. `main`에 푸시하면
  `pages.yml`이 두 파일만 `_site/`로 조립해 발행한다(저장소 전체가 서빙되지 않는다).
- 대시보드를 남에게 줄 때는 **파일이 아니라 라이브 링크**를 준다. 단일 파일 전달
  모델은 2026-08-12 데이터 분리로 폐기했다.
- **수집은 러너가 한다. 로컬 실행은 디버깅용이며 커밋하지 않는다.** 정본은
  `origin/main` 하나다. 양쪽에서 수집하면 같은 캐시 파일 200개를 두 곳이 고쳐
  충돌하고, 신고 지연 때문에 과거 월의 값까지 갈라진다. 둘 다 정상 종료하므로
  어느 쪽이 맞는지 판단할 근거가 없다. 로컬에서 돌렸으면 `git checkout` 으로 되돌린다.
- `.cache/ingest/` — 원본 응답 5,600개. 지우면 전량 재수집(API 5,600회)이다.
  이제 git 에 있으므로 실수로 지워도 `git checkout` 으로 돌아온다.
- **이 저장소는 공개다.** 커밋하는 모든 것이 공개되고, 이력에 한 번 들어가면 재작성
  없이는 못 지운다. `.env`의 키는 당연히 커밋 금지.
- **사업·기획 문서는 저장소에 넣지 않는다.** 대표 녹취 정리, 서비스 기획서, 특허·IR
  자료, 타 제품 소스가 해당한다. 코드와 기술 문서만 둔다. 이 원칙을 어겨서
  `drive-docs/`와 `newsletter/`를 이력에서 제거한 적이 있다(2026-08-13).
- **작업 기록 문서도 사업 정보를 인용하면 같은 규칙을 받는다.** 조사·회고처럼
  "코드 문서" 얼굴을 하고 있어도, 사업 문서의 **파일명·브랜드명·목차·크기**를 적으면
  본문이 없어도 사업 정보가 공개된다. `docs/저장소-현황-조사.md`가 그래서
  이력에서 제거됐다(2026-08-13). 무엇이 있었는지 적어야 할 때는 이름 대신 성격만
  적는다 — 제품명·문서 제목을 그대로 적지 말고 "타 제품 기획 문서" 처럼 성격만 쓴다.
- **공개 전 점검은 이스케이프 없는 방식으로 한다.** `git ls-files`는 한글 파일명을
  `"docs/\354\240\200…"` 로 인용해서 내보내므로, 한글 이름을 노린 grep이 조용히
  0건을 반환한다. 위 파일을 처음 확인에서 놓친 원인이 이것이다.
  **`git log --name-only`·`git ls-tree` 도 똑같이 인용한다.** 검사할 때는
  `git -c core.quotepath=false <명령>` 을 붙이거나 `git ls-files -z | tr '\0' '\n'`
  을 쓴다. **0건이 나오면 "깨끗하다"로 읽지 말고, 반드시 있어야 할 경로를
  같은 명령으로 한 번 찾아 검사가 닿는지부터 확인한다**(대조군).
- 캐시 스키마를 바꿀 때는 `ingest.mjs`의 `CACHE_SCHEMA_VERSION` 상수를 올린다
  (현재 3). 그래야 구버전 캐시가 무효가 되어 전량 재수집된다.
- **"확정"의 정의는 `ingest.mjs`의 `REPORT_LAG_DAYS`(30일) 하나다.** 헤드라인이
  어느 달을 세우는지, 추이 그래프가 몇 칸을 빗금 치는지, 증감률에 "신고 진행 중"이
  붙는지가 전부 여기서 나와 `data.js`의 `report.confirm` 으로 화면에 실린다.
  화면에 상수를 따로 두지 말 것 — 예전에 `PROVISIONAL_SPAN` 이 화면 두 곳에
  복제돼 있었고 리포트와 값이 어긋났다(2026-09-30 정리).
- **재수집 창(`RECENT_REFETCH_MONTHS`)은 3개월 아래로 내리지 않는다.** 2개월이면
  신고 기한(말일+30일)이 끝나기 전에 창을 벗어나는 달이 생겨 미완성인 채로 얼어붙는다.
  실제로 2026-08 이 3,115건(7월 대비 −37%)에서 멈출 뻔했다.
- **`reports/latest/05.png` 를 지우지 않는다.** 정비사업 그림이 없는 주에도 그대로
  둔다 — 회사 사이트(`~/barun-realestate-site/index.html`)가 이 주소를 `<img>` 와
  다운로드 링크로 직접 걸고 있어 지우면 깨진 이미지가 뜬다. 그 주 산출물인지는
  `reports/latest/manifest.json` 의 `rebuildIncluded` 와 `date` 로 판정한다.
- **가격(⑥)의 출처 교체 지점은 `dashboard/ingest-price.mjs` 하나다.** 주간 통계는
  폐지·개편 논의가 있어(2026-06~07 보도) 출처가 바뀔 수 있다. 그 파일은 "출처에서
  지수를 받아 오는 일"만 하고 `{asOf, prevAsOf, source, index:{지역:{cur,prev,path}}}`
  라는 **출처 중립 형태**만 내보낸다. 변동률 계산·화면 가공은 `ingest.mjs` 의
  `buildPriceBlock()` 이 한다. 갈아 끼울 때 `ingest-price.mjs` 만 새로 쓴다.
- **가격 변동률은 지수에서 계산한다.** 출처가 변동률을 주지 않는다. 2026-09-30 검증:
  두 주(202637→38, 202638→39) × 25개 구 전부 공식 발표와 일치했다.
  **권역은 출처가 주는 권역 지수로 계산한다 — 자치구 평균을 쓰면 안 된다**
  (출처는 가중 지수라 단순평균과 최대 0.054%p 어긋난다). `verify-report.mjs` 가 막는다.
- **R-ONE 식별자는 상수로 두되 수집 때 검증한다.** `STATBL_ID=T244183132827305`,
  `ITM_ID=10001`, 서울 CLS_ID 33개. 수집 시작에 `SttsApiTblItm.do` 로 대조해
  하나라도 어긋나면 **예외를 던져 실패시킨다.** 사이트 내부 주소(`easyStatList.do`)는
  쓰지 않는다 — 문서가 없고 예고 없이 바뀐다.
- **리포트 06 은 가격이다.** 01~05 는 외부 사이트가 하드코딩으로 걸고 있어 번호를
  재배치할 수 없다. 그래서 새 그림은 05 가 아니라 06 이다.
- **⑥ 만 따로 넣는 길은 `ingest.mjs --price-only` 하나다**(2026-10-09 신설).
  가격 발표는 목요일 14시고 거래량 수집은 월요일이다. 목요일에 `ingest.yml` 전체를
  부르면 RTMS 를 수천 건 다시 받고 거래량 숫자까지 주중에 바뀐다 — 주간 뉴스가 읽는
  ①~⑤ 가 월요일 것과 달라진다. `--price-only` 는 `data.js` 를 되읽어 `report.price`
  한 블록만 갈아 끼우고 `inject()` 로 다시 쓴다. `generatedAt` 과 ①~⑤ 는 그대로다.
  **`refreshPriceOnly()` 는 동기 함수다 — 네트워크를 탈 수 없고 `RTMS_SERVICE_KEY` 도
  필요 없다.** 비동기로 바꾸지 말 것. 그 동기성이 "목요일에 거래량이 안 흔들린다" 의
  근거이고, 워크플로가 그 단계에 키를 넘기지 않는 이유다.
  손으로 돌릴 때는 `npm run price-only`. 멱등하다 — 캐시 주차가 이미 `data.js` 에
  실린 주차와 같으면 아무것도 쓰지 않는다. 다만 **로컬 실행분은 커밋하지 않는다**
  (위 "수집은 러너가 한다" 와 같은 규칙). 러너가 만든 것과 바이트까지 같다.
- **목요일 주입은 캐시가 바뀌었는지와 무관하게 늘 돌린다.** 조건을 걸면 안 되는
  이유가 둘이다. (1) 캐시는 병합됐는데 주입 단계가 죽은 회차가 생기면, 조건부로는
  캐시가 더 바뀌지 않는 한 영영 다시 잡히지 않는다 — 캐시와 `data.js` 가 어긋난 채
  남고 그 사이 `report.yml` 은 아래 캐시 대조 검사에 걸려 계속 실패한다.
  (2) 이미 받아 둔 주차를 화면에 밀어 넣는 것이 사람이 이 워크플로를 손으로 돌리는
  주된 이유다. 실제로 2026-10-09 첫 수동 실행이 (1) 의 상황("캐시 변경 없음" +
  화면은 한 주 전)이었고 늘 도는 주입이 그것을 잡았다. 공짜다 — API 를 부르지 않는다.
  **캐시와 `data.js` 는 한 PR 로 넣는다.** 나누면 (1) 의 창이 생긴다.
- **`checkPrice()` 는 ⑥ 의 기준일을 가격 캐시의 가장 최근 주와 대조한다.**
  없으면 안 되는 이유: 한 주 묵은 조사분이 그림으로 나가도 **그 두 주차끼리 계산은
  맞아서** 변동률 재계산 검사가 전부 통과한다. 숫자가 다 맞는데 주가 틀린 것은
  캐시와 직접 대보지 않으면 잡을 방법이 없다. 이 검사가 목요일 주입이 빠진 회차를
  발행 전에 세운다(`verify-report` 실패 → PNG 도 발행도 안 나간다).
- **목요일 06 은 새 폴더를 만들지 않고 그 주 월요일 폴더를 덮어쓴다.** 폴더 이름은
  `manifest.date` = `data.js` 의 `generatedAt`(거래량 수집일)이고 `--price-only` 가
  그 값을 건드리지 않기 때문이다. 가격 기준일이 바뀐 사실은 `manifest.json` 의
  `price.asOf` 가 알린다 — `date` 는 거래량 수집일로 두고 `asOf` 만 그 주 조사일로
  올라간다. 받는 쪽(`Shorts_Automation`)은 그 둘을 따로 읽는다.
- **월요일 흐름은 이 변경으로 바뀌지 않았다.** `ingest.yml`·`report.yml`·`pages.yml`·
  `render-report.mjs` 무변경이고 `ingest.mjs` 의 `main()` 본문에도 손대지 않았다
  (추가분은 전부 `main()` 밖이다). 월요일 전체 수집은 같은 캐시에서 ⑥ 를 다시
  만들므로 목요일에 넣은 값과 같은 값이 나온다 — 가격이 월요일에 번복되지 않는다.
  확인법은 `dashboard/research/목요일-가격반영-보고.md`(gitignored, 로컬) 에 있다.
- **④ 변경 판정의 기준선은 `manifest.json` 의 `lastPublishedRebuildSignature` 다.**
  직전 `data.js` 와 비교하면 안 된다 — 수집이 `changed:true` 인 `data.js` 를 먼저
  커밋하고 그다음 `report.yml` 을 부르므로, 렌더가 실패하면 다음 수집이 같은 지문끼리
  비교해 `changed:false` 가 되고 그 변경분이 영영 발행되지 못한다. 발행된 것만
  기준선으로 올리면 실패한 회차가 다음 수집에서 자동으로 다시 잡힌다.
- **⑦ 시장별 현황·리포트 발급(2026-12-08 신설)의 수집 지점은 `dashboard/ingest-market.mjs` 하나다.**
  상업업무용 매매(NrgTrade)와 주택 전월세 4종(Apt/RH/SH/Offi Rent)을 받아
  **구×월×유형 집계만** `.cache/market/{rent|nrg}_YYYYMM.json` 에 저장한다(전 기간 1.3MB).
  원본은 저장하지 않는다 — 전월세 원본은 13개월에 235MB 라 공개 git 에 넣을 수 없다.
  `main()` 이 거래량 수집 뒤에 `collectMarkets()` 를 부르고, `data.js` 의 `markets` 블록과
  월별 `nonAptBy`([연립다세대, 단독다가구, 오피스텔], 합 = `nonApt`)를 싣는다.
  **이 수집이 실패해도 거래량 발행은 막지 않는다** — 실패한 달은 이전 캐시를 `stale` 로 쓰고
  `markets.stale`/`markets.missing` 에 남긴다. 한 달은 25개 구가 전부 성공해야 저장한다.
  재수집 창은 거래량과 같은 `RECENT_REFETCH_MONTHS` 다. 셀프테스트는
  `node dashboard/ingest-market.mjs --selftest`. 화면 코드는 `dashboard.html` 끝의
  "시장·발급" 스크립트 하나이며 기존 함수는 `setViewMode` 를 감싸기만 했다.
  리포트 발급은 서버 없이 브라우저 인쇄(PDF 저장)다. 링크로 열기:
  `?issue=client|agent&r=<자치구>&ym=YYYY-MM`, 시장 탭은 `?mk=apt|non|nrg`.
  기존 PNG 01~06 은 그대로다(번호 규칙 위 참조).
  **상업용 가격은 평균이 아니라 중위값이다**(2026-12-09). 구분상가 한 구·한 달이 수십 건이라 큰 거래
  한두 건이 평균을 몇 배로 흔든다(2026-10 마포구 평균 50.6억, 중위 13.8억). 그래서 nrg 캐시는 금액 목록
  (`unitAmts`·`wholeAmts`)을 함께 저장하고, 목록이 없는 옛 캐시는 불완전으로 보아 다시 받는다.
