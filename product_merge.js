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
