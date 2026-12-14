// ============================================================
//  line_receive.js — ถ่ายรูปใบส่งของส่งเข้า LINE OA → ร่างรับสินค้า (ยังไม่ลงบัญชี)
//
//  1) พนักงานส่งรูปในแชต 1:1 กับ LINE OA หรือในกลุ่มรายงาน KLH (LINE_GROUP_ID) · เฉพาะ userId ใน LINE_STAFF_IDS/ADMIN_LINE_ID
//  2) ระบบอ่านบิล (Gemini ค่าเริ่ม · CONFIG.LINE_OCR_ENGINE = gemini | claude | auto)
//     จับคู่ผู้ขายด้วยเลขภาษีก่อน → สินค้า: จำไว้ / บาร์โค้ด / ชื่อคล้ายในสินค้าของผู้ขายเดียวกัน
//  3) เก็บเป็น "ร่าง" ในชีต LINE_RECEIVE + ตอบกลับสรุป + ลิงก์ ?page=ocr&draft=…
//  4) คนตรวจในหน้า OCR แล้วกดบันทึก = saveInvoice เดิม → INVOICE_HEADER/DETAIL + เจ้าหนี้ AP_LEDGER
//     + PRICE_LOG + รับเข้าคลัง (FIFO/ต้นทุนเฉลี่ย)
//     ราคาทุนใน KLH DATA เปลี่ยนเฉพาะเมื่อกด "เปรียบเทียบต้นทุน" → ยืนยัน ทีละแถว (applyPriceUpdate เดิม)
//  ร่างไม่แตะสต๊อก/เจ้าหนี้/ราคา จนกว่าคนกดบันทึก
//
//  ความปลอดภัย: doPost ตรวจลายเซ็น LINE ไม่ได้ (GAS อ่าน header ไม่ได้) → รับรูปเฉพาะ userId ในรายชื่อ
//  และดึงรูปจาก LINE ด้วย token ของเราเอง (event ปลอมไม่มีรูปจริงให้ดึง)
//  ขอ userId: พนักงานพิมพ์ "myid" ในแชต OA → บอทตอบ userId กลับ
// ============================================================

var LINE_RECV_SHEET = 'LINE_RECEIVE';
// 0 DRAFT_ID · 1 RECEIVED_AT · 2 USER_ID · 3 USER_NAME · 4 MSG_IDS · 5 SET_ID · 6 FILE_IDS · 7 ENGINE · 8 STATUS
// 9 SUPPLIER_OCR · 10 SUPPLIER_TAXID · 11 SUPPLIER_CODE · 12 SUPPLIER_NAME · 13 SUP_MATCH · 14 BUYER_NAME
// 15 BUYER_TAXID · 16 ENTITY · 17 INVOICE_NO · 18 INVOICE_DATE · 19 DUE_DATE · 20 SUBTOTAL · 21 VAT · 22 TOTAL
// 23 N_ITEMS · 24 N_MATCHED · 25 ITEMS_JSON · 26 WARN · 27 RECV_NO · 28 SAVED_AT · 29 NOTE
var H_LINE_RECV = ['DRAFT_ID','RECEIVED_AT','USER_ID','USER_NAME','MSG_IDS','SET_ID','FILE_IDS','ENGINE','STATUS',
                   'SUPPLIER_OCR','SUPPLIER_TAXID','SUPPLIER_CODE','SUPPLIER_NAME','SUP_MATCH','BUYER_NAME',
                   'BUYER_TAXID','ENTITY','INVOICE_NO','INVOICE_DATE','DUE_DATE','SUBTOTAL','VAT','TOTAL',
                   'N_ITEMS','N_MATCHED','ITEMS_JSON','WARN','RECV_NO','SAVED_AT','NOTE'];
var LINE_RECV_ST_WAIT = 'รอตรวจ', LINE_RECV_ST_DONE = 'บันทึกแล้ว', LINE_RECV_ST_CANCEL = 'ยกเลิก', LINE_RECV_ST_BAD = 'อ่านไม่ได้';
// จับคู่แบบนี้ → เติมบาร์โค้ดให้เลย · แบบอื่น (เดา / ต่างผู้ขาย) แค่เสนอให้คนกดเลือก
var LINE_RECV_SURE = /^(แก้มือ|ยืนยัน|จำไว้|บาร์โค้ด|ชื่อใกล้ \d+%)$/;

function lineRecvSheet_() {
  var s = apOcrSheet_(LINE_RECV_SHEET, H_LINE_RECV);
  return s;
}
// พนักงานที่ส่งรูปเข้าระบบได้ = LINE_STAFF_IDS + ADMIN_LINE_ID (เจ้าของ ไม่ต้องใส่ซ้ำ)
function lineStaffIds_(cfg) {
  var raw = String((cfg && cfg.LINE_STAFF_IDS) || '') + ',' + String((cfg && cfg.ADMIN_LINE_ID) || '');
  var out = [];
  raw.split(/[\s,;]+/).forEach(function(x) { if (/^U[0-9a-f]{32}$/i.test(x) && out.indexOf(x) < 0) { out.push(x); } });
  return out;
}
// บันทึกทุกรูป/คำสั่ง myid ที่เข้ามา + ผลที่ได้ → ชีต LINE_WEBHOOK_LOG (เก็บ 500 แถวล่าสุด) ไว้ไล่ปัญหา "ส่งรูปแล้วเงียบ"
var LINE_HOOK_LOG = 'LINE_WEBHOOK_LOG';
function lineHookLog_(ev, result) {
  try {
    var s = apOcrSheet_(LINE_HOOK_LOG, ['TIME', 'EVENT', 'MSG_TYPE', 'SOURCE', 'USER_ID', 'GROUP_ID', 'MSG_ID', 'RESULT']);
    var src = (ev && ev.source) || {}, m = (ev && ev.message) || {};
    var row = [lineRecvNow_('yyyy-MM-dd HH:mm:ss'), String((ev && ev.type) || ''), String(m.type || ''), String(src.type || ''),
               String(src.userId || ''), String(src.groupId || src.roomId || ''), String(m.id || ''), String(result || '').substring(0, 500)];
    var r = s.getLastRow() + 1;
    s.getRange(r, 1, 1, row.length).setNumberFormat('@').setValues([row]);
    if (r > 501) { s.deleteRows(2, r - 501); }
  } catch (e) { Logger.log('lineHookLog_ ' + e); }
}
function lineRecvNow_(fmt) { return Utilities.formatDate(new Date(), 'Asia/Bangkok', fmt); }

// ── LINE API ────────────────────────────────────────────────
function lineApi_(token, path, payload) {
  return UrlFetchApp.fetch('https://api.line.me' + path, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify(payload)
  });
}
function lineText_(s) { return { type: 'text', text: String(s).substring(0, 4900) }; }
// ตอบกลับฟรี (ไม่กินโควตา) · token หมดอายุ → ส่งแบบ push แทน (กินโควตา · งดถ้า LINE_MUTE=1)
function lineReplyOrPush_(token, replyToken, to, messages) {
  var code = 0;
  if (replyToken) {
    try { code = lineApi_(token, '/v2/bot/message/reply', { replyToken: replyToken, messages: messages }).getResponseCode(); } catch (e) {}
  }
  if (code === 200 || !to) { return code; }
  if (lineMuted_()) { lineMuteLog_('LINE รับสินค้า', messages.map(function(m) { return m.text || ''; }).join('\n')); return code; }
  try { code = lineApi_(token, '/v2/bot/message/push', { to: to, messages: messages }).getResponseCode(); } catch (e2) {}
  return code;
}
function lineLoading_(token, userId) {   // จุด ... กำลังพิมพ์ (แชต 1:1 เท่านั้น)
  try { lineApi_(token, '/v2/bot/chat/loading/start', { chatId: userId, loadingSeconds: 60 }); } catch (e) {}
}
function lineDisplayName_(token, userId) {
  var c = CacheService.getScriptCache(), k = 'LN_' + userId, v = c.get(k);
  if (v) { return v; }
  try {
    var r = UrlFetchApp.fetch('https://api.line.me/v2/bot/profile/' + userId, { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    if (r.getResponseCode() === 200) { v = String(JSON.parse(r.getContentText()).displayName || ''); c.put(k, v, 21600); return v; }
  } catch (e) {}
  return '';
}

// ── รับ webhook (เรียกจาก doPost) ─────────────────────────────
function lineWebhook_(body) {
  var evs = (body && body.events) || [];
  if (!evs.length) { return; }   // ปุ่ม Verify ใน LINE Developers ส่ง events ว่าง
  var cfg = getConfig();
  var token = cfg.LINE_CHANNEL_TOKEN;
  if (!token) { Logger.log('lineWebhook_: ไม่พบ LINE_CHANNEL_TOKEN'); return; }
  var staff = lineStaffIds_(cfg);
  var inGroup = String(cfg.LINE_RECV_IN_GROUP || '') === '1';
  var homeGroup = String(cfg.LINE_GROUP_ID || '');   // กลุ่มรายงาน KLH → พนักงานส่งรูปบิลในกลุ่มนี้ได้เลย
  for (var i = 0; i < evs.length; i++) {
    var ev = evs[i];
    try {
      if (ev.type !== 'message' || !ev.message || !ev.source) { continue; }
      var uid = ev.source.userId || '', m = ev.message;
      if (m.type === 'text') {
        var t = String(m.text || '').trim().toLowerCase();
        if (t === 'myid' || t === 'ไอดี' || t === 'ขอไอดี') {
          var isStaff = staff.indexOf(uid) >= 0;
          var rc = lineReplyOrPush_(token, ev.replyToken, '', [lineText_('LINE userId ของคุณ\n' + uid
            + (isStaff ? '\n\n✅ อยู่ในรายชื่อพนักงานแล้ว ส่งรูปใบส่งของในแชตนี้ได้เลย'
                       : '\n\nส่งให้เจ้าของร้านใส่ใน CONFIG → LINE_STAFF_IDS แล้วจะส่งรูปใบส่งของเข้าระบบได้'))]);
          lineHookLog_(ev, 'myid · ' + (isStaff ? 'เป็นพนักงาน' : 'ยังไม่อยู่ในรายชื่อ') + ' · ตอบกลับ HTTP ' + rc);
          continue;
        }
        laCommand_(cfg, token, ev, m.text, staff);   // ปุ่มตอบคำถาม/ยืนยันราคา (line_assist.js)
        continue;
      }
      if (m.type !== 'image') { continue; }
      if (staff.indexOf(uid) < 0) { lineHookLog_(ev, 'ข้าม: ไม่อยู่ใน LINE_STAFF_IDS/ADMIN_LINE_ID'); continue; }   // ลูกค้าส่งรูป (เช่นสลิป) → ไม่ยุ่ง
      if (ev.source.type !== 'user' && !inGroup && !(homeGroup && ev.source.groupId === homeGroup)) {
        lineHookLog_(ev, 'ข้าม: ส่งในกลุ่มอื่น (เปิดทุกกลุ่มด้วย LINE_RECV_IN_GROUP=1)'); continue;
      }
      lineHookLog_(ev, lineRecvImage_(cfg, token, ev) || 'ไม่ทราบผล');
    } catch (e) {
      Logger.log('lineWebhook_ ' + e + ' ' + (e.stack || ''));
      lineHookLog_(ev, 'ERROR ' + e);
    }
  }
}

// ── รูป 1 รูป → อ่าน → ร่าง → ตอบกลับ ─────────────────────────
function lineRecvImage_(cfg, token, ev) {
  var m = ev.message, uid = ev.source.userId, to = ev.source.groupId || ev.source.roomId || uid;
  var setId = (m.imageSet && m.imageSet.id) ? String(m.imageSet.id) : '';
  var sh = lineRecvSheet_();
  if (lineRecvFindRow_(sh, 4, m.id)) { return 'ข้าม: LINE ส่งซ้ำ (มีร่างแล้ว)'; }   // redelivery
  var busy = CacheService.getScriptCache();
  if (busy.get('LRI_' + m.id)) { return 'ข้าม: LINE ส่งซ้ำ (กำลังอ่านรูปนี้อยู่)'; }
  busy.put('LRI_' + m.id, '1', 900);
  if (ev.source.type === 'user') { lineLoading_(token, uid); }

  // 1) ดึงรูปจาก LINE
  var r = UrlFetchApp.fetch('https://api-data.line.me/v2/bot/message/' + encodeURIComponent(m.id) + '/content',
                            { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) {
    var rcBad = lineReplyOrPush_(token, ev.replyToken, to, [lineText_('❌ ดึงรูปจาก LINE ไม่ได้ (HTTP ' + r.getResponseCode() + ') ลองส่งใหม่อีกครั้ง')]);
    return 'ดึงรูปไม่ได้ HTTP ' + r.getResponseCode() + ' ' + String(r.getContentText()).substring(0, 150) + ' · ตอบ ' + rcBad;
  }
  var now = new Date();
  var blob = r.getBlob();
  var mime = String(blob.getContentType() || 'image/jpeg');
  if (!/^image\//.test(mime)) { mime = 'image/jpeg'; }
  blob.setContentType(mime);
  blob.setName('LINE_' + Utilities.formatDate(now, 'Asia/Bangkok', 'yyyyMMdd_HHmmss') + '_' + m.id + '.' + (mime === 'image/png' ? 'png' : 'jpg'));

  // 2) เก็บรูปใน Drive (ไม่แชร์สาธารณะ · หน้าตรวจดึงผ่าน lineRecvImage)
  var file = lineRecvFolder_(cfg, now).createFile(blob);

  // 3) อ่านบิล
  var o = lineRecvOcr_(cfg, blob);
  var userName = lineDisplayName_(token, uid);
  if (!o.ok) {
    var badId = lineRecvNewId_(now);
    lineRecvAppend_(sh, { id: badId, at: now, uid: uid, userName: userName, msgIds: String(m.id), setId: setId,
                          fileIds: file.getId(), engine: o.engine || '', status: LINE_RECV_ST_BAD, items: [], warn: o.err });
    var rcOcr = lineReplyOrPush_(token, ev.replyToken, to, [lineText_('⚠️ อ่านบิลไม่ได้: ' + o.err
      + '\nเก็บรูปไว้แล้ว (' + badId + ') — กรอกเองได้ที่หน้า OCR\n' + lineRecvUrl_(cfg, ''))]);
    return badId + ' อ่านไม่ได้ (' + (o.engine || '-') + '): ' + o.err + ' · ตอบ ' + rcOcr;
  }
  var d = o.data || {};
  var type = String(d.pageType || 'invoice').toLowerCase();
  if (type === 'report') {
    var rcRep = lineReplyOrPush_(token, ev.replyToken, to, [lineText_('ℹ️ รูปนี้เป็นหน้ารายงานภาษีซื้อ ไม่ใช่ใบส่งของ — ไม่ได้สร้างร่าง')]);
    return 'หน้ารายงาน ไม่สร้างร่าง · ตอบ ' + rcRep;
  }

  // 4) จับคู่ + บันทึกร่าง (รูปหลายใบที่ส่งพร้อมกัน = บิลเดียวหลายหน้า → รวมร่างเดียว)
  var page = lineRecvBuild_(cfg, d);
  var aiNote = '';
  try { aiNote = laAiMatch_(cfg, page); } catch (eAi) { aiNote = 'AI ' + eAi; }   // จับคู่ไม่ได้ → ให้ Claude ช่วยเลือก
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var draft;
  try {
    var exRow = setId ? lineRecvFindRow_(sh, 5, setId, LINE_RECV_ST_WAIT) : 0;
    if (exRow) {
      draft = lineRecvMerge_(lineRecvRowToObj_(sh.getRange(exRow, 1, 1, H_LINE_RECV.length).getValues()[0]), page, String(m.id), file.getId());
      lineRecvFinish_(cfg, draft);
      sh.getRange(exRow, 1, 1, H_LINE_RECV.length).setValues([lineRecvObjToRow_(draft)]);
    } else {
      draft = page;
      draft.id = lineRecvNewId_(now); draft.at = now; draft.uid = uid; draft.userName = userName;
      draft.msgIds = String(m.id); draft.setId = setId; draft.fileIds = file.getId();
      draft.engine = o.engine; draft.status = LINE_RECV_ST_WAIT; draft.pages = 1;
      lineRecvFinish_(cfg, draft);
      lineRecvAppend_(sh, draft);
    }
  } finally { lock.releaseLock(); }

  // 5) ทุนในบิลเปลี่ยน → ปรับทุนในระบบเลย + คิดราคาขายแนะนำ (line_assist.js)
  var cost = { n: 0 };
  try { cost = laAutoCost_(cfg, draft); laSaveDraft_(draft); } catch (eC) { Logger.log('laAutoCost_ ' + eC); }

  // 6) ตอบกลับสรุป + คำถามข้อแรก (ปุ่มกด)
  var msgs = [lineText_(lineRecvSummary_(cfg, draft, m.imageSet))], q = null;
  try { q = laNextQuestion_(cfg, draft); } catch (eQ) { Logger.log('laNextQuestion_ ' + eQ); }
  if (q) { msgs.push(q); laSaveDraft_(draft); }
  try { laRemember_(to, q ? draft._q : null); } catch (eR) {}
  var rc = lineReplyOrPush_(token, ev.replyToken, to, msgs);
  return draft.id + (exRow ? ' (รวมหน้า)' : '') + ' · ' + (draft.supName || draft.supOcr || '?') + ' ' + (draft.invNo || '') + ' · '
       + draft.nMatched + '/' + draft.nItems + ' รายการ · ' + o.engine + (aiNote ? ' · ' + aiNote : '') + ' · ปรับทุน ' + cost.n + ' · ตอบ HTTP ' + rc;
}

function lineRecvNewId_(d) {
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', s = '';
  for (var i = 0; i < 4; i++) { s += chars.charAt(Math.floor(Math.random() * chars.length)); }
  return 'LR-' + Utilities.formatDate(d, 'Asia/Bangkok', 'yyMMdd') + '-' + s;
}
function lineRecvUrl_(cfg, id) {
  var base = String((cfg && cfg.WEBAPP_URL) || ScriptApp.getService().getUrl() || '');
  return base + '?page=ocr' + (id ? '&draft=' + id : '');
}
function lineRecvFolder_(cfg, d) {
  var root;
  var fid = cfg && (cfg.INVOICE_FOLDER_ID || cfg.TEMP_FOLDER_ID);
  if (fid) { root = DriveApp.getFolderById(fid); }
  else { var it = DriveApp.getFoldersByName('KLH_INVOICES'); root = it.hasNext() ? it.next() : DriveApp.createFolder('KLH_INVOICES'); }
  var sub = function(p, n) { var x = p.getFoldersByName(n); return x.hasNext() ? x.next() : p.createFolder(n); };
  return sub(sub(sub(root, 'LINE_INBOX'), Utilities.formatDate(d, 'Asia/Bangkok', 'yyyy')), Utilities.formatDate(d, 'Asia/Bangkok', 'MM'));
}
// คอลัมน์ col (เริ่ม 0) มีค่า val (MSG_IDS เก็บหลายตัวคั่นจุลภาค) → เลขแถว · status = เฉพาะสถานะนี้
function lineRecvFindRow_(sh, col, val, status) {
  if (sh.getLastRow() <= 1 || !val) { return 0; }
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, H_LINE_RECV.length).getValues();
  for (var i = v.length - 1; i >= 0; i--) {
    if (status && String(v[i][8]) !== status) { continue; }
    if (String(v[i][col]).split(',').indexOf(String(val)) >= 0) { return i + 2; }
  }
  return 0;
}

// ── อ่านบิล 1 รูป → { ok, data, engine, err } · นับโควตาร่วมกับ apOcrRun ────────
function lineRecvOcr_(cfg, blob) {
  var mode = String(cfg.LINE_OCR_ENGINE || cfg.AP_OCR_ENGINE || 'gemini').toLowerCase().trim();
  var gKey = cfg.GEMINI_API_KEY, cKey = claudeKey_();
  var first = mode === 'claude' ? 'claude' : 'gemini', errs = [];
  var order = first === 'claude' ? ['claude'] : (mode === 'auto' ? ['gemini', 'claude'] : ['gemini']);
  for (var i = 0; i < order.length; i++) {
    var r = order[i] === 'claude' ? lineRecvClaude_(cfg, blob, cKey) : lineRecvGemini_(cfg, blob, gKey);
    if (r.ok) { return r; }
    errs.push(r.err);
  }
  return { ok: false, engine: order[order.length - 1], err: errs.join(' / ') };
}
function lineRecvGemini_(cfg, blob, key) {
  if (!key) { return { ok: false, err: 'ไม่มี GEMINI_API_KEY' }; }
  var cap = Number(cfg.AP_OCR_DAILY_CAP) || AP_OCR_DAILY_CAP;
  if (apOcrUsage_().pages >= cap) { return { ok: false, err: 'โควตาอ่านบิล Gemini วันนี้ครบ ' + cap + ' หน้า' }; }
  var models = gemModels_(), b64 = Utilities.base64Encode(blob.getBytes()), last = '', noThink = false;
  for (var i = 0; i < models.length; i++) {
    var gen = { temperature: 0.1, maxOutputTokens: 16384, responseMimeType: 'application/json' };
    if (!noThink && /^gemini-3/.test(models[i])) { gen.thinkingConfig = { thinkingLevel: 'low' }; }
    var res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + models[i] + ':generateContent?key=' + key, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({ contents: [{ parts: [{ text: apOcrPrompt_() }, { inline_data: { mime_type: blob.getContentType(), data: b64 } }] }],
                                generationConfig: gen })
    });
    var code = res.getResponseCode();
    if (code === 404) { last = models[i] + ' ถูกปลด'; continue; }
    if (code === 429 || code === 503) { last = 'Gemini คิวเต็ม (' + code + ')'; Utilities.sleep(1500); continue; }
    if (code === 400 && gen.thinkingConfig && /thinking/i.test(res.getContentText())) { noThink = true; i--; continue; }   // รุ่นนี้ไม่รับ "คิดน้อย" → ส่งรุ่นเดิมซ้ำแบบปกติ
    apOcrUsage_(1, 0);
    if (code !== 200) { return { ok: false, err: 'Gemini HTTP ' + code }; }
    try {
      var body = JSON.parse(res.getContentText());
      apOcrUsage_(0, (body.usageMetadata && body.usageMetadata.totalTokenCount) || 0);
      var parts = (body.candidates && body.candidates[0] && body.candidates[0].content && body.candidates[0].content.parts) || [];
      var txt = '';
      parts.forEach(function(p) { if (p.text && !p.thought) { txt += p.text; } });
      var mm = txt.match(/\{[\s\S]*\}/);
      if (!mm) { return { ok: false, err: 'Gemini ไม่ตอบเป็น JSON' }; }
      return { ok: true, data: JSON.parse(mm[0]), engine: 'gemini:' + models[i] };
    } catch (e) { return { ok: false, err: 'อ่านคำตอบ Gemini ไม่ได้: ' + String(e).substring(0, 80) }; }
  }
  return { ok: false, err: last || 'Gemini ใช้ไม่ได้' };
}
function lineRecvClaude_(cfg, blob, key) {
  if (!key) { return { ok: false, err: 'ไม่มี CLAUDE_API_KEY' }; }
  var cap = claudeCap_(cfg), model = claudeModel_(cfg);
  if (claudeUsage_().pages >= cap) { return { ok: false, err: 'โควตา Claude วันนี้ครบ ' + cap + ' หน้า' }; }
  if (blob.getBytes().length > 3700000) { return { ok: false, err: 'รูปใหญ่เกิน 3.7MB (ส่งแบบปกติ ไม่ต้องเลือกภาพต้นฉบับ)' }; }
  var rq = claudeOcrRequest_(blob, model, key);
  var url = rq.url; delete rq.url;
  var cr = claudeOcrParse_(UrlFetchApp.fetch(url, rq));
  if (cr.inTok || cr.outTok) { claudeUsage_(1, cr.inTok, cr.outTok, claudeCost_(model, cr.inTok, cr.outTok)); }
  if (!cr.data) { return { ok: false, err: 'Claude: ' + cr.err }; }
  return { ok: true, data: cr.data, engine: 'claude:' + model };
}

// ── คำตอบ OCR 1 หน้า → ร่าง (จับคู่ผู้ขาย + สินค้า) ─────────────
function lineRecvBuild_(cfg, d) {
  var supIdx = apOcrSupplierIndex_();
  var sName = String(d.supplierName || ''), sTax = String(d.supplierTaxId || '').replace(/\D/g, '');
  var sup = apOcrMatchSupplier_(sName, sTax, supIdx);
  // OCR เอาชื่อร้านเรา (ผู้ซื้อ) มาใส่ช่องผู้ขาย — บิลบางร้านพิมพ์แต่ชื่อลูกค้า ผู้ขายมีแค่โลโก้
  var supOwn = '', bName = String(d.buyerName || '');
  if (sup.how !== 'เลขภาษีตรง') {
    supOwn = laOwnShop_(cfg, sName);
    if (supOwn && bName && laOwnShop_(cfg, bName) !== supOwn) { supOwn = ''; }   // ผู้ขาย/ผู้ซื้อเป็นร้านเราคนละร้าน = โอนระหว่างร้าน ไม่แตะ
    if (supOwn) { bName = bName || sName; sName = ''; sTax = ''; sup = { code: '', name: '', how: 'ไม่พบ' }; }
  }
  var credit = 0;
  for (var c = 0; c < supIdx.list.length; c++) { if (supIdx.list[c].code === sup.code) { credit = supIdx.list[c].credit; break; } }
  var ix = pp30ProdIndex_();
  var items = (d.items || []).map(function(it) { return lineRecvItem_(ix, sup.code, it); });
  return {
    supOcr: sName, supTax: sTax, supCode: sup.code, supName: sup.name, supHow: sup.how, credit: credit, supOwn: supOwn,
    buyerName: bName, buyerTax: String(d.buyerTaxId || '').replace(/\D/g, ''),
    invNo: String(d.invoiceNo || ''), invDate: lineRecvDate_(d.invoiceDate), dueDate: lineRecvDate_(d.dueDate),
    subtotal: Number(d.subtotal) || 0, vat: Number(d.vatAmount) || 0, total: Number(d.totalAmount) || 0,
    items: items, note: d.pageNo ? 'หน้า ' + d.pageNo : ''
  };
}
function lineRecvDate_(s) { s = String(s || ''); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ''; }
function lineRecvItem_(ix, supCode, it) {
  var nameB = String(it.description || ''), codeB = String(it.productCode || '');
  var foc = !!it.isFoc, qty = Number(it.quantity) || 0, price = foc ? 0 : (Number(it.unitPrice) || 0);
  var mr = pp30MatchProd_(ix, supCode, codeB, nameB, null);
  var o = { name: nameB, code: codeB, qty: qty, free: 0, unit: String(it.unit || ''), price: price,
            disc: Number(it.discount) || 0, amount: Number(it.amount) || 0, foc: foc,
            bc: '', klhName: '', how: mr.how, sure: false, alts: mr.alts || [] };
  if (mr.hit) {
    o.bc = mr.hit.bc; o.klhName = mr.hit.name; o.mult = mr.hit.mult; o.unitBig = mr.hit.unitBig;
    o.oldBuy = mr.hit.buy; o.oldCost = mr.hit.cost;
    o.sure = LINE_RECV_SURE.test(mr.how);
    var pp = pp30PiecePrice_(mr.hit, price, o.unit);
    if (pp) { o.piece = pp.piece; o.diff = pp.diff; }
  }
  return o;
}

// รวมหน้าใหม่เข้าร่างเดิม (บิลหลายหน้า): ต่อรายการ · หัวบิลเติมช่องว่าง · ยอดรวมใช้หน้าที่ยอดมากสุด (หน้าสุดท้ายมักเป็นยอดรวมทั้งบิล)
function lineRecvMerge_(a, b, msgId, fileId) {
  ['supOcr', 'supTax', 'supCode', 'supName', 'supHow', 'supOwn', 'buyerName', 'buyerTax', 'invNo', 'invDate', 'dueDate'].forEach(function(k) {
    if (!a[k] && b[k]) { a[k] = b[k]; }
  });
  if (!a.credit && b.credit) { a.credit = b.credit; }
  if (b.total > a.total) { a.subtotal = b.subtotal; a.vat = b.vat; a.total = b.total; }
  a.items = (a.items || []).concat(b.items || []);
  a.msgIds += ',' + msgId; a.fileIds += ',' + fileId; a.pages = (a.pages || 1) + 1;
  if (b.note) { a.note = (a.note ? a.note + ' · ' : '') + b.note; }
  return a;
}

// ของแถมที่เป็นสินค้าเดียวกับรายการซื้อ → ย้ายไปช่อง "แถม" (ทุนจริงจะเฉลี่ยให้เอง) · ตรวจยอด · ตรวจซ้ำ · ครบกำหนด · กิจการ
function lineRecvFinish_(cfg, dr) {
  var items = dr.items || [], keep = [];
  items.forEach(function(it) { it.free = it.free || 0; });
  items.forEach(function(it) {
    if (it.foc && it.bc) {
      for (var i = 0; i < items.length; i++) {
        var p = items[i];
        if (!p.foc && p.bc === it.bc && String(p.unit).trim() === String(it.unit).trim()) { p.free += it.qty; return; }
      }
    }
    keep.push(it);
  });
  dr.items = keep;
  dr.nItems = keep.length;
  dr.nMatched = keep.filter(function(it) { return it.bc && it.sure; }).length;

  var w = [];
  if (!dr.supCode && dr.supOwn && !dr.supOcr) { w.push('บิลไม่มีชื่อผู้ขาย ("' + dr.supOwn + '" ในบิลคือร้านเรา = ผู้ซื้อ)'); }
  else if (!dr.supCode) { w.push('ไม่พบผู้ขายในระบบ "' + (dr.supOcr || '?') + '"' + (dr.supTax ? ' เลขภาษี ' + dr.supTax : '')); }
  var sum = 0;
  keep.forEach(function(it) { sum += it.amount || (it.qty * it.price); });
  sum = r2_(sum);
  if (dr.subtotal && Math.abs(sum - dr.subtotal) > Math.max(1, dr.subtotal * 0.005) && Math.abs(sum - dr.total) > Math.max(1, dr.total * 0.005)) {
    w.push('ยอดรวมรายการ ' + lineMoney_(sum) + ' ≠ ยอดบิล ' + lineMoney_(dr.subtotal) + ' (อาจอ่านตกหล่น)');
  }
  if (dr.subtotal && dr.total && Math.abs(dr.subtotal + dr.vat - dr.total) > 1) {
    w.push('ก่อนภาษี + VAT ≠ ยอดสุทธิ (' + lineMoney_(dr.subtotal) + ' + ' + lineMoney_(dr.vat) + ' ≠ ' + lineMoney_(dr.total) + ')');
  }
  var dup = lineRecvDupCheck_(dr);
  if (dup) { w.push(dup); }
  if (!dr.dueDate && dr.invDate && dr.credit) { dr.dueDate = pp30AddDays_(dr.invDate, dr.credit); dr.dueAuto = true; }
  if (!dr.entity) { dr.entity = lineRecvEntity_(cfg, dr.buyerName, dr.buyerTax); }
  dr.warn = w.join(' | ');
  return dr;
}
function lineMoney_(n) { return (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

// เลขบิลเดียวกันจากผู้ขายเดียวกัน เคยบันทึก/ส่งมาแล้ว?
function lineRecvDupCheck_(dr) {
  var k = pp30InvKey_(dr.invNo);
  if (k.length < 3) { return ''; }
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var h = ss.getSheetByName(SH_INV_H);
  var nm = apOcrNorm_(dr.supName || dr.supOcr);
  if (h && h.getLastRow() > 1) {
    var v = h.getRange(2, 1, h.getLastRow() - 1, 4).getValues();
    for (var i = 0; i < v.length; i++) {
      if (pp30InvKey_(v[i][1]) === k && (!nm || apOcrNorm_(v[i][3]) === nm)) { return 'เลขบิลนี้เคยบันทึกแล้ว ' + v[i][0]; }
    }
  }
  var sh = ss.getSheetByName(LINE_RECV_SHEET);
  if (sh && sh.getLastRow() > 1) {
    var d = sh.getRange(2, 1, sh.getLastRow() - 1, 18).getValues();
    for (var j = 0; j < d.length; j++) {
      if (d[j][0] === dr.id || String(d[j][8]) === LINE_RECV_ST_CANCEL || String(d[j][8]) === LINE_RECV_ST_BAD) { continue; }
      if (pp30InvKey_(d[j][17]) === k && (!dr.supCode || String(d[j][11]) === dr.supCode)) { return 'ส่งบิลนี้มาแล้ว (' + d[j][0] + ' ' + d[j][8] + ')'; }
    }
  }
  return '';
}

// กิจการผู้ซื้อ: ชื่อผู้ซื้อในบิลตรงกับชีต SHOPS → ใช้ชื่อนั้น · ไม่งั้น CONFIG.LINE_RECV_ENTITY · ไม่งั้นว่าง (ให้เลือกตอนตรวจ)
function lineRecvEntity_(cfg, buyerName, buyerTax) {
  var shops = lineRecvShops_(cfg), bn = ocrNormCompany_(buyerName);
  if (bn) {
    for (var i = 0; i < shops.length; i++) {
      var sn = ocrNormCompany_(shops[i]);
      if (sn && sn.length >= 3 && (bn.indexOf(sn) >= 0 || sn.indexOf(bn) >= 0)) { return shops[i]; }
    }
  }
  var near = laOwnShop_(cfg, buyerName);   // สะกดเพี้ยน เช่น กวงส่งเฮง = กวงล่งเฮง
  if (near) { return near; }
  if (buyerTax && buyerTax === pp30KlhTax_()) {
    for (var j = 0; j < shops.length; j++) { if (/เค\s*แอล\s*เอช|klh/i.test(shops[j])) { return shops[j]; } }
  }
  return String(cfg.LINE_RECV_ENTITY || '');
}
function lineRecvShops_(cfg) {
  var sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(String(cfg.TAB_SHOPS || 'SHOPS').trim());
  if (!sh) { return []; }
  return sh.getDataRange().getValues().map(function(r) { return String(r[0] || '').trim(); })
    .filter(function(v) { return v && v !== 'SHOPS' && v !== 'ชื่อร้าน'; });
}

// ── ข้อความตอบกลับ ─────────────────────────────────────────────
function lineRecvSummary_(cfg, dr, imageSet) {
  var L = [];
  L.push('📄 ร่างรับสินค้า ' + dr.id + (dr.pages > 1 ? ' (' + dr.pages + ' หน้า)' : '')
         + (imageSet && imageSet.total ? ' · รูป ' + (imageSet.index || '?') + '/' + imageSet.total : ''));
  L.push('ผู้ขาย: ' + (dr.supCode ? dr.supName + ' ✅' + (dr.supHow === 'เลขภาษีตรง' ? '' : ' (' + dr.supHow + ')')
         : '❓ ' + (dr.supOcr || (dr.supOwn ? 'ไม่มีชื่อในบิล (' + dr.supOwn + ' = ร้านเรา ผู้ซื้อ)' : 'อ่านไม่ออก'))));
  L.push('บิล: ' + (dr.invNo || '-') + ' · ' + (dr.invDate ? lineThaiDate_(dr.invDate) : 'ไม่มีวันที่')
         + (dr.dueDate ? ' · ครบกำหนด ' + lineThaiDate_(dr.dueDate) + (dr.dueAuto ? ' (เครดิต ' + dr.credit + ' วัน)' : '') : ''));
  L.push('ยอด: ' + lineMoney_(dr.total) + ' บาท' + (dr.vat ? ' (VAT ' + lineMoney_(dr.vat) + ')' : ''));
  L.push('สินค้า ' + dr.nItems + ' รายการ · จับคู่ได้ ' + dr.nMatched + (dr.nItems > dr.nMatched ? ' · ต้องเลือกเอง ' + (dr.nItems - dr.nMatched) : ''));
  var cl = laCostLines_(dr, 0);
  cl.forEach(function(x) { L.push(x); });
  var ch = cl.length ? [] : (dr.items || []).filter(function(it) { return it.sure && !it.costDone && it.diff !== '' && it.diff !== undefined && Math.abs(Number(it.diff)) >= 0.5; });
  if (ch.length) {
    L.push('📈 ราคาทุนเปลี่ยน ' + ch.length + ' รายการ:');
    ch.slice(0, 6).forEach(function(it) {
      L.push('• ' + String(it.klhName || it.name).substring(0, 28) + ' ' + Number(it.oldBuy || 0).toFixed(2) + '→' + Number(it.piece).toFixed(2)
             + ' (' + (it.diff > 0 ? '+' : '') + it.diff + '%)');
    });
    if (ch.length > 6) { L.push('… อีก ' + (ch.length - 6) + ' รายการ'); }
  }
  if (dr.warn) { dr.warn.split(' | ').forEach(function(x) { L.push('⚠️ ' + x); }); }
  if (!dr.entity) { L.push('⚠️ ยังไม่รู้ว่าเป็นของกิจการไหน — เลือกตอนตรวจ'); }
  L.push('');
  L.push('👉 ตรวจ แก้ แล้วกดบันทึก:');
  L.push(lineRecvUrl_(cfg, dr.id));
  var nq = (dr.items || []).filter(function(it) { return !it.sure && !it.skip; }).length + (dr.supCode || dr.supSkip ? 0 : 1);
  var ns = (dr.sellSug || []).filter(function(x) { return !x.done; }).length;
  L.push('(ยังไม่เข้าคลัง/เจ้าหนี้ จนกว่าจะกดบันทึก' + ((dr.costLog || []).length ? ' · ทุนในระบบปรับตามบิลแล้ว' : '') + ')');
  if (nq) { L.push('❓ มีคำถาม ' + nq + ' ข้อ — ตอบด้วยปุ่มด้านล่าง'); }
  else if (ns) { L.push('🏷️ มีราคาขายแนะนำ ' + ns + ' รายการ — กดยืนยันด้านล่าง'); }
  return L.join('\n');
}
function lineThaiDate_(s) {
  var m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? (Number(m[3]) + '/' + Number(m[2]) + '/' + (Number(m[1]) + 543)) : String(s || '');
}

// ── แปลงแถวชีต ↔ object ───────────────────────────────────────
function lineRecvObjToRow_(o) {
  var items = JSON.stringify(o.items || []);
  if (items.length > 48000) { items = JSON.stringify((o.items || []).map(function(it) { var c = {}; for (var k in it) { if (k !== 'alts') { c[k] = it[k]; } } return c; })); }
  var meta = JSON.stringify({ credit: o.credit || 0, dueAuto: !!o.dueAuto, pages: o.pages || 1, note: o.note || '',
                             costLog: o.costLog || [], sellSug: o.sellSug || [], supSug: o.supSug || [], supSkip: !!o.supSkip,
                             supOwn: o.supOwn || '' });
  return [o.id, o.at, o.uid || '', o.userName || '', o.msgIds || '', o.setId || '', o.fileIds || '', o.engine || '', o.status || '',
          o.supOcr || '', o.supTax || '', o.supCode || '', o.supName || '', o.supHow || '', o.buyerName || '',
          o.buyerTax || '', o.entity || '', o.invNo || '', o.invDate || '', o.dueDate || '',
          o.subtotal || 0, o.vat || 0, o.total || 0, o.nItems || 0, o.nMatched || 0, items, o.warn || '',
          o.recvNo || '', o.savedAt || '', meta];
}
function lineRecvRowToObj_(r) {
  var meta = {}, items = [];
  try { meta = JSON.parse(r[29] || '{}'); } catch (e) {}
  try { items = JSON.parse(r[25] || '[]'); } catch (e2) {}
  var ds = function(v) { return Object.prototype.toString.call(v) === '[object Date]' ? Utilities.formatDate(v, 'Asia/Bangkok', 'yyyy-MM-dd') : String(v || ''); };
  return { id: String(r[0]), at: r[1], uid: String(r[2]), userName: String(r[3]), msgIds: String(r[4]), setId: String(r[5]),
           fileIds: String(r[6]), engine: String(r[7]), status: String(r[8]), supOcr: String(r[9]), supTax: String(r[10]),
           supCode: String(r[11]), supName: String(r[12]), supHow: String(r[13]), buyerName: String(r[14]),
           buyerTax: String(r[15]), entity: String(r[16]), invNo: String(r[17]), invDate: ds(r[18]), dueDate: ds(r[19]),
           subtotal: Number(r[20]) || 0, vat: Number(r[21]) || 0, total: Number(r[22]) || 0,
           nItems: Number(r[23]) || 0, nMatched: Number(r[24]) || 0, items: items, warn: String(r[26]),
           recvNo: String(r[27]), savedAt: r[28], credit: meta.credit || 0, dueAuto: !!meta.dueAuto,
           pages: meta.pages || 1, note: meta.note || '',
           costLog: meta.costLog || [], sellSug: meta.sellSug || [], supSug: meta.supSug || [], supSkip: !!meta.supSkip,
           supOwn: meta.supOwn || '', v2: !!meta.costLog };   // v2 = ร่างที่สร้างหลังมีระบบถามในไลน์ (@263+)
}
// ต่อท้าย 1 ร่าง · ตั้งรูปแบบก่อนใส่ค่า (เลขบิล/วันที่เป็นข้อความ · เวลารับเป็นวันที่)
function lineRecvAppend_(sh, o) {
  var nr = sh.getLastRow() + 1;
  sh.getRange(nr, 1, 1, H_LINE_RECV.length).setNumberFormat('@');
  sh.getRange(nr, 2).setNumberFormat('yyyy-mm-dd hh:mm');
  sh.getRange(nr, 21, 1, 3).setNumberFormat('#,##0.00');
  sh.getRange(nr, 1, 1, H_LINE_RECV.length).setValues([lineRecvObjToRow_(o)]);
  return nr;
}
function lineRecvGetRow_(id) {
  var sh = lineRecvSheet_();
  var row = lineRecvFindRow_(sh, 0, id);
  if (!row) { return null; }
  return { sh: sh, row: row, o: lineRecvRowToObj_(sh.getRange(row, 1, 1, H_LINE_RECV.length).getValues()[0]) };
}

// ════════════════════════════════════════════════════════════
//  เรียกจากหน้า OCR (?page=ocr&draft=…)
// ════════════════════════════════════════════════════════════
function lineRecvGetDraft(id) {
  try {
    var g = lineRecvGetRow_(String(id || ''));
    if (!g) { return { ok: false, msg: 'ไม่พบร่าง ' + id }; }
    var o = g.o;
    var at = Object.prototype.toString.call(o.at) === '[object Date]' ? Utilities.formatDate(o.at, 'Asia/Bangkok', 'dd/MM/yyyy HH:mm') : String(o.at);
    delete o.uid; delete o.msgIds; delete o.setId;
    o.at = at;
    if (Object.prototype.toString.call(o.savedAt) === '[object Date]') { o.savedAt = Utilities.formatDate(o.savedAt, 'Asia/Bangkok', 'dd/MM/yyyy HH:mm'); }
    o.savedAt = String(o.savedAt || '');
    o.nFiles = o.fileIds ? o.fileIds.split(',').length : 0;
    o.fileUrl = o.fileIds ? 'https://drive.google.com/file/d/' + o.fileIds.split(',')[0] + '/view' : '';
    delete o.fileIds;
    o.newRecvNo = o.status === LINE_RECV_ST_WAIT ? generateRecvNo_(new Date()) : '';
    return { ok: true, draft: o };
  } catch (e) { return { ok: false, msg: String(e) }; }
}
// รูปของร่าง (ส่งเป็น base64 — ไม่ต้องแชร์ไฟล์ใน Drive ให้สาธารณะ) · ดึงได้เฉพาะไฟล์ที่ผูกกับร่างนี้
function lineRecvImage(id, idx) {
  try {
    var g = lineRecvGetRow_(String(id || ''));
    if (!g) { return { ok: false, msg: 'ไม่พบร่าง' }; }
    var ids = g.o.fileIds.split(',');
    var fid = ids[Number(idx) || 0];
    if (!fid) { return { ok: false, msg: 'ไม่มีรูป' }; }
    var b = DriveApp.getFileById(fid).getBlob();
    return { ok: true, mime: b.getContentType(), b64: Utilities.base64Encode(b.getBytes()), n: ids.length };
  } catch (e) { return { ok: false, msg: String(e) }; }
}
function lineRecvList(limit) {
  try {
    var sh = lineRecvSheet_();
    if (sh.getLastRow() <= 1) { return { ok: true, items: [] }; }
    var v = sh.getRange(2, 1, sh.getLastRow() - 1, H_LINE_RECV.length).getValues();
    var out = [];
    for (var i = v.length - 1; i >= 0 && out.length < (limit || 30); i--) {
      if (String(v[i][8]) !== LINE_RECV_ST_WAIT && String(v[i][8]) !== LINE_RECV_ST_BAD) { continue; }
      var at = Object.prototype.toString.call(v[i][1]) === '[object Date]' ? Utilities.formatDate(v[i][1], 'Asia/Bangkok', 'dd/MM HH:mm') : String(v[i][1]);
      out.push({ id: String(v[i][0]), at: at, user: String(v[i][3]), status: String(v[i][8]),
                 sup: String(v[i][12] || v[i][9]), invNo: String(v[i][17]), total: Number(v[i][22]) || 0,
                 nItems: Number(v[i][23]) || 0, nMatched: Number(v[i][24]) || 0, warn: String(v[i][26]) });
    }
    return { ok: true, items: out };
  } catch (e) { return { ok: false, msg: String(e), items: [] }; }
}
// ยกเลิกร่าง (ไม่ลบ — เปลี่ยนสถานะ · รูปยังอยู่ใน Drive)
function lineRecvCancel(id, reason) {
  try {
    var g = lineRecvGetRow_(String(id || ''));
    if (!g) { return { ok: false, msg: 'ไม่พบร่าง' }; }
    if (g.o.status === LINE_RECV_ST_DONE) { return { ok: false, msg: 'ร่างนี้บันทึกแล้ว (' + g.o.recvNo + ') ยกเลิกไม่ได้' }; }
    var back = 0;
    try { back = laRevertCost_(g.o); if (back) { laSaveDraft_(g.o); } } catch (eR) { Logger.log('laRevertCost_ ' + eR); }
    g.sh.getRange(g.row, 9).setValue(LINE_RECV_ST_CANCEL);
    g.sh.getRange(g.row, 27).setValue((g.o.warn ? g.o.warn + ' | ' : '') + 'ยกเลิก: ' + String(reason || '') + ' ' + lineRecvNow_('dd/MM HH:mm')
                                      + (back ? ' · ย้อนทุน ' + back + ' รายการ' : ''));
    return { ok: true, reverted: back };
  } catch (e) { return { ok: false, msg: String(e) }; }
}
// saveInvoice เรียก: ก่อนบันทึก (กันบันทึกซ้ำ) → คืนข้อความผิดพลาด หรือ ''
function lineRecvCheckSavable_(id) {
  var g = lineRecvGetRow_(String(id || ''));
  if (!g) { return 'ไม่พบร่าง LINE ' + id; }
  if (g.o.status === LINE_RECV_ST_DONE) { return 'ร่าง ' + id + ' บันทึกไปแล้ว (' + g.o.recvNo + ')'; }
  if (g.o.status === LINE_RECV_ST_CANCEL) { return 'ร่าง ' + id + ' ถูกยกเลิกแล้ว'; }
  return '';
}
// saveInvoice เรียก: หลังบันทึกสำเร็จ
function lineRecvMarkSaved_(id, recvNo) {
  try {
    var g = lineRecvGetRow_(String(id || ''));
    if (!g) { return; }
    g.sh.getRange(g.row, 9).setValue(LINE_RECV_ST_DONE);
    g.sh.getRange(g.row, 28, 1, 2).setValues([[String(recvNo || ''), lineRecvNow_('yyyy-MM-dd HH:mm')]]);
  } catch (e) { Logger.log('lineRecvMarkSaved_ ' + e); }
}

// ── ทดสอบ/ตั้งค่า (รันใน GAS Editor) ─────────────────────────────
// ดูสถานะ: รายชื่อพนักงาน · ร่างรอตรวจ · URL webhook ที่ต้องใส่ใน LINE Developers
function lineRecvStatus() {
  var cfg = getConfig();
  var staff = lineStaffIds_(cfg);
  Logger.log('Webhook URL (ใส่ใน LINE Developers → Messaging API → Webhook URL แล้วเปิด Use webhook):\n' + (cfg.WEBAPP_URL || ScriptApp.getService().getUrl()));
  Logger.log('ส่งรูปได้ ' + staff.length + ' คน (LINE_STAFF_IDS + ADMIN_LINE_ID)' + (staff.length ? '' : ' — ให้พนักงานพิมพ์ myid ในแชต OA แล้วเอา userId ใส่ CONFIG'));
  try {
    var lg = SpreadsheetApp.openById(SHEET_ID).getSheetByName(LINE_HOOK_LOG);
    if (lg && lg.getLastRow() > 1) {
      var n = Math.min(10, lg.getLastRow() - 1);
      Logger.log('webhook ล่าสุด ' + n + ' รายการ:' + lg.getRange(lg.getLastRow() - n + 1, 1, n, 8).getDisplayValues().map(function(r) {
        return '\n  ' + r[0] + ' ' + r[2] + '/' + r[3] + ' → ' + r[7]; }).join(''));
    } else { Logger.log('ยังไม่มีรูป/คำสั่ง myid เข้ามาทาง webhook (ชีต ' + LINE_HOOK_LOG + ' ว่าง) — เช็ค Webhook URL + Use webhook'); }
  } catch (e) {}
  Logger.log('ตัวอ่าน: ' + String(cfg.LINE_OCR_ENGINE || cfg.AP_OCR_ENGINE || 'gemini') + ' · Gemini วันนี้ ' + apOcrUsage_().pages + '/' + (Number(cfg.AP_OCR_DAILY_CAP) || AP_OCR_DAILY_CAP)
             + ' · Claude วันนี้ ' + claudeUsage_().pages + '/' + claudeCap_(cfg));
  var L = lineRecvList(50).items || [];
  Logger.log('ร่างรอตรวจ/อ่านไม่ได้ ' + L.length + ' ใบ' + L.slice(0, 10).map(function(x) { return '\n  ' + x.id + ' ' + x.at + ' ' + x.sup + ' ' + x.invNo + ' ' + x.total; }).join(''));
}
// ลองทั้งเส้นทางด้วยรูปใน Drive (ไม่ผ่าน LINE ไม่ตอบ LINE) — ใส่ fileId ของรูปใบส่งของ · กินโควตาอ่าน 1 หน้า
function lineRecvTestFile(fileId) {
  var cfg = getConfig();
  var blob = DriveApp.getFileById(fileId).getBlob();
  var o = lineRecvOcr_(cfg, blob);
  if (!o.ok) { Logger.log('อ่านไม่ได้: ' + o.err); return; }
  var dr = lineRecvBuild_(cfg, o.data);
  var now = new Date();
  dr.id = lineRecvNewId_(now); dr.at = now; dr.uid = 'TEST'; dr.userName = 'ทดสอบจาก Editor';
  dr.msgIds = 'TEST-' + now.getTime(); dr.setId = ''; dr.fileIds = fileId; dr.engine = o.engine; dr.status = LINE_RECV_ST_WAIT; dr.pages = 1;
  lineRecvFinish_(cfg, dr);
  lineRecvAppend_(lineRecvSheet_(), dr);
  Logger.log(lineRecvSummary_(cfg, dr, null));
}

// ── ตรวจ/ตั้ง webhook ของ OA ที่ใช้ LINE_CHANNEL_TOKEN (OA "รายงานยอดเงิน") — ไม่ต้องล็อกอิน LINE Developers ──
// lineBotCheck() = ดูอย่างเดียว: ชื่อบอท · webhook ชี้ไปไหน · เปิดใช้อยู่ไหม
// lineBotSetWebhook() = ตั้ง webhook ให้ชี้มาที่เว็บแอป KLH (จำ URL เดิมไว้ใน Script Properties: LINE_WEBHOOK_BEFORE)
// ผลทุกครั้งลงชีต LINE_BOT_CHECK · ปุ่ม "Use webhook" เปิด/ปิดผ่าน API ไม่ได้ ต้องกดในคอนโซล
var KLH_EXEC_URL = 'https://script.google.com/macros/s/AKfycbzNrUw3x0WgzHuf2gc3Rnst84uh7WHNEMLJVeR0EKQnRjIOc4b1_dUfe0zUfPqGh11A/exec';
function lineBotGet_(token, path) {
  var r = UrlFetchApp.fetch('https://api.line.me' + path, { muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + token } });
  var j = {};
  try { j = JSON.parse(r.getContentText() || '{}'); } catch (e) {}
  j._http = r.getResponseCode();
  return j;
}
function lineBotReport_(step, obj) {
  Logger.log(step + ' ' + JSON.stringify(obj));
  try {
    var s = apOcrSheet_('LINE_BOT_CHECK', ['TIME', 'STEP', 'RESULT']);
    var r = s.getLastRow() + 1;
    s.getRange(r, 1, 1, 3).setNumberFormat('@').setValues([[lineRecvNow_('yyyy-MM-dd HH:mm:ss'), step, JSON.stringify(obj).substring(0, 2000)]]);
  } catch (e) { Logger.log('lineBotReport_ ' + e); }
  return obj;
}
function lineBotCheck() {
  var token = getConfig().LINE_CHANNEL_TOKEN;
  if (!token) { return lineBotReport_('ตรวจ', { ok: false, err: 'ไม่พบ LINE_CHANNEL_TOKEN ใน CONFIG' }); }
  var info = lineBotGet_(token, '/v2/bot/info');
  var wh = lineBotGet_(token, '/v2/bot/channel/webhook/endpoint');
  var ep = String(wh.endpoint || '');
  return lineBotReport_('ตรวจ', {
    ok: info._http === 200, bot: info.displayName || '', basicId: info.basicId || '', chatMode: info.chatMode || '',
    tokenHttp: info._http, webhook: ep, webhookOn: wh.active, pointsToKlh: ep.split('?')[0] === KLH_EXEC_URL
  });
}
function lineBotSetWebhook() {
  var token = getConfig().LINE_CHANNEL_TOKEN;
  if (!token) { return lineBotReport_('ตั้ง webhook', { ok: false, err: 'ไม่พบ LINE_CHANNEL_TOKEN ใน CONFIG' }); }
  var before = String(lineBotGet_(token, '/v2/bot/channel/webhook/endpoint').endpoint || '');
  if (before && before.split('?')[0] !== KLH_EXEC_URL) {
    PropertiesService.getScriptProperties().setProperty('LINE_WEBHOOK_BEFORE', before);   // ไว้ย้อนกลับ
  }
  var put = UrlFetchApp.fetch('https://api.line.me/v2/bot/channel/webhook/endpoint', {
    method: 'put', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token }, payload: JSON.stringify({ endpoint: KLH_EXEC_URL })
  });
  var test = {};
  try { test = JSON.parse(lineApi_(token, '/v2/bot/channel/webhook/test', { endpoint: KLH_EXEC_URL }).getContentText() || '{}'); } catch (e) { test = { err: String(e) }; }
  var after = lineBotGet_(token, '/v2/bot/channel/webhook/endpoint');
  return lineBotReport_('ตั้ง webhook', {
    ok: put.getResponseCode() === 200, before: before, after: after.endpoint || '', webhookOn: after.active,
    putHttp: put.getResponseCode(), test: test
  });
}
