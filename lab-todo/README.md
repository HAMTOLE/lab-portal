# 🧪 연구실 할 일 (lab-todo)

노션 **「🧪 연구실 할 일」** DB와 실시간으로 이어지는 연구실 업무 체크리스트입니다.
성균관대 신소재공학부 실험 노트 · 계측 대시보드 콘셉트의 화면 그대로,
폰에서 열면 조회 · 완료 체크/해제 · 새 할 일 추가 · **삭제**가 바로 노션에 반영됩니다.

- 앱 주소: **https://hamtole.github.io/lab-todo/**
- 중계 서버: Cloudflare Worker `lab-todo` (`worker.js`)

## 구성

| 파일 | 설명 |
| --- | --- |
| `index.html` | 앱 화면 전체 (단일 파일, 외부 CDN 없음) |
| `worker.js` | Cloudflare Worker — 노션 「🧪 연구실 할 일」 읽기/쓰기 중계 |

## 연결 방법

1. Cloudflare에 `worker.js`를 붙여 Worker를 만들고 아래 변수를 넣습니다.
   - `NOTION_TOKEN` (필수) — 노션 통합 토큰
   - `APP_SECRET` (권장) — 앱에서 한 번 입력할 비밀키
   - `NOTION_DS_ID`, `ALLOWED_ORIGIN` — 비워 두면 기본값 사용
2. 폰에서 앱을 열고 하단 **설정**에 Worker 주소와 비밀키를 한 번 넣습니다.
   (그 기기의 브라우저 localStorage에만 저장되고, 다시 묻지 않습니다.)

## Worker 라우트

| 요청 | 하는 일 |
| --- | --- |
| `GET /todos` | 할 일 목록 |
| `POST /todos` | 새 할 일 추가 |
| `PATCH /todos/:id` | 완료 체크 / 해제 |
| `DELETE /todos/:id` | 할 일 삭제 (노션 페이지를 휴지통으로) |

## 보안 메모

- 이 저장소에는 노션 토큰도, 비밀키도, 실제 할 일 내용도 들어 있지 않습니다.
- Worker에 `APP_SECRET`을 넣으면 비밀키를 가진 기기만 읽고 쓸 수 있습니다.
  공개 주소이므로 **비밀키를 꼭 넣는 것**을 권장합니다.
- 앱은 Worker 응답을 그 기기에 저장해 두었다가, 연결이 끊기면 저장본을 보여 줍니다.
