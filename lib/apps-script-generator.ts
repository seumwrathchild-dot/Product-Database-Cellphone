import { activationFields, fields, replacementFields } from "./fields";
import type { ReleaseDateRow } from "./release-dates";
import { DEFAULT_SNAPSHOT_FILENAME } from "./report-snapshot";

export type AppsScriptConfigInput = {
  repairFolderId: string | null;
  activationFolderId: string | null;
  replacementFolderId: string | null;
  snapshotFolderId: string | null;
  snapshotFileName?: string;
  runHour?: number;
  releaseDates: ReleaseDateRow[];
};

export function generateNightlyAppsScript(input: AppsScriptConfigInput): string {
  const repairId = input.repairFolderId || "PASTE_REPAIR_FOLDER_ID_HERE";
  const activationId = input.activationFolderId || "PASTE_ACTIVATION_FOLDER_ID_HERE";
  const replacementId = input.replacementFolderId || "";
  const snapshotId = input.snapshotFolderId || "PASTE_SEPARATE_SNAPSHOT_FOLDER_ID_HERE";
  const snapshotFileName =
    input.snapshotFileName?.trim() || "product-database-recent-snapshot.json";
  const runHour =
    typeof input.runHour === "number" && Number.isInteger(input.runHour) && input.runHour >= 0 && input.runHour <= 23
      ? input.runHour
      : 2;

  const releasedEntries = input.releaseDates
    .filter((row) => row.releaseDate !== null)
    .map((row) => ({
      model: row.model,
      releaseDate: row.releaseDate,
      phoneType: row.phoneType ?? null,
    }));

  const repairFieldsJson = JSON.stringify(fields);
  const activationFieldsJson = JSON.stringify(activationFields);
  const replacementFieldsJson = JSON.stringify(replacementFields);
  const releaseDatesJson = JSON.stringify(releasedEntries, null, 2);

  return `/**
 * Product Database — Nightly Report Snapshot Builder (Google Apps Script)
 *
 * SETUP (one time):
 * 1. Go to https://script.google.com and click "New project".
 * 2. Delete the default code, paste this entire file, and press Ctrl+S / Cmd+S.
 * 3. In the left sidebar, click "+" next to "Services", select "Drive API" (v3), and click "Add".
 * 4. Choose "buildAndSaveReportSnapshot" from the top toolbar and click "Run" once to authorize and test.
 * 5. Choose "setupNightlyTrigger" and click "Run" once to schedule automatic nightly updates while your PC is off.
 *
 * The finished JSON snapshot is saved ONLY in your separate Snapshot folder so your
 * Repair, Activation, and Replacement folders stay untouched.
 */

const CONFIG = {
  REPAIR_FOLDER_ID: ${JSON.stringify(repairId)},
  ACTIVATION_FOLDER_ID: ${JSON.stringify(activationId)},
  REPLACEMENT_FOLDER_ID: ${JSON.stringify(replacementId)},
  SNAPSHOT_FOLDER_ID: ${JSON.stringify(snapshotId)},
  SNAPSHOT_FILE_NAME: ${JSON.stringify(snapshotFileName)},
  RUN_HOUR: ${runHour}, // 0-23 in your Apps Script project timezone (2 = 2:00 AM nightly)
  MONTHS_TO_SCAN: 2, // 2 = current month + previous month only (skips loose root files)
};

// Exported from your Product Database Release Dates table:
const RELEASE_DATES = ${releaseDatesJson};

const REPAIR_FIELDS = ${repairFieldsJson};
const ACTIVATION_FIELDS = ${activationFieldsJson};
const REPLACEMENT_FIELDS = ${replacementFieldsJson};

const HEADER_ALIASES = {
  sr_no: ["SR Number", "Service Request No"],
  barcode: ["IMEI", "Barcode 1", "IMEI 1"],
  created_date: ["Creation Date"],
  barcode_1: ["BarCode", "IMEI", "IMEI 1"],
  barcode_2: ["IMEI 2"],
  registration_date: ["Activation Date"],
  orders: ["Order", "Order No", "Order Number"],
  grade_fault: ["Garde Fault"],
  new_imei: ["New Barcode", "Replacement IMEI"],
};

const ID_KEYS = { sr_no: true, barcode: true, barcode_1: true, barcode_2: true, phone_number: true, new_imei: true };

function setupNightlyTrigger() {
  removeNightlyTriggers();
  ScriptApp.newTrigger("buildAndSaveReportSnapshot")
    .timeBased()
    .everyDays(1)
    .atHour(CONFIG.RUN_HOUR)
    .create();
  Logger.log("Scheduled nightly snapshot trigger at hour " + CONFIG.RUN_HOUR + ":00.");
}

function removeNightlyTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "buildAndSaveReportSnapshot") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function buildAndSaveReportSnapshot() {
  if (typeof Drive === "undefined" || !Drive.Files) {
    throw new Error('Enable the "Drive API" service first: in Apps Script sidebar, click "+" next to Services -> Drive API -> Add.');
  }
  validateFolderSeparation_();

  const startedAt = new Date().toISOString();
  Logger.log("Starting nightly snapshot build at " + startedAt);

  const repairs = CONFIG.REPAIR_FOLDER_ID && !isPlaceholder_(CONFIG.REPAIR_FOLDER_ID)
    ? loadKindFromFolder_(CONFIG.REPAIR_FOLDER_ID, "repair", REPAIR_FIELDS)
    : [];
  const activations = CONFIG.ACTIVATION_FOLDER_ID && !isPlaceholder_(CONFIG.ACTIVATION_FOLDER_ID)
    ? loadKindFromFolder_(CONFIG.ACTIVATION_FOLDER_ID, "activation", ACTIVATION_FIELDS)
    : [];
  const replacements = CONFIG.REPLACEMENT_FOLDER_ID && !isPlaceholder_(CONFIG.REPLACEMENT_FOLDER_ID)
    ? loadKindFromFolder_(CONFIG.REPLACEMENT_FOLDER_ID, "replacement", REPLACEMENT_FIELDS)
    : [];

  Logger.log(
    "Loaded rows — Repairs: " + repairs.length +
    ", Activations: " + activations.length +
    ", Replacements: " + replacements.length
  );

  // 1. Append replacements into repairs (keeping replacement_id so Model Summary separates them).
  let nextRepairId = repairs.length + 1;
  for (let i = 0; i < replacements.length; i++) {
    const repl = replacements[i];
    const appended = {
      seqId: nextRepairId++,
      source_path: repl.source_path,
      source_row: repl.source_row,
      imported_at: startedAt,
      replacement_id: repl.seqId,
      modelKey: asciiLowerTrim_(repl.model, 300),
      barcodeKey: asciiLowerTrim_(repl.barcode, 256),
      srNoTrimmed: trimBounded_(repl.sr_no, 256),
    };
    for (let f = 0; f < REPAIR_FIELDS.length; f++) {
      const k = REPAIR_FIELDS[f][0];
      appended[k] = repl[k] !== undefined ? repl[k] : null;
    }
    repairs.push(appended);
  }

  // 2. Build Release Date map.
  const releaseMap = {};
  for (let i = 0; i < RELEASE_DATES.length; i++) {
    const item = RELEASE_DATES[i];
    if (!item || !item.model || !item.releaseDate) continue;
    const key = asciiLowerTrim_(item.model, 200);
    if (!key) continue;
    releaseMap[key] = {
      model: String(item.model).trim(),
      modelKey: key,
      releaseDate: String(item.releaseDate).trim(),
      phoneType: item.phoneType || null,
    };
  }

  // 3. Merge FIRST repair per barcode into activations & compute slots.
  const firstRepairByBarcode = {};
  for (let i = 0; i < repairs.length; i++) {
    const r = repairs[i];
    if (!r.barcodeKey) continue;
    if (!firstRepairByBarcode[r.barcodeKey]) {
      firstRepairByBarcode[r.barcodeKey] = r;
    }
  }

  for (let i = 0; i < activations.length; i++) {
    const act = activations[i];
    const matched = act.barcodeKey ? firstRepairByBarcode[act.barcodeKey] || null : null;
    act.matched_repair = matched;
    const effectiveModel = matched ? matched.model : act.model;
    const effectiveKey = effectiveModel ? asciiLowerTrim_(effectiveModel, 200) : "";
    const release = effectiveKey && releaseMap[effectiveKey] ? releaseMap[effectiveKey].releaseDate : null;
    const created = matched ? resolveRepairCreatedDate_(matched.created_date, matched.sr_no) : null;
    const slots = calculateSlots_(release, act.registration_date, created);
    act.activation_slot = slots.activation_slot;
    act.repair_slot = slots.repair_slot;
    act.age_slot = slots.age_slot;
  }

  // 4. Build ReportSnapshotV1 JSON.
  const finishedAt = new Date().toISOString();
  const snapshot = buildSnapshotObject_(releaseMap, repairs, activations, replacements, finishedAt);

  // 5. Save JSON inside the SEPARATE Snapshot folder.
  const savedFile = saveJsonToSeparateFolder_(
    CONFIG.SNAPSHOT_FOLDER_ID,
    CONFIG.SNAPSHOT_FILE_NAME,
    JSON.stringify(snapshot)
  );
  Logger.log(
    "Snapshot saved to separate folder: " + savedFile.getName() +
    " (" + savedFile.getSize() + " bytes, " + snapshot.models.length + " models)"
  );
}

function isPlaceholder_(value) {
  return !value || String(value).indexOf("PASTE_") === 0;
}

function validateFolderSeparation_() {
  if (isPlaceholder_(CONFIG.SNAPSHOT_FOLDER_ID)) {
    throw new Error("Set CONFIG.SNAPSHOT_FOLDER_ID to your separate Google Drive snapshot folder ID.");
  }
  const sourceIds = [
    CONFIG.REPAIR_FOLDER_ID,
    CONFIG.ACTIVATION_FOLDER_ID,
    CONFIG.REPLACEMENT_FOLDER_ID,
  ].filter(function (id) { return id && !isPlaceholder_(id); });

  for (let i = 0; i < sourceIds.length; i++) {
    if (sourceIds[i] === CONFIG.SNAPSHOT_FOLDER_ID) {
      throw new Error("SNAPSHOT_FOLDER_ID must be a separate folder from Repair, Activation, and Replacement folders.");
    }
  }
}

function saveJsonToSeparateFolder_(folderId, fileName, jsonText) {
  const folder = DriveApp.getFolderById(folderId);
  const existing = folder.getFilesByName(fileName);
  if (existing.hasNext()) {
    const file = existing.next();
    file.setContent(jsonText);
    return file;
  }
  return folder.createFile(fileName, jsonText, "application/json");
}

function normalizeHeader_(value) {
  return String(value == null ? "" : value).trim().toLowerCase().replace(/[\\s_-]+/g, "");
}

function asciiLowerTrim_(value, maxLen) {
  const s = String(value == null ? "" : value).trim().toLowerCase();
  return s.length <= maxLen ? s : s.slice(0, maxLen);
}

function trimBounded_(value, maxLen) {
  const s = String(value == null ? "" : value).trim();
  return s.length <= maxLen ? s : s.slice(0, maxLen);
}

function mapColumns_(row, fieldList) {
  const headers = (row || []).map(normalizeHeader_);
  return fieldList.map(function (entry) {
    const key = entry[0];
    const label = entry[1];
    const aliases = HEADER_ALIASES[key] || [];
    const candidates = [label].concat(aliases).map(normalizeHeader_);
    for (let i = 0; i < headers.length; i++) {
      if (candidates.indexOf(headers[i]) >= 0) return i;
    }
    return -1;
  });
}

function formatCell_(rawVal, displayVal, key, tz) {
  if (rawVal === "" || rawVal === null || rawVal === undefined) return null;
  if (Object.prototype.toString.call(rawVal) === "[object Date]" && !isNaN(rawVal.getTime())) {
    const hasTime = rawVal.getHours() !== 0 || rawVal.getMinutes() !== 0 || rawVal.getSeconds() !== 0;
    return Utilities.formatDate(rawVal, tz, hasTime ? "yyyy-MM-dd HH:mm:ss" : "yyyy-MM-dd");
  }
  if (typeof rawVal === "number" && ID_KEYS[key]) {
    const disp = String(displayVal || "").trim();
    if (/^\\d+$/.test(disp)) return disp;
  }
  const str = String(rawVal).trim();
  return str || null;
}

function getTargetMonthTargets_(monthsCount, tz) {
  const monthNames = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];
  const now = new Date();
  const year = Number(Utilities.formatDate(now, tz, "yyyy"));
  const monthIndex = Number(Utilities.formatDate(now, tz, "M")) - 1;
  const years = {};
  const labels = {};
  const count = Math.max(1, Number(monthsCount) || 2);
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(year, monthIndex - i, 1));
    const y = String(d.getUTCFullYear());
    const mName = monthNames[d.getUTCMonth()];
    years[y] = true;
    labels[y + "/" + mName + " " + y] = true;
  }
  return { years: years, labels: labels };
}

function collectWorkbookFiles_(rootFolderId) {
  const root = DriveApp.getFolderById(rootFolderId);
  const rootName = root.getName();
  const tz = Session.getScriptTimeZone() || "UTC";
  const targets = getTargetMonthTargets_(CONFIG.MONTHS_TO_SCAN, tz);
  const collected = [];

  // Only scan matching <Year> subfolders (skips loose files in root folder).
  const subs = root.getFolders();
  while (subs.hasNext()) {
    const sub = subs.next();
    const subName = sub.getName().trim();
    if (!targets.years[subName]) continue;
    const files = sub.getFiles();
    while (files.hasNext()) {
      const file = files.next();
      const name = file.getName();
      if (name.indexOf("~$") === 0) continue;
      const mime = file.getMimeType();
      const isSheet = mime === MimeType.GOOGLE_SHEETS;
      const isExcel = /\\.(xlsx|xlsm|xlsb|xls)$/i.test(name);
      if (!isSheet && !isExcel) continue;
      const baseName = name.replace(/\\.(xlsx|xlsm|xlsb|xls)$/i, "").trim().toLowerCase().replace(/\\s+/g, " ");
      if (!targets.labels[subName + "/" + baseName]) continue;
      collected.push({ file: file, isSheet: isSheet, path: rootName + "/" + subName + "/" + name, nameLower: name.toLowerCase() });
    }
  }
  collected.sort(function (a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0; });
  Logger.log("Matched files in " + rootName + ": " + (collected.length ? collected.map(function (x) { return x.path; }).join(", ") : "(none)"));
  return collected;
}

function convertExcelToTempSheet_(fileId, name) {
  const resource = { name: "__tmp_" + name, mimeType: MimeType.GOOGLE_SHEETS };
  try {
    const copied = Drive.Files.copy(resource, fileId, { supportsAllDrives: true });
    return copied.id;
  } catch (e) {
    // Fallback for Drive API v2 if selected in Services.
    const copiedV2 = Drive.Files.copy({ title: "__tmp_" + name, mimeType: MimeType.GOOGLE_SHEETS }, fileId, { supportsAllDrives: true });
    return copiedV2.id;
  }
}

function loadKindFromFolder_(folderId, kind, fieldList) {
  const files = collectWorkbookFiles_(folderId);
  const dedup = {};
  const records = [];
  const tz = Session.getScriptTimeZone() || "UTC";
  const now = new Date().toISOString();
  let seqId = 1;

  for (let i = 0; i < files.length; i++) {
    const item = files[i];
    let tempId = null;
    try {
      const sheetId = item.isSheet ? item.file.getId() : (tempId = convertExcelToTempSheet_(item.file.getId(), item.file.getName()));
      const ss = SpreadsheetApp.openById(sheetId);
      const parsed = readWorkbookSpreadsheet_(ss, kind, fieldList, tz);
      if (!parsed) continue;

      for (let r = 0; r < parsed.rows.length; r++) {
        const entry = parsed.rows[r];
        const sig = item.nameLower + "\\u0000" + JSON.stringify(entry.cells);
        if (dedup[sig]) continue;
        dedup[sig] = true;

        const rec = {
          seqId: seqId++,
          source_path: item.path,
          source_sheet: parsed.sheetName,
          source_row: entry.sourceRow,
          imported_at: now,
          replacement_id: null,
        };
        for (let c = 0; c < fieldList.length; c++) {
          rec[fieldList[c][0]] = entry.cells[c];
        }
        rec.modelKey = asciiLowerTrim_(rec.model, 300);
        if (kind === "repair") {
          rec.barcodeKey = asciiLowerTrim_(rec.barcode, 256);
          rec.srNoTrimmed = trimBounded_(rec.sr_no, 256);
        } else if (kind === "activation") {
          rec.barcodeKey = asciiLowerTrim_(rec.barcode_1, 256);
          rec.orderKey = asciiLowerTrim_(rec.orders, 300);
        }
        records.push(rec);
      }
    } catch (err) {
      Logger.log("Skipped " + item.path + ": " + err.message);
    } finally {
      if (tempId) {
        try { DriveApp.getFileById(tempId).setTrashed(true); } catch (ignore) {}
      }
    }
  }
  return records;
}

function readWorkbookSpreadsheet_(ss, kind, fieldList, tz) {
  const sheets = ss.getSheets();
  if (!sheets.length) return null;

  let targetSheet = sheets[0];
  let headerIndex = 0;
  let columns = null;
  let rawValues = null;
  let displayValues = null;

  if (kind === "replacement") {
    const modelIdx = fieldList.findIndex(function (f) { return f[0] === "model"; });
    const srIdx = fieldList.findIndex(function (f) { return f[0] === "sr_no"; });
    const bcIdx = fieldList.findIndex(function (f) { return f[0] === "barcode"; });
    let found = false;
    for (let s = 0; s < sheets.length && !found; s++) {
      const range = sheets[s].getDataRange();
      const vals = range.getValues();
      const limit = Math.min(80, vals.length);
      for (let r = 0; r < limit; r++) {
        const cols = mapColumns_(vals[r], fieldList);
        if (cols[modelIdx] >= 0 && (cols[srIdx] >= 0 || cols[bcIdx] >= 0)) {
          targetSheet = sheets[s];
          headerIndex = r;
          columns = cols;
          rawValues = vals;
          displayValues = range.getDisplayValues();
          found = true;
          break;
        }
      }
    }
    if (!found) return null;
  } else {
    const range = targetSheet.getDataRange();
    rawValues = range.getValues();
    displayValues = range.getDisplayValues();
    if (!rawValues.length) return null;
    if (kind === "activation") {
      headerIndex = rawValues.findIndex(function (row) {
        return row.some(function (cell) { return normalizeHeader_(cell) !== ""; });
      });
      if (headerIndex < 0) return null;
    }
    columns = mapColumns_(rawValues[headerIndex], fieldList);
  }

  const rows = [];
  for (let r = headerIndex + 1; r < rawValues.length; r++) {
    const row = rawValues[r];
    const dispRow = displayValues[r];
    let hasAny = false;
    const cells = new Array(fieldList.length);
    for (let c = 0; c < fieldList.length; c++) {
      const col = columns[c];
      const val = col < 0 ? null : formatCell_(row[col], dispRow[col], fieldList[c][0], tz);
      cells[c] = val;
      if (val !== null) hasAny = true;
    }
    if (hasAny) rows.push({ sourceRow: r + 1, cells: cells });
  }

  return { sheetName: targetSheet.getName(), rows: rows };
}

// --- Date Resolution & Slot Calculation (exact match with web app) ---
function isIsoCalendarDate_(value) {
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(value)) return false;
  const parts = value.split("-").map(Number);
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return d.getUTCFullYear() === parts[0] && d.getUTCMonth() === parts[1] - 1 && d.getUTCDate() === parts[2];
}

function pad2_(n) { return String(n).padStart(2, "0"); }

function importedCalendarDate_(value) {
  const months = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  const ts = "(?:[ T](?:[01]?\\\\d|2[0-3]):[0-5]\\\\d(?::[0-5]\\\\d(?:\\\\.\\\\d+)?)?(?:\\\\s?(?:AM|PM|Z|[+-]\\\\d{2}:?\\\\d{2}))?)?";
  let m = value.match(new RegExp("^(\\\\d{4}-\\\\d{2}-\\\\d{2})" + ts + "$", "i"));
  if (m) return isIsoCalendarDate_(m[1]) ? m[1] : null;
  m = value.match(new RegExp("^(\\\\d{1,2})([/-])(\\\\d{1,2})\\\\2(\\\\d{4})" + ts + "$", "i"));
  if (m) {
    const d = m[4] + "-" + pad2_(m[3]) + "-" + pad2_(m[1]);
    return isIsoCalendarDate_(d) ? d : null;
  }
  m = value.match(new RegExp("^(\\\\d{1,2})[- ]([a-z]{3})[- ](\\\\d{4}|\\\\d{2})" + ts + "$", "i"));
  if (!m) return null;
  const mo = months.indexOf(m[2].toLowerCase()) + 1;
  const yr = m[3].length === 2 ? "20" + m[3] : m[3];
  const d = yr + "-" + pad2_(mo) + "-" + pad2_(m[1]);
  return isIsoCalendarDate_(d) ? d : null;
}

function resolveRepairCreatedDate_(imported, srNo) {
  const original = String(imported || "").trim();
  if (importedCalendarDate_(original)) return original;
  const digits = String(srNo || "").trim().replace(/[^0-9]/g, "");
  if (digits.length !== 10 && digits.length !== 11) return null;
  const dayDigits = digits.length === 10 ? 1 : 2;
  const day = pad2_(digits.slice(0, dayDigits));
  const month = digits.slice(dayDigits, dayDigits + 2);
  const year = "20" + digits.slice(dayDigits + 2, dayDigits + 4);
  const date = year + "-" + month + "-" + day;
  return isIsoCalendarDate_(date) ? date : null;
}

function parseSlotDate_(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const timeMatch = text.match(/[ T]([01]?\\d|2[0-3]):([0-5]\\d)(?::([0-5]\\d(?:\\.\\d+)?))?(?:\\s?(AM|PM|Z|[+-]\\d{2}:?\\d{2}))?$/i);
  const dateText = timeMatch ? text.slice(0, timeMatch.index).trim() : text;
  let date = importedCalendarDate_(dateText);
  if (!date) {
    const yf = dateText.match(/^(\\d{4})[/-](\\d{1,2})[/-](\\d{1,2})$/);
    if (yf) date = yf[1] + "-" + pad2_(yf[2]) + "-" + pad2_(yf[3]);
    else {
      const mf = dateText.match(/^(\\d{1,2})([/-])(\\d{1,2})\\2(\\d{4})$/);
      if (mf && Number(mf[3]) > 12) date = mf[4] + "-" + pad2_(mf[1]) + "-" + pad2_(mf[3]);
    }
    if (!date || !isIsoCalendarDate_(date)) return null;
  }
  const parts = date.split("-").map(Number);
  if (!timeMatch) return { year: parts[0], month: parts[1], day: parts[2], seconds: 0 };
  let hours = Number(timeMatch[1]);
  const period = timeMatch[4] ? timeMatch[4].toUpperCase() : "";
  if (period === "AM" || period === "PM") {
    if (hours < 1 || hours > 12) return null;
    hours = (hours % 12) + (period === "PM" ? 12 : 0);
  }
  return {
    year: parts[0],
    month: parts[1],
    day: parts[2],
    seconds: hours * 3600 + Number(timeMatch[2]) * 60 + Number(timeMatch[3] || 0),
  };
}

function compareSlotDates_(a, b) {
  return a.year - b.year || a.month - b.month || a.day - b.day || a.seconds - b.seconds;
}

function monthsCeil_(start, end) {
  if (compareSlotDates_(end, start) < 0) return 1;
  const months = (end.year - start.year) * 12 + end.month - start.month;
  const anniversary = Math.min(start.day, new Date(Date.UTC(end.year, end.month, 0)).getUTCDate());
  const past = end.day > anniversary || (end.day === anniversary && end.seconds > start.seconds);
  return Math.max(1, months + (past ? 1 : 0));
}

function calculateSlots_(releaseDate, registrationDate, createdDate) {
  const rel = parseSlotDate_(releaseDate);
  const reg = parseSlotDate_(registrationDate);
  const cre = parseSlotDate_(createdDate);
  return {
    activation_slot: rel && reg ? monthsCeil_(rel, reg) + "m" : null,
    repair_slot: rel && cre ? monthsCeil_(rel, cre) + "m Repair" : null,
    age_slot: reg && cre && compareSlotDates_(cre, reg) >= 0 ? monthsCeil_(reg, cre) + "m" : null,
  };
}

// --- Snapshot Aggregation (exact ReportSnapshotV1 schema) ---
function slotMonth_(slot) {
  const m = slot ? String(slot).match(/^([1-9]\\d*)m$/) : null;
  return m ? Number(m[1]) : null;
}

function buildHandsetAgeReportForModel_(activations, grouping) {
  const byOrder = grouping === "order";
  const totals = {};
  const totalsOrder = [];
  const cohorts = {};
  const cohortOrder = [];
  let lastMonth = 1;

  for (let i = 0; i < activations.length; i++) {
    const row = activations[i];
    if (!byOrder && row.activation_slot === null) continue;
    const groupKey = byOrder ? String(row.orders || "").trim() : row.activation_slot;
    if (totals[groupKey] === undefined) {
      totals[groupKey] = 0;
      totalsOrder.push(groupKey);
    }
    totals[groupKey]++;

    const ageSlot = row.matched_repair ? row.age_slot : null;
    const ageMonth = slotMonth_(ageSlot);
    if (byOrder && ageMonth !== null && ageMonth > lastMonth) lastMonth = ageMonth;

    const group = byOrder ? groupKey : slotMonth_(groupKey);
    if (group === null || group === "") continue;
    const key = typeof group === "string" ? group.toLowerCase() : String(group);
    if (!cohorts[key]) {
      cohorts[key] = { group: group, activated: 0, repairs: {} };
      cohortOrder.push(key);
    }
    if (cohorts[key].group !== group) continue;
    cohorts[key].activated++;
    if (ageMonth !== null) {
      cohorts[key].repairs[ageMonth] = (cohorts[key].repairs[ageMonth] || 0) + 1;
      if (ageMonth > lastMonth) lastMonth = ageMonth;
    }
  }

  let list = cohortOrder.map(function (k) { return cohorts[k]; });
  if (!byOrder) list.sort(function (a, b) { return Number(a.group) - Number(b.group); });

  return {
    report: {
      lastMonth: lastMonth,
      cohorts: list.map(function (c) {
        return typeof c.group === "number"
          ? { activationMonth: c.group, activated: c.activated, repairs: c.repairs }
          : { order: c.group, activated: c.activated, repairs: c.repairs };
      }),
    },
    groupTotals: totalsOrder.map(function (k) { return [k, totals[k]]; }),
  };
}

function extractLabels_(text, kind) {
  if (!text || !String(text).trim()) return [];
  const out = [];
  if (kind === "problems") {
    const parts = String(text).split(",");
    for (let i = 0; i < parts.length; i++) {
      const tok = parts[i].trim();
      if (!tok) continue;
      const idx = tok.indexOf("_");
      out.push(idx > 0 ? tok.slice(0, idx) : tok);
    }
  } else {
    const parts = String(text).split("),");
    for (let i = 0; i < parts.length; i++) {
      const tok = parts[i].trim();
      if (!tok) continue;
      out.push(tok.endsWith(")") ? tok : tok + ")");
    }
  }
  return out;
}

function computeRankings_(repairs, kind) {
  const groups = {};
  for (let i = 0; i < repairs.length; i++) {
    const srKey = repairs[i].srNoTrimmed.toLowerCase();
    if (!srKey) continue;
    const labels = extractLabels_(kind === "problems" ? repairs[i].problems : repairs[i].used_spare_parts, kind);
    for (let j = 0; j < labels.length; j++) {
      const label = labels[j];
      if (!label) continue;
      const key = label.toLowerCase();
      if (!groups[key]) groups[key] = { label: label, srs: {} };
      if (label < groups[key].label) groups[key].label = label;
      groups[key].srs[srKey] = true;
    }
  }
  return Object.keys(groups)
    .map(function (k) { return { label: groups[k].label, count: Object.keys(groups[k].srs).length }; })
    .sort(function (a, b) {
      if (b.count !== a.count) return b.count - a.count;
      const al = a.label.toLowerCase();
      const bl = b.label.toLowerCase();
      return al < bl ? -1 : al > bl ? 1 : a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
    })
    .slice(0, 10);
}

function pickReplacementFieldsObj_(r) {
  const out = {};
  for (let i = 0; i < REPLACEMENT_FIELDS.length; i++) {
    const k = REPLACEMENT_FIELDS[i][0];
    out[k] = r[k] !== undefined ? r[k] : null;
  }
  return out;
}

function buildSnapshotObject_(releaseMap, repairs, activations, replacements, finishedAt) {
  const actByModel = {};
  const repByModel = {};
  const replByModel = {};

  for (let i = 0; i < activations.length; i++) {
    const k = activations[i].modelKey;
    if (!k) continue;
    (actByModel[k] = actByModel[k] || []).push(activations[i]);
  }
  for (let i = 0; i < repairs.length; i++) {
    const k = repairs[i].modelKey;
    if (!k) continue;
    (repByModel[k] = repByModel[k] || []).push(repairs[i]);
  }
  for (let i = 0; i < replacements.length; i++) {
    const k = replacements[i].modelKey;
    if (!k) continue;
    (replByModel[k] = replByModel[k] || []).push(replacements[i]);
  }

  const releasedList = Object.keys(releaseMap)
    .map(function (k) { return releaseMap[k]; })
    .sort(function (a, b) {
      const al = a.model.toLowerCase();
      const bl = b.model.toLowerCase();
      return al < bl ? -1 : al > bl ? 1 : a.modelKey < b.modelKey ? -1 : a.modelKey > b.modelKey ? 1 : 0;
    });

  const yearsSet = {};
  const models = releasedList.map(function (entry) {
    yearsSet[entry.releaseDate.slice(0, 4)] = true;
    const mk = entry.modelKey;
    const mAct = actByModel[mk] || [];
    const mRep = repByModel[mk] || [];
    const mRepl = replByModel[mk] || [];
    const nonReplRepairs = mRep.filter(function (r) { return r.replacement_id === null; });
    const srRepairs = mRep.filter(function (r) { return r.srNoTrimmed !== ""; });

    const distinctBarcodes = {};
    const matchedTuples = [];
    for (let i = 0; i < mAct.length; i++) {
      const a = mAct[i];
      if (a.barcodeKey) distinctBarcodes[a.barcodeKey] = true;
      if (a.matched_repair) {
        const mr = a.matched_repair;
        matchedTuples.push([
          a.activation_slot,
          String(a.orders || "").trim(),
          a.age_slot,
          asciiLowerTrim_(mr.model, 200) === a.modelKey ? 1 : 0,
          mr.sr_no && String(mr.sr_no).trim() !== "" ? 1 : 0,
          mr.problems || null,
          mr.used_spare_parts || null,
        ]);
      }
    }

    const byMonth = buildHandsetAgeReportForModel_(mAct, "month");
    const byOrder = buildHandsetAgeReportForModel_(mAct, "order");

    const combined = [];
    for (let i = 0; i < nonReplRepairs.length; i++) {
      const r = nonReplRepairs[i];
      const sortDate = (String(r.created_date || "").trim() || String(r.qc_end_date || "").trim()).slice(0, 40);
      const detail = pickReplacementFieldsObj_(r);
      detail.id = r.seqId;
      detail.record_type = "Repair";
      detail.source_path = r.source_path;
      detail.source_sheet = null;
      detail.source_row = r.source_row;
      detail.imported_at = r.imported_at;
      combined.push({ sortDate: sortDate, kind: 0, id: r.seqId, row: detail });
    }
    for (let i = 0; i < mRepl.length; i++) {
      const r = mRepl[i];
      const sortDate = (
        String(r.created_date || "").trim() ||
        String(r.action_date || "").trim() ||
        String(r.product_receive_date || "").trim()
      ).slice(0, 40);
      const detail = pickReplacementFieldsObj_(r);
      detail.id = r.seqId;
      detail.record_type = "Replacement";
      detail.source_path = r.source_path;
      detail.source_sheet = r.source_sheet;
      detail.source_row = r.source_row;
      detail.imported_at = r.imported_at;
      combined.push({ sortDate: sortDate, kind: 1, id: r.seqId, row: detail });
    }
    combined.sort(function (a, b) {
      if (a.sortDate !== b.sortDate) return a.sortDate > b.sortDate ? -1 : 1;
      if (b.kind !== a.kind) return b.kind - a.kind;
      return b.id - a.id;
    });

    return {
      model: entry.model,
      modelKey: mk,
      releaseDate: entry.releaseDate,
      phoneType: entry.phoneType,
      activated: mAct.length,
      repairs: nonReplRepairs.length,
      replacements: mRepl.length,
      handsetAgeByMonth: byMonth.report,
      handsetAgeByOrder: byOrder.report,
      activationBarcodeTotal: Object.keys(distinctBarcodes).length,
      srTotal: srRepairs.length,
      problems: computeRankings_(srRepairs, "problems"),
      parts: computeRankings_(srRepairs, "parts"),
      activationGroupTotalsByMonth: byMonth.groupTotals,
      activationGroupTotalsByOrder: byOrder.groupTotals,
      matchedRepairActivations: matchedTuples,
      returnRows: combined.map(function (x) { return x.row; }),
    };
  });

  const years = Object.keys(yearsSet).sort(function (a, b) { return b.localeCompare(a); });

  return {
    schemaVersion: 1,
    generatedAt: finishedAt,
    generatedBy: "google-apps-script",
    slotsUpdatedAt: finishedAt,
    sourceCounts: {
      repairs: repairs.length,
      activations: activations.length,
      replacements: replacements.length,
      models: models.length,
    },
    years: years,
    models: models,
  };
}
`;
}
