# 연구실 연구비·증빙 통합 포털

성균관대학교 신소재공학부 **SMPL(원병묵 교수님) · AEML(이후정 교수님)** 연구실의 연구비 집행·증빙을 한 화면에서 처리하는 포털입니다.

- 학생: 이름 + PIN 로그인 → 배정된 과제의 **세목별 남은 연구비** 확인, **출장 신청 / 청구서 작성**, 증빙 업로드, 전체 사용 내역 확인
- 관리자(조은비 님): 관리자 PIN 로그인 → `접수 · 정산 처리`(기본) 와 `과제 · 세목 · 학생 설정` 두 탭
- 연구실 분리: 학생은 연구실별 전용 링크(`?lab=smpl` / `?lab=aeml`)로 들어오고, 관리자는 화면 안의 `[전체] · [SMPL] · [AEML]` 탭으로 바꿔 봅니다
- 연동: Cloudflare Worker(KV) + Google Apps Script → 지메일 증빙 첨부 발송, 노션 「✅ 은비 오늘 할 일」 자동 추가

## 파일 구성

| 파일 | 설명 |
| --- | --- |
| `index.html` | 포털 전체 화면(단일 파일, 프레임워크 없음). 로컬 저장 + Worker 동기화 지원 |
| `worker.js` | Cloudflare Worker. 포털 상태 저장, PIN 검증, Apps Script로 신청/증빙 전달 |
| `apps-script.gs` | Google Apps Script 웹훅. 지메일 첨부 발송 + 노션 할 일 행 추가 |
| `.nojekyll` | GitHub Pages Jekyll 처리 생략 |

## 1. 화면 배포 (GitHub Pages)

이 저장소는 `main` 브랜치 루트를 그대로 Pages로 배포합니다.

1. 저장소 → Settings → Pages → Source: **Deploy from a branch**, Branch: `main` / `/ (root)`
2. 배포 후 주소: `https://hamtole.github.io/<저장소이름>/`

Worker를 연결하지 않아도 화면은 **이 브라우저(localStorage)** 에 저장되며 모든 기능이 동작합니다.

## 2. 관리자 화면에서 바로 연결 (Worker 없이 시작)

1. 포털 접속 → `관리자로 로그인` → 관리자 PIN `0000`
2. `과제 · 세목 · 학생 설정` 탭에서 과제·세목·학생·PIN·규정 URL 정리
3. 초기 학생 PIN은 모두 `1234` (관리자 화면에서 변경)

## 3. Cloudflare Worker 연결 (여러 기기 실시간 공유)

1. Cloudflare 대시보드 → Workers & Pages → **Create** → Worker 이름 `lab-portal-worker`
2. `worker.js` 내용을 그대로 붙여넣고 **Deploy**
3. KV: Storage & Databases → KV → **Create namespace** `lab-portal-kv`
   → Worker → Settings → Bindings → **KV namespace** 추가, Variable name: `LAB_PORTAL_KV`, Namespace: `lab-portal-kv`
4. Worker → Settings → Variables:
   - `GAS_WEBHOOK_URL` = (아래 4번 Apps Script 배포 주소)
   - `WEBHOOK_SECRET` = 임의 문자열 (Apps Script의 `SECRET`과 같게)
   - `ALLOWED_ORIGIN` = `https://hamtole.github.io` (권장)
5. Deploy 후 Worker 주소(`https://lab-portal-worker.<계정>.workers.dev`)를 복사
6. 포털 관리자 화면 → `백엔드 연결` 에 주소 입력 → **연결 테스트**
   (처음 연결하면 이 브라우저의 상태가 Worker로 업로드됩니다)

## 4. Google Apps Script (지메일 + 노션)

1. https://script.google.com → 새 프로젝트 → `apps-script.gs` 내용 붙여넣기
2. 프로젝트 설정 → 스크립트 속성:

| 속성 | 값 |
| --- | --- |
| `MAIL_TO` | `mynamebiya@gmail.com` |
| `NOTION_TOKEN` | Notion 내부 통합 토큰 (`secret_...`) |
| `NOTION_DS_ID` | `4238d929-53b6-80b7-b77c-000b394f4d4e` (✅ 은비 오늘 할 일) |
| `SECRET` | Worker의 `WEBHOOK_SECRET`과 같은 값 |
| `PORTAL_URL` | `https://hamtole.github.io/<저장소이름>/` |

3. 배포 → 새 배포 → 유형 **웹 앱** / 다음 사용자로 실행 **나** / 액세스 **모든 사용자** → 배포 → `/exec` 주소 복사
4. 그 주소를 Worker 환경 변수 `GAS_WEBHOOK_URL` 에 넣고 Deploy

> Notion 통합은 https://www.notion.so/my-integrations 에서 만들고, `✅ 은비 오늘 할 일` 데이터베이스에 그 통합을 연결(Share)해야 합니다.

## 동작 규칙

### 연구실별 학생 전용 링크 · 관리자 연구실 탭

| 주소 | 학생 화면 | 관리자 화면 |
| --- | --- | --- |
| `https://hamtole.github.io/lab-portal/` | 전체 학생·전체 과제 내역 | 연구실 탭 `전체`로 시작 |
| `https://hamtole.github.io/lab-portal/?lab=smpl` | SMPL 학생만, SMPL 과제 내역만 | 연구실 탭 `SMPL`로 시작 |
| `https://hamtole.github.io/lab-portal/?lab=aeml` | AEML 학생만, AEML 과제 내역만 | 연구실 탭 `AEML`로 시작 |

- `?lab=` 값은 대소문자를 가리지 않고(`?lab=SMPL` 도 동작), 등록된 연구실 id 가 아니면 전체로 동작합니다.
- 전용 링크로 들어온 학생 화면은 헤더에 `SMPL 전용` · `SMPL · 원병묵 교수님 전용 · 증빙 통합 관리` 처럼 어느 연구실인지 표시하고, 로그인 드롭다운·과제 탭·`연구비 사용한 전체 내역` 모두 그 연구실만 보입니다.
- 관리자 화면 상단의 `[전체] · [SMPL] · [AEML]` 탭은 **미처리 대기 건수 배지**를 달고 있고, 고른 연구실이 `접수 · 정산 처리`(미처리 목록·이번 달 정산 요약·최근 정산 완료)와 `과제 · 세목 · 학생 설정`(과제 목록·학생·PIN·과제 배정) 양쪽에 함께 적용됩니다. `새 과제 추가`·`신규 학생 추가` 폼의 소속 연구실 기본값도 지금 보고 있는 연구실로 맞춰집니다.
- 그래서 관리자 화면 안에서는 언제든 탭으로 다른 연구실이나 전체로 넘어갈 수 있습니다.
- 학생에게 보낼 링크는 `과제 · 세목 · 학생 설정 → 학생용 전용 링크` 의 복사 버튼으로 한 번에 복사됩니다(복사되면 토스트로 안내).
- 기본 데이터에는 AEML 화면을 바로 확인할 수 있도록 **AEML 예시 학생 `최서윤`(PIN `1234`, 과제 `차세대 전자소재 설계 (예시)`)** 과 예시 청구 1건이 들어 있습니다. 실제 학생으로 바꿀 때는 관리자 화면에서 이름·PIN·과제 배정을 고치면 됩니다.

### 정산 · 증빙

- **출장비**는 금액 입력 칸이 없습니다. 기간·장소·목적만 적어 출장 전에 신청하고, 다녀온 뒤 관리자가 정산 금액을 확정합니다.
- 정산 금액을 확정하면 해당 **세목 잔액이 자동 차감**됩니다(사용액 = 포털 이전 사용액 + 승인/확정 금액).
- 학생은 **본인 신청 건**이면서 아직 정산 전(`대기`·`확정`)인 건에만 증빙을 올리거나 바꿀 수 있습니다. 증빙이 없으면 `[+증빙 추가]`, 이미 있으면 `[증빙 교체]` 가 나오고, 교체한 파일이 지메일로 다시 전달됩니다.
- 다른 학생 건과 `승인`(정산 완료)·`반려` 건에는 추가·교체 버튼이 나오지 않습니다(증빙이 있으면 `증빙 첨부` 미리보기 배지만). Worker도 `/api/receipt` 에서 타인 건 403, 승인·반려 건 409로 거절합니다.
- 전체 내역에는 **신청자**가 표시되고, 관리자 카드에는 **SMPL / AEML** 연구실 뱃지가 붙습니다.

## 보안 참고

- 학생·관리자 PIN은 포털 상태(Worker KV 또는 브라우저 저장소)에 평문으로 들어갑니다. 사내 소규모 운영 기준으로 만든 구조이므로, 실제 개인정보(주민번호·계좌번호)는 증빙으로 올리지 않도록 안내하세요.
- 증빙 파일은 Worker를 거쳐 지메일로 전달되며, KV에는 최근 상태만 보관합니다(25MB 한도).
