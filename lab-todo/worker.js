/* ============================================================================
   lab-todo · Cloudflare Worker (V2 · 큰 업무 + 단계 체크리스트)
   ----------------------------------------------------------------------------
   노션 「🧪 연구실 할 일」 DB  ↔  웹앱(https://hamtole.github.io/lab-portal/lab-todo/)
   를 이어 주는 무료 중계 서버입니다. 노션 토큰은 이 Worker 안에만 있고,
   공개 저장소(index.html)에는 절대 들어가지 않습니다.

   V2 구조 (A안)
     · 큰 업무 = 노션 DB의 페이지 1개
     · 세부 단계 = 그 페이지 본문의 to_do 블록들  → item.steps:[{ id, text, done }]
     · to_do 블록이 없는 페이지(기존 단건 할 일)는 steps: [] 로 내려가 단건 카드로 보입니다.

   환경 변수 (Cloudflare → Worker → Settings → Variables and Secrets)
     NOTION_TOKEN    필수   노션 통합 토큰 (ntn_...). 기존 Worker와 같은 값을 그대로 씁니다.
     NOTION_DS_ID    선택   기본값 4388d929-53b6-81a1-9452-000b5d032294 (🧪 연구실 할 일)
     APP_SECRET      선택·권장  앱에서 한 번 입력하는 비밀키. 비어 있으면 누구나 읽고 쓸 수 있습니다.
     ALLOWED_ORIGIN  선택   기본값 https://hamtole.github.io  ('*' 이면 어디서나 허용)

   라우트
     GET   /                          상태 확인 (이름·라우트·잠금 여부)
     GET   /todos                     할 일 목록  → { ok, items:[{id,title,category,source,due,done,doneOn,...,steps:[...]}] }
     POST  /todos                     할 일 추가  { title, category, due, steps? }  → { ok, item }
     PATCH /todos/:id                 할 일 수정  { title?, category?, due?, done? } → { ok, item, changes }
                                      · 보낸 필드만 노션 속성(할 일·카테고리·기한·완료·완료일)에 반영합니다.
                                      · { done } 만 보내면 예전과 똑같이 완료 체크/해제입니다.
                                        (완료일은 완료할 때 오늘 날짜(KST), 해제하면 비웁니다)
                                      · due: null 이나 "" 이면 기한을 비웁니다. title 은 빈 문자열이면 400.
                                      · 예전 앱이 보내는 { done } 요청과 100% 호환됩니다.
     DELETE /todos/:id                할 일 삭제 (노션 페이지를 휴지통으로)    → { ok, id }
     POST  /todos/:id/steps           단계 추가  { text }  → { ok, step:{ id, text, done:false } }
     PATCH /todos/:id/steps/:blockId  단계 수정  { text?, done? }  → { ok, id, text, done }
                                      · text 만 보내면 글자만, done 만 보내면 체크만, 둘 다 보내면 함께 반영합니다.
                                      · 빈 text 는 400. 예전 앱이 보내는 { done } 요청과 100% 호환됩니다.
     DELETE /todos/:id/steps/:blockId 단계 삭제 (to_do 블록을 휴지통으로)      → { ok, id }

   하위 요청 한도
     GET /todos 는 페이지 목록을 읽은 뒤(DB 최대 3회), 단계 블록을 최대 45건까지 5건씩 묶어 병렬 조회합니다.
     미완료(!done)를 먼저 — 기한이 있는 항목은 임박한 날짜 순, 기한 없는 항목은 그 뒤에 원래 순서대로 —
     조회하고, 자리가 남으면 완료 항목을 최근 완료일(doneOn) 순으로 채웁니다.
     (DB 최대 3 + 블록 최대 45 = 48 요청, 무료 플랜의 50 요청 한도 안) 블록 조회에 실패한 페이지는 steps: [] 로 폴백합니다.

   잠금
     APP_SECRET 이 있으면 모든 /todos 요청에 헤더 X-Todo-Key 가 필요합니다.
     앱은 처음 한 번 입력한 키를 그 기기의 localStorage 에 저장해 다시 묻지 않습니다.
   ========================================================================== */

const NOTION_VERSION = "2025-09-03";         /* data_sources API */
const NOTION_VERSION_LEGACY = "2022-06-28";  /* databases API (fallback) */

const DS_FALLBACK = "4388d929-53b6-81a1-9452-000b5d032294";  /* 🧪 연구실 할 일 (data source) */
const DB_FALLBACK = "4388d929-53b6-81ad-ba5b-e4e4491bf916";  /* 🧪 연구실 할 일 (database) */

/* 배포 확인용 버전 — GET / 와 GET /todos 응답의 version */
const WORKER_VERSION = "2026-12-29-active-steps";

/* 단계(to_do 블록) 관련 한도 */
const MAX_STEP_PAGES = 45;   /* GET /todos 에서 steps 를 조회할 페이지 수 상한 (DB 3 + 블록 45 = 48 < 50) */
const STEP_CHUNK = 5;        /* 한 번에 병렬로 조회할 페이지 수 */
const MAX_STEPS = 50;        /* 한 번에 추가/저장하는 단계 수 상한 */
const MAX_STEP_TEXT = 500;   /* 단계 글자 수 상한 */
const MAX_TITLE = 200;       /* 할 일 제목 글자 수 상한 */
const MAX_CATEGORY = 60;     /* 카테고리(select) 이름 상한 */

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

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function isNotionId(v) {
  return /^[0-9a-fA-F-]{32,40}$/.test(String(v == null ? "" : v));
}

function cleanStepText(v) {
  const raw = v && typeof v === "object" ? (v.text != null ? v.text : v.title) : v;
  return String(raw == null ? "" : raw).trim().slice(0, MAX_STEP_TEXT);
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

async function readJson(request, env) {
  try {
    return { body: await request.json() };
  } catch {
    return { error: json(env, request, { ok: false, code: "bad_json", error: "JSON 형식이 아니에요" }, 400, { "Cache-Control": "no-store" }) };
  }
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
      /* data_sources API 자체를 모를 때(첫 호출 400/404)만 예전 databases API 로 폴백.
         일부 페이지를 받은 뒤라면 다시 처음부터 조회하지 않고 그대로 올려보내
         하위 요청 한도(50) 안에서 안전하게 실패하게 한다. */
      if ((err.status === 400 || err.status === 404) && pages.length === 0) {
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
    steps: [],
  };
  if (amountProp && typeof amountProp.number === "number") item.amount = amountProp.number;
  if (projectProp) {
    const project = plainText(projectProp.rich_text);
    if (project) item.project = project;
  }
  return item;
}

/* ---------- 단계 (페이지 본문 to_do 블록) ---------- */

/* 문자열 → 노션 to_do 블록 JSON */
function toDoBlock(text) {
  return {
    object: "block",
    type: "to_do",
    to_do: {
      rich_text: [{ type: "text", text: { content: String(text).slice(0, MAX_STEP_TEXT) } }],
      checked: false,
    },
  };
}

/* 노션 블록 목록 → [{ id, text, done }] (to_do 블록만, 빈 글은 건너뜀) */
function toDoSteps(results) {
  const out = [];
  for (const b of results || []) {
    if (!b || b.type !== "to_do" || !b.to_do) continue;
    const text = plainText(b.to_do.rich_text);
    if (!text) continue;
    out.push({ id: b.id, text, done: Boolean(b.to_do.checked) });
  }
  return out;
}

/* 페이지 본문에 to_do 블록들을 뒤에 붙이고, 만든 단계 목록을 돌려준다 */
async function appendToDoBlocks(env, pageId, texts) {
  const list = texts.slice(0, MAX_STEPS);
  const data = await notionRequest(
    env,
    `/blocks/${pageId}/children`,
    "PATCH",
    { children: list.map(toDoBlock) },
    NOTION_VERSION
  );
  const created = (data && data.results) || [];
  return list.map((text, i) => {
    const b = created[i] || null;
    return {
      id: (b && b.id) || "",
      text,
      done: Boolean(b && b.to_do && b.to_do.checked),
    };
  });
}

/* 한 페이지의 to_do 블록 읽기 — 실패하면 빈 배열 */
async function fetchStepsForPage(env, pageId) {
  try {
    const data = await notionRequest(
      env,
      `/blocks/${pageId}/children?page_size=100`,
      "GET",
      null,
      NOTION_VERSION
    );
    return toDoSteps(data && data.results);
  } catch (err) {
    return [];
  }
}

/* 단계를 조회할 페이지 우선순위
   1) 미완료(!done) 우선 — 기한이 있는 항목을 기한 임박한(날짜가 빠른) 순으로, 기한 없는 항목은 뒤에 원래 순서대로
   2) 자리가 남을 때만 완료 항목 — 최근에 완료한(doneOn 내림차순) 순으로
   하위 요청 한도(무료 플랜 50)를 넘지 않도록 limit(MAX_STEP_PAGES)까지만 고른다. */
function stepTargets(items, limit) {
  const active = [];
  const done = [];
  items.forEach((item, index) => {
    if (item.done) done.push({ item, index });
    else active.push({ item, index });
  });

  active.sort((a, b) => {
    const da = isoDate(a.item.due);
    const db = isoDate(b.item.due);
    if (da !== db) {
      if (!da) return 1;          /* 기한 없는 항목은 뒤로 */
      if (!db) return -1;
      return da < db ? -1 : 1;    /* 기한이 임박한 날짜 먼저 */
    }
    return a.index - b.index;     /* 같은 기한이면 원래 순서 */
  });

  done.sort((a, b) => {
    const da = isoDate(a.item.doneOn);
    const db = isoDate(b.item.doneOn);
    if (da !== db) {
      if (!da) return 1;          /* 완료일 없는 항목은 뒤로 */
      if (!db) return -1;
      return da < db ? 1 : -1;    /* 최근 완료 먼저 */
    }
    return a.index - b.index;
  });

  return active.concat(done).slice(0, Math.max(0, limit)).map((entry) => entry.item);
}

/* 페이지 목록에 steps 를 붙인다 — 미완료·기한 임박 우선으로 최대 45건, 5건씩 묶어 병렬 조회 */
async function attachSteps(env, items) {
  const targets = stepTargets(items, MAX_STEP_PAGES);
  for (let i = 0; i < targets.length; i += STEP_CHUNK) {
    const chunk = targets.slice(i, i + STEP_CHUNK);
    await Promise.all(
      chunk.map(async (item) => {
        item.steps = await fetchStepsForPage(env, item.id);
      })
    );
  }
  for (const item of items) {
    if (!Array.isArray(item.steps)) item.steps = [];
  }
  return items;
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

/* 페이지 속성 바꾸기 (완료 체크/해제 · 제목 · 카테고리 · 기한) */
async function updatePage(env, pageId, properties) {
  return await notionRequest(env, `/pages/${pageId}`, "PATCH", { properties }, NOTION_VERSION);
}

/* PATCH /todos/:id 본문 → 노션 속성 JSON (보낸 필드만)
   { done } 만 보내는 예전 앱과 똑같이 동작하도록 done 은 완료일까지 함께 씁니다. */
function pagePropsFromBody(body, bad) {
  const b = body || {};
  const props = {};
  const changes = [];

  if (hasOwn(b, "title")) {
    const title = String(b.title == null ? "" : b.title).trim().slice(0, MAX_TITLE);
    if (!title) { bad.code = "no_title"; bad.error = "할 일 제목을 비울 수는 없어요"; return null; }
    props[P.title] = { title: [{ type: "text", text: { content: title } }] };
    changes.push("title");
  }

  if (hasOwn(b, "category")) {
    const category = String(b.category == null ? "" : b.category).trim().slice(0, MAX_CATEGORY) || CATEGORY_FALLBACK;
    props[P.category] = { select: { name: category } };
    changes.push("category");
  }

  if (hasOwn(b, "due")) {
    const due = isoDate(b.due);            /* null·"" 이면 빈 문자열 → 기한 비우기 */
    props[P.due] = due ? { date: { start: due } } : { date: null };
    changes.push("due");
  }

  if (hasOwn(b, "done")) {
    const done = Boolean(b.done);
    props[P.done] = { checkbox: done };
    props[P.doneOn] = { date: done ? { start: todayKst() } : null };
    changes.push("done");
  }

  if (!changes.length) {
    bad.code = "no_fields";
    bad.error = "바꿀 내용이 없어요 (title·category·due·done 중 하나가 필요해요)";
    return null;
  }
  return { props: props, changes: changes };
}

/* PATCH /todos/:id/steps/:blockId 본문 → to_do 블록 JSON (보낸 필드만) */
function toDoFromBody(body, bad) {
  const b = body || {};
  const toDo = {};
  let text = null;
  let done = null;

  if (hasOwn(b, "text")) {
    text = cleanStepText(b.text);
    if (!text) { bad.code = "no_text"; bad.error = "단계 내용을 비울 수는 없어요"; return null; }
    toDo.rich_text = [{ type: "text", text: { content: text } }];
  }

  if (hasOwn(b, "done")) {
    done = Boolean(b.done);
    toDo.checked = done;
  }

  if (!Object.keys(toDo).length) {
    bad.code = "no_fields";
    bad.error = "바꿀 내용이 없어요 (text·done 중 하나가 필요해요)";
    return null;
  }
  return { toDo: toDo, text: text, done: done };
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
        version: WORKER_VERSION,
        editTodo: true,
        editStep: true,
        secured: locked,
        dataSourceId: dsIdOf(env),
        routes: [
          "GET /todos",
          "POST /todos",
          "PATCH /todos/:id",
          "DELETE /todos/:id",
          "POST /todos/:id/steps",
          "PATCH /todos/:id/steps/:blockId",
          "DELETE /todos/:id/steps/:blockId",
        ],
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
      const parts = path.split("/").filter(Boolean);   /* ["todos", id?, "steps"?, blockId?] */
      const method = request.method;

      /* GET /todos — 페이지 + 본문 to_do 블록(단계) */
      if (method === "GET" && parts.length === 1) {
        const pages = await queryTodos(env);
        const items = await attachSteps(env, pages.map(itemOf));
        return json(env, request, { ok: true, version: WORKER_VERSION, items, at: new Date().toISOString() }, 200, noStore);
      }

      /* POST /todos — 새 할 일(또는 단계가 있는 큰 업무) 추가 */
      if (method === "POST" && parts.length === 1) {
        const parsed = await readJson(request, env);
        if (parsed.error) return parsed.error;
        const body = parsed.body || {};
        const title = String(body.title || "").trim().slice(0, 200);
        if (!title) {
          return json(env, request, { ok: false, code: "no_title", error: "할 일 제목이 필요해요" }, 400, noStore);
        }
        const category = String(body.category || "").trim() || CATEGORY_FALLBACK;
        const due = isoDate(body.due);
        const stepTexts = (Array.isArray(body.steps) ? body.steps : [])
          .map(cleanStepText)
          .filter(Boolean)
          .slice(0, MAX_STEPS);

        const page = await createTodo(env, { title, category, due });
        const item = itemOf(page);
        if (stepTexts.length) {
          try {
            item.steps = await appendToDoBlocks(env, page.id, stepTexts);
          } catch (err) {
            /* 페이지는 이미 만들어졌으므로 되돌리지 않고, 단계만 못 붙였다고 알린다 */
            item.steps = [];
            item.stepsError = (err && err.message) || "단계를 추가하지 못했어요";
          }
        }
        return json(env, request, { ok: true, item }, 200, noStore);
      }

      /* 단계 라우트: /todos/:id/steps*, /todos/:id */
      if (parts.length >= 2) {
        const pageId = parts[1];

        /* POST /todos/:id/steps — 단계 1개 추가 */
        if (method === "POST" && parts.length === 3 && parts[2] === "steps") {
          if (!isNotionId(pageId)) {
            return json(env, request, { ok: false, code: "bad_id", error: "할 일 id가 올바르지 않아요" }, 400, noStore);
          }
          const parsed = await readJson(request, env);
          if (parsed.error) return parsed.error;
          const text = cleanStepText((parsed.body || {}).text);
          if (!text) {
            return json(env, request, { ok: false, code: "no_text", error: "단계 내용이 필요해요" }, 400, noStore);
          }
          const created = await appendToDoBlocks(env, pageId, [text]);
          const step = created[0] || { id: "", text, done: false };
          return json(env, request, { ok: true, step }, 200, noStore);
        }

        /* PATCH|DELETE /todos/:id/steps/:blockId */
        if (parts.length === 4 && parts[2] === "steps") {
          const blockId = parts[3];
          if (!isNotionId(pageId)) {
            return json(env, request, { ok: false, code: "bad_id", error: "할 일 id가 올바르지 않아요" }, 400, noStore);
          }
          if (!isNotionId(blockId)) {
            return json(env, request, { ok: false, code: "bad_id", error: "단계 id가 올바르지 않아요" }, 400, noStore);
          }

          /* 단계 수정 — 글자(text) · 체크(done) 중 보낸 것만 */
          if (method === "PATCH") {
            const parsed = await readJson(request, env);
            if (parsed.error) return parsed.error;
            const bad = {};
            const built = toDoFromBody(parsed.body, bad);
            if (!built) {
              return json(env, request, { ok: false, code: bad.code, error: bad.error }, 400, noStore);
            }
            await notionRequest(env, `/blocks/${blockId}`, "PATCH", { to_do: built.toDo }, NOTION_VERSION);
            return json(env, request, { ok: true, id: blockId, text: built.text, done: built.done }, 200, noStore);
          }

          /* 단계 삭제 (블록을 휴지통으로) */
          if (method === "DELETE") {
            try {
              await notionRequest(env, `/blocks/${blockId}`, "DELETE", null, NOTION_VERSION);
            } catch (err) {
              /* 이미 지워진 블록이면 성공으로 본다 */
              if (!(err && err.status === 404)) throw err;
            }
            return json(env, request, { ok: true, id: blockId }, 200, noStore);
          }

          return json(env, request, { ok: false, code: "method", error: "지원하지 않는 요청이에요" }, 405, noStore);
        }

        /* /todos/:id — 완료 체크/해제 · 삭제 */
        if (parts.length === 2) {
          if (!isNotionId(pageId)) {
            return json(env, request, { ok: false, code: "bad_id", error: "할 일 id가 올바르지 않아요" }, 400, noStore);
          }

          if (method === "PATCH") {
            const parsed = await readJson(request, env);
            if (parsed.error) return parsed.error;
            const bad = {};
            const built = pagePropsFromBody(parsed.body, bad);
            if (!built) {
              return json(env, request, { ok: false, code: bad.code, error: bad.error }, 400, noStore);
            }
            const page = await updatePage(env, pageId, built.props);
            return json(env, request, { ok: true, item: itemOf(page), changes: built.changes }, 200, noStore);
          }

          if (method === "DELETE") {
            try {
              await archiveTodo(env, pageId);
            } catch (err) {
              /* 이미 지워진(휴지통에 있는) 페이지면 성공으로 본다 */
              if (!(err && err.status === 404)) throw err;
            }
            return json(env, request, { ok: true, id: pageId }, 200, noStore);
          }
        }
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
