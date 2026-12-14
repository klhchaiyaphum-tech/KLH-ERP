// ============================================================
//  line_assist.js — บอทรับบิลทาง LINE ช่วยคิดเอง (เพิ่ม 14 ธ.ค. 69)
//
//  1) จับคู่ไม่ได้ (ผู้ขาย/สินค้า) → ถาม Claude แบบข้อความล้วน (ไม่ส่งรูป · haiku ~0.02 บาท/ครั้ง)
//     ให้เลือกจากรายชื่อในระบบ · มั่นใจ ≥ 90% ใช้เลย · 50–89% เอาไปเป็นตัวเลือกแรกตอนถามคน
//  2) ยังไม่แน่ใจ → บอทถามในไลน์ทีละข้อ มีปุ่มให้กด → กดแล้ว "จำชื่อในบิล" (PRODUCT_ALIAS / SUPPLIER_ALIAS)
//     บิลเดือนหน้าชื่อเดิม → จับคู่ได้เอง ไม่ถามซ้ำ
//  3) ทุนในบิลเปลี่ยน → ปรับทุน KLH DATA ทันทีตอนรับบิล: I (ทุนซื้อ) + Z/AA (ทุนจริงหลังแถม+VAT) + Y
//     กันพลาด: เฉพาะรายการที่จับคู่แน่ใจ · บิลไม่ซ้ำ · บิลไม่เก่ากว่าวันที่ปรับทุนล่าสุด · ต่างไม่เกิน 40%
//     ลง PRICE_HISTORY ทุกตัว · ยกเลิกร่าง = ทุนย้อนกลับ (ถ้ายังไม่มีใครแก้ต่อ)
//  4) คิดราคาขายตาม % กำไรเดิม (ราคาเดิม × ทุนจริงใหม่ ÷ ทุนจริงเดิม) → ปุ่ม "ใช้ราคาใหม่" ในไลน์
//     → ocrApplySellPrices (เขียน W+X, U+V · แจ้งเปลี่ยนป้ายเข้ากลุ่ม + 1:1)
//
//  คำสั่ง (กดปุ่ม หรือพิมพ์เอง · เฉพาะพนักงาน):
//    เลือก LR-xxxxxx-XXXX <ลำดับ> <รหัสสินค้า|0>   ·  ผู้ขาย LR-xxxxxx-XXXX <VEND-xxx|0>
//    ยืนยันราคา LR-xxxxxx-XXXX                    ·  ไม่เปลี่ยนราคา LR-xxxxxx-XXXX
// ============================================================

var LA_AI_CAP = 40;       // ครั้ง/วัน ที่ให้ Claude ช่วยจับคู่ · CONFIG.LINE_AI_MATCH_CAP
var LA_SURE_AI = 0.9;     // Claude มั่นใจ ≥ นี้ → ใช้เลย
var LA_ASK_AI = 0.5;      // ต่ำกว่านี้ไม่เอามาเสนอ
var LA_MAX_PCT = 40;      // ทุนต่างเกินนี้ = น่าจะอ่านผิด/หน่วยไม่ตรง → ไม่ปรับเอง ให้คนดู

// ── Claude (ข้อความล้วน) ──────────────────────────────────────
function laAiUsage_(add) {
  var p = PropertiesService.getScriptProperties();
  var today = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd');
  var u = {};
  try { u = JSON.parse(p.getProperty('LINE_AI_MATCH_USAGE') || '{}'); } catch (e) {}
  if (u.day !== today) { u = { day: today, n: 0 }; }
  if (add) { u.n += add; p.setProperty('LINE_AI_MATCH_USAGE', JSON.stringify(u)); }
  return u;
}
function laClaude_(cfg, prompt) {
  var key = claudeKey_();
  if (!key) { return { err: 'ไม่มี CLAUDE_API_KEY' }; }
  var cap = Number(cfg.LINE_AI_MATCH_CAP) || LA_AI_CAP;
  if (laAiUsage_().n >= cap) { return { err: 'Claude ช่วยจับคู่ครบ ' + cap + ' ครั้งวันนี้' }; }
  var model = claudeModel_(cfg);
  var body = { model: model, max_tokens: 2000, output_config: { effort: 'low' }, messages: [{ role: 'user', content: prompt }] };
  var opt = { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
              headers: { 'x-api-key': key, 'anthropic-version': CLAUDE_API_VERSION }, payload: JSON.stringify(body) };
  var res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', opt);
  if (res.getResponseCode() === 400 && /effort|output_config/i.test(res.getContentText())) {
    delete body.output_config; opt.payload = JSON.stringify(body);
    res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', opt);
  }
  laAiUsage_(1);
  if (res.getResponseCode() !== 200) { return { err: 'Claude HTTP ' + res.getResponseCode() }; }
  try {
    var j = JSON.parse(res.getContentText()), txt = '', u = j.usage || {};
    (j.content || []).forEach(function(c) { if (c.type === 'text') { txt += c.text; } });
    claudeUsage_(0, u.input_tokens || 0, u.output_tokens || 0, claudeCost_(model, u.input_tokens || 0, u.output_tokens || 0));
    var mm = txt.match(/\{[\s\S]*\}/);
    return mm ? { data: JSON.parse(mm[0]) } : { err: 'Claude ไม่ตอบเป็น JSON' };
  } catch (e) { return { err: 'อ่านคำตอบ Claude ไม่ได้' }; }
}

// ── จับคู่ ────────────────────────────────────────────────────
function laSetHit_(it, p, how) {
  it.bc = p.bc; it.klhName = p.name; it.mult = p.mult; it.unitBig = p.unitBig;
  it.oldBuy = p.buy; it.oldCost = p.cost; it.how = how; it.sure = true; it.skip = false;
  var pp = pp30PiecePrice_(p, it.price, it.unit);
  if (pp) { it.piece = pp.piece; it.diff = pp.diff; } else { it.piece = ''; it.diff = ''; }
}
// ตัวเลือกสินค้าให้ 1 รายการ: สินค้าของผู้ขายนี้ทุกตัว (ได้แต้มต่อ) + สินค้าทั้งร้านที่ชื่อคล้าย
function laCands_(ix, sup, it, n) {
  var gb = pp30Grams_(it.name), sc = [], seen = {};
  var pools = (sup && ix.bySup[sup] && ix.bySup[sup].length) ? [ix.bySup[sup], ix.prods] : [ix.prods];
  pools.forEach(function(pool, pi) {
    var own = pools.length === 2 && pi === 0;
    pool.forEach(function(p) {
      if (!p.bc || seen[p.bc]) { return; }
      if (!p.gr) { p.gr = pp30Grams_(p.name); }
      var d = pp30Dice_(gb, p.gr);
      if (own) { if (d < 0.15) { return; } d += 0.15; } else if (d < 0.2) { return; }   // ของผู้ขายนี้ก็ต้องชื่อพอคล้าย
      seen[p.bc] = 1;
      sc.push({ p: p, d: d });
    });
  });
  sc.sort(function(a, b) { return b.d - a.d; });
  return sc.slice(0, n).map(function(x) { return x.p; });
}
function laOtherCands_(ix, sup, it, n) {
  if (!sup) { return []; }
  var gb = pp30Grams_(it.name), sc = [];
  ix.prods.forEach(function(p) {
    if (!p.bc || p.sup === sup) { return; }
    if (!p.gr) { p.gr = pp30Grams_(p.name); }
    var d = pp30Dice_(gb, p.gr);
    if (d >= 0.35) { sc.push({ p: p, d: d }); }
  });
  sc.sort(function(a, b) { return b.d - a.d; });
  return sc.slice(0, n).map(function(x) { return x.p; });
}
// ชื่อนี้คือร้านเราเอง (ชีต SHOPS) ไหม — เทียบหลวม เพราะ OCR อ่าน "ล่ง" เป็น "ส่ง" ได้ · คืนชื่อร้านตามชีต หรือ ''
function laOwnShop_(cfg, name) {
  var n = ocrNormCompany_(name);
  if (!n || n.length < 3) { return ''; }
  var g = pp30Grams_(n), best = '', bd = 0;
  lineRecvShops_(cfg).forEach(function(s) {
    var sn = ocrNormCompany_(s);
    if (!sn) { return; }
    var d = sn === n ? 1 : pp30Dice_(g, pp30Grams_(sn));
    if (d > bd) { bd = d; best = s; }
  });
  return bd >= 0.7 ? best : '';
}
// หาผู้ขายจากชื่อที่คนพิมพ์ → [{s, d}] เรียงคะแนน (ชื่อที่พิมพ์อยู่ในชื่อทะเบียน = 0.8)
function laFindSup_(q, idx) {
  var qn = apOcrNorm_(q), g = pp30Grams_(qn), sc = [];
  if (!qn) { return sc; }
  idx.list.forEach(function(s) {
    if (!s.norm) { return; }
    var d = s.norm === qn ? 1 : pp30Dice_(g, pp30Grams_(s.norm));
    if (qn.length >= 2 && s.norm.indexOf(qn) >= 0) { d = Math.max(d, 0.8); }
    if (d >= 0.4) { sc.push({ s: s, d: d }); }
  });
  sc.sort(function(a, b) { return b.d - a.d; });
  return sc.slice(0, 5);
}
// หาสินค้าจากชื่อที่คนพิมพ์ → สินค้าเรียงคะแนน
function laFindProd_(ix, q, n) {
  var g = pp30Grams_(q), qn = String(q || '').replace(/\s+/g, ''), sc = [];
  ix.prods.forEach(function(p) {
    if (!p.bc) { return; }
    if (!p.gr) { p.gr = pp30Grams_(p.name); }
    var d = pp30Dice_(g, p.gr);
    if (qn.length >= 3 && p.name.replace(/\s+/g, '').indexOf(qn) >= 0) { d = Math.max(d, 0.7); }
    if (d >= 0.35) { sc.push({ p: p, d: d }); }
  });
  sc.sort(function(a, b) { return b.d - a.d; });
  return sc.slice(0, n).map(function(x) { return x.p; });
}
function laSupCands_(dr, supIdx, n) {
  var gb = pp30Grams_(apOcrNorm_(dr.supOcr)), sc = [];
  supIdx.list.forEach(function(s) { var d = pp30Dice_(gb, pp30Grams_(s.norm)); if (d >= 0.2) { sc.push({ s: s, d: d }); } });
  sc.sort(function(a, b) { return b.d - a.d; });
  return sc.slice(0, n).map(function(x) { return x.s; });
}

// ให้ Claude ช่วยเลือก ผู้ขาย/สินค้า ที่จับคู่เองไม่ได้ (เรียกกับหน้าบิล ก่อน lineRecvFinish_)
function laAiMatch_(cfg, dr, ix) {
  var need = [];
  (dr.items || []).forEach(function(it, i) { if (!it.sure && !it.skip && it.name && !(it.foc && laSameAsPaid_(dr, it))) { need.push(i); } });
  var needSup = !dr.supCode && !dr.supSkip && !!(dr.supOcr || dr.supTax);
  if (!need.length && !needSup) { return ''; }
  need = need.slice(0, 15);
  ix = ix || pp30ProdIndex_();
  var supIdx = apOcrSupplierIndex_();
  var L = [];
  L.push('งาน: จับคู่ใบส่งของ/ใบกำกับภาษีของผู้ขาย กับทะเบียนของร้านค้าส่งในไทย');
  L.push('ข้อความในบิลอ่านด้วย OCR อาจสะกดเพี้ยน (เช่น ลินลี่ อ่านเป็น ลิตเติ้ล) ขนาดอาจเขียนต่างกัน (870ก. กับ 870มล.)');
  L.push('เลือกเฉพาะตัวที่มั่นใจว่าเป็นสินค้า/ผู้ขายเดียวกันจริง (ยี่ห้อ ชนิด ขนาด ตรงกัน) ไม่มีตัวที่ใช่ให้ตอบ null ห้ามเดา');
  L.push('ราคาในบิลอาจเป็นต่อลัง/หีบ (≈ ทุนเดิม × จำนวนต่อลัง) หรือต่อชิ้น ใช้ช่วยตัดสินได้');
  if (needSup) {
    L.push('');
    L.push('ผู้ขายในบิล: "' + (dr.supOcr || '') + '" เลขภาษี ' + (dr.supTax || '-'));
    L.push('ทะเบียนผู้ขาย (รหัส|ชื่อ|เลขภาษี):');
    supIdx.list.slice(0, 400).forEach(function(s) { L.push(s.code + '|' + s.name + '|' + (s.tax || '')); });
  }
  if (need.length) {
    L.push('');
    L.push('รายการในบิล และตัวเลือก (รหัส|ชื่อในระบบ|บรรจุ|ทุนซื้อเดิม):');
    need.forEach(function(i) {
      var it = dr.items[i];
      L.push('#' + i + ' "' + it.name + '"' + (it.code ? ' รหัสผู้ขาย ' + it.code : '') + ' · ' + it.qty + ' ' + it.unit + ' @' + it.price);
      laCands_(ix, dr.supCode, it, 12).forEach(function(p) {
        L.push('   ' + p.bc + '|' + p.name + '|1*' + p.mult + (p.unitBig ? ' ' + p.unitBig : '') + '|' + (p.buy || '-'));
      });
    });
  }
  L.push('');
  L.push('ตอบเป็น JSON อย่างเดียว: {"supplier":{"code":"รหัสหรือnull","conf":0.0},"items":[{"i":เลขหลัง#,"code":"รหัสหรือnull","conf":0.0,"why":"เหตุผลสั้นๆ"}]}');
  var r = laClaude_(cfg, L.join('\n'));
  if (!r.data) { return r.err || ''; }
  var got = 0, s = r.data.supplier;
  if (needSup && s && s.code) {
    var sc = null, conf = Number(s.conf) || 0;
    supIdx.list.forEach(function(x) { if (x.code === String(s.code)) { sc = x; } });
    if (sc && conf >= LA_SURE_AI) {
      dr.supCode = sc.code; dr.supName = sc.name; dr.supHow = 'AI ' + Math.round(conf * 100) + '%'; dr.credit = sc.credit;
      got++;
      (dr.items || []).forEach(function(it) {   // รู้ผู้ขายแล้ว → ลองจับคู่ด้วยชื่อที่จำไว้/สินค้าของผู้ขายนี้อีกรอบ
        if (it.sure) { return; }
        var mr = pp30MatchProd_(ix, sc.code, it.code, it.name, null);
        if (mr.hit && LINE_RECV_SURE.test(mr.how)) { laSetHit_(it, mr.hit, mr.how); }
      });
    } else if (sc && conf >= LA_ASK_AI) { dr.supSug = [{ code: sc.code, name: sc.name, conf: conf }]; }
  }
  (r.data.items || []).forEach(function(x) {
    var it = dr.items[Number(x.i)];
    if (!it || it.sure || !x.code) { return; }
    var p = ix.bcMap[String(x.code)], conf = Number(x.conf) || 0;
    if (!p) { return; }
    if (conf >= LA_SURE_AI) { laSetHit_(it, p, 'AI ' + Math.round(conf * 100) + '%'); it.aiWhy = String(x.why || '').substring(0, 80); got++; }
    else if (conf >= LA_ASK_AI) { it.aiPick = { bc: p.bc, name: p.name, conf: conf }; }
  });
  return 'AI จับคู่ได้ ' + got;
}
function laSameAsPaid_(dr, it) {
  var k = ocrProdKey_('', it.name);
  return (dr.items || []).some(function(p) { return p !== it && !p.foc && ocrProdKey_('', p.name) === k; });
}

// ── ปรับทุนตามบิล ─────────────────────────────────────────────
// วันที่ปรับทุนล่าสุด (Y) เคยพิมพ์ปี พ.ศ. 2 หลัก → 1963 = 2563
function laYDate_(v) {
  if (Object.prototype.toString.call(v) !== '[object Date]' || isNaN(v.getTime())) {
    var m = String(v || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (!m) { return null; }
    v = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  }
  var y = v.getFullYear();
  if (y < 2000) { y += 57; } else if (y > 2400) { y -= 543; }
  return new Date(y, v.getMonth(), v.getDate());
}
function laNumTxt_(old, nv) {   // คงรูปแบบเดิม "ลัง 475" → "ลัง 502"
  if (typeof old === 'string' && /[^\d.,\s]/.test(old) && /\d/.test(old)) { return old.replace(/\d[\d,]*(?:\.\d+)?/g, String(nv)); }
  return nv;
}
function laCostTxt_(v) {
  return (Object.prototype.toString.call(v) === '[object Date]') ? { d: v.toISOString() } : { s: v === null || v === undefined ? '' : v };
}
function laCostVal_(o) { return !o ? '' : (o.d ? new Date(o.d) : o.s); }

// only = ลำดับรายการที่จะคิด (ไม่ใส่ = ทุกรายการที่ยังไม่ได้คิด) → { n, notes }
function laAutoCost_(cfg, dr, only) {
  var res = { n: 0, notes: [] };
  if (!dr.invDate || /เคยบันทึกแล้ว|ส่งบิลนี้มาแล้ว/.test(dr.warn || '')) { return res; }
  var todo = (dr.items || []).filter(function(it, i) {
    return it.bc && it.sure && !it.foc && !it.skip && Number(it.price) > 0 && !it.costDone && (!only || only.indexOf(i) >= 0);
  });
  if (!todo.length) { return res; }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var s = klhDataSheet_(), vals = s.getRange(1, 1, s.getLastRow(), 27).getValues(), rowOf = {};
    for (var r = 1; r < vals.length; r++) { var b = String(vals[r][0]).trim(); if (b && rowOf[b] === undefined) { rowOf[b] = r; } }
    var bill = new Date(dr.invDate + 'T00:00:00+07:00'), now = new Date(), hist = [];
    dr.costLog = dr.costLog || []; dr.sellSug = dr.sellSug || [];
    todo.forEach(function(it) {
      var ri = rowOf[it.bc];
      if (ri === undefined) { return; }
      var rv = vals[ri], row = ri + 1, nm = String(rv[1] || '');
      it.costDone = true;
      var oldRaw = rv[8];
      if (typeof oldRaw === 'string' && /[^\d.,\s]/.test(oldRaw)) { it.costNote = 'ทุนเดิมเป็นตัวหนังสือ'; return; }
      var oldI = spNum_(oldRaw);
      if (!(oldI > 0)) { it.costNote = 'ยังไม่มีทุนเดิม'; return; }
      var yd = laYDate_(rv[24]);
      if (yd && bill < yd) { it.costNote = 'บิลเก่ากว่าวันที่ปรับทุนล่าสุด'; return; }
      var mult = ocrMultNum_(rv[4]) || 1, price = Number(it.price), cand = price, div = false;
      if (mult > 1 && Math.abs(Math.log(price / mult / oldI)) < Math.abs(Math.log(price / oldI))) { cand = price / mult; div = true; }
      cand = Math.round(cand * 100) / 100;
      var pct = Math.round((cand - oldI) / oldI * 1000) / 10;
      if (Math.abs(pct) < 0.5) { it.costNote = 'ทุนเท่าเดิม'; return; }
      if (Math.abs(pct) > LA_MAX_PCT) { it.costNote = 'ต่าง ' + pct + '% ผิดปกติ ไม่ได้ปรับ'; res.notes.push(nm + ': ' + it.costNote); return; }
      // ทุนจริงต่อหน่วยย่อย (หลังของแถม + VAT) = ยอดเงิน ÷ (ซื้อ+แถม) × 1.07 ÷ จำนวนต่อหน่วยในบิล
      var amt = Number(it.amount) > 0 ? Number(it.amount) : (Number(it.qty) || 0) * price;
      var units = (Number(it.qty) || 0) + (Number(it.free) || 0);
      var oldAA = spNum_(rv[26]), oldZ = spNum_(rv[25]), newAA = 0, newZ = 0;
      if (units > 0 && amt > 0 && oldAA > 0) {
        var per = amt / units * (1 + SP_VAT), pick = 1;
        if (mult > 1 && Math.abs(Math.log(per / mult / oldAA)) < Math.abs(Math.log(per / oldAA))) { pick = mult; }
        newAA = Math.round(per / pick * 100) / 100;
        if (Math.abs(Math.log(newAA / oldAA)) > Math.log(1.5)) {
          it.costNote = 'ทุนจริง ' + oldAA + '→' + newAA + ' ต่างมาก ไม่ได้ปรับ'; res.notes.push(nm + ': ' + it.costNote); return;
        }
        if (oldZ > 0) { newZ = Math.round(newAA * mult * 100) / 100; }
      }
      s.getRange(row, 9).setValue(cand);
      s.getRange(row, 25).setValue(now);
      if (newAA > 0) { s.getRange(row, 27).setValue(laNumTxt_(rv[26], newAA)); }
      if (newZ > 0) { s.getRange(row, 26).setValue(laNumTxt_(rv[25], newZ)); }
      hist.push([now, it.bc, nm, String(oldRaw), cand.toFixed(2), '', '', 'LINE ' + (dr.userName || ''),
                 (dr.entity || '') + ' | ' + dr.id,
                 'ทุนซื้อ (I) จากบิล LINE ' + (pct > 0 ? '+' : '') + pct + '%' + (newAA ? ' · ทุนจริง/หน่วย ' + oldAA + '→' + newAA : '')
                 + (/^AI/.test(it.how) ? ' · จับคู่โดย ' + it.how : '')]);
      dr.costLog.push({ bc: it.bc, row: row, name: nm, pct: pct, oldI: laCostTxt_(oldRaw), newI: cand,
                        oldZ: laCostTxt_(rv[25]), oldAA: laCostTxt_(rv[26]), oldY: laCostTxt_(rv[24]),
                        aaFrom: oldAA, aaTo: newAA, ai: /^AI/.test(it.how) });
      it.costPct = pct; res.n++;
      // ราคาขายแนะนำ: คง % กำไรเดิม (ราคา ÷ ทุนจริง) · ราคาที่ใช้เทียบ = ราคาที่เครื่องขายคิดจริง
      var ratio = (newAA > 0 && oldAA > 0) ? newAA / oldAA : cand / oldI;
      var wOld = spNum_(rv[22]) || spNum_(rv[23]);
      var uTxt = typeof rv[20] === 'string' && /[^\d.,\s]/.test(rv[20]);
      var uOld = (uTxt ? spNum_(rv[21]) : spNum_(rv[20])) || spNum_(rv[21]) || spNum_(rv[20]);
      var wNew = wOld > 0 ? spCeil_(wOld * ratio) : 0, uNew = uOld > 0 ? spCeil_(uOld * ratio) : 0;
      if ((wNew && wNew !== wOld) || (uNew && uNew !== uOld)) {
        dr.sellSug.push({ row: row, barcode: it.bc, name: nm, unitBig: String(rv[5] || ''), mult: mult,
                          wOld: wOld, wNew: wNew, uOld: uOld, uNew: uNew,
                          retailLoss: newAA > 0 && wNew > 0 && wNew < newAA,
                          wholeLoss: newAA > 0 && uNew > 0 && mult > 1 && uNew < newAA * mult });
      }
    });
    if (hist.length) {
      var h = ocrPriceHistSheet_(SpreadsheetApp.openById(SHEET_ID));
      h.getRange(h.getLastRow() + 1, 1, hist.length, 10).setValues(hist);
    }
  } finally { lock.releaseLock(); }
  return res;
}

// ยกเลิกร่าง → ทุนที่ปรับจากบิลนี้ย้อนกลับ (เฉพาะแถวที่ทุนยังเป็นค่าที่บิลนี้ใส่ = ยังไม่มีใครแก้ต่อ)
function laRevertCost_(dr) {
  var log = (dr.costLog || []).filter(function(c) { return !c.reverted; });
  if (!log.length) { return 0; }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var n = 0;
  try {
    var s = klhDataSheet_(), now = new Date(), hist = [];
    log.forEach(function(c) {
      var rv = s.getRange(c.row, 1, 1, 27).getValues()[0];
      if (String(rv[0]).trim() !== c.bc || Math.abs(spNum_(rv[8]) - Number(c.newI)) > 0.005) { return; }
      s.getRange(c.row, 9).setValue(laCostVal_(c.oldI));
      s.getRange(c.row, 25).setValue(laCostVal_(c.oldY));
      s.getRange(c.row, 26, 1, 2).setValues([[laCostVal_(c.oldZ), laCostVal_(c.oldAA)]]);
      c.reverted = true; n++;
      hist.push([now, c.bc, c.name, String(c.newI), String(laCostVal_(c.oldI)), '', '', 'LINE', dr.id, 'ย้อนทุน เพราะยกเลิกร่าง ' + dr.id]);
    });
    if (hist.length) {
      var h = ocrPriceHistSheet_(SpreadsheetApp.openById(SHEET_ID));
      h.getRange(h.getLastRow() + 1, 1, hist.length, 10).setValues(hist);
    }
  } finally { lock.releaseLock(); }
  return n;
}

function laSaveDraft_(dr) {
  var sh = lineRecvSheet_(), row = lineRecvFindRow_(sh, 0, dr.id);
  if (row) { sh.getRange(row, 1, 1, H_LINE_RECV.length).setValues([lineRecvObjToRow_(dr)]); }
}

// ── ข้อความ ──────────────────────────────────────────────────
function laCostLines_(dr, from) {
  var L = [], log = (dr.costLog || []).slice(from || 0);
  if (log.length) {
    L.push('📈 ปรับทุนตามบิลแล้ว ' + log.length + ' รายการ:');
    log.forEach(function(c) {
      L.push('• ' + String(c.name).substring(0, 30) + ' ทุน ' + laCostVal_(c.oldI) + '→' + c.newI + ' (' + (c.pct > 0 ? '+' : '') + c.pct + '%)'
             + (c.aaTo ? ' · ทุนจริงหลังแถม+VAT ' + c.aaFrom + '→' + c.aaTo : '') + (c.ai ? ' 🤖' : ''));
    });
  }
  (dr.items || []).forEach(function(it) {
    if (it.costNote && /ผิดปกติ|ต่างมาก/.test(it.costNote) && !it.costNoted) {
      L.push('⚠️ ' + String(it.klhName || it.name).substring(0, 30) + ': ' + it.costNote + ' — ตรวจในหน้าเว็บ');
      it.costNoted = true;
    }
  });
  return L;
}
function laQr_(label, text) {
  var lb = Array.from ? Array.from(String(label)).slice(0, 20).join('') : String(label).substring(0, 20);
  return { type: 'action', action: { type: 'message', label: lb, text: String(text).substring(0, 300) } };
}
// คำถามถัดไป 1 ข้อ (ผู้ขาย → สินค้า → ราคาขาย) พร้อมปุ่มตอบด่วน · ไม่มีอะไรถาม → null
function laNextQuestion_(cfg, dr, ix) {
  var T = [], Q = [];
  dr._q = null;
  if (!dr.supCode && !dr.supSkip) {
    var sc = (dr.supSug || []).slice(0, 3);
    if (sc.length < 3) {
      laSupCands_(dr, apOcrSupplierIndex_(), 3).forEach(function(s) {
        if (sc.length < 3 && !sc.some(function(x) { return x.code === s.code; })) { sc.push({ code: s.code, name: s.name }); }
      });
    }
    T.push('❓ ผู้ขายในบิล ' + (dr.invNo || dr.id) + ' คือใคร?');
    if (!dr.supOcr && dr.supOwn) { T.push('ในบิลมีแต่ชื่อร้านเรา "' + dr.supOwn + '" (= ผู้ซื้อ) ไม่มีชื่อผู้ขาย'); }
    else { T.push('"' + (dr.supOcr || 'อ่านชื่อไม่ออก') + '"' + (dr.supTax ? ' เลขภาษี ' + dr.supTax : '')); }
    if (sc.length) { T.push(''); sc.forEach(function(x, k) { T.push((k + 1) + '. ' + x.name + ' (' + x.code + ')' + (x.conf ? ' 🤖' + Math.round(x.conf * 100) + '%' : '')); }); }
    T.push('');
    T.push(sc.length ? 'กดเลือกด้านล่าง หรือพิมพ์เลขข้อ / ชื่อร้านตอบในแชตนี้ได้เลย' : 'พิมพ์ชื่อร้านตอบในแชตนี้ได้เลย');
    sc.forEach(function(x, k) { Q.push(laQr_((k + 1) + '. ' + x.name.replace(/^บ(ริษัท|\.)\s*/, ''), 'ผู้ขาย ' + dr.id + ' ' + x.code)); });
    Q.push(laQr_('ไม่มีในระบบ', 'ผู้ขาย ' + dr.id + ' 0'));
    dr._q = { id: dr.id, kind: 'sup', cs: sc.map(function(x) { return x.code; }) };
    return { type: 'text', text: T.join('\n'), quickReply: { items: Q } };
  }
  var items = dr.items || [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (it.sure || it.skip || !it.name || (it.foc && laSameAsPaid_(dr, it))) { continue; }
    var cs = [];
    if (it.aiPick) { cs.push({ bc: it.aiPick.bc, name: it.aiPick.name, tag: ' 🤖' + Math.round(it.aiPick.conf * 100) + '%' }); }
    (it.alts || []).forEach(function(a) {
      var m = String(a).match(/^(\S+)\s+(.*?)\s*\((\d+)%\)$/);
      if (m && cs.length < 3 && !cs.some(function(x) { return x.bc === m[1]; })) { cs.push({ bc: m[1], name: m[2], tag: '' }); }
    });
    ix = ix || pp30ProdIndex_();
    // ตัวที่ชื่อใกล้จากทั้งคลัง (ไม่ใช่สินค้าของผู้ขายนี้) — บางตัวลงทะเบียนจาก POS ไม่มีรหัสผู้ขาย
    laOtherCands_(ix, dr.supCode, it, 2).forEach(function(p) {
      if (cs.length < 5 && !cs.some(function(x) { return x.bc === p.bc; })) { cs.push({ bc: p.bc, name: p.name, tag: ' (ผู้ขายอื่น/ไม่ระบุ)' }); }
    });
    if (cs.length < 3) {
      laCands_(ix, dr.supCode, it, 5).forEach(function(p) {
        if (cs.length < 3 && !cs.some(function(x) { return x.bc === p.bc; })) { cs.push({ bc: p.bc, name: p.name, tag: '' }); }
      });
    }
    T.push('❓ บิล ' + (dr.invNo || dr.id) + ' รายการที่ ' + (i + 1) + '/' + items.length + (dr.supName ? ' · ' + dr.supName : ''));
    T.push('"' + it.name + '"');
    T.push((it.qty || 0) + ' ' + (it.unit || '') + (it.price ? ' × ' + lineMoney_(it.price) : '') + (it.foc ? ' (ของแถม)' : ''));
    T.push('');
    T.push('คือสินค้าตัวไหนในระบบ?');
    cs.forEach(function(x, k) { T.push((k + 1) + '. ' + x.name + ' (' + x.bc + ')' + x.tag); });
    if (!cs.length) { T.push('(ไม่พบสินค้าชื่อใกล้)'); }
    T.push('');
    T.push('กดแล้วระบบจำชื่อในบิลนี้ไว้ เดือนหน้าไม่ต้องถามอีก');
    T.push('ตอบด้วยการพิมพ์เลขข้อได้ · ไม่มีตัวที่ใช่ พิมพ์ชื่อสินค้าในระบบ หรือ "ไม่มี"');
    cs.forEach(function(x, k) { Q.push(laQr_((k + 1) + '. ' + x.name, 'เลือก ' + dr.id + ' ' + (i + 1) + ' ' + x.bc)); });
    Q.push(laQr_('ไม่มีในระบบ', 'เลือก ' + dr.id + ' ' + (i + 1) + ' 0'));
    dr._q = { id: dr.id, kind: 'item', n: i + 1, cs: cs.map(function(x) { return x.bc; }) };
    return { type: 'text', text: T.join('\n'), quickReply: { items: Q } };
  }
  var pend = (dr.sellSug || []).filter(function(x) { return !x.done; });
  if (pend.length) {
    T.push('🏷️ ราคาขายแนะนำ (คง % กำไรเดิม) ' + pend.length + ' รายการ:');
    pend.forEach(function(x) {
      var p = [];
      if (x.wNew && x.wNew !== x.wOld) { p.push('ปลีก ' + x.wOld + '→' + x.wNew + (x.retailLoss ? ' ⚠️ยังต่ำกว่าทุน' : '')); }
      if (x.uNew && x.uNew !== x.uOld) { p.push('ส่ง ' + (x.unitBig || 'ลัง') + ' ' + x.uOld + '→' + x.uNew + (x.wholeLoss ? ' ⚠️ยังต่ำกว่าทุน' : '')); }
      T.push('• ' + String(x.name).substring(0, 30) + ' — ' + p.join(' · '));
    });
    T.push('');
    T.push('กด "ใช้ราคาใหม่" = เปลี่ยนราคาขายในระบบ + แจ้งเปลี่ยนป้ายเข้ากลุ่ม');
    dr._q = { id: dr.id, kind: 'price' };
    return { type: 'text', text: T.join('\n'), quickReply: { items: [
      laQr_('✅ ใช้ราคาใหม่', 'ยืนยันราคา ' + dr.id), laQr_('✋ ยังไม่เปลี่ยน', 'ไม่เปลี่ยนราคา ' + dr.id) ] } };
  }
  return null;
}

// ── คำสั่งจากปุ่ม/พิมพ์ในไลน์ ────────────────────────────────────
// คืน true = เป็นคำสั่งของระบบนี้ (จัดการแล้ว) · LINE ส่งซ้ำ (GAS ตอบ 302) → จำ message id กันทำซ้ำ
function laCommand_(cfg, token, ev, text, staff) {
  var t = String(text || '').trim();
  var m = t.match(/^(เลือก|ผู้ขาย|ยืนยันราคา|ไม่เปลี่ยนราคา)\s+(LR-\d{6}-[A-Z0-9]{4})\s*(.*)$/);
  var k = m ? null : t.match(/^(ถาม|คำถาม)(?:\s+(LR-\d{6}-[A-Z0-9]{4}))?$/);
  var uid = ev.source.userId || '', to = ev.source.groupId || ev.source.roomId || uid, free = '';
  if (!m && !k) {   // พิมพ์ตอบเฉยๆ (ชื่อร้าน / ชื่อสินค้า / เลขข้อ) → ถือเป็นคำตอบคำถามล่าสุดในแชตนี้
    if (staff.indexOf(uid) < 0) { return false; }
    var fa = laFreeAnswer_(laPending_(to), t);
    if (!fa) { return false; }
    m = [t, fa.cmd, fa.id, fa.arg]; free = ' (ตอบ ' + fa.cmd + ' ' + fa.id + ' ' + fa.arg + ')';
  }
  var cache = CacheService.getScriptCache(), ck = 'LAC_' + ev.message.id;
  if (cache.get(ck)) { lineHookLog_(ev, 'ข้าม: LINE ส่งซ้ำ (ทำคำสั่งนี้แล้ว)'); return true; }
  cache.put(ck, '1', 21600);
  if (staff.indexOf(uid) < 0) { lineHookLog_(ev, 'ข้าม: คำสั่งจากคนนอกรายชื่อพนักงาน'); return true; }
  var out;
  try { out = m ? laDo_(cfg, m[1], m[2], m[3], ev) : laAsk_(cfg, k[2] || ''); }
  catch (e) { out = { msgs: [lineText_('❌ ทำไม่สำเร็จ: ' + e)], log: 'ERROR ' + e }; }
  if (out.pend) { laRemember_(to, out.pend); }
  else if (out.dr) { laRemember_(to, out.dr._q); }
  else if (out.clear) { laRemember_(to, null); }
  var rc = lineReplyOrPush_(token, ev.replyToken, to, out.msgs);
  lineHookLog_(ev, t.substring(0, 80) + free + ' → ' + out.log + ' · ตอบ ' + rc);
  return true;
}
// คำถามที่ค้างอยู่ในแต่ละแชต (กลุ่ม/1:1) — จำ 6 ชม. ให้พิมพ์ตอบได้โดยไม่ต้องใส่คำสั่ง
function laRemember_(to, q) {
  if (!to) { return; }
  var c = CacheService.getScriptCache();
  if (q && q.id) { c.put('LAQ_' + to, JSON.stringify(q), 21600); } else { c.remove('LAQ_' + to); }
}
function laPending_(to) {
  var v = to ? CacheService.getScriptCache().get('LAQ_' + to) : null;
  if (!v) { return null; }
  try { return JSON.parse(v); } catch (e) { return null; }
}
// ข้อความธรรมดา → คำสั่ง ตามคำถามที่ค้าง · null = ไม่ใช่คำตอบ (แชตคุยกันปกติ)
function laFreeAnswer_(p, t) {
  t = String(t || '').trim();
  if (!p || !p.id || !t || t.length > 60 || /[\r\n]|https?:/.test(t)) { return null; }
  var num = t.match(/^(?:ข้อ\s*)?([1-9])\.?$/), none = /^(ไม่มี|ไม่มีในระบบ|ไม่มีในทะเบียน)$/.test(t);
  var chat = /^(ok|โอเค|ครับ|ค่ะ|คะ|จ้า|จ้ะ|ขอบคุณ.*|5{3,}|รับทราบ|ได้|ได้ครับ|ได้ค่ะ)$/i.test(t) || !/[0-9A-Za-z\u0E01-\u0E5B]/.test(t);   // คุยกันปกติ / มีแต่อีโมจิ
  if (p.kind === 'price') {
    if (/^(ใช่|ยืนยัน|ใช้ราคาใหม่|ok|โอเค|ตกลง|เปลี่ยน)$/i.test(t)) { return { cmd: 'ยืนยันราคา', id: p.id, arg: '' }; }
    if (/^(ไม่|ไม่เปลี่ยน|คงเดิม|ราคาเดิม)$/.test(t)) { return { cmd: 'ไม่เปลี่ยนราคา', id: p.id, arg: '' }; }
    return null;
  }
  if (chat || (t.length < 2 && !num)) { return null; }
  if (num && !(p.cs && p.cs[Number(num[1]) - 1])) { return null; }
  if (p.kind === 'sup' && p.newName && /^(เพิ่ม|เพิ่มใหม่|ใหม่)$/.test(t)) { return { cmd: 'ผู้ขาย', id: p.id, arg: 'ใหม่ ' + p.newName }; }
  var pick = num ? p.cs[Number(num[1]) - 1] : (none ? '0' : t);
  if (p.kind === 'sup') { return { cmd: 'ผู้ขาย', id: p.id, arg: pick }; }
  if (p.kind === 'item') { return { cmd: 'เลือก', id: p.id, arg: p.n + ' ' + pick }; }
  return null;
}
function laDo_(cfg, cmd, id, arg, ev) {
  var g = lineRecvGetRow_(id);
  if (!g) { return { msgs: [lineText_('ไม่พบร่าง ' + id)], log: 'ไม่พบร่าง' }; }
  var dr = g.o, a = String(arg || '').trim().split(/\s+/), head = [];
  if (cmd === 'ยืนยันราคา' || cmd === 'ไม่เปลี่ยนราคา') {
    var pend = (dr.sellSug || []).filter(function(x) { return !x.done; });
    if (!pend.length) { return { msgs: [lineText_('ร่าง ' + id + ' ไม่มีราคาขายรอยืนยัน')], log: 'ไม่มีราคารอ' }; }
    if (cmd === 'ไม่เปลี่ยนราคา') {
      pend.forEach(function(x) { x.done = 'ไม่เปลี่ยน'; });
      laSaveDraft_(dr);
      return { msgs: [lineText_('✋ คงราคาขายเดิม ' + pend.length + ' รายการ (ทุนในระบบปรับตามบิลแล้ว)')], log: 'คงราคาเดิม ' + pend.length };
    }
    var r = ocrApplySellPrices(pend.map(function(x) { return { row: x.row, barcode: x.barcode, wNew: x.wNew, uNew: x.uNew }; }), id);
    if (!r.ok) { return { msgs: [lineText_('❌ เปลี่ยนราคาไม่สำเร็จ: ' + r.msg)], log: 'ผิดพลาด ' + r.msg }; }
    pend.forEach(function(x) { x.done = 'ใช้แล้ว'; });
    laSaveDraft_(dr);
    return { msgs: [lineText_('✅ เปลี่ยนราคาขายแล้ว ' + r.n + ' รายการ — ส่งแจ้งเปลี่ยนป้ายเข้ากลุ่มแล้ว')], log: 'ใช้ราคาใหม่ ' + r.n };
  }
  if (dr.status !== LINE_RECV_ST_WAIT) { return { msgs: [lineText_('ร่าง ' + id + ' ' + dr.status + ' แล้ว แก้ทางไลน์ไม่ได้')], log: dr.status }; }
  var ix = pp30ProdIndex_();
  if (cmd === 'ผู้ขาย') {
    if (a[0] === '0') {
      dr.supSkip = true;
      head.push('รับทราบ — ผู้ขายนี้ยังไม่มีในทะเบียน เพิ่มในหน้าผู้ขายแล้วเลือกตอนตรวจในหน้าเว็บ');
    } else {
      var sc = null, idxS = apOcrSupplierIndex_(), q = String(arg || '').trim();
      if (/^VEND-\d+$/i.test(a[0])) {
        idxS.list.forEach(function(x) { if (x.code === a[0].toUpperCase()) { sc = x; } });
        if (!sc) { return { msgs: [lineText_('ไม่พบผู้ขายรหัส ' + a[0])], log: 'ไม่พบผู้ขาย' }; }
      } else if (a[0] === 'ใหม่') {
        var nm = q.replace(/^ใหม่\s*/, '').trim();
        if (nm.length < 2) { return { msgs: [lineText_('พิมพ์ชื่อด้วย เช่น ผู้ขาย ' + id + ' ใหม่ ร้านเจริญพาณิชย์')], log: 'ไม่มีชื่อ' }; }
        var ex = laFindSup_(nm, idxS);
        if (ex.length && ex[0].d >= 0.99) { sc = ex[0].s; }
        else {
          var ns = addNewSupplier({ name: nm, note: 'เพิ่มจากไลน์ ' + id });
          if (!ns || ns.status !== 'success') { return { msgs: [lineText_('❌ เพิ่มผู้ขายไม่สำเร็จ: ' + (ns && ns.message))], log: 'เพิ่มผู้ขายไม่สำเร็จ' }; }
          sc = { code: ns.code, name: nm, tax: '', credit: 0 };
          head.push('➕ เพิ่มผู้ขายใหม่ ' + ns.code + ' ' + nm + ' (เติมเครดิต/บัญชีธนาคารได้ที่หน้าผู้ขาย)');
        }
      } else {
        var fs = laFindSup_(q, idxS);
        if (fs.length && fs[0].d >= 0.9 && (fs.length === 1 || fs[1].d < fs[0].d - 0.1)) { sc = fs[0].s; }
        else {
          var T2 = ['ผู้ขาย "' + q + '"' + (fs.length ? ' ใกล้เคียงในทะเบียน:' : ' ไม่มีในทะเบียน')], Q2 = [];
          fs.forEach(function(x, j) {
            T2.push((j + 1) + '. ' + x.s.name + ' (' + x.s.code + ')');
            Q2.push(laQr_((j + 1) + '. ' + x.s.name.replace(/^บ(ริษัท|\.)\s*/, ''), 'ผู้ขาย ' + id + ' ' + x.s.code));
          });
          T2.push('');
          T2.push((fs.length ? 'กดเลือก หรือ' : '') + 'กด ➕ เพิ่ม "' + q + '" เป็นผู้ขายใหม่');
          Q2.push(laQr_('➕ เพิ่มใหม่', 'ผู้ขาย ' + id + ' ใหม่ ' + q));
          T2.push('(พิมพ์เลขข้อ หรือชื่อร้านใหม่อีกครั้งก็ได้)');
          return { msgs: [{ type: 'text', text: T2.join('\n'), quickReply: { items: Q2 } }], log: 'หาผู้ขาย "' + q + '" ' + fs.length + ' ตัว',
                   pend: { id: id, kind: 'sup', cs: fs.map(function(x) { return x.s.code; }), newName: q } };
        }
      }
      dr.supCode = sc.code; dr.supName = sc.name; dr.supHow = 'ยืนยัน'; dr.credit = sc.credit;
      if (dr.supOcr) { apSaveAlias(dr.supOcr, sc.code); }
      if (laFillTaxId_(sc, dr.supTax)) { head.push('ใส่เลขภาษี ' + dr.supTax + ' ให้ ' + sc.name + ' แล้ว'); }
      head.unshift(dr.supOcr ? '✅ จำแล้ว: "' + dr.supOcr + '" = ' + sc.name : '✅ ผู้ขายบิลนี้ = ' + sc.name);
      (dr.items || []).forEach(function(it) {
        if (it.sure) { return; }
        var mr = pp30MatchProd_(ix, sc.code, it.code, it.name, null);
        if (mr.hit && LINE_RECV_SURE.test(mr.how)) { laSetHit_(it, mr.hit, mr.how); } else if (mr.alts && mr.alts.length) { it.alts = mr.alts; }
      });
      try { laAiMatch_(cfg, dr, ix); } catch (eA) { Logger.log('laAiMatch_ ' + eA); }
    }
  } else {
    var n = Number(a[0]) - 1, bc = String(a[1] || ''), it = (dr.items || [])[n];
    if (!it) { return { msgs: [lineText_('ไม่พบรายการที่ ' + a[0] + ' ในร่าง ' + id)], log: 'ไม่พบรายการ' }; }
    if (it.sure && it.how === 'ยืนยัน') { head.push('รายการที่ ' + (n + 1) + ' ตอบไปแล้ว (' + it.klhName + ')'); }
    else if (bc === '0') {
      it.skip = true; it.how = 'ไม่มีในระบบ';
      head.push('รับทราบ — "' + it.name + '" ยังไม่มีในรายการสินค้า เพิ่มสินค้าแล้วเลือกตอนตรวจในหน้าเว็บ');
    } else {
      var p = ix.bcMap[bc];
      if (!p) {
        var pq = a.slice(1).join(' ').trim(), fp = /\D/.test(pq) ? laFindProd_(ix, pq, 5) : [];
        if (!fp.length) { return { msgs: [lineText_('ไม่พบสินค้า "' + pq + '" ลองพิมพ์ชื่อสั้นลง หรือกด ไม่มีในระบบ แล้วเพิ่มสินค้าในหน้าเว็บ')], log: 'ไม่พบสินค้า' }; }
        var T3 = ['"' + it.name + '" — สินค้าที่ชื่อใกล้ "' + pq + '":'], Q3 = [];
        fp.forEach(function(x, j) { T3.push((j + 1) + '. ' + x.name + ' (' + x.bc + ')'); Q3.push(laQr_((j + 1) + '. ' + x.name, 'เลือก ' + id + ' ' + (n + 1) + ' ' + x.bc)); });
        Q3.push(laQr_('ไม่มีในระบบ', 'เลือก ' + id + ' ' + (n + 1) + ' 0'));
        T3.push('(พิมพ์เลขข้อได้)');
        return { msgs: [{ type: 'text', text: T3.join('\n'), quickReply: { items: Q3 } }], log: 'หาสินค้า "' + pq + '" ' + fp.length + ' ตัว',
                 pend: { id: id, kind: 'item', n: n + 1, cs: fp.map(function(x) { return x.bc; }) } };
      }
      var key = ocrProdKey_('', it.name);
      dr.items.forEach(function(x) { if (!x.sure && ocrProdKey_('', x.name) === key) { laSetHit_(x, p, 'ยืนยัน'); } });
      ocrSaveProductAlias(dr.supCode || '', it.name, bc);
      head.push('✅ จำแล้ว: "' + it.name + '" = ' + p.name + ' (' + bc + ')');
    }
  }
  lineRecvFinish_(cfg, dr);
  var before = (dr.costLog || []).length;
  laAutoCost_(cfg, dr);
  var body = head.concat(laCostLines_(dr, before));
  var q = laNextQuestion_(cfg, dr, ix);
  laSaveDraft_(dr);
  if (!q) {
    body.push('');
    body.push('จับคู่แล้ว ' + dr.nMatched + '/' + dr.nItems + ' รายการ 👉 ตรวจแล้วกดบันทึก (เข้าคลัง + ตั้งเจ้าหนี้):');
    body.push(lineRecvUrl_(cfg, dr.id));
    body.push('(บิลอื่นยังมีคำถามค้าง? พิมพ์ ถาม)');
  }
  var msgs = [lineText_(body.join('\n'))];
  if (q) { msgs.push(q); }
  return { msgs: msgs, log: head.join(' ').substring(0, 200), dr: dr };
}
// พิมพ์ "ถาม" (หรือ "ถาม LR-…") → ส่งคำถามข้อที่ค้างอีกครั้ง (ปุ่มลัดหายเมื่อมีข้อความใหม่มาต่อ · LINE บนคอมไม่แสดงปุ่ม)
function laAsk_(cfg, id) {
  var sh = lineRecvSheet_();
  if (sh.getLastRow() <= 1) { return { msgs: [lineText_('ไม่มีร่างรับสินค้า')], log: 'ไม่มีร่าง' }; }
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, H_LINE_RECV.length).getValues(), ix = null, first = null, firstQ = null, wait = [], done = [];
  for (var i = v.length - 1; i >= 0; i--) {
    var o = lineRecvRowToObj_(v[i]);
    if (id) {
      if (o.id !== id) { continue; }
      if (o.status !== LINE_RECV_ST_WAIT) { return { msgs: [lineText_('ร่าง ' + id + ' ' + o.status + ' แล้ว')], log: o.status }; }
    } else if (o.status !== LINE_RECV_ST_WAIT || !o.v2) { continue; }   // ร่างรุ่นเก่า (ก่อน @263) ไม่ถาม — ตรวจในหน้าเว็บ
    ix = ix || pp30ProdIndex_();
    var q = laNextQuestion_(cfg, o, ix);
    if (q) { wait.push(o); if (!first) { first = q; firstQ = o._q; } } else { done.push(o); }
  }
  if (id && !first && !done.length) { return { msgs: [lineText_('ไม่พบร่าง ' + id)], log: 'ไม่พบร่าง' }; }
  var T = [];
  if (first) {
    T.push('❓ บิลที่ยังมีคำถาม ' + wait.length + ' ใบ:');
    wait.forEach(function(o, j) { T.push((j + 1) + '. ' + (o.invNo || o.id) + ' · ' + (o.supName || o.supOcr || o.supOwn || '?') + ' · ' + lineMoney_(o.total)); });
    T.push('');
    T.push('ถามทีละข้อ เริ่มที่ใบแรก 👇');
  } else { T.push('✅ ไม่มีคำถามค้าง'); }
  if (done.length) {
    T.push('');
    T.push('ตอบครบแล้ว รอกดบันทึกในหน้าเว็บ ' + done.length + ' ใบ:');
    done.slice(0, 5).forEach(function(o) { T.push('• ' + (o.invNo || o.id) + ' ' + (o.supName || '') + ' ' + lineRecvUrl_(cfg, o.id)); });
  }
  var msgs = [lineText_(T.join('\n'))];
  if (first) { msgs.push(first); }
  return { msgs: msgs, log: 'ค้างคำถาม ' + wait.length + ' · รอบันทึก ' + done.length, pend: firstQ, clear: !firstQ };
}

// ── รันใน Editor: ร่างที่ค้าง ซึ่ง OCR เอาชื่อร้านเรามาใส่ช่องผู้ขาย → ย้ายเป็นผู้ซื้อ + ตั้งกิจการ ──────
function laFixOwnShopDrafts() {
  var cfg = getConfig(), sh = lineRecvSheet_(), out = [];
  if (sh.getLastRow() <= 1) { Logger.log('ไม่มีร่าง'); return; }
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, H_LINE_RECV.length).getValues();
  v.forEach(function(r) {
    var dr = lineRecvRowToObj_(r);
    if (dr.status !== LINE_RECV_ST_WAIT || dr.supCode || !dr.supOcr || dr.supHow === 'เลขภาษีตรง') { return; }
    var own = laOwnShop_(cfg, dr.supOcr);
    if (!own || (dr.buyerName && laOwnShop_(cfg, dr.buyerName) !== own)) { return; }
    dr.buyerName = dr.buyerName || dr.supOcr;
    dr.supOwn = own; dr.supOcr = ''; dr.supTax = ''; dr.supSug = [];
    dr.entity = lineRecvEntity_(cfg, dr.buyerName, dr.buyerTax) || own;
    var w = String(dr.warn || '').split(' | ').filter(function(x) { return x && !/^ไม่พบผู้ขายในระบบ/.test(x); });
    w.unshift('บิลไม่มีชื่อผู้ขาย ("' + own + '" ในบิลคือร้านเรา = ผู้ซื้อ)');
    dr.warn = w.join(' | ');
    laSaveDraft_(dr);
    out.push(dr.id + ' ' + (dr.invNo || '') + ' → ผู้ซื้อ/กิจการ ' + dr.entity);
  });
  Logger.log(out.length ? out.join('\n') : 'ไม่มีร่างที่ต้องแก้');
  return out;
}

// คนยืนยันผู้ขายแล้ว + ทะเบียนยังไม่มีเลขภาษี → ใส่ให้ (เลขนี้ต้องยังไม่เป็นของผู้ขายอื่น)
function laFillTaxId_(sc, tax) {
  tax = String(tax || '').replace(/\D/g, '');
  if (tax.length !== 13 || sc.tax) { return false; }
  var idx = apOcrSupplierIndex_();
  if (idx.byTax[tax]) { return false; }
  var sm = SpreadsheetApp.openById(SHEET_ID).getSheetByName('SUPPLIER_MASTER');
  var v = sm.getRange(2, 1, sm.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < v.length; i++) {
    if (String(v[i][0]) === sc.code) { sm.getRange(i + 2, 6).setNumberFormat('@').setValue(tax); return true; }
  }
  return false;
}

// ── รูปที่เคยข้ามเพราะส่งในกลุ่ม (ก่อนเปิดรับในกลุ่ม) → อ่านใหม่ · รันใน Editor ─────────────
// รูปจากคนเดียวกันห่างกัน ≤ 10 วินาที = ส่งพร้อมกัน → บิลเดียวหลายหน้า (เหมือน LINE imageSet)
function lineRecvRetrySkipped(hours) {
  hours = Number(hours) || 6;
  var cfg = getConfig(), token = cfg.LINE_CHANNEL_TOKEN;
  var lg = SpreadsheetApp.openById(SHEET_ID).getSheetByName(LINE_HOOK_LOG);
  if (!lg || lg.getLastRow() < 2) { Logger.log('ไม่มี log'); return; }
  var v = lg.getRange(2, 1, lg.getLastRow() - 1, 8).getDisplayValues();
  var since = Date.now() - hours * 3600000, seen = {}, evs = [];
  v.forEach(function(r) {
    if (r[2] !== 'image' || !/^ข้าม: ส่งในกลุ่ม/.test(r[7])) { return; }
    var t = new Date(String(r[0]).replace(' ', 'T') + '+07:00').getTime();
    if (!(t >= since) || !r[6] || seen[r[6]]) { return; }
    seen[r[6]] = 1;
    evs.push({ t: t, uid: r[4], gid: r[5], mid: r[6] });
  });
  evs.sort(function(a, b) { return a.t - b.t; });
  var sets = {};
  evs.forEach(function(e, i) {
    var p = evs[i - 1];
    e.set = (p && p.uid === e.uid && e.t - p.t <= 10000) ? p.set : 'RETRY-' + e.mid;
    (sets[e.set] = sets[e.set] || []).push(e);
  });
  var out = [];
  evs.forEach(function(e) {
    var grp = sets[e.set];
    var ev = { type: 'message', replyToken: '',
               message: { id: e.mid, type: 'image', imageSet: grp.length > 1 ? { id: e.set, index: grp.indexOf(e) + 1, total: grp.length } : undefined },
               source: { type: 'group', groupId: e.gid, userId: e.uid } };
    var r = '';
    try { r = lineRecvImage_(cfg, token, ev); } catch (err) { r = 'ERROR ' + err; }
    lineHookLog_(ev, 'อ่านใหม่: ' + r);
    out.push(e.mid.slice(-6) + ' → ' + r);
  });
  Logger.log(out.length ? out.join('\n') : 'ไม่มีรูปที่ข้ามในช่วง ' + hours + ' ชม.');
  return out;
}
