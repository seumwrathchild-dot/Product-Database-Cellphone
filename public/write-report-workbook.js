importScripts("/sheetjs-0.20.3.js");

self.onmessage = ({ data: { subtitle, tables } }) => {
  try {
    const workbook = XLSX.utils.book_new();
    workbook.Props = { Title: subtitle };
    for (const table of tables) {
      const sheet = XLSX.utils.aoa_to_sheet([table.headers, ...table.rows]);
      table.rows.forEach((row, r) => row.forEach((value, c) => {
        if (typeof value !== "number") return;
        const cell = sheet[XLSX.utils.encode_cell({ r: r + 1, c })];
        cell.z = c >= (table.percentFrom ?? Infinity) ? "0.0%" : "#,##0";
      }));
      const firstColumnWidth = table.rows.reduce((width, row) =>
        Math.max(width, String(row[0] ?? "").length + 2), Math.max(18, table.headers[0].length + 2));
      sheet["!cols"] = table.headers.map((label, column) => ({
        wch: column === 0 ? Math.min(65, firstColumnWidth) : Math.max(10, label.length + 2),
      }));
      XLSX.utils.book_append_sheet(workbook, sheet, table.title.slice(0, 31));
    }
    const bytes = XLSX.write(workbook, { type: "array", bookType: "xlsx", compression: true });
    self.postMessage({ bytes }, [bytes]);
  } catch {
    self.postMessage({ error: "Could not create the Excel workbook." });
  }
};
