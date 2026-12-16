/* ============================================================================
   lab-todo · Cloudflare Worker
   ----------------------------------------------------------------------------
   노션 「🧪 연구실 할 일」 DB  ↔  웹앱(https://hamtole.github.io/lab-portal/lab-todo/)
   를 이어 주는 무료 중계 서버입니다. 노션 토큰은 이 Worker 안에만 있고,
   공개 저장소(index.html)에는 절대 들어가지 않습니다.

   환경 변수 (Cloudflare → Worker → Settings → Variables and Secrets)
     NOTION_TOKEN    필수   노션 통합 토큰 (ntn_...). 기존 Worker와 같은 값을 그대로 씁니다.
     NOTION_DS_ID    선택   기본값 4388d929-53b6-81a1-9452-000b5d032294 (🧪 연구실 할 일)
     APP_SECRET      선택·권장  앱에서 한 번 입력하는 비밀키. 비어 있으면 누구나 읽고 쓸 수 있습니다.
     ALLOWED_ORIGIN  선택   기본값 https://hamtole.github.io  ('*' 이면 어디서나 허용)

   라우트
     GET   /              상태 확인 (이름·라우트·잠금 여부)
     GET   /todos         할 일 목록  → { ok, items:[{id,title,category,source,due,done,doneOn,...}] }
     POST  /todos         할 일 추가  { title, category, due }  → { ok, item }
     PATCH /todos/:id     완료 체크/해제  { done:true|false }   → { ok, item }
                          (완료일은 완료할 때 오늘 날짜(KST), 해제하면 비웁니다)
     DELETE /todos/:id    할 일 삭제 (노션 페이지를 휴지통으로)    → { ok, id }

   잠금
     APP_SECRET 이 있으면 모든 /todos 요청에 헤더 X-Todo-Key 가 필요합니다.
     앱은 처음 한 번 입력한 키를 그 기기의 localStorage 에 저장해 다시 묻지 않습니다.
   ========================================================================== */

const NOTION_VERSION = "2025-09-03";         /* data_sources API */
const NOTION_VERSION_LEGACY = "2022-06-28";  /* databases API (fallback) */

const DS_FALLBACK = "4388d929-53b6-81a1-9452-000b5d032294";  /* 🧪 연구실 할 일 (data source) */
const DB_FALLBACK = "4388d929-53b6-81ad-ba5b-e4e4491bf916";  /* 🧪 연구실 할 일 (database) */

/* 노션 속성 이름 — DB의 실제 열 이름과 같아야 합니다 */
const P = {
  title: "할 일",
  category: "카테고리",
  source: "출처",
  due: "기한",
  done: "완료",
  doneOn: "완료일",
  /* 아래 둘은 없어도 됩니다. 열을 추가하면 카드에 금액·과제명이 함께 보입니다. */
  amount: "금액",
  project: "과제명",
};

const CATEGORY_FALLBACK = "기타";

/* ---------- 작은 도구 ---------- */

function todayKst() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function isoDate(v) {
  const s = String(v == null ? "" : v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function plainText(rich) {
  return (rich || [])
    .map((r) => (r && (r.plain_text || (r.text && r.text.content))) || "")
    .join("")
    .trim();
}

function secretOf(env) {
  return String((env && (env.APP_SECRET || env.TODO_KEY)) || "").trim();
}

function allowedOrigin(env, request) {
  const raw = String((env && env.ALLOWED_ORIGIN) || "https://hamtole.github.io").trim();
  if (raw === "*") return "*";
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const origin = (request && request.headers.get("Origin")) || "";
  if (origin) {
    for (const o of list) {
      if (origin === o || origin.startsWith(o.replace(/\/+$/, "") + "/")) return origin;
    }
  }
  /* 허용 목록에 없는 곳에는 일부러 다른 값을 돌려준다 → 브라우저가 막는다 */
  return list[0] || "*";
}

function corsHeaders(env, request) {
  return {
    "Access-Control-Allow-Origin": allowedOrigin(env, request),
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Todo-Key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(env, request, body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(env, request),
      ...extra,
    },
  });
}

function authorized(request, env) {
  const expected = secretOf(env);
  if (!expected) return true;              /* 잠그지 않은 Worker */
  const got = String(request.headers.get("X-Todo-Key") || "").trim();
  return got.length > 0 && got === expected;
}

/* ---------- 노션 호출 ---------- */

async function notionRequest(env, path, method, body, version) {
  const init = {
    method: method || "GET",
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": version || NOTION_VERSION,
      "Content-Type": "application/json",
    },
  };
  if (body) init.body = JSON.stringify(body);
  const res = await fetch(`https://api.notion.com/v1${path}`, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error((data && data.message) || `노션 API 오류 (${res.status})`);
    err.status = res.status;
    err.code = (data && data.code) || "";
    throw err;
  }
  return data;
}

function dsIdOf(env) {
  return String((env && env.NOTION_DS_ID) || "").trim() || DS_FALLBACK;
}

function dbIdOf(env) {
  return String((env && env.NOTION_DB_ID) || "").trim() || DB_FALLBACK;
}

/* 목록 조회: data_sources API → (400/404면) databases API 로 한 번 더 */
async function queryTodos(env) {
  const body = { page_size: 100 };
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 3; i++) {
    const payload = { ...body };
    if (cursor) payload.start_cursor = cursor;
    let data;
    try {
      data = await notionRequest(env, `/data_sources/${dsIdOf(env)}/query`, "POST", payload, NOTION_VERSION);
    } catch (err) {
      if (err.status === 400 || err.status === 404) {
        return await queryTodosLegacy(env);
      }
      throw err;
    }
    pages.push(...(data.results || []));
    if (!data.has_more) break;
    cursor = data.next_cursor;
  }
  return pages;
}

async function queryTodosLegacy(env) {
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 3; i++) {
    const payload = { page_size: 100 };
    if (cursor) payload.start_cursor = cursor;
    const data = await notionRequest(env, `/databases/${dbIdOf(env)}/query`, "POST", payload, NOTION_VERSION_LEGACY);
    pages.push(...(data.results || []));
    if (!data.has_more) break;
    cursor = data.next_cursor;
  }
  return pages;
}

/* 노션 페이지 → 앱이 쓰는 모양 */
function itemOf(page) {
  const p = (page && page.properties) || {};
  const pick = (name) => p[name] || null;

  const titleProp = pick(P.title);
  const catProp = pick(P.category);
  const srcProp = pick(P.source);
  const dueProp = pick(P.due);
  const doneProp = pick(P.done);
  const doneOnProp = pick(P.doneOn);
  const amountProp = pick(P.amount);
  const projectProp = pick(P.project);

  const item = {
    id: page.id,
    title: titleProp ? plainText(titleProp.title) : "",
    category: (catProp && catProp.select && catProp.select.name) || CATEGORY_FALLBACK,
    source: (srcProp && srcProp.select && srcProp.select.name) || "직접 추가",
    due: isoDate(dueProp && dueProp.date && dueProp.date.start),
    done: Boolean(doneProp && doneProp.checkbox),
    doneOn: isoDate(doneOnProp && doneOnProp.date && doneOnProp.date.start),
    url: page.url || "",
    editedAt: page.last_edited_time || "",
  };
  if (amountProp && typeof amountProp.number === "number") item.amount = amountProp.number;
  if (projectProp) {
    const project = plainText(projectProp.rich_text);
    if (project) item.project = project;
  }
  return item;
}

/* 새 할 일 추가 */
async function createTodo(env, { title, category, due }) {
  const properties = {
    [P.title]: { title: [{ type: "text", text: { content: title } }] },
    [P.category]: { select: { name: category } },
    [P.source]: { select: { name: "직접 추가" } },
    [P.done]: { checkbox: false },
  };
  if (due) properties[P.due] = { date: { start: due } };

  try {
    return await notionRequest(
      env,
      "/pages",
      "POST",
      { parent: { type: "data_source_id", data_source_id: dsIdOf(env) }, properties },
      NOTION_VERSION
    );
  } catch (err) {
    if (err.status !== 400 && err.status !== 404) throw err;
    return await notionRequest(
      env,
      "/pages",
      "POST",
      { parent: { database_id: dbIdOf(env) }, properties },
      NOTION_VERSION_LEGACY
    );
  }
}

/* 완료 체크 / 해제 */
async function updateDone(env, pageId, done) {
  const properties = {
    [P.done]: { checkbox: Boolean(done) },
    [P.doneOn]: { date: done ? { start: todayKst() } : null },
  };
  return await notionRequest(env, `/pages/${pageId}`, "PATCH", { properties }, NOTION_VERSION);
}

/* 삭제 — 노션 페이지를 휴지통(아카이브)으로 보낸다.
   최신 API는 in_trash 를 쓰므로 archived 가 거절되면 한 번 더 시도한다. */
async function archiveTodo(env, pageId) {
  try {
    return await notionRequest(env, `/pages/${pageId}`, "PATCH", { archived: true }, NOTION_VERSION);
  } catch (err) {
    if (!err || err.status !== 400) throw err;
    return await notionRequest(env, `/pages/${pageId}`, "PATCH", { in_trash: true }, NOTION_VERSION);
  }
}

/* ---------- Worker ---------- */

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }

    if (!env || !env.NOTION_TOKEN) {
      return json(env, request, { ok: false, code: "config", error: "NOTION_TOKEN 이 설정되지 않았어요" }, 500);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const locked = Boolean(secretOf(env));
    const noStore = { "Cache-Control": "no-store" };

    /* 상태 확인 */
    if (path === "/" || path === "/status") {
      return json(env, request, {
        ok: true,
        name: "lab-todo",
        secured: locked,
        dataSourceId: dsIdOf(env),
        routes: ["GET /todos", "POST /todos", "PATCH /todos/:id", "DELETE /todos/:id"],
      });
    }

    if (path === "/todos" || path.startsWith("/todos/")) {
      if (!authorized(request, env)) {
        return json(env, request, { ok: false, code: "auth_required", error: "비밀키가 필요해요" }, 401, noStore);
      }
    } else {
      return json(env, request, { ok: false, code: "not_found", error: "없는 주소예요" }, 404);
    }

    try {
      /* 목록 */
      if (request.method === "GET" && path === "/todos") {
        const pages = await queryTodos(env);
        return json(
          env,
          request,
          { ok: true, items: pages.map(itemOf), at: new Date().toISOString() },
          200,
          { "Cache-Control": "no-store" }
        );
      }

      /* 추가 */
      if (request.method === "POST" && path === "/todos") {
        let body;
        try {
          body = await request.json();
        } catch {
          return json(env, request, { ok: false, code: "bad_json", error: "JSON 형식이 아니에요" }, 400, noStore);
        }
        const title = String(body.title || "").trim().slice(0, 200);
        if (!title) {
          return json(env, request, { ok: false, code: "no_title", error: "할 일 제목이 필요해요" }, 400, noStore);
        }
        const category = String(body.category || "").trim() || CATEGORY_FALLBACK;
        const due = isoDate(body.due);
        const page = await createTodo(env, { title, category, due });
        return json(env, request, { ok: true, item: itemOf(page) }, 200, noStore);
      }

      /* 완료 체크 / 해제 */
      if (request.method === "PATCH" && path.startsWith("/todos/")) {
        const pageId = path.slice("/todos/".length);
        if (!/^[0-9a-fA-F-]{32,40}$/.test(pageId)) {
          return json(env, request, { ok: false, code: "bad_id", error: "할 일 id가 올바르지 않아요" }, 400, noStore);
        }
        let body;
        try {
          body = await request.json();
        } catch {
          return json(env, request, { ok: false, code: "bad_json", error: "JSON 형식이 아니에요" }, 400, noStore);
        }
        const done = Boolean(body.done);
        const page = await updateDone(env, pageId, done);
        return json(env, request, { ok: true, item: itemOf(page) }, 200, noStore);
      }

      /* 삭제 */
      if (request.method === "DELETE" && path.startsWith("/todos/")) {
        const pageId = path.slice("/todos/".length);
        if (!/^[0-9a-fA-F-]{32,40}$/.test(pageId)) {
          return json(env, request, { ok: false, code: "bad_id", error: "할 일 id가 올바르지 않아요" }, 400, noStore);
        }
        try {
          await archiveTodo(env, pageId);
        } catch (err) {
          /* 이미 지워진(휴지통에 있는) 페이지면 성공으로 본다 */
          if (!(err && err.status === 404)) throw err;
        }
        return json(env, request, { ok: true, id: pageId }, 200, noStore);
      }

      return json(env, request, { ok: false, code: "method", error: "지원하지 않는 요청이에요" }, 405, noStore);
    } catch (err) {
      const status = err && err.status === 401 ? 502 : 502;
      return json(
        env,
        request,
        {
          ok: false,
          code: "notion_error",
          error: (err && err.message) || "노션과 통신하지 못했어요",
          hint: "노션에서 「🧪 연구실 할 일」 DB가 이 통합(Connection)에 공유되어 있는지 확인해 주세요",
        },
        status,
        noStore
      );
    }
  },
};
