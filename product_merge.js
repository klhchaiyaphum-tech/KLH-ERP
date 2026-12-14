// ════════════════════════════════════════════════════════════════
// product_merge.js — รวมรหัสสินค้าซ้ำใน KLH DATA (เก็บรหัสแรก)
//   1) productMergePreview()  อ่านอย่างเดียว: เทียบแถวคู่ซ้ำ + หาว่ารหัสที่จะยุบถูกใช้ในชีตไหน
//   2) productMergeRun()      สำรองแถวที่ยุบลงชีต PRODUCT_MERGE_BACKUP
//                             → เติมช่องว่างของรหัสแรกจากรหัสซ้ำ (ไม่ทับค่าที่มีอยู่/สูตร)
//                             → เปลี่ยนรหัสซ้ำในชีตอื่นเป็นรหัสแรก (จดทุกเซลล์ไว้ใน log)
//                             → ลบแถวรหัสซ้ำออกจาก KLH DATA
//   ย้อนกลับได้จาก PRODUCT_MERGE_BACKUP (แถวเต็ม 33 คอลัมน์ + ตำแหน่งเซลล์ที่เปลี่ยน)
// ════════════════════════════════════════════════════════════════

var PM_MAP = [  // [รหัสซ้ำที่จะยุบ, รหัสแรกที่เก็บไว้]
  ['ITEM-0643', 'ITEM-0611'],  // มายองเนสลินลี่ 870มล.
  ['ITEM-0644', 'ITEM-0612'],  // มายองเนสมอลลี่ 870มล.
  ['ITEM-0645', 'ITEM-0613'],  // สลัดครีมมอลลี่ 870มล. (882)
  ['ITEM-0646', 'ITEM-0614'],  // สลัดครีมมอลลี่ รสชีส 1000ก.
  ['ITEM-0647', 'ITEM-0615'],  // สลัดครีมมอลลี่เจ 1000ก.
  ['ITEM-0648', 'ITEM-0616'],  // สลัดครีมมอลลี่ 870มล. (816)
  ['ITEM-0653', 'ITEM-0621'],  // เอสทีมายองเนส 850ก.
  ['ITEM-0654', 'ITEM-0622'],  // มายองเนสเอนกประสงค์F&G 800ก.
  ['ITEM-0655', 'ITEM-0623']   // มายองเนสเฟรนฟายรสชีส 900ก.
];

function pmCell_(v) {
  if (v instanceof Date) { return Utilities.formatDate(v, 'Asia/Bangkok', 'yyyy-MM-dd'); }
  return String(v === null || v === undefined ? '' : v).trim();
}

function pmScan_() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sh = ss.getSheetByName('KLH DATA');
  var rng = sh.getDataRange(), vals = rng.getValues(), forms = rng.getFormulas(), hdr = vals[0];
  var idx = {};
  for (var i = 1; i < vals.length; i++) {
    var a = pmCell_(vals[i][0]);
    if (a) { (idx[a] = idx[a] || []).push(i); }
  }
  var out = { ok: true, pairs: [], problems: [] };
  PM_MAP.forEach(function(p) {
    var drop = p[0], keep = p[1], rd = idx[drop] || [], rk = idx[keep] || [];
    var item = { drop: drop, keep: keep, dropRows: rd.map(function(r){ return r + 1; }),
                 keepRows: rk.map(function(r){ return r + 1; }), diffs: [], fills: [], refs: [], keepRefs: [] };
    if (rd.length !== 1 || rk.length !== 1) {
      out.problems.push(drop + '→' + keep + ': พบรหัสซ้ำ ' + rd.length + ' แถว / รหัสแรก ' + rk.length + ' แถว');
    } else {
      var a1 = vals[rk[0]], b1 = vals[rd[0]];
      if (pmCell_(a1[1]).replace(/\(.*?\)/g, '').replace(/\s/g, '') !== pmCell_(b1[1]).replace(/\(.*?\)/g, '').replace(/\s/g, '')) {
        out.problems.push(drop + '→' + keep + ': ชื่อไม่ตรง "' + pmCell_(b1[1]) + '" vs "' + pmCell_(a1[1]) + '"');
      }
      for (var c = 1; c < hdr.length; c++) {
        var kv = pmCell_(a1[c]), dv = pmCell_(b1[c]);
        if (kv === dv) { continue; }
        item.diffs.push({ col: String(hdr[c]), keep: kv, drop: dv });
        if (kv === '' && dv !== '' && !forms[rk[0]][c]) { item.fills.push({ c: c + 1, col: String(hdr[c]), v: dv }); }
      }
    }
    ss.createTextFinder(drop).matchEntireCell(true).findAll().forEach(function(r) {
      var n = r.getSheet().getName();
      if (n === 'KLH DATA' || n === 'PRODUCT_MERGE_BACKUP') { return; }
      // ชีตสำรอง/ประวัติ (KLHDATA_BAK_*, *_LOG, *HISTORY) = บันทึกอดีต ไม่แก้ แค่รายงาน
      if (/^KLHDATA_BAK|_LOG$|HISTORY/.test(n)) { item.keepRefs.push(n + '!' + r.getA1Notation()); return; }
      item.refs.push(n + '!' + r.getA1Notation());
    });
    out.pairs.push(item);
  });
  return out;
}

function productMergePreview() {
  var r = pmScan_();
  Logger.log('ปัญหา: ' + (r.problems.length ? r.problems.join(' | ') : 'ไม่มี'));
  r.pairs.forEach(function(p) {
    Logger.log(p.drop + ' (แถว ' + p.dropRows.join(',') + ') → ' + p.keep + ' (แถว ' + p.keepRows.join(',') + ')'
      + ' | ต่างกัน: ' + (p.diffs.length ? p.diffs.map(function(d){ return d.col + '[' + d.keep + ' / ' + d.drop + ']'; }).join(', ') : '-')
      + ' | เติมช่องว่าง: ' + (p.fills.length ? p.fills.map(function(f){ return f.col; }).join(',') : '-')
      + ' | จะเปลี่ยนรหัสในชีตอื่น: ' + (p.refs.length ? p.refs.join(', ') : 'ไม่มี')
      + ' | ไม่แตะ (สำรอง/ประวัติ): ' + (p.keepRefs.length ? p.keepRefs.join(', ') : '-'));
  });
  return r;
}

function productMergeRun() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var r = pmScan_();
    if (r.problems.length) { Logger.log('หยุด ไม่ได้แก้อะไร: ' + r.problems.join(' | ')); return { ok: false, problems: r.problems }; }
    var ss = SpreadsheetApp.openById(SHEET_ID), sh = ss.getSheetByName('KLH DATA');
    var width = sh.getLastColumn(), now = new Date(), user = Session.getActiveUser().getEmail();
    var bk = ss.getSheetByName('PRODUCT_MERGE_BACKUP');
    if (!bk) {
      bk = ss.insertSheet('PRODUCT_MERGE_BACKUP');
      var head = ['MERGED_AT', 'BY', 'DROP_CODE', 'KEEP_CODE', 'FROM_ROW', 'FILLED_COLS', 'REPOINTED_CELLS']
        .concat(sh.getRange(1, 1, 1, width).getValues()[0]);
      bk.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
      bk.setFrozenRows(1);
    }
    // 1) สำรอง + เติมช่องว่าง + เปลี่ยนรหัสในชีตอื่น (ทำก่อนลบแถว เลขแถวยังไม่เลื่อน)
    var backup = [], delRows = [];
    r.pairs.forEach(function(p) {
      var dropRow = p.dropRows[0], keepRow = p.keepRows[0];
      var full = sh.getRange(dropRow, 1, 1, width).getValues()[0];
      p.fills.forEach(function(f) { sh.getRange(keepRow, f.c).setValue(full[f.c - 1]); });
      var moved = [];
      p.refs.forEach(function(a1) {
        var cut = a1.lastIndexOf('!'), s2 = ss.getSheetByName(a1.substring(0, cut));
        if (s2) { s2.getRange(a1.substring(cut + 1)).setValue(p.keep); moved.push(a1); }
      });
      backup.push([now, user, p.drop, p.keep, dropRow,
                   p.fills.map(function(f){ return f.col; }).join(','), moved.join(', ')].concat(full));
      delRows.push(dropRow);
    });
    bk.getRange(bk.getLastRow() + 1, 1, backup.length, backup[0].length).setValues(backup);
    // 2) ลบแถวรหัสซ้ำ จากล่างขึ้นบน
    delRows.sort(function(a, b) { return b - a; }).forEach(function(row) { sh.deleteRow(row); });
    SpreadsheetApp.flush();
    Logger.log('รวมเสร็จ ' + delRows.length + ' คู่ · สำรองไว้ที่ PRODUCT_MERGE_BACKUP');
    return { ok: true, merged: delRows.length };
  } finally {
    lock.releaseLock();
  }
}

// ── ปรับทุนซื้อ (คอลัมน์ I) ตามบิลล่าสุด — ผู้ใช้อนุมัติ 14 ธ.ค. 69 ─────────
var PM_COST = [  // [รหัส, ทุนเดิมที่ต้องเจอ, ทุนใหม่, ที่มา]
  ['ITEM-0621', 420.56, 443.93, 'บิลเพียวสแควร์ 331718 (22/10/69) 5,327.10 ÷ 12 ลัง (ซื้อ 10 แถม 2)'],
  ['ITEM-0622', 29.72, 31.15, 'บิลเพียวสแควร์ 331718 (22/10/69) 3,738.32 ÷ 120 ถุง (ซื้อ 10 ลัง แถม 2)']
];

function productCostApply() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.openById(SHEET_ID), s = ss.getSheetByName('KLH DATA'), h = ocrPriceHistSheet_(ss);
    var vals = s.getRange(1, 1, s.getLastRow(), 9).getValues();
    var now = new Date(), user = Session.getActiveUser().getEmail(), logs = [], skipped = [];
    PM_COST.forEach(function(c) {
      var rows = [];
      for (var i = 1; i < vals.length; i++) { if (pmCell_(vals[i][0]) === c[0]) { rows.push(i); } }
      if (rows.length !== 1) { skipped.push(c[0] + ' เจอ ' + rows.length + ' แถว'); return; }
      var i0 = rows[0], ov = Number(vals[i0][8]);
      if (Math.abs(ov - c[1]) > 0.005) { skipped.push(c[0] + ' ทุนตอนนี้ ' + vals[i0][8] + ' ไม่ใช่ ' + c[1]); return; }
      s.getRange(i0 + 1, 9).setValue(c[2]);
      s.getRange(i0 + 1, 25).setValue(now);
      var pct = Math.round((c[2] - ov) / ov * 1000) / 10;
      logs.push([now, c[0], pmCell_(vals[i0][1]), String(ov), c[2].toFixed(2), '', '', user, '',
                 'ทุนซื้อ (I) +' + pct + '% · ' + c[3]]);
    });
    if (logs.length) { h.getRange(h.getLastRow() + 1, 1, logs.length, 10).setValues(logs); }
    Logger.log('ปรับทุน ' + logs.length + ' ตัว' + (skipped.length ? ' · ข้าม: ' + skipped.join(' | ') : ''));
    return { ok: true, n: logs.length, skipped: skipped };
  } finally {
    lock.releaseLock();
  }
}

// ── ผู้ใช้อนุมัติในแชต 14 ธ.ค. 69 (รอบ 2) ────────────────────────────────────
//  1) จำชื่อในบิลสุขเกษม → ITEM-0611 (ทั้งชื่อที่ระบบอ่านได้ และชื่อที่พิมพ์จริงบนบิล)
//  2) ใส่เลขภาษีสุขเกษม (ถ้าช่องยังว่าง)
//  3) F&G: แก้ทุน I ให้เป็นฐานเดียวกับทุนเดิม (ราคาต่อถุงที่จ่ายเงิน ก่อนหักของแถม) 31.15 → 37.38
//  4) ทุนอ้างอิง Z/AA (ทุนจริงหลังหักแถม+VAT) ของ F&G และเอสที ให้เป็นทุนใหม่
//  5) ราคาขายตาม % กำไรเดิม (ราคาขาย ÷ ทุนอ้างอิงเดิม): F&G ปลีก 38 ส่ง 353 · เอสที ปลีก 53
function dataFixApproved20261214() {
  var out = [];
  ['ลิตเติ้ลมายองเนส 870 ก. (1x12 ถุง)', 'ลิลลี่มายองเนส 870 ก. (1x12 ถุง)'].forEach(function(nm) {
    out.push('alias ' + nm + ' → ' + JSON.stringify(ocrSaveProductAlias('VEND-088', nm, 'ITEM-0611')));
  });
  var ss = SpreadsheetApp.openById(SHEET_ID), sm = ss.getSheetByName('SUPPLIER_MASTER');
  var sv = sm.getDataRange().getValues(), cTax = sv[0].indexOf('TAX_ID');
  for (var i = 1; i < sv.length; i++) {
    if (String(sv[i][0]).trim() === 'VEND-088' && cTax >= 0) {
      if (String(sv[i][cTax]).trim() === '') { sm.getRange(i + 1, cTax + 1).setNumberFormat('@').setValue('0105524019308'); out.push('TAX_ID VEND-088 ใส่แล้ว'); }
      else { out.push('TAX_ID VEND-088 มีอยู่แล้ว: ' + sv[i][cTax]); }
    }
  }
  var s = ss.getSheetByName('KLH DATA'), a = s.getRange(1, 1, s.getLastRow(), 27).getValues(), rowOf = {};
  for (var j = 1; j < a.length; j++) { var bc = String(a[j][0]).trim(); if (bc === 'ITEM-0621' || bc === 'ITEM-0622') { rowOf[bc] = j; } }
  var h = ocrPriceHistSheet_(ss), now = new Date(), user = Session.getActiveUser().getEmail();
  var fg = rowOf['ITEM-0622'], st = rowOf['ITEM-0621'];
  if (fg && Math.abs(Number(a[fg][8]) - 31.15) < 0.005) {
    s.getRange(fg + 1, 9).setValue(37.38);
    h.appendRow([now, 'ITEM-0622', String(a[fg][1]), '31.15', '37.38', '', '', user, '',
      'แก้ฐานทุน: ต่อถุงที่จ่ายเงินก่อนหักแถม (3,738.32 ÷ 100 ถุง) ให้ตรงกับทุนเดิม 29.72 · ทุนจริงหลังหักแถม 10+2 รวม VAT 26.50 → 33.33/ถุง (+25.8%)']);
    out.push('F&G ทุน I 31.15 → 37.38');
  } else if (fg) { out.push('F&G ทุน I ตอนนี้ ' + a[fg][8] + ' ไม่ใช่ 31.15 → ข้าม'); }
  if (fg) { s.getRange(fg + 1, 26).setValue('ลัง 333.33'); s.getRange(fg + 1, 27).setValue(33.33); out.push('F&G ทุนอ้างอิง ลัง 265→333.33 · ถุง 26.50→33.33'); }
  if (st) { s.getRange(st + 1, 26).setValue('ลัง 475'); s.getRange(st + 1, 27).setValue(47.5); out.push('เอสที ทุนอ้างอิง ลัง 450→475 · ถุง 45→47.50'); }
  var list = [];
  if (fg) { list.push({ row: fg + 1, barcode: 'ITEM-0622', wNew: 38, uNew: 353 }); }
  if (st) { list.push({ row: st + 1, barcode: 'ITEM-0621', wNew: 53, uNew: 0 }); }
  out.push('ราคาขาย ' + JSON.stringify(ocrApplySellPrices(list, 'ตาม % กำไรเดิม · บิลเพียวสแควร์ 331718')));
  Logger.log(out.join('\n'));
  return out;
}

// ── ผู้ใช้อนุมัติในแชต 14 ธ.ค. 69 ("แน่นอน คุณต้องปรับเลย"): เพียวสแควร์ 3 ตัวที่ทุนขึ้นจากบิล ต.ค. 69 ──
// ทุนจริง = ยอดชุด × 1.07 ÷ 120 ถุง (10 ลังแถม 2) · ราคาขาย = ราคาที่เครื่องขายคิดตอนนี้ × ทุนจริงใหม่ ÷ ทุนจริงเดิม (ปัดขึ้น)
function pureSquareApply20261214() {
  var plan = [
    { bc: 'ITEM-0628', oldI: 607.48, I: 700.94, Z: 750,    AA: 75,    w: 79, u: 791, why: 'บิล 22 ต.ค. 69 ชุด 10แถม2 8,411.22 → 700.94/ลัง เฉลี่ยรวมแถม (ทุนเดิมไม่มีแถม) · ทุนจริง 650→750/ลัง' },
    { bc: 'ITEM-0625', oldI: 700.94, I: 794.39, Z: 708.33, AA: 70.83, w: 80, u: 726, why: 'บิล 29 ต.ค. 69 ชุด 10แถม2 7,943.93 ÷ 10 ลังที่จ่าย (ฐานเดียวกับ 700.94 = 7,009.35÷10) · ทุนจริง 625→708.33/ลัง' },
    { bc: 'ITEM-0624', oldI: 700.94, I: 934.58, Z: 833.33, AA: 83.33, w: 88, u: 863, why: 'บิล 22 ต.ค. 69 ชุด 10แถม2 9,345.79 ÷ 10 ลังที่จ่าย · ทุนจริง 666.67→833.33/ลัง' }
  ];
  var s = klhDataSheet_(), v = s.getRange(1, 1, s.getLastRow(), 27).getValues();
  var h = ocrPriceHistSheet_(SpreadsheetApp.openById(SHEET_ID)), now = new Date(), out = [], sell = [], hist = [];
  plan.forEach(function(p) {
    for (var i = 1; i < v.length; i++) {
      if (String(v[i][0]).trim() !== p.bc) { continue; }
      var row = i + 1;
      if (Math.abs(spNum_(v[i][8]) - p.oldI) > 0.01) { out.push(p.bc + ' ข้าม: ทุนตอนนี้ ' + v[i][8] + ' ไม่ใช่ ' + p.oldI); return; }
      s.getRange(row, 9).setValue(p.I);
      s.getRange(row, 25).setValue(now);
      s.getRange(row, 26).setValue(laNumTxt_(v[i][25], p.Z));
      s.getRange(row, 27).setValue(laNumTxt_(v[i][26], p.AA));
      hist.push([now, p.bc, String(v[i][1]), String(v[i][8]), p.I.toFixed(2), '', '', Session.getActiveUser().getEmail(), 'KLH', 'ทุนซื้อ (I) ' + p.why]);
      sell.push({ row: row, barcode: p.bc, wNew: p.w, uNew: p.u });
      out.push(p.bc + ' ' + v[i][1] + ' ทุน ' + v[i][8] + '→' + p.I + ' · Z ' + v[i][25] + '→' + p.Z + ' · AA ' + v[i][26] + '→' + p.AA);
      return;
    }
    out.push(p.bc + ' ไม่พบ');
  });
  if (hist.length) { h.getRange(h.getLastRow() + 1, 1, hist.length, 10).setValues(hist); }
  if (sell.length) { out.push('ราคาขาย ' + JSON.stringify(ocrApplySellPrices(sell, 'ตาม % กำไรเดิม · บิลเพียวสแควร์ ต.ค. 69'))); }
  Logger.log(out.join('\n'));
  return out;
}
