/**
 * 연구실 연구비·증빙 통합 포털 — Google Apps Script 웹훅
 * ------------------------------------------------------------------
 * 하는 일
 *   1) 포털(Cloudflare Worker)에서 넘어온 신청·증빙을 지메일로 첨부 발송
 *   2) 노션 「✅ 은비 오늘 할 일」 DB 에 확인용 행 자동 추가
 *   3) 포털에서 신청을 삭제하면(action: 'delete') 그 신청으로 만든 노션 행도 휴지통으로
 *   4) 관리자가 청구를 반려하면(type: 'reject') 학생(연구자) 이메일로 반려 사유 안내 메일 발송
 *   5) 포털에서 청구를 승인하면(action: 'complete') 그 신청으로 만든 노션 행을 완료 체크
 *
 * 설정 (Apps Script 편집기 > 프로젝트 설정 > 스크립트 속성)
 *   MAIL_TO        : mynamebiya@gmail.com            (기본값 내장)
 *   NOTION_TOKEN   : Notion 내부 통합 토큰 (secret_...)
 *   NOTION_DS_ID   : 4238d929-53b6-80b7-b77c-000b394f4d4e   (✅ 은비 오늘 할 일)
 *   SECRET         : Worker 의 WEBHOOK_SECRET 과 같은 임의 문자열 (선택)
 *   PORTAL_URL     : https://hamtole.github.io/lab-portal/  (메일에 넣을 링크)
 *
 * 배포
 *   배포 > 새 배포 > 유형: 웹 앱
 *   - 다음 사용자로 실행: 나
 *   - 액세스 권한: 모든 사용자
 *   배포 후 나오는 /exec URL 을 Worker 환경 변수 GAS_WEBHOOK_URL 에 넣는다.
 */

var DEFAULT_MAIL_TO = 'mynamebiya@gmail.com';
var DEFAULT_NOTION_DS = '4238d929-53b6-80b7-b77c-000b394f4d4e';
var NOTION_VERSION = '2025-09-03';

function props_() { return PropertiesService.getScriptProperties(); }
function p_(key, fallback) {
  var v = props_().getProperty(key);
  return (v === null || v === undefined || v === '') ? (fallback || '') : v;
}

function doGet() {
  return ContentService.createTextOutput(JSON.stringify({ ok: true, service: 'lab-portal-gas' }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var out = { ok: true, mail: 'skipped', notion: 'skipped', reason: '' };
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var body = JSON.parse(raw);

    var secret = p_('SECRET', '');
    if (secret && String(body.secret || '') !== secret) {
      return jsonOut({ ok: false, error: 'secret 불일치' });
    }

    // 포털에서 신청을 삭제하면 그 신청으로 만든 노션 할 일도 같이 지운다 (아카이브)
    if (String(body.action || '') === 'delete') {
      return jsonOut(deleteNotionPages_(body));
    }

    // 포털에서 청구를 승인하면 그 신청으로 만든 노션 할 일에 완료 체크를 한다
    if (String(body.action || '') === 'complete') {
      return jsonOut(completeNotionPages_(body));
    }

    // 관리자가 청구를 반려하면 학생(연구자)에게 반려 사유 메일을 보낸다 (노션 할 일은 만들지 않는다)
    if (String(body.type || '') === 'reject' || String(body.action || '') === 'reject') {
      return jsonOut(sendRejectMail_(body));
    }

    var type = body.type || 'submit';
    var req = body.request || {};
    var stu = body.student || {};
    var proj = body.project || {};
    var mailTo = p_('MAIL_TO', DEFAULT_MAIL_TO);
    var replaced = body.replaced === true;   // 이미 증빙이 있던 건의 교체인지

    // 1) 지메일 발송
    try {
      out.mail = sendMail_(type, req, stu, proj, mailTo, replaced);
    } catch (err) {
      out.mail = 'failed';
      out.reason += 'mail: ' + err + ' ';
    }

    // 2) 노션 오늘 할 일 추가 (신청 접수와 증빙 후첨만)
    try {
      var made = addNotionTodo_(type, req, stu, proj, replaced);
      out.notion = made.status;
      // 만든 페이지 id 를 돌려주면 Worker 가 신청 건에 저장해 두었다가, 삭제할 때 이 id 로 지운다.
      if (made.pageId) out.notionPageId = made.pageId;
    } catch (err) {
      out.notion = 'failed';
      out.reason += 'notion: ' + err + ' ';
    }

    return jsonOut(out);
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function won_(n) {
  if (n === null || n === undefined || n === '') return '미정';
  return Number(n).toLocaleString('ko-KR') + '원';
}

// 증빙은 여러 개(receipts 배열) 우선, 없으면 예전 단일 receipt
function receiptsOf_(req) {
  var out = [];
  var list = (req && req.receipts && req.receipts.length) ? req.receipts : [];
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].name) out.push(list[i]);
  }
  if (!out.length && req && req.receipt && req.receipt.name) out.push(req.receipt);
  return out;
}

function receiptNames_(req) {
  var list = receiptsOf_(req);
  if (!list.length) return '첨부 없음';
  var names = [];
  for (var i = 0; i < list.length; i++) names.push(list[i].name);
  return names.length > 1 ? names.join(', ') + '  (' + names.length + '개)' : names[0];
}

function travelSpan_(r) {
  if (!r.startDate && !r.endDate) return '일정 미정';
  return (r.startDate || '') + ' ~ ' + (r.endDate || '');
}

// 학생이 청구서에 연결한 세금계산서가 있으면 한 줄로 요약한다.
// 예) 세금계산서 매칭: (주)한샘디지텍 · 161,700원 (2026-12-11)
function taxInvoiceLine_(req) {
  var t = req && req.taxInvoiceInfo;
  if (!t || !t.vendor) return '';
  return '세금계산서 매칭: ' + t.vendor + ' · ' + won_(t.amount) + ' (' + (t.issueDate || '') + ')';
}

function subjectFor_(type, req, stu, proj, replaced) {
  var name = stu.name || req.studentName || '학생';
  var project = proj.name || '과제';
  if (type === 'receipt') {
    return replaced
      ? '[연구비 증빙 교체] ' + name + ' 증빙 교체 — ' + project
      : '[연구비 증빙] ' + name + ' 증빙 후첨 — ' + project;
  }
  if (type === 'settled') return '[연구비 정산] ' + name + ' ' + (req.category || '') + ' ' + won_(req.amount) + ' 확정 — ' + project;
  if (req.type === 'travel') return '[연구비 출장신청] ' + name + ' ' + (req.travelType ? '[' + req.travelType + '] ' : '') + (req.place || '') + ' (' + travelSpan_(req) + ')';
  return '[연구비 청구] ' + name + ' ' + (req.category || '') + ' ' + won_(req.amount);
}

function bodyFor_(type, req, stu, proj, mailTo, replaced) {
  var L = [];
  var kind = type === 'receipt'
    ? (replaced ? '증빙 교체 (정산 전 수정)' : '증빙 후첨')
    : (type === 'settled' ? '정산 금액 확정' : (req.type === 'travel' ? '출장비 신청' : '청구'));
  L.push('■ 구분: ' + kind);
  L.push('■ 신청자: ' + (stu.name || req.studentName || '-') + ' (' + (stu.labName || stu.lab || 'SMPL') + ')');
  L.push('■ 과제: ' + (proj.name || '-') + ' / ' + (proj.number || '-') + (proj.agency ? ' / ' + proj.agency : ''));
  if (req.type === 'travel') {
    L.push('■ 출장 종류: ' + (req.travelType || '-'));
    L.push('■ 출장 기간: ' + travelSpan_(req));
    L.push('■ 출장 장소: ' + (req.place || '-'));
    L.push('■ 출장 목적: ' + (req.purpose || '-'));
    if (req.note) L.push('■ 기타: ' + req.note);
    L.push('■ 금액: ' + (type === 'settled' ? won_(req.amount) : '정산 시 확정 (학생 입력 없음)'));
  } else {
    L.push('■ 청구 종류: ' + (req.claimType || '-'));
    L.push('■ 세목: ' + (req.category || '-'));
    L.push('■ 내용: ' + (req.item || (req.claimType === '재료비' ? '재료비 (증빙 첨부)' : '-')));
    L.push('■ 금액: ' + won_(req.amount));
  }
  L.push('■ 증빙: ' + receiptNames_(req));
  var taxLine = taxInvoiceLine_(req);
  if (taxLine) L.push('■ ' + taxLine);
  L.push('■ 접수일: ' + (req.date || ''));
  if (type === 'settled') L.push('■ 정산일: ' + (req.settledAt || ''));
  var portal = p_('PORTAL_URL', '');
  if (portal) L.push('');
  if (portal) L.push('포털에서 처리: ' + portal);
  L.push('');
  L.push('— 연구실 연구비·증빙 통합 포털 자동 발송 (' + mailTo + ')');
  return L.join('\n');
}

function sendMail_(type, req, stu, proj, mailTo, replaced) {
  var subject = subjectFor_(type, req, stu, proj, replaced);
  var body = bodyFor_(type, req, stu, proj, mailTo, replaced);
  var options = { name: '연구실 연구비 포털' };

  // 첨부는 여러 개를 한 번에 (Gmail 25MB 한도 고려해 합계 20MB 까지)
  var list = receiptsOf_(req);
  var blobs = [];
  var skipped = 0;
  var total = 0;
  for (var i = 0; i < list.length; i++) {
    var rec = list[i];
    if (!rec || !rec.dataUrl) { skipped++; continue; }
    try {
      var parts = String(rec.dataUrl).split(',');
      var b64 = parts.length > 1 ? parts[1] : String(rec.dataUrl);
      var bytes = Utilities.base64Decode(b64);
      if (total + bytes.length > 20 * 1024 * 1024) { skipped++; continue; }
      total += bytes.length;
      blobs.push(Utilities.newBlob(bytes, rec.mime || 'application/octet-stream', rec.name || ('evidence-' + (i + 1))));
    } catch (err) {
      skipped++;
    }
  }
  if (blobs.length) options.attachments = blobs;
  if (skipped) body += '\n\n(증빙 ' + skipped + '개는 용량 또는 변환 문제로 메일에 첨부하지 못했습니다. 포털에서 확인하세요.)';
  GmailApp.sendEmail(mailTo, subject, body, options);
  return 'sent';
}

/* ---------------------- 청구 반려 사유 메일 ---------------------- */
// Worker 의 /api/admin/settle(action: 'reject') 가 넘겨준 값을 받아
// 받는 사람을 연구자(학생) 이메일로 바꿔 안내 메일을 보낸다.
function isValidEmail_(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
}

function rejectFields_(body) {
  var b = body || {};
  var req = b.request || {};
  var stu = b.student || {};
  var proj = b.project || {};
  var isTravel = String(b.requestType || req.type || '') === 'travel';
  return {
    to: String(b.email || b.to || stu.email || '').trim(),
    name: String(b.studentName || stu.name || req.studentName || '학생').trim(),
    projectName: String(b.projectName || proj.name || '').trim(),
    projectNumber: String(b.projectNumber || proj.number || '').trim(),
    projectAgency: String(b.projectAgency || proj.agency || '').trim(),
    isTravel: isTravel,
    claimType: String(b.claimType || req.claimType || (isTravel ? '출장비' : '')).trim(),
    category: String(b.category || req.category || '').trim(),
    item: String(b.item || req.item || '').trim(),
    travelType: String(b.travelType || req.travelType || '').trim(),
    place: String(b.place || req.place || '').trim(),
    purpose: String(b.purpose || req.purpose || '').trim(),
    startDate: String(b.startDate || req.startDate || '').trim(),
    endDate: String(b.endDate || req.endDate || '').trim(),
    note: String(b.note || req.note || '').trim(),
    amount: (b.amount !== undefined) ? b.amount : req.amount,
    reason: String(b.reason || '').trim(),
    date: String(b.requestDate || req.date || '').trim()
  };
}

function rejectSubject_(f) {
  var head = '[연구비 청구 반려] ' + f.name;
  if (f.isTravel) return head + ' — ' + (f.travelType ? '[' + f.travelType + '] ' : '') + (f.place || '출장비 신청');
  var tail = f.item || f.category || f.projectName || '청구';
  if (f.item && f.category) tail = f.category + ' · ' + f.item;
  return head + ' — ' + tail.slice(0, 70);
}

function rejectBody_(f, portal) {
  var L = [];
  L.push('안녕하세요, ' + f.name + ' 님.');
  L.push('');
  L.push('연구비 청구가 반려되었습니다. 아래 내용을 확인하신 뒤 보완해서 다시 신청해 주세요.');
  L.push('');
  L.push('■ 구분: ' + (f.isTravel ? '출장비 신청' : ((f.claimType ? f.claimType + ' 청구' : '청구'))));
  if (f.projectName) {
    var pinfo = f.projectName;
    if (f.projectNumber) pinfo += ' (' + f.projectNumber + ')';
    if (f.projectAgency) pinfo += ' / ' + f.projectAgency;
    L.push('■ 과제: ' + pinfo);
  }
  if (f.category) L.push('■ 세목: ' + f.category);
  if (f.isTravel) {
    L.push('■ 출장 종류: ' + (f.travelType || '—'));
    L.push('■ 출장 기간: ' + ((f.startDate || f.endDate) ? ((f.startDate || '') + ' ~ ' + (f.endDate || '')) : '일정 미정'));
    L.push('■ 출장 장소: ' + (f.place || '—'));
    if (f.purpose) L.push('■ 출장 목적: ' + f.purpose);
    if (f.note) L.push('■ 기타: ' + f.note);
    L.push('■ 금액: ' + (f.amount === null || f.amount === undefined || f.amount === '' ? '미정 (다녀온 뒤 정산)' : won_(f.amount)));
  } else {
    L.push('■ 내용: ' + (f.item || '—'));
    L.push('■ 금액: ' + won_(f.amount));
  }
  if (f.date) L.push('■ 접수일: ' + f.date);
  L.push('');
  L.push('■ 반려 사유');
  L.push(f.reason || '(사유가 입력되지 않았습니다. 포털에서 확인해 주세요.)');
  L.push('');
  L.push('※ 같은 내용을 보완해 포털에서 다시 신청할 수 있습니다.');
  if (portal) L.push('포털: ' + portal);
  L.push('');
  L.push('— 연구실 연구비·증빙 통합 포털 자동 발송');
  return L.join('\n');
}

function sendRejectMail_(body) {
  var out = { ok: true, mail: 'skipped', notion: 'skipped', reason: '' };
  try {
    var f = rejectFields_(body);
    if (!f.to) { out.reason = '받는 사람 이메일이 없습니다'; return out; }
    if (!isValidEmail_(f.to)) { out.reason = '받는 사람 이메일 형식이 올바르지 않습니다: ' + f.to; return out; }
    var portal = p_('PORTAL_URL', 'https://hamtole.github.io/lab-portal/');
    var subject = rejectSubject_(f);
    var msg = rejectBody_(f, portal);
    GmailApp.sendEmail(f.to, subject, msg, { name: '연구실 연구비 포털' });
    out.mail = 'sent';
    out.to = f.to;
    out.subject = subject;
    return out;
  } catch (err) {
    out.mail = 'failed';
    out.reason = 'mail: ' + err;
    return out;
  }
}

/* ---------------------------- 노션 연동 ---------------------------- */
function addNotionTodo_(type, req, stu, proj, replaced) {
  var token = p_('NOTION_TOKEN', '');
  if (!token) return { status: 'skipped' };

  var dsId = p_('NOTION_DS_ID', DEFAULT_NOTION_DS);
  var name = stu.name || req.studentName || '학생';
  var project = proj.name || '과제';
  var title;

  if (type === 'receipt') {
    title = replaced
      ? '[연구비] ' + name + ' 증빙 교체 확인 — ' + project + ' (' + (req.category || '증빙') + ')'
      : '[연구비] ' + name + ' 증빙 후첨 확인 — ' + project + ' (' + (req.category || '증빙') + ')';
  } else if (type === 'settled') {
    title = '[연구비] ' + name + ' ' + (req.category || '') + ' ' + won_(req.amount) + ' 정산 확정 — ' + project;
  } else if (req.type === 'travel') {
    title = '[연구비] ' + name + ' 출장신청 확인 (금액 확정 필요) — ' + (req.travelType ? req.travelType + ' · ' : '') + (req.place || '') + ' ' + travelSpan_(req);
  } else {
    title = '[연구비] ' + name + ' ' + (req.category || '') + ' 청구 승인 — ' + won_(req.amount) + ' / ' + project;
  }

  var today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  var taxLine = taxInvoiceLine_(req);
  if (taxLine) title = title + ' · 🧾 세금계산서 매칭';
  var payload = {
    parent: { type: 'data_source_id', data_source_id: dsId },
    properties: {
      '할 일': { title: [{ type: 'text', text: { content: title.slice(0, 1900) } }] },
      '카테고리': { select: { name: '연구실' } },
      '출처': { select: { name: '도롱 추가' } },
      '기한': { date: { start: today } },
      '완료': { checkbox: false }
    }
  };
  if (taxLine) {
    payload.children = [{
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: [{ type: 'text', text: { content: taxLine } }] }
    }];
  }

  var res = UrlFetchApp.fetch('https://api.notion.com/v1/pages', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'Authorization': 'Bearer ' + token, 'Notion-Version': NOTION_VERSION },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code >= 200 && code < 300) return { status: 'created', pageId: pageIdOf_(res) };

  // data_source_id 방식을 지원하지 않는 워크스페이스면 database_id 로 한 번 더 시도
  if (code === 400) {
    payload.parent = { type: 'database_id', database_id: p_('NOTION_DB_ID', '4238d929-53b6-808a-88de-e2da7be758b7') };
    var res2 = UrlFetchApp.fetch('https://api.notion.com/v1/pages', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'Authorization': 'Bearer ' + token, 'Notion-Version': '2022-06-28' },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
    if (res2.getResponseCode() >= 200 && res2.getResponseCode() < 300) return { status: 'created', pageId: pageIdOf_(res2) };
    throw new Error('Notion ' + res2.getResponseCode() + ': ' + res2.getContentText().slice(0, 180));
  }
  throw new Error('Notion ' + code + ': ' + res.getContentText().slice(0, 180));
}

// 페이지를 만든 응답(JSON)에서 id 만 꺼낸다. 못 꺼내면 빈 문자열.
function pageIdOf_(res) {
  try {
    var page = JSON.parse(res.getContentText());
    return (page && page.id) ? String(page.id) : '';
  } catch (e) {
    return '';
  }
}

/* ------------------- 노션 삭제 (포털 삭제 연동) ------------------- */
// 포털에서 신청을 지우면, 그 신청으로 만든 노션 「✅ 은비 오늘 할 일」 행을 휴지통으로 보낸다.
// 받는 값: notionPageIds(배열) 또는 notionPageId(하나). 한 신청 건에 행이 여러 개일 수 있다
// (접수 · 증빙 후첨 · 정산 확정에서 각각 하나씩).
function deleteNotionPages_(body) {
  var token = p_('NOTION_TOKEN', '');
  var ids = [];
  var list = (body && body.notionPageIds && body.notionPageIds.length) ? body.notionPageIds : [];
  for (var i = 0; i < list.length; i++) {
    var v = String(list[i] || '').trim();
    if (v && ids.indexOf(v) < 0) ids.push(v);
  }
  var one = String((body && body.notionPageId) || '').trim();
  if (one && ids.indexOf(one) < 0) ids.push(one);

  var out = { ok: true, notion: 'skipped', archived: 0, already: 0, failed: 0, reason: '' };
  if (!token) { out.reason = 'NOTION_TOKEN 미설정'; return out; }
  if (!ids.length) { out.reason = 'notionPageId 없음 (이 연동 전에 접수된 신청)'; return out; }

  for (var j = 0; j < ids.length; j++) {
    var res = archiveNotionPage_(token, ids[j]);
    if (res === 'archived') out.archived++;
    else if (res === 'gone') out.already++;
    else { out.failed++; out.reason += ids[j] + ': ' + res + ' '; }
  }
  out.notion = (out.archived || out.already) ? 'archived' : 'failed';
  return out;
}

// 페이지 하나를 휴지통으로 보낸다. 실제로 들어갔는지 응답의 in_trash 로 확인한다.
function archiveNotionPage_(token, pageId) {
  var url = 'https://api.notion.com/v1/pages/' + encodeURIComponent(pageId);
  // 2025-09-03 부터는 in_trash, 예전 이름은 archived — 되는 쪽으로 한 번 더 시도한다.
  var bodies = [{ in_trash: true }, { archived: true }];
  var lastErr = '';
  for (var i = 0; i < bodies.length; i++) {
    var res = UrlFetchApp.fetch(url, {
      method: 'patch',
      contentType: 'application/json',
      headers: { 'Authorization': 'Bearer ' + token, 'Notion-Version': NOTION_VERSION },
      payload: JSON.stringify(bodies[i]),
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    var text = res.getContentText();
    if (code === 404) return 'gone';              // 이미 휴지통에 있거나 지워진 페이지
    if (code >= 200 && code < 300) {
      var page = {};
      try { page = JSON.parse(text) || {}; } catch (e) { page = {}; }
      if (page.in_trash === true || page.archived === true || page.is_archived === true) return 'archived';
      lastErr = '응답에 휴지통 표시가 없습니다';
      continue;                                   // 필드 이름이 달라 그냥 넘어갔을 수 있다
    }
    lastErr = 'Notion ' + code + ': ' + String(text).slice(0, 140);
    if (code !== 400) break;                      // 본문 문제면 다른 필드명으로 재시도
  }
  return lastErr || 'failed';
}

/* ------------------- 노션 완료 (청구 승인 연동) ------------------- */
// 포털에서 청구를 승인하면, 그 신청으로 만든 노션 할 일 행의 '완료' 체크박스를 켠다.
// 받는 값: notionPageIds(배열) 또는 notionPageId(하나). 한 신청 건에 행이 여러 개일 수 있다
// (접수 · 증빙 후첨 · 정산 확정에서 각각 하나씩).
function completeNotionPages_(body) {
  var token = p_('NOTION_TOKEN', '');
  var ids = [];
  var list = (body && body.notionPageIds && body.notionPageIds.length) ? body.notionPageIds : [];
  for (var i = 0; i < list.length; i++) {
    var v = String(list[i] || '').trim();
    if (v && ids.indexOf(v) < 0) ids.push(v);
  }
  var one = String((body && body.notionPageId) || '').trim();
  if (one && ids.indexOf(one) < 0) ids.push(one);

  var out = { ok: true, notion: 'skipped', completed: 0, already: 0, failed: 0, reason: '' };
  if (!token) { out.reason = 'NOTION_TOKEN 미설정'; return out; }
  if (!ids.length) { out.reason = 'notionPageId 없음 (이 연동 전에 접수된 신청)'; return out; }

  for (var j = 0; j < ids.length; j++) {
    var res = completeNotionPage_(token, ids[j]);
    if (res === 'completed') out.completed++;
    else if (res === 'already') out.already++;
    else { out.failed++; out.reason += ids[j] + ': ' + res + ' '; }
  }
  out.notion = (out.completed || out.already) ? 'completed' : 'failed';
  return out;
}

// 페이지 하나의 '완료' 체크박스를 켠다.
// 이미 완료된 페이지 · 이미 휴지통에 있는 페이지(404/archived)는 실패가 아니라 'already' 로 센다.
function completeNotionPage_(token, pageId) {
  var url = 'https://api.notion.com/v1/pages/' + encodeURIComponent(pageId);

  // 1) 지금 상태를 먼저 본다 — 이미 완료·휴지통이면 PATCH 없이 넘긴다.
  var got = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { 'Authorization': 'Bearer ' + token, 'Notion-Version': NOTION_VERSION },
    muteHttpExceptions: true
  });
  var gcode = got.getResponseCode();
  var gtext = got.getContentText();
  if (gcode === 404) return 'already';              // 이미 휴지통에 있거나 지워진 페이지
  if (gcode >= 200 && gcode < 300) {
    var page = {};
    try { page = JSON.parse(gtext) || {}; } catch (e) { page = {}; }
    if (page.in_trash === true || page.archived === true || page.is_archived === true) return 'already';
    var prop = page.properties && page.properties['완료'];
    if (prop && prop.checkbox === true) return 'already';   // 이미 완료 체크가 되어 있다
  } else if (gcode !== 400) {
    return 'Notion ' + gcode + ': ' + String(gtext).slice(0, 140);
  }

  // 2) '완료' 체크박스를 켠다. 버전 문제로 400 이면 예전 버전으로 한 번 더 시도한다.
  var versions = [NOTION_VERSION, '2022-06-28'];
  var lastErr = '';
  for (var i = 0; i < versions.length; i++) {
    var res = UrlFetchApp.fetch(url, {
      method: 'patch',
      contentType: 'application/json',
      headers: { 'Authorization': 'Bearer ' + token, 'Notion-Version': versions[i] },
      payload: JSON.stringify({ properties: { '완료': { checkbox: true } } }),
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    var text = res.getContentText();
    if (code === 404) return 'already';             // 그 사이 지워진 페이지
    if (code >= 200 && code < 300) {
      var updated = {};
      try { updated = JSON.parse(text) || {}; } catch (e) { updated = {}; }
      var done = updated.properties && updated.properties['완료'];
      if (done && done.checkbox === true) return 'completed';
      lastErr = '응답에 완료 표시가 없습니다';
      continue;                                     // 필드 이름이 달라 그냥 넘어갔을 수 있다
    }
    lastErr = 'Notion ' + code + ': ' + String(text).slice(0, 140);
    if (code !== 400) break;                        // 본문 문제면 다른 버전으로 재시도
  }
  return lastErr || 'failed';
}
