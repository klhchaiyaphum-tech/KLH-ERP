// ============================================================
//  claude_ocr.js — ใช้ Claude API อ่านภาพเอกสาร (ตัวเสริม Gemini)
//  ค่าเริ่ม: ไม่ใช้ — Gemini ทำงานเหมือนเดิม
//  เปิดใช้: CONFIG.AP_OCR_ENGINE = claude (ใช้ Claude อย่างเดียว) | auto (Gemini ก่อน โควตาเต็มค่อยต่อด้วย Claude)
//  คีย์: Project Settings → Script properties → CLAUDE_API_KEY (ไม่เก็บในชีต กันคีย์หลุด)
//  ทดสอบเทียบ: claudeOcrCompare(5) → ชีต OCR_ENGINE_TEST (ไม่แตะชีตพัก/คิว/ข้อมูลหลัก)
//  Depends: apOcrPrompt_ · apOcrSheet_ · H_AP_STG · AP_OCR_STAGING (ap_ocr.js) · pp30InvKey_ (pp30_import.js)
// ============================================================

var CLAUDE_OCR_MODEL = 'claude-haiku-5-5';   // ถูก+เร็ว เหมาะเอกสารพิมพ์ · เปลี่ยนได้ที่ CONFIG.CLAUDE_OCR_MODEL (เช่น claude-sonnet-5-5)
var CLAUDE_OCR_DAILY_CAP = 30;                // หน้าต่อวันสูงสุด กันเครดิตหมด (ใช้เครดิตก้อนเดียวกับบอท LINE) · CONFIG.CLAUDE_OCR_DAILY_CAP
var CLAUDE_API_VERSION = '2026-10-21';
var CLAUDE_OCR_TEST = 'OCR_ENGINE_TEST';
// ราคา USD ต่อ 1 ล้าน token [เข้า, ออก] — ใช้ประมาณค่าใช้จ่ายเท่านั้น · ยอดจริงดูที่ console.anthropic.com → Usage
var CLAUDE_PRICE = { 'claude-haiku-5-5':[0.10, 0.50], 'claude-sonnet-5-5':[2, 10], 'claude-opus-5-5':[4, 20] };

function claudeKey_() { return PropertiesService.getScriptProperties().getProperty('CLAUDE_API_KEY') || ''; }
function claudeModel_(cfg) { return String((cfg && cfg.CLAUDE_OCR_MODEL) || CLAUDE_OCR_MODEL).trim(); }
function claudeCap_(cfg) { return Number(cfg && cfg.CLAUDE_OCR_DAILY_CAP) || CLAUDE_OCR_DAILY_CAP; }
function claudeCost_(model, inTok, outTok) {
  var p = CLAUDE_PRICE[model] || CLAUDE_PRICE[CLAUDE_OCR_MODEL];
  return (inTok * p[0] + outTok * p[1]) / 1e6;
}

// ยอดใช้วันนี้ (จำใน Script Properties) → { day, pages, inTok, outTok, usd }
function claudeUsage_(addPages, inTok, outTok, usd) {
  var p = PropertiesService.getScriptProperties();
  var today = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd');
  var u = {};
  try { u = JSON.parse(p.getProperty('CLAUDE_OCR_USAGE') || '{}'); } catch (e) {}
  if (u.day !== today) { u = { day:today, pages:0, inTok:0, outTok:0, usd:0 }; }
  if (addPages || inTok || outTok) {
    u.pages += addPages || 0; u.inTok += inTok || 0; u.outTok += outTok || 0;
    u.usd = Math.round((u.usd + (usd || 0)) * 10000) / 10000;
    p.setProperty('CLAUDE_OCR_USAGE', JSON.stringify(u));
  }
  return u;
}

// 1 หน้า → request สำหรับ UrlFetchApp.fetchAll · ภาพมาก่อนข้อความ · คิดน้อย (effort low) ประหยัด token
function claudeOcrRequest_(blob, model, key) {
  return {
    url: 'https://api.anthropic.com/v1/messages',
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-api-key': key, 'anthropic-version': CLAUDE_API_VERSION },
    payload: JSON.stringify({
      model: model, max_tokens: 16000,
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) } },
        { type: 'text', text: apOcrPrompt_() }
      ] }]
    })
  };
}

// คำตอบ → { code, data, inTok, outTok, err, busy (ไว้ลองใหม่), stop (หยุดทั้งรอบ เช่น คีย์ผิด/เครดิตหมด) }
function claudeOcrParse_(res) {
  var code = res.getResponseCode(), txt = res.getContentText();
  var out = { code:code, data:null, inTok:0, outTok:0, err:'', busy:false, stop:false };
  if (code === 429 || code === 500 || code === 503 || code === 529) { out.busy = true; out.err = 'HTTP ' + code + ' (คิวเต็ม/ชั่วคราว)'; return out; }
  if (code === 401 || code === 403) { out.stop = true; out.err = 'คีย์ Claude ใช้ไม่ได้ (HTTP ' + code + ') — ตรวจ CLAUDE_API_KEY'; return out; }
  if (code === 404) { out.stop = true; out.err = 'ไม่พบรุ่น Claude (HTTP 404) — ตรวจ CLAUDE_OCR_MODEL'; return out; }
  if (code === 400 && /credit|billing/i.test(txt)) { out.stop = true; out.err = 'เครดิต Claude หมด — เติมที่ console.anthropic.com'; return out; }
  if (code !== 200) { out.err = 'HTTP ' + code + ' ' + txt.substring(0, 160); return out; }
  try {
    var b = JSON.parse(txt);
    out.inTok = (b.usage && b.usage.input_tokens) || 0;
    out.outTok = (b.usage && b.usage.output_tokens) || 0;
    if (b.stop_reason === 'refusal') { out.err = 'Claude ไม่อ่านหน้านี้ (refusal)'; return out; }
    if (b.stop_reason === 'max_tokens') { out.err = 'คำตอบยาวเกินถูกตัด'; return out; }
    var s = '', c = b.content || [];
    for (var i = 0; i < c.length; i++) { if (c[i].type === 'text') { s += c[i].text; } }
    var m = s.match(/\{[\s\S]*\}/);
    if (!m) { out.err = 'ไม่พบ JSON ในคำตอบ'; return out; }
    out.data = JSON.parse(m[0]);
  } catch (e) { out.err = String(e).substring(0, 150); }
  return out;
}

// ── ทดสอบเทียบ Gemini กับ Claude บนหน้าเดียวกัน ─────────────────
// ใช้หน้าที่ Gemini อ่านแล้วใน AP_OCR_STAGING · ความจริงอ้างอิง = รายงานภาษีซื้อที่คุณทำเอง (ยอดรวมตามเลขที่ใบกำกับ)
// เขียนเฉพาะชีต OCR_ENGINE_TEST (ต่อท้าย รันซ้ำได้ หน้าที่ทดสอบแล้วจะข้าม) · กินโควตา Claude วันนี้
var H_OCR_ENGINE_TEST = ['FILE_NAME','PAGE_TYPE_G','PAGE_TYPE_C','INVOICE_NO_G','INVOICE_NO_C',
  'TOTAL_G','TOTAL_C','REPORT_TOTAL','G_MATCH_REPORT','C_MATCH_REPORT','N_ITEMS_G','N_ITEMS_C',
  'G_SUM_OK','C_SUM_OK','SAME','IN_TOK','OUT_TOK','USD','MODEL','TESTED_AT','C_JSON'];

function claudeOcrCompare(n) {
  n = Number(n) || 5;
  var t0 = Date.now(), cfg = getConfig(), key = claudeKey_(), model = claudeModel_(cfg), cap = claudeCap_(cfg);
  if (!key) { Logger.log('ยังไม่มี CLAUDE_API_KEY — ใส่ที่ Project Settings → Script properties'); return; }
  var ss = SpreadsheetApp.openById(SHEET_ID), stg = ss.getSheetByName(AP_OCR_STAGING);
  if (!stg || stg.getLastRow() < 2) { Logger.log('ยังไม่มีผล Gemini ในชีต ' + AP_OCR_STAGING + ' — รัน apOcrTryOne() หรือ apOcrRun() ก่อน'); return; }
  var g = stg.getRange(2, 1, stg.getLastRow() - 1, H_AP_STG.length).getValues();
  var out = apOcrSheet_(CLAUDE_OCR_TEST, H_OCR_ENGINE_TEST);

  // ยอดจากรายงานภาษีซื้อ (ตาราง report) : เลขที่ใบกำกับ → ยอดรวม
  var rep = {};
  for (var i = 0; i < g.length; i++) {
    if (String(g[i][3]) !== 'report') { continue; }
    var rr = []; try { rr = JSON.parse(g[i][18] || '[]'); } catch (e) {}
    for (var j = 0; j < rr.length; j++) { var k = pp30InvKey_(rr[j].invoiceNo); if (k) { rep[k] = Number(rr[j].total) || 0; } }
  }
  // หน้าที่ทดสอบแล้ว
  var done = {};
  if (out.getLastRow() > 1) { out.getRange(2, 1, out.getLastRow() - 1, 1).getValues().forEach(function(r) { done[String(r[0])] = true; }); }
  // เลือกหน้า: ใบกำกับก่อน แล้วค่อยหน้ารายงาน
  var cand = g.filter(function(r) { return !done[String(r[1])] && r[21] && /invoice|credit/.test(String(r[3])); })
    .concat(g.filter(function(r) { return !done[String(r[1])] && r[21] && String(r[3]) === 'report'; }));
  var used = claudeUsage_(), room = Math.max(0, cap - used.pages);
  if (!room) { Logger.log('ครบโควตา Claude วันนี้ ' + cap + ' หน้าแล้ว'); return; }
  cand = cand.slice(0, Math.min(n, room));
  if (!cand.length) { Logger.log('ไม่มีหน้าใหม่ให้ทดสอบ (ทดสอบครบทุกหน้าที่ Gemini อ่านแล้ว)'); return; }

  var rows = [], cin = 0, cout = 0, usd = 0, stop = '';
  for (var b = 0; b < cand.length && !stop; b += 2) {
    if (Date.now() - t0 > 270000) { break; }
    var part = cand.slice(b, b + 2), reqs = [];
    for (var p = 0; p < part.length; p++) { reqs.push(claudeOcrRequest_(DriveApp.getFileById(String(part[p][21])).getBlob(), model, key)); }
    var res = UrlFetchApp.fetchAll(reqs);
    for (var q = 0; q < part.length; q++) {
      var cr = claudeOcrParse_(res[q]);
      if (cr.stop) { stop = cr.err; break; }
      var cost = claudeCost_(model, cr.inTok, cr.outTok);
      cin += cr.inTok; cout += cr.outTok; usd += cost;
      rows.push(claudeCompareRow_(part[q], cr, rep, cost, model));
    }
  }
  if (rows.length) {
    var rg = out.getRange(out.getLastRow() + 1, 1, rows.length, H_OCR_ENGINE_TEST.length);
    rg.setNumberFormat('@');
    rg.setValues(rows);
  }
  claudeUsage_(rows.length, cin, cout, usd);

  // สรุป
  var s = { n:rows.length, gSum:0, cSum:0, gRep:0, cRep:0, rep:0, same:0 };
  rows.forEach(function(r) {
    if (r[12] === '✓') { s.gSum++; } if (r[13] === '✓') { s.cSum++; }
    if (r[7] !== '') { s.rep++; if (r[8] === '✓') { s.gRep++; } if (r[9] === '✓') { s.cRep++; } }
    if (r[14] === '✓') { s.same++; }
  });
  var per = rows.length ? usd / rows.length : 0;
  var log = ['═══════ เทียบ Gemini กับ Claude (' + model + ') ' + s.n + ' หน้า ═══════',
    'รายการรวมตรงยอดก่อนภาษี:  Gemini ' + s.gSum + '/' + s.n + ' · Claude ' + s.cSum + '/' + s.n,
    'ยอดรวมตรงรายงานภาษีซื้อของคุณ (' + s.rep + ' ใบที่หาเจอในรายงาน):  Gemini ' + s.gRep + ' · Claude ' + s.cRep,
    'สองตัวอ่านตรงกัน (ชนิดหน้า+เลขที่+ยอด): ' + s.same + '/' + s.n,
    'Claude ใช้ token เข้า ' + cin + ' · ออก ' + cout + ' ≈ $' + usd.toFixed(4) + ' (ต่อหน้า ≈ $' + per.toFixed(4)
      + ' · ถ้าอ่านครบ 282 หน้า ≈ $' + (per * 282).toFixed(2) + ')',
    'ดูรายหน้าที่ชีต ' + CLAUDE_OCR_TEST + ' (✗ = ไม่ตรง) · ยอดเงินจริงดูที่ console.anthropic.com → Usage'];
  if (stop) { log.push('❌ หยุดกลางทาง: ' + stop); }
  Logger.log(log.join('\n'));
  return log.join('\n');
}

// 1 หน้า → แถวเทียบ
function claudeCompareRow_(g, cr, rep, cost, model) {
  function sumOk(type, total, sub, list) {
    if (type === 'report') { if (!total) { return ''; } var t = 0; list.forEach(function(x) { t += Number(x.total) || 0; }); return Math.abs(t - total) <= 1 ? '✓' : '✗'; }
    if (!list.length) { return ''; }
    var a = 0; list.forEach(function(x) { a += Number(x.amount) || 0; }); return Math.abs(a - sub) <= 1 ? '✓' : '✗';
  }
  var gType = String(g[3]), gList = []; try { gList = JSON.parse(g[18] || '[]'); } catch (e) {}
  var gInv = String(g[11]), gTot = Number(g[16]) || 0, gSub = Number(g[14]) || 0;
  var d = cr.data || {}, cType = cr.data ? String(d.pageType || 'other').toLowerCase() : 'ผิดพลาด: ' + cr.err;
  var cList = (cType === 'report' ? d.rows : d.items) || [];
  var cInv = String(d.invoiceNo || ''), cTot, cSub = Number(d.subtotal) || 0;
  if (cType === 'report') { cTot = d.grandTotal ? Number(d.grandTotal.total) || 0 : 0; } else { cTot = Number(d.totalAmount) || 0; }
  var rt = '', k = pp30InvKey_(cInv) || pp30InvKey_(gInv);
  if (gType !== 'report' && k && rep[k] !== undefined) { rt = rep[k]; }
  if (gType !== 'report' && rt === '' && pp30InvKey_(gInv) && rep[pp30InvKey_(gInv)] !== undefined) { rt = rep[pp30InvKey_(gInv)]; }
  var same = cr.data && gType === cType && pp30InvKey_(gInv) === pp30InvKey_(cInv) && Math.abs(gTot - cTot) <= 1;
  var json = cr.data ? JSON.stringify(d) : '';
  return [String(g[1]), gType, cType, gInv, cInv, gTot, cTot, rt,
    rt === '' ? '' : (Math.abs(gTot - rt) <= 1 ? '✓' : '✗'),
    rt === '' ? '' : (Math.abs(cTot - rt) <= 1 ? '✓' : '✗'),
    gList.length, cList.length,
    sumOk(gType, gTot, gSub, gList), cr.data ? sumOk(cType, cTot, cSub, cList) : '',
    same ? '✓' : '✗', cr.inTok, cr.outTok, Math.round(cost * 10000) / 10000, model,
    Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd HH:mm'),
    json.length > 45000 ? json.substring(0, 45000) : json];
}

// ยอดใช้ Claude วันนี้
function claudeOcrStatus() {
  var cfg = getConfig(), u = claudeUsage_();
  var msg = 'Claude วันนี้: ' + u.pages + '/' + claudeCap_(cfg) + ' หน้า · token เข้า ' + u.inTok + ' ออก ' + u.outTok
    + ' ≈ $' + Number(u.usd || 0).toFixed(4) + ' · รุ่น ' + claudeModel_(cfg)
    + ' · โหมด AP_OCR_ENGINE = ' + (cfg.AP_OCR_ENGINE || 'gemini') + (claudeKey_() ? '' : ' · ⚠️ ยังไม่มี CLAUDE_API_KEY');
  Logger.log(msg);
  return msg;
}
