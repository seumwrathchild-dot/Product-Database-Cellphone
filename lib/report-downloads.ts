import { handsetAgeRows, handsetAgeTotals, type HandsetAgeGrouping, type HandsetAgeReport } from "./handset-age-report";
import { handsetAgeThreshold } from "./handset-age-thresholds";
import type { PhoneType } from "./release-dates";
import type { RankingKind, ReturnFilters } from "./report-return-filters";
import { loadReturnDetails } from "./report-requests";
import { returnDetailColumns } from "./return-details";
import type { ReturnRankingsReport } from "./return-rankings";

type TableValue = string | number | null;
type DownloadTable = {
  title: string;
  headers: string[];
  rows: TableValue[][];
  percentFrom?: number;
  thresholdPhone?: PhoneType;
  showTotals?: boolean;
};

export const rankingTitles = { problems: "Problems (Top 10)", parts: "Spare Parts (Top 10)" };
export const reportQuantities = new Intl.NumberFormat("en-US");
export const reportPercentages = new Intl.NumberFormat("en-US", {
  style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1,
});

export function matrixDownloadTable(report: HandsetAgeReport, grouping: HandsetAgeGrouping,
  measure: "quantity" | "cumulative", phoneType: PhoneType | null): DownloadTable {
  const byOrder = grouping === "order";
  const cumulative = measure === "cumulative";
  const showTotals = !byOrder;
  const totalKey = cumulative ? "totalRate" : "totalReturns";
  const months = Array.from({ length: report.lastMonth }, (_, index) => index + 1);
  const rows = handsetAgeRows(report, months);
  const tableRows = rows.map((row) =>
    [row.label, row.activated, ...(showTotals ? [row[totalKey]] : []), ...row.cells.map((cell) => cell[measure] || null)]);
  if (showTotals) {
    const totals = handsetAgeTotals(rows, months.length);
    tableRows.unshift(["Total", totals.activated, totals[totalKey], ...totals.months.map((cell) => cell[measure])]);
  }
  return {
    title: `Handset Age ${cumulative ? "%" : "Qty"}${byOrder ? " by Order" : ""}`,
    headers: [byOrder ? "Order" : "Activation Month", byOrder ? "Orders Qty" : "Activation Qty",
      ...(showTotals ? ["Total"] : []), ...months.map((m) => `${m}m`)],
    rows: tableRows,
    percentFrom: cumulative ? 2 : undefined,
    thresholdPhone: cumulative && !byOrder ? phoneType ?? undefined : undefined,
    showTotals,
  };
}

export function rankingDownloadTable(report: ReturnRankingsReport, kind: RankingKind): DownloadTable {
  return {
    title: rankingTitles[kind],
    headers: [kind === "problems" ? "Category" : "Spare part", "SRs", "Act. %", "SR %"],
    rows: report[kind].map(({ label, count }) => [
      label, count, report.activationTotal ? count / report.activationTotal : null, count / report.srTotal,
    ]),
    percentFrom: 2,
  };
}

export async function fullDetailsDownloadTable(model: string, filters: ReturnFilters): Promise<DownloadTable> {
  const rows: TableValue[][] = [];
  let cursor: string | null = null;
  do {
    const page = await loadReturnDetails(model, filters, cursor, { exportBatch: true });
    for (const row of page.rows) rows.push(returnDetailColumns.map(([key]) => row[key]));
    cursor = page.next;
  } while (cursor);
  return { title: "Full Details", headers: returnDetailColumns.map(([, label]) => label), rows };
}

function downloadFile(blob: Blob, model: string, title: string, extension: string) {
  const safeName = (name: string) => name.replace(/[^\p{L}\p{N}().% -]+/gu, "-").trim().slice(0, 100);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safeName(model)} - ${safeName(title)}.${extension}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function reportSubtitle(model: string, filters: ReturnFilters) {
  return [
    model,
    filters.problem ? `Problem · ${filters.problem}` : "",
    filters.part ? `Spare part · ${filters.part}` : "",
  ].filter(Boolean).join("   |   ");
}

export async function downloadReportWorkbook(model: string, filters: ReturnFilters, tables: DownloadTable[]) {
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const worker = new Worker("/write-report-workbook.js");
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data.bytes);
    };
    worker.onerror = () => {
      worker.terminate();
      reject(new Error("Could not create the Excel workbook."));
    };
    worker.postMessage({ subtitle: reportSubtitle(model, filters), tables });
  });
  downloadFile(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
    model, "Handset Age Report", "xlsx");
}

export async function downloadTablePng(model: string, filters: ReturnFilters, table: DownloadTable) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create the PNG image.");
  const padding = 20;
  const lineHeight = 31;
  const tableTop = 74;
  const firstMonthColumn = table.showTotals ? 3 : 2;
  const displayRows = table.rows.map((row) => row.map((value, index) => {
    if (typeof value !== "number") return value ?? "";
    return (index >= (table.percentFrom ?? Infinity) ? reportPercentages : reportQuantities).format(value);
  }));
  ctx.font = "14px Segoe UI, sans-serif";
  const widths = table.headers.map((header, i) => {
    let width = ctx.measureText(header).width + 32;
    for (const row of displayRows) width = Math.max(width, ctx.measureText(row[i]).width + 24);
    return Math.ceil(Math.max(i < 2 ? 104 : 62, Math.min(i === 0 ? 440 : 180, width)));
  });
  const tableWidth = widths.reduce((total, width) => total + width, 0);
  const width = tableWidth + padding * 2;
  const height = tableTop + (displayRows.length + 1) * lineHeight + padding;
  const scale = Math.min(2, 16_384 / width, 16_384 / height, Math.sqrt(32_000_000 / (width * height)));
  canvas.width = Math.floor(width * scale);
  canvas.height = Math.floor(height * scale);
  ctx.scale(scale, scale);
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#182b35";
  ctx.font = "600 20px Segoe UI, sans-serif";
  ctx.fillText(table.title, padding, 28, tableWidth);
  ctx.font = "14px Segoe UI, sans-serif";
  ctx.fillStyle = "#516974";
  ctx.fillText(reportSubtitle(model, filters), padding, 53, tableWidth);

  [table.headers, ...displayRows].forEach((row, r) => {
    const y = tableTop + r * lineHeight;
    const totalRow = table.showTotals && r === 1;
    ctx.fillStyle = totalRow ? "#dceee9" : r === 0 ? "#eaf1f3" : r % 2 ? "#fff" : "#f6f9fa";
    ctx.fillRect(padding, y, tableWidth, lineHeight);
    let x = padding;
    row.forEach((value, c) => {
      const totalColumn = table.showTotals && c === 2;
      ctx.font = `${r === 0 || totalRow || totalColumn ? "600 " : ""}14px Segoe UI, sans-serif`;
      if (totalColumn && !totalRow) {
        ctx.fillStyle = "#eef6f3";
        ctx.fillRect(x, y, widths[c], lineHeight);
      }
      const number = r > 0 ? table.rows[r - 1][c] : null;
      const threshold = table.thresholdPhone && !totalRow && c >= firstMonthColumn && typeof number === "number"
        ? handsetAgeThreshold(table.thresholdPhone, c - firstMonthColumn + 1, number) : null;
      if (threshold) {
        ctx.fillStyle = threshold.color === "pink" ? "#ffc0cb" : "#ffff00";
        ctx.fillRect(x, y, widths[c], lineHeight);
      }
      ctx.strokeStyle = "#dce5e8";
      ctx.strokeRect(x, y, widths[c], lineHeight);
      ctx.fillStyle = "#182b35";
      ctx.textAlign = c === 0 ? "left" : "right";
      ctx.fillText(value, c === 0 ? x + 12 : x + widths[c] - 12, y + lineHeight / 2, widths[c] - 24);
      x += widths[c];
    });
  });

  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((image) => {
    if (image) resolve(image);
    else reject(new Error("Could not create the PNG image."));
  }, "image/png"));
  downloadFile(blob, model, table.title, "png");
}
