/**
 * 연구실 연구비·증빙 통합 포털 — Cloudflare Worker
 * ------------------------------------------------------------------
 * KV 바인딩   : LAB_PORTAL_KV   (Namespace 하나 만들고 이름 그대로 바인딩)
 * 환경 변수   : GAS_WEBHOOK_URL (필수 · Apps Script 웹앱 URL)
 *              WEBHOOK_SECRET  (선택 · Apps Script SECRET 과 같은 값)
 *              ALLOWED_ORIGIN  (선택 · 기본 '*' / 예: https://hamtole.github.io)
 *
 * API
 *   GET  /api/state          포털 상태 읽기 (공개)
 *   POST /api/state          포털 상태 저장 (관리자 PIN 필요)
 *   POST /api/login          학생 이름+PIN 확인
 *   POST /api/admin-login    관리자 PIN 확인
 *   POST /api/submit         학생 신청 접수 → 지메일·노션 전달
 *   POST /api/receipt        출장 후 증빙 후첨·교체 → 지메일·노션 전달 (본인 건 · 정산 전만)
 *   POST /api/admin/settle   관리자 확정/승인/반려/삭제 (승인 시 연결된 노션 할 일을 완료 체크, 반려 시 사유 저장 + 학생 이메일로 반려 사유 메일, 삭제 시 노션 할 일도 함께 삭제)
 *   POST /api/admin/tax-invoice  관리자 세금계산서 등록(add)/삭제(delete) (state.taxInvoices)
 */

const STATE_KEY = 'portal-state';
const DEFAULT_MAIL_TO = 'mynamebiya@gmail.com';
const MAX_RECEIPTS = 10;   // 신청 1건당 증빙 파일 최대 개수
const WORKER_VERSION = '2026-12-29-notion-complete';

function isValidEmail(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
}

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': (env && env.ALLOWED_ORIGIN) || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  };
}

function json(body, status, env) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders(env))
  });
}

async function loadState(env) {
  const raw = await env.LAB_PORTAL_KV.get(STATE_KEY);
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    if (state && !Array.isArray(state.taxInvoices)) state.taxInvoices = [];
    return state;
  } catch (e) { return null; }
}

async function saveState(env, state) {
  state.updatedAt = new Date().toISOString();
  const body = JSON.stringify(state);
  try {
    await env.LAB_PORTAL_KV.put(STATE_KEY, body);
  } catch (e) {
    throw new Error('포털 상태를 저장하지 못했습니다 — KV 값 한도(25MB)를 넘었을 수 있습니다. 오래된 첨부를 정리하거나 파일을 줄여 다시 시도하세요.');
  }
  return state;
}

function findStudent(state, studentId) {
  return (state.students || []).find(function (s) { return s.id === studentId || s.name === studentId; }) || null;
}

function adminOk(state, pin) {
  const expected = (state && state.config && state.config.adminPin) || '0000';
  return String(pin || '') === String(expected);
}

function studentOk(state, studentId, pin) {
  const s = findStudent(state, studentId);
  if (!s) return null;
  return String(pin || '') === String(s.pin) ? s : null;
}

function projectOf(state, id) {
  return (state.projects || []).find(function (p) { return p.id === id; }) || null;
}

function labOf(state, id) {
  return (state.labs || []).find(function (l) { return l.id === id; }) || { id: id, name: id };
}

function stripBigReceipt(state) {
  // KV 용량/응답 크기를 줄이기 위해 상태 응답에서는 첨부 원본을 뺀다.
  const copy = JSON.parse(JSON.stringify(state));
  (copy.requests || []).forEach(function (r) {
    if (r.receipt && r.receipt.dataUrl) {
      r.receipt = Object.assign({}, r.receipt, { dataUrl: null, stored: true });
    }
    if (Array.isArray(r.receipts)) {
      r.receipts = r.receipts.map(function (rec) {
        if (!rec || !rec.dataUrl) return rec;
        return Object.assign({}, rec, { dataUrl: null, stored: true });
      });
    }
  });
  return copy;
}

// 저장 데이터 호환 — 새 receipts 배열이 있으면 그것을, 없으면 예전 단일 receipt 를 쓴다.
function receiptsOf(r) {
  if (!r) return [];
  if (Array.isArray(r.receipts) && r.receipts.length) return r.receipts.filter(function (x) { return !!x; });
  return r.receipt ? [r.receipt] : [];
}

function incomingReceipts(body) {
  const list = Array.isArray(body && body.receipts) ? body.receipts : [];
  const clean = list.filter(function (x) { return x && x.name; });
  if (clean.length) return clean;
  if (body && body.receipt && body.receipt.name) return [body.receipt];
  return [];
}

// 상태 저장 시 화면이 dataUrl 을 빼고 보낸 경우, 기존 상태의 원본을 이름 기준으로 되살린다.
function restoreReceiptData(oldReq, newReq) {
  if (!oldReq) return;
  if (newReq.receipt && !newReq.receipt.dataUrl && oldReq.receipt && oldReq.receipt.dataUrl) {
    newReq.receipt.dataUrl = oldReq.receipt.dataUrl;
  }
  if (Array.isArray(newReq.receipts)) {
    const oldList = receiptsOf(oldReq);
    newReq.receipts.forEach(function (rec, i) {
      if (!rec || rec.dataUrl) return;
      const same = oldList.filter(function (x) { return x && x.name === rec.name && x.dataUrl; })[0];
      if (same) { rec.dataUrl = same.dataUrl; return; }
      const byIdx = oldList[i];
      if (byIdx && byIdx.dataUrl && (!byIdx.name || byIdx.name === rec.name)) rec.dataUrl = byIdx.dataUrl;
    });
  }
}

async function notifyGas(env, payload) {
  if (!env.GAS_WEBHOOK_URL) {
    return { mail: 'skipped', notion: 'skipped', reason: 'GAS_WEBHOOK_URL 미설정' };
  }
  try {
    const res = await fetch(env.GAS_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // Apps Script 는 text/plain 을 그대로 받는다
      body: JSON.stringify(Object.assign({}, payload, { secret: env.WEBHOOK_SECRET || '' })),
      redirect: 'follow'
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e) { data = { raw: text.slice(0, 300) }; }
    if (data && data.ok === false) {
      return { mail: 'failed', notion: 'failed', reason: data.error || 'Apps Script 오류' };
    }
    const out = {
      mail: data.mail || 'unknown',
      notion: data.notion || 'unknown',
      notionPageId: data.notionPageId || '',
      archived: data.archived || 0,
      completed: data.completed || 0,
      already: data.already || 0,
      failed: data.failed || 0,
      reason: data.reason || ''
    };
    if (data.to) out.to = data.to;
    if (data.subject) out.subject = data.subject;
    return out;
  } catch (e) {
    return { mail: 'failed', notion: 'failed', reason: String(e && e.message ? e.message : e) };
  }
}

// 노션에 만든 행의 페이지 id 를 신청 건에 모아 둔다 (삭제할 때 이 id 로 함께 지운다).
// 한 신청 건은 접수 · 증빙 후첨 · 정산 확정에서 각각 행이 생길 수 있어 배열로 쌓는다.
function rememberNotionPage(req, delivery) {
  if (!req || !delivery || !delivery.notionPageId) return;
  const id = String(delivery.notionPageId).trim();
  if (!id) return;
  const ids = Array.isArray(req.notionPageIds) ? req.notionPageIds.slice() : [];
  if (ids.indexOf(id) < 0) ids.push(id);
  req.notionPageIds = ids;
  req.notionPageId = ids[0];
}

function notionPageIdsOf(req) {
  if (!req) return [];
  const ids = Array.isArray(req.notionPageIds) ? req.notionPageIds.slice() : [];
  if (req.notionPageId && ids.indexOf(req.notionPageId) < 0) ids.push(req.notionPageId);
  return ids.filter(function (x) { return !!x; }).map(String);
}

// 상태 저장 때 화면이 노션 링크를 빼고 보냈어도 서버에 있던 값을 되살린다.
function restoreNotionLink(oldReq, newReq) {
  if (!oldReq || !newReq) return;
  const ids = notionPageIdsOf(newReq);
  notionPageIdsOf(oldReq).forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id); });
  if (!ids.length) return;
  newReq.notionPageIds = ids;
  newReq.notionPageId = ids[0];
}

// 신청 삭제 시 그 신청으로 만든 노션 행을 함께 지운다 (Apps Script 가 Notion API 로 아카이브).
async function archiveNotionPages(env, ids) {
  const list = (ids || []).filter(function (x) { return !!x; });
  if (!list.length) return { notion: 'skipped', reason: 'notionPageId 없음' };
  const r = await notifyGas(env, { action: 'delete', notionPageIds: list, notionPageId: list[0] });
  return { notion: r.notion, archived: r.archived || 0, already: r.already || 0, failed: r.failed || 0, reason: r.reason || '' };
}

// 청구 승인 시 연결된 노션 할 일을 완료 체크한다 (Apps Script 가 Notion API 로 '완료' 체크박스를 켠다).
async function completeNotionPages(env, ids) {
  const list = (ids || []).filter(function (x) { return !!x; });
  if (!list.length) return { notion: 'skipped', completed: 0, already: 0, failed: 0, reason: 'notionPageId 없음' };
  const r = await notifyGas(env, { action: 'complete', notionPageIds: list, notionPageId: list[0] });
  return { notion: r.notion, completed: r.completed || 0, already: r.already || 0, failed: r.failed || 0, reason: r.reason || '' };
}

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (e) {
      return json({ ok: false, error: String(e && e.message ? e.message : e) }, 500, env);
    }
  }
};

async function handleRequest(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    // 상태 읽기
    if (path === '/api/state' && request.method === 'GET') {
      const state = await loadState(env);
      return json({ ok: true, state: state ? stripBigReceipt(state) : null }, 200, env);
    }

    if (path === '/api/state' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'JSON 본문이 필요합니다' }, 400, env); }
      const state = await loadState(env);
      const pin = body.adminPin || (state && state.config && state.config.adminPin);
      if (state && !adminOk(state, pin)) return json({ ok: false, error: '관리자 PIN이 맞지 않습니다' }, 401, env);
      if (!body.state || !body.state.projects) return json({ ok: false, error: 'state.projects 가 필요합니다' }, 400, env);
      // 첨부 원본·노션 링크는 기존 상태에 있던 것을 유지 (상태 저장 시 빠뜨리는 경우 대비)
      if (state) {
        // 세금계산서 목록은 전용 라우트로 관리 — 상태 저장에 빠졌으면 서버 값을 그대로 둔다
        if (!Array.isArray(body.state.taxInvoices) && Array.isArray(state.taxInvoices)) {
          body.state.taxInvoices = state.taxInvoices;
        }
        (body.state.requests || []).forEach(function (r) {
          const old = (state.requests || []).find(function (x) { return x.id === r.id; });
          restoreReceiptData(old, r);
          restoreNotionLink(old, r);
        });
      }
      const saved = await saveState(env, body.state);
      return json({ ok: true, state: stripBigReceipt(saved) }, 200, env);
    }

    if (path === '/api/login' && request.method === 'POST') {
      let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'JSON 본문이 필요합니다' }, 400, env); }
      const state = await loadState(env);
      if (!state) return json({ ok: false, error: '포털 상태가 아직 Worker에 없습니다' }, 409, env);
      const s = studentOk(state, body.studentId, body.pin);
      if (!s) return json({ ok: false, error: '이름 또는 PIN이 맞지 않습니다' }, 401, env);
      return json({ ok: true, student: { id: s.id, name: s.name, lab: s.lab } }, 200, env);
    }

    if (path === '/api/admin-login' && request.method === 'POST') {
      let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'JSON 본문이 필요합니다' }, 400, env); }
      const state = await loadState(env);
      if (!state) return json({ ok: false, error: '포털 상태가 아직 Worker에 없습니다' }, 409, env);
      if (!adminOk(state, body.pin)) return json({ ok: false, error: '관리자 PIN이 맞지 않습니다' }, 401, env);
      return json({ ok: true }, 200, env);
    }

    if ((path === '/api/submit' || path === '/api/receipt') && request.method === 'POST') {
      let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'JSON 본문이 필요합니다' }, 400, env); }
      const state = await loadState(env);
      if (!state) return json({ ok: false, error: '포털 상태가 아직 Worker에 없습니다. 관리자 화면에서 상태를 먼저 업로드하세요.' }, 409, env);
      const stu = studentOk(state, body.studentId, body.pin);
      if (!stu) return json({ ok: false, error: '이름 또는 PIN이 맞지 않습니다' }, 401, env);

      if (path === '/api/submit') {
        const req = body.request || {};
        if (!req.id) return json({ ok: false, error: 'request.id 가 필요합니다' }, 400, env);
        if (!req.projectId || !projectOf(state, req.projectId)) return json({ ok: false, error: '과제를 찾을 수 없습니다' }, 400, env);
        if ((stu.projects || []).indexOf(req.projectId) < 0) return json({ ok: false, error: '배정되지 않은 과제입니다' }, 403, env);
        req.studentId = stu.id;          // 신원은 서버 기준으로 고정
        req.studentName = stu.name;
        req.status = '대기';

        // 세금계산서 매칭 — req.taxInvoiceId 가 있으면 계산서를 '매칭 완료'로 바꾸고 정보를 신청 건에 담는다
        if (req.taxInvoiceId) {
          state.taxInvoices = Array.isArray(state.taxInvoices) ? state.taxInvoices : [];
          const inv = state.taxInvoices.find(function (x) { return x.id === req.taxInvoiceId; });
          if (!inv) return json({ ok: false, error: '세금계산서를 찾을 수 없습니다' }, 400, env);
          if (inv.status === '매칭 완료') {
            return json({ ok: false, error: '이미 다른 청구서에 연결된 세금계산서입니다.' }, 409, env);
          }
          inv.status = '매칭 완료';
          inv.matchedBy = stu.id;
          inv.matchedByName = stu.name;
          inv.matchedAt = new Date().toISOString();
          inv.requestId = req.id;
          inv.projectId = req.projectId;
          req.taxInvoiceInfo = {
            id: inv.id,
            issueDate: inv.issueDate,
            vendor: inv.vendor,
            amount: inv.amount,
            memo: inv.memo || ''
          };
        }
        if (req.type === 'travel') { req.amount = null; }  // 출장비는 금액 없이 접수
        // 증빙은 배열(receipts) 우선 · 예전 단일 receipt 도 함께 채워 둔다
        const list = receiptsOf(req);
        if (list.length > MAX_RECEIPTS) return json({ ok: false, error: '증빙은 최대 ' + MAX_RECEIPTS + '개까지 첨부할 수 있습니다' }, 400, env);
        if (list.length) { req.receipts = list; req.receipt = list[0]; }
        state.requests = state.requests || [];
        state.requests.unshift(req);
        const project = projectOf(state, req.projectId);
        const delivery = await notifyGas(env, {
          type: 'submit',
          request: req,
          student: { id: stu.id, name: stu.name, lab: stu.lab, labName: labOf(state, stu.lab).name },
          project: project,
          portalUrl: body.portalUrl || '',
          mailTo: (state.config && state.config.mailTo) || DEFAULT_MAIL_TO
        });
        rememberNotionPage(req, delivery);
        req.delivery = delivery;
        await saveState(env, state);
        return json({ ok: true, state: stripBigReceipt(state), request: req, delivery: delivery }, 200, env);
      }

      // 증빙 후첨 / 교체 — 본인 신청 건이고 아직 정산 전(대기·확정)일 때만 허용
      const r = (state.requests || []).find(function (x) { return x.id === body.requestId; });
      if (!r) return json({ ok: false, error: '신청 건을 찾을 수 없습니다' }, 404, env);
      if (r.studentId !== stu.id) return json({ ok: false, error: '본인 신청 건만 증빙을 추가할 수 있습니다' }, 403, env);
      if (r.status === '승인' || r.status === '반려') {
        return json({ ok: false, error: '정산이 완료되었거나 반려된 건은 증빙을 수정할 수 없습니다' }, 409, env);
      }
      if (!incomingReceipts(body).length) return json({ ok: false, error: 'receipt.name 또는 receipts 배열이 필요합니다' }, 400, env);
      const prevList = receiptsOf(r);
      const replaced = prevList.length > 0;
      const addMode = body.mode === 'add';
      const incoming = incomingReceipts(body).map(function (rec) {
        return Object.assign({ at: new Date().toISOString() }, rec);
      });
      const nextList = addMode ? prevList.concat(incoming) : incoming;
      if (nextList.length > MAX_RECEIPTS) {
        return json({ ok: false, error: '증빙은 최대 ' + MAX_RECEIPTS + '개까지 첨부할 수 있습니다' }, 400, env);
      }
      r.receipts = nextList;
      r.receipt = nextList[0];
      const project = projectOf(state, r.projectId);
      const delivery = await notifyGas(env, {
        type: 'receipt',
        replaced: replaced,
        mode: addMode ? 'add' : 'replace',
        request: r,
        student: { id: stu.id, name: stu.name, lab: stu.lab, labName: labOf(state, stu.lab).name },
        project: project,
        portalUrl: body.portalUrl || '',
        mailTo: (state.config && state.config.mailTo) || DEFAULT_MAIL_TO
      });
      rememberNotionPage(r, delivery);
      await saveState(env, state);
      return json({ ok: true, replaced: replaced, count: nextList.length, state: stripBigReceipt(state), delivery: delivery }, 200, env);
    }

    if (path === '/api/admin/settle' && request.method === 'POST') {
      let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'JSON 본문이 필요합니다' }, 400, env); }
      const state = await loadState(env);
      if (!state) return json({ ok: false, error: '포털 상태가 아직 Worker에 없습니다' }, 409, env);
      if (!adminOk(state, body.adminPin)) return json({ ok: false, error: '관리자 PIN이 맞지 않습니다' }, 401, env);

      const idx = (state.requests || []).findIndex(function (x) { return x.id === body.requestId; });
      if (idx < 0) return json({ ok: false, error: '신청 건을 찾을 수 없습니다' }, 404, env);
      const r = state.requests[idx];
      const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
      let removedNotionIds = [];

      if (body.action === 'settle') {
        const amount = Number(body.amount || 0);
        if (!amount) return json({ ok: false, error: '정산 금액이 필요합니다' }, 400, env);
        r.amount = amount;
        if (body.category) r.category = body.category;
        r.status = '확정';
        r.settledAt = now;
      } else if (body.action === 'approve') {
        if (!r.amount) return json({ ok: false, error: '금액이 없는 건은 승인할 수 없습니다' }, 400, env);
        r.status = '승인';
        r.settledAt = now;
      } else if (body.action === 'reject') {
        // 반려 사유는 전달된 경우에만 바꿔 저장한다 (예전 호출 — reason 없이 reject 만 보내는 경우와 호환)
        if (typeof body.reason === 'string') r.reason = body.reason.trim();
        r.status = '반려';
        r.settledAt = now;
      } else if (body.action === 'delete') {
        removedNotionIds = notionPageIdsOf(r);   // 지우기 전에 노션 행 id 를 챙겨 둔다
        // 이 신청에 연결된 세금계산서가 있으면 다시 '미매칭'으로 되돌린다
        if (r.taxInvoiceId && Array.isArray(state.taxInvoices)) {
          const inv = state.taxInvoices.find(function (x) { return x.id === r.taxInvoiceId; });
          if (inv) {
            inv.status = '미매칭';
            delete inv.matchedBy;
            delete inv.matchedByName;
            delete inv.matchedAt;
            delete inv.requestId;
            delete inv.projectId;
          }
        }
        state.requests.splice(idx, 1);
      } else {
        return json({ ok: false, error: '알 수 없는 action 입니다' }, 400, env);
      }

      // 출장 정산 확정은 지금처럼 노션 할 일을 새로 만들고(정산 확정 행) 메일로 알린다.
      // 청구 승인은 새 할 일을 만들지 않고, 그 신청으로 만든 노션 할 일들을 완료 체크한다.
      let completeDelivery = null;
      if (body.action === 'settle') {
        const delivery = await notifyGas(env, {
          type: 'settled',
          request: r,
          student: { id: r.studentId, name: r.studentName || (findStudent(state, r.studentId) || {}).name || '' },
          project: projectOf(state, r.projectId),
          portalUrl: body.portalUrl || '',
          mailTo: (state.config && state.config.mailTo) || DEFAULT_MAIL_TO
        });
        rememberNotionPage(r, delivery);
      } else if (body.action === 'approve') {
        const completeIds = notionPageIdsOf(r);
        if (!completeIds.length) {
          completeDelivery = { notion: 'skipped', completed: 0, already: 0, failed: 0, reason: '이 신청에 연결된 노션 할 일이 없습니다' };
        } else {
          try { completeDelivery = await completeNotionPages(env, completeIds); }
          catch (e) { completeDelivery = { notion: 'failed', completed: 0, already: 0, failed: 0, reason: String(e && e.message ? e.message : e) }; }
        }
      }

      // 반려 사유 메일 — sendMail !== false 이고 받는 사람 이메일이 유효할 때만 학생에게 보낸다
      let rejectDelivery = null;
      if (body.action === 'reject') {
        const stu = findStudent(state, r.studentId) || {};
        const email = String(body.email || '').trim();
        const sendMail = body.sendMail !== false;
        if (sendMail && isValidEmail(email)) {
          const project = projectOf(state, r.projectId) || {};
          const isTravel = r.type === 'travel';
          rejectDelivery = await notifyGas(env, {
            type: 'reject',
            action: 'reject',
            email: email,
            to: email,
            studentId: r.studentId,
            studentName: r.studentName || stu.name || '',
            labName: labOf(state, stu.lab).name,
            projectName: project.name || '',
            projectNumber: project.number || '',
            projectAgency: project.agency || '',
            requestType: r.type || 'claim',
            claimType: r.claimType || '',
            category: r.category || '',
            item: isTravel ? (r.place || '') : (r.item || ''),
            travelType: r.travelType || '',
            place: r.place || '',
            purpose: r.purpose || '',
            startDate: r.startDate || '',
            endDate: r.endDate || '',
            note: r.note || '',
            amount: r.amount == null ? null : r.amount,
            requestDate: r.date || '',
            reason: r.reason || '',
            portalUrl: body.portalUrl || ''
          });
          if (rejectDelivery && rejectDelivery.mail === 'sent') {
            r.rejectMailTo = email;
            r.rejectMailAt = now;
            r.rejectMail = 'sent';
          } else {
            r.rejectMailTo = email;
            r.rejectMail = 'failed';
          }
        } else if (!sendMail) {
          r.rejectMailTo = '';
          r.rejectMailAt = '';
        }
      }

      await saveState(env, state);

      // 포털에서 삭제한 신청은 노션 할 일도 같이 지운다. 노션 쪽이 실패해도 포털 삭제는 그대로 성공.
      let notion = null;
      if (body.action === 'delete') {
        if (!removedNotionIds.length) {
          notion = { notion: 'skipped', reason: '이 연동 전에 접수된 신청이라 노션 링크가 없습니다' };
        } else {
          try { notion = await archiveNotionPages(env, removedNotionIds); }
          catch (e) { notion = { notion: 'failed', reason: String(e && e.message ? e.message : e) }; }
        }
      }
      return json({ ok: true, state: stripBigReceipt(state), notion: notion, delivery: rejectDelivery, completeDelivery: completeDelivery }, 200, env);
    }

    if (path === '/api/admin/tax-invoice' && request.method === 'POST') {
      let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'JSON 본문이 필요합니다' }, 400, env); }
      const state = await loadState(env);
      if (!state) return json({ ok: false, error: '포털 상태가 아직 Worker에 없습니다' }, 409, env);
      if (!adminOk(state, body.pin)) return json({ ok: false, error: '관리자 PIN이 맞지 않습니다' }, 401, env);
      state.taxInvoices = Array.isArray(state.taxInvoices) ? state.taxInvoices : [];

      if (body.action === 'add') {
        const inv = body.invoice || {};
        const labRaw = String(inv.lab || '').trim();
        const isCommon = labRaw.toUpperCase() === '공용' || labRaw.toUpperCase() === 'COMMON';
        const labIds = (state.labs || []).map(function (l) { return String(l.id).toUpperCase(); });
        const lab = isCommon ? '공용' : labRaw.toUpperCase();
        const issueDate = String(inv.issueDate || '').trim();
        const vendor = String(inv.vendor || '').trim();
        const amount = Number(String(inv.amount == null ? '' : inv.amount).replace(/[^0-9]/g, ''));
        const memo = String(inv.memo || '').trim();
        if (!lab || (!isCommon && labIds.indexOf(lab) < 0)) return json({ ok: false, error: '연구실 구분을 선택하세요' }, 400, env);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(issueDate)) return json({ ok: false, error: '발행일은 YYYY-MM-DD 형식으로 입력하세요' }, 400, env);
        if (!vendor) return json({ ok: false, error: '거래처(공급자)를 입력하세요' }, 400, env);
        if (!amount || amount <= 0) return json({ ok: false, error: '금액(원)을 입력하세요' }, 400, env);
        const record = {
          id: 'tx' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          lab: lab,
          issueDate: issueDate,
          vendor: vendor,
          amount: amount,
          memo: memo,
          status: '미매칭',
          createdAt: new Date().toISOString()
        };
        state.taxInvoices.unshift(record);
        await saveState(env, state);
        return json({ ok: true, state: stripBigReceipt(state) }, 200, env);
      }

      if (body.action === 'delete') {
        const id = String(body.id || '').trim();
        if (!id) return json({ ok: false, error: 'id 가 필요합니다' }, 400, env);
        const idx = state.taxInvoices.findIndex(function (x) { return x.id === id; });
        if (idx < 0) return json({ ok: false, error: '세금계산서를 찾을 수 없습니다' }, 404, env);
        state.taxInvoices.splice(idx, 1);
        await saveState(env, state);
        return json({ ok: true, state: stripBigReceipt(state) }, 200, env);
      }

      return json({ ok: false, error: '알 수 없는 action 입니다' }, 400, env);
    }

    if (path === '/' || path === '/health') {
      return json({
        ok: true,
        service: 'lab-portal-worker',
        version: WORKER_VERSION,
        features: ['reject-mail', 'tax-invoice', 'notion-delete', 'notion-complete'],
        state: !!(await loadState(env))
      }, 200, env);
    }

    return json({ ok: false, error: '알 수 없는 경로입니다: ' + path }, 404, env);
}
