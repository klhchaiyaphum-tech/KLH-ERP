// ════════════════════════════════════════════════════════════════
// sell_price.js — ราคาขายแนะนำเมื่อทุนเปลี่ยน (แบบ ก: ระบบคิดให้ → ผู้ใช้กดยืนยัน)
//   หลักคิด: คง % กำไรเดิมของสินค้าตัวนั้น → ราคาใหม่ = ราคาขายเดิม × (ทุนใหม่ ÷ ทุนเดิม)
//            ปัดขึ้นเป็นบาทเต็ม · เตือนถ้าราคาแนะนำยังต่ำกว่าทุนรวม VAT
//   ราคาที่ขายจริง: ปลีก W (ถ้าว่างใช้ X) · ส่ง U (ถ้าเป็นตัวหนังสือ เช่น "ลัง 475" POS ใช้ V แทน)
//   → ตอนยืนยันจึงเขียนคู่ W+X และ U+V ให้ตรงกันเสมอ
// ════════════════════════════════════════════════════════════════

var SP_VAT = 0.07;

function spNum_(v) {
  if (typeof v === 'number') { return v; }
  var m = String(v === null || v === undefined ? '' : v).replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : 0;
}

function spCeil_(x) { return x > 0 ? Math.ceil(x - 0.05) : 0; }   // ปัดขึ้นบาทเต็ม (เผื่อเศษทศนิยมเล็กน้อย)

// r = แถว KLH DATA (0-based 33 คอลัมน์) · oldCost/newCost = ทุนซื้อ I ก่อน/หลัง
function spSuggest_(r, row, oldCost, newCost) {
  if (typeof oldCost === 'string' && /[^\d.,\s]/.test(oldCost)) { return null; }   // ทุนเดิมเป็นตัวหนังสือ (เช่น "ลัง 1524") → คิดสัดส่วนไม่ได้
  oldCost = spNum_(oldCost); newCost = spNum_(newCost);
  if (!(oldCost > 0) || !(newCost > 0)) { return null; }
  var mult = ocrMultNum_(r[4]) || 1;
  var uRaw = r[20], wOld = spNum_(r[22]) || spNum_(r[23]);
  var uOld = spNum_(uRaw) || spNum_(r[21]);
  if (!(wOld > 0) && !(uOld > 0)) { return null; }
  var ratio = newCost / oldCost;
  var wNew = spCeil_(wOld * ratio), uNew = spCeil_(uOld * ratio);
  // ทุนต่อหน่วยย่อย: ทุน I บางแถวเป็นต่อลัง บางแถวต่อชิ้น → เลือกแบบที่ทำให้ราคาปลีก/ทุน ใกล้ 1.1 ที่สุด
  var small = newCost;
  if (mult > 1) {
    var ref = wOld > 0 ? wOld : uOld / mult;
    var d1 = Math.abs(Math.log(ref / (newCost * (1 + SP_VAT)) / 1.1));
    var d2 = Math.abs(Math.log(ref / (newCost / mult * (1 + SP_VAT)) / 1.1));
    if (d2 < d1) { small = newCost / mult; }
  }
  // หักส่วนลด/ของแถมแบบเดียวกับหน้าสำรวจราคา: ส่วนลด % (J) + แถม M/(L+M) + ส่วนลดเงินสด (H) + ค่าขนส่ง (O)
  var J = spNum_(r[9]), L = spNum_(r[11]), M = spNum_(r[12]), H = spNum_(r[7]), O = spNum_(r[14]);
  var net = small * (1 - J / 100 - ((L + M) > 0 ? M / (L + M) : 0)) - H;
  var cSmall = Math.round((net * (1 + SP_VAT) + O) * 100) / 100;
  var cBig = Math.round(cSmall * mult * 100) / 100;
  return {
    row: row, barcode: String(r[0]).trim(), name: String(r[1] || ''), unitBig: String(r[5] || ''), mult: mult,
    pct: Math.round((ratio - 1) * 1000) / 10,
    wOld: wOld, wNew: wNew, uOld: uOld, uNew: uNew,
    uTxt: (typeof uRaw === 'string' && /[^\d.,\s]/.test(uRaw)) ? uRaw : '',
    costSmallVat: cSmall, costBigVat: cBig,
    retailLoss: wNew > 0 && wNew < cSmall, wholeLoss: uNew > 0 && mult > 1 && uNew < cBig
  };
}

// ผู้ใช้กดยืนยันในป๊อปอัปราคาขายแนะนำ → เขียน W+X (ปลีก), U+V (ส่ง), Y · ลง PRICE_HISTORY · แจ้งกลุ่มไลน์ให้เปลี่ยนป้าย
function ocrApplySellPrices(list, ref) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    var s = klhDataSheet_(), h = ocrPriceHistSheet_(SpreadsheetApp.openById(SHEET_ID));
    var now = new Date(), user = Session.getActiveUser().getEmail(), logs = [], lines = [];
    (list || []).forEach(function(x) {
      var row = Number(x.row), wNew = Number(x.wNew) || 0, uNew = Number(x.uNew) || 0;
      if (!row || (!(wNew > 0) && !(uNew > 0))) { return; }
      var r = s.getRange(row, 1, 1, 24).getValues()[0];
      if (String(r[0]).trim() !== String(x.barcode || '').trim()) { return; }   // แถวเลื่อน → ไม่แก้มั่ว
      var wOld = spNum_(r[22]) || spNum_(r[23]), uOld = spNum_(r[20]) || spNum_(r[21]), parts = [];
      if (wNew > 0 && wNew !== wOld) {
        s.getRange(row, 23).setValue(wNew);   // W RETAIL_OLD (ราคาขายจริง)
        s.getRange(row, 24).setValue(wNew);   // X RETAIL_NEW
        parts.push('ปลีก ' + wOld + '→' + wNew);
      }
      if (uNew > 0 && uNew !== uOld) {
        var uRaw = r[20], uTxt = (typeof uRaw === 'string' && /[^\d.,\s]/.test(uRaw)) ? uRaw : '';
        s.getRange(row, 21).setValue(uTxt ? uTxt.replace(/\d[\d,]*(?:\.\d+)?/, String(uNew)) : uNew);   // U คงรูปแบบเดิม
        s.getRange(row, 22).setValue(uNew);   // V WHOLESALE_NEW (POS ใช้ตัวนี้เมื่อ U เป็นตัวหนังสือ)
        parts.push('ส่ง ' + uOld + '→' + uNew);
      }
      if (!parts.length) { return; }
      s.getRange(row, 25).setValue(now);
      logs.push([now, String(r[0]).trim(), String(r[1] || ''), '', '', String(wOld), String(wNew || wOld), user,
                 String(ref || ''), 'ราคาขาย ' + parts.join(' · ')]);
      lines.push('• ' + String(r[1] || '') + ' — ' + parts.join(' · '));
    });
    if (logs.length) {
      h.getRange(h.getLastRow() + 1, 1, logs.length, 10).setValues(logs);
      spNotify_('🏷️ เปลี่ยนป้ายราคา ' + logs.length + ' รายการ' + (ref ? ' (' + ref + ')' : '') + '\n' + lines.join('\n'), ref);
    }
    lock.releaseLock();
    return { ok: true, n: logs.length };
  } catch(e) {
    try { lock.releaseLock(); } catch(e2) {}
    return { ok: false, msg: String(e) };
  }
}

// ราคาแนะนำย้อนหลังสำหรับสินค้าที่ปรับทุนไปแล้ว (อ่านอย่างเดียว) — ใช้ตอนปรับทุนนอกป๊อปอัป
function sellPriceSuggestFromHistory(barcodes) {
  var ss = SpreadsheetApp.openById(SHEET_ID), s = klhDataSheet_(), h = ss.getSheetByName('PRICE_HISTORY');
  var hv = h ? h.getDataRange().getValues() : [], last = {};
  for (var i = 1; i < hv.length; i++) {
    if (spNum_(hv[i][3]) > 0 && spNum_(hv[i][4]) > 0) { last[String(hv[i][1]).trim()] = [hv[i][3], hv[i][4]]; }
  }
  var vals = s.getRange(1, 1, s.getLastRow(), 33).getValues(), out = [];
  (barcodes || []).forEach(function(bc) {
    for (var j = 1; j < vals.length; j++) {
      if (String(vals[j][0]).trim() === bc && last[bc]) {
        var sg = spSuggest_(vals[j], j + 1, last[bc][0], last[bc][1]);
        if (sg) { out.push(sg); }
        break;
      }
    }
  });
  Logger.log(JSON.stringify(out));
  return out;
}

// แจ้งเปลี่ยนราคา: ห้องไลน์ (LINE_GROUP_ID) + แชต 1:1 ของเจ้าของ (ADMIN_LINE_ID) และคนที่ส่งรูปบิลนั้นเข้ามา (LINE_RECEIVE.USER_ID ตาม RECV_NO)
function spNotify_(text, ref) {
  pushLineGroup_(text);
  try {
    var cfg = getConfig(), token = cfg.LINE_CHANNEL_TOKEN;
    if (!token) { return; }
    var to = String(cfg.ADMIN_LINE_ID || '').split(/[,\s]+/);
    if (ref) {
      var lr = SpreadsheetApp.openById(SHEET_ID).getSheetByName('LINE_RECEIVE');
      if (lr && lr.getLastRow() > 1) {
        var v = lr.getDataRange().getValues(), hd = v[0], cU = hd.indexOf('USER_ID'), cR = hd.indexOf('RECV_NO');
        for (var i = 1; i < v.length; i++) { if (cU >= 0 && cR >= 0 && String(v[i][cR]) === String(ref)) { to.push(String(v[i][cU])); } }
      }
    }
    var seen = {};
    to.forEach(function(u) {
      u = String(u || '').trim();
      if (!/^U[0-9a-f]{32}$/.test(u) || seen[u]) { return; }
      seen[u] = 1;
      if (lineMuted_()) { lineMuteLog_('เปลี่ยนราคา 1:1', text); return; }
      lineApi_(token, '/v2/bot/message/push', { to: u, messages: [{ type: 'text', text: text }] });
    });
  } catch (e) { Logger.log('spNotify_ ' + e); }
}

// ── ผู้ใช้อนุมัติในแชต 14 ธ.ค. 69: ราคาส่งเอสทีมายองเนส ลัง 475 → 502 (ตามทุนบิลใหม่ 443.93) ──
function sellPriceApplyApproved() {
  var approved = [['ITEM-0621', 0, 502]];   // [รหัส, ปลีกใหม่ (0 = ไม่เปลี่ยน), ส่งใหม่]
  var s = klhDataSheet_(), a = s.getRange(1, 1, s.getLastRow(), 1).getValues(), list = [];
  approved.forEach(function(x) {
    for (var i = 1; i < a.length; i++) {
      if (String(a[i][0]).trim() === x[0]) { list.push({ row: i + 1, barcode: x[0], wNew: x[1], uNew: x[2] }); break; }
    }
  });
  var r = ocrApplySellPrices(list, 'ตามทุนบิลเพียวสแควร์ 331718');
  Logger.log(JSON.stringify(r));
  return r;
}
