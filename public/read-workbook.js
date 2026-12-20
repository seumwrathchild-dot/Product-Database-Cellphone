importScripts("/sheetjs-0.20.3.js");

const normalize = (value) => String(value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
const aliases = {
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

function mapColumns(row, fields) {
  const headers = (row ?? []).map((cell) => normalize(cell?.v));
  return fields.map(([key, label]) => {
    const candidates = [label, ...(aliases[key] ?? [])].map(normalize);
    return headers.findIndex((heading) => candidates.includes(heading));
  });
}

function replacementWorksheet(workbook, fields) {
  const model = fields.findIndex(([key]) => key === "model");
  const sr = fields.findIndex(([key]) => key === "sr_no");
  const barcode = fields.findIndex(([key]) => key === "barcode");
  for (const name of workbook.SheetNames) {
    const cells = workbook.Sheets[name]?.["!data"] ?? [];
    for (let row = 0; row < Math.min(80, cells.length); row++) {
      if (!cells[row]?.length) continue;
      const columns = mapColumns(cells[row], fields);
      if (columns[model] >= 0 && (columns[sr] >= 0 || columns[barcode] >= 0)) {
        return { name, row, columns, cells };
      }
    }
  }
  throw new Error("No worksheet has a replacement header with Model and either SR No or Barcode.");
}

function cellText(cell, key, date1904) {
  if (!cell || cell.v == null || cell.t === "e") return null;
  if (typeof cell.v === "number") {
    if (key.endsWith("_date")) {
      const date = XLSX.SSF.parse_date_code(cell.v, { date1904 });
      if (date && date.y >= 1900) {
        const pad = (n) => String(n).padStart(2, "0");
        const day = `${date.y}-${pad(date.m)}-${pad(date.d)}`;
        return date.H || date.M || date.S
          ? `${day} ${pad(date.H)}:${pad(date.M)}:${pad(date.S)}`
          : day;
      }
    }
    if ((key === "sr_no" || key.startsWith("barcode") || key === "phone_number" || key === "new_imei") && /^\d+$/.test(cell.w ?? "")) {
      return cell.w;
    }
  }
  const value = String(cell.v).trim();
  return value || null;
}

function readReleaseDates(bytes) {
  const workbook = XLSX.read(bytes, {
    dense: true,
    cellFormula: false,
    cellHTML: false,
    cellStyles: false,
    bookDeps: false,
    bookProps: false,
  });
  const names = [...workbook.SheetNames].sort((a, b) =>
    Number(normalize(b) === "releaseddate" || normalize(b) === "releasedate") -
    Number(normalize(a) === "releaseddate" || normalize(a) === "releasedate"));
  const date1904 = !!workbook.Workbook?.WBProps?.date1904;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  for (const name of names) {
    const cells = workbook.Sheets[name]?.["!data"] ?? [];
    const headers = (cells[0] ?? []).map((cell) => normalize(cell?.v));
    const modelColumn = headers.indexOf("model");
    const dateColumn = headers.findIndex((header) => header === "releasedate" || header === "releaseddate");
    const typeColumn = headers.findIndex((header) => header === "smart" || header === "phonetype" || header === "type");
    const seriesColumn = headers.findIndex((header) => header === "series" || header === "modelseries" || header === "seriesname");
    if (modelColumn < 0 || dateColumn < 0) continue;
    const rows = [];
    for (let index = 1; index < cells.length; index++) {
      const model = String(cells[index]?.[modelColumn]?.v ?? "").trim();
      if (!model) continue;
      const cell = cells[index]?.[dateColumn];
      const value = String(cell?.v ?? "").trim();
      let releaseDate = null;
      if (value) {
        if (typeof cell.v === "number") {
          releaseDate = cellText(cell, "release_date", date1904)?.split(" ")[0];
        } else {
          const named = value.match(/^(\d{1,2})[- ]([a-z]{3})[- ](\d{2}|\d{4})$/i);
          if (named) {
            const month = months.indexOf(named[2].toLowerCase()) + 1;
            const year = named[3].length === 2 ? Number(named[3]) + 2000 : Number(named[3]);
            releaseDate = `${year}-${String(month).padStart(2, "0")}-${named[1].padStart(2, "0")}`;
          } else {
            releaseDate = value;
          }
        }
        const parsed = new Date(releaseDate + "T00:00:00Z");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate) || releaseDate < "1900-01-01" ||
            !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== releaseDate) {
          throw new Error(`Row ${index + 1} has an invalid release date. Use an Excel date or YYYY-MM-DD.`);
        }
      }
      const phoneType = String(cells[index]?.[typeColumn]?.v ?? "").trim();
      const series = seriesColumn >= 0 ? String(cells[index]?.[seriesColumn]?.v ?? "").trim() : "";
      rows.push({
        model,
        releaseDate,
        phoneType: phoneType || undefined,
        series: series || undefined,
      });
    }
    if (!rows.length) throw new Error("The release date sheet contains no model rows.");
    return rows;
  }
  throw new Error("No worksheet has Model and ReleaseDate headers in row 1.");
}

let ackResolver = null;
function waitForAck() {
  return new Promise((resolve) => {
    ackResolver = resolve;
  });
}

self.onmessage = async ({ data }) => {
  if (data && data.type === "ack") {
    const resolve = ackResolver;
    ackResolver = null;
    if (resolve) resolve();
    return;
  }

  const { file, fields, kind, stream = false, chunkSize = 8000 } = data;
  try {
    let bytes = await file.arrayBuffer();
    if (kind === "releaseDates") {
      const rows = readReleaseDates(bytes);
      bytes = null;
      self.postMessage({ rows });
      return;
    }
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const isReplacement = kind === "replacement";
    let workbook = XLSX.read(bytes, {
      sheets: isReplacement ? undefined : 0,
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      bookDeps: false,
      bookProps: false,
    });
    bytes = null;
    const replacement = isReplacement ? replacementWorksheet(workbook, fields) : null;
    const sheetName = replacement?.name ?? workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    if (!sheet?.["!ref"]) throw new Error("The worksheet is empty.");
    const cells = replacement?.cells ?? sheet["!data"] ?? [];
    const isActivation = kind === "activation";
    const headerIndex = replacement?.row ?? (isActivation
      ? cells.findIndex((row) => row?.some((cell) => normalize(cell?.v)))
      : 0);
    const columns = replacement?.columns ?? mapColumns(cells[headerIndex], fields);
    const mapped = new Set(fields.filter((_, index) => columns[index] >= 0).map(([key]) => key));
    if (isActivation && (!mapped.has("model") || !mapped.has("registration_date") ||
        !(mapped.has("barcode_1") || mapped.has("barcode_2")))) {
      throw new Error("The first header row must include Model, RegistrationDate and BarCode, BarCode1, or BarCode2.");
    }
    if (!isActivation && (!mapped.has("model") || !(mapped.has("sr_no") || mapped.has("barcode")))) {
      throw new Error("Row 1 of the first worksheet must include Model and either SR No or Barcode.");
    }
    const date1904 = !!workbook.Workbook?.WBProps?.date1904;

    if (stream) {
      let batch = [];
      let totalRows = 0;
      const limit = Math.max(1000, chunkSize);
      for (let index = headerIndex + 1; index < cells.length; index++) {
        const row = cells[index];
        cells[index] = null;
        if (!row) continue;
        const values = columns.map((col, i) => col < 0 ? null : cellText(row[col], fields[i][0], date1904));
        if (values.some((value) => value !== null)) {
          batch.push([index + 1, ...values]);
          totalRows++;
          if (batch.length >= limit) {
            const payload = batch;
            batch = [];
            self.postMessage({ type: "chunk", hash, sheet: sheetName, rows: payload });
            await waitForAck();
          }
        }
      }
      workbook = null;
      if (batch.length > 0) {
        const payload = batch;
        batch = [];
        self.postMessage({ type: "chunk", hash, sheet: sheetName, rows: payload });
        await waitForAck();
      }
      if (totalRows === 0) {
        self.postMessage({ type: "error", error: "The worksheet has headers but no data rows." });
        return;
      }
      self.postMessage({ type: "done", hash, sheet: sheetName, totalRows });
      return;
    }

    const rows = [];
    for (let index = headerIndex + 1; index < cells.length; index++) {
      const row = cells[index];
      cells[index] = null;
      if (!row) continue;
      const values = columns.map((col, i) => col < 0 ? null : cellText(row[col], fields[i][0], date1904));
      if (values.some((value) => value !== null)) rows.push([index + 1, ...values]);
    }
    workbook = null;
    if (!rows.length) throw new Error("The worksheet has headers but no data rows.");
    self.postMessage({ hash, rows, sheet: sheetName });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read this Excel file.";
    self.postMessage(stream ? { type: "error", error: message } : { error: message });
  }
};
