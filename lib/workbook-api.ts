import { env } from "cloudflare:workers";
import { activationFields, fields, importBatchLimits, replacementFields, slotFields, type ImportKind, type MatchedRepair, type WorkbookRow } from "./fields";
import { normalizeFilter } from "./record-filters";
import { resolveRepairCreatedDate } from "./repair-created-date";
import { addRepairFilters } from "./repair-filters";

const schemas = {
  repair: { table: '"Repair Table"', fields, search: ["sr_no", "barcode", "model"], matchIndex: "repair_match_ids" },
  activation: {
    table: '"Activation Table"', fields: activationFields,
    search: ["barcode_1", "barcode_2", "model", "orders"],
  },
  replacement: {
    table: '"Replacement Table"', fields: replacementFields,
    search: ["sr_no", "barcode", "new_imei", "model"],
  },
} as const;
// Strip everything through the last slash. The trim character set contains every
// path character except slash, so the trim stops exactly at that separator.
const savedFilename = "lower(substr(saved.source_path, length(rtrim(saved.source_path, replace(saved.source_path, '/', ''))) + 1))";
const requestLimit = 800_000;

function releaseDateLookup(model = "source.model") {
  return `(SELECT dates.release_date FROM "Model Release Dates" dates
           WHERE dates.owner_id = source.owner_id AND dates.model_key = lower(trim(${model})))`;
}

const savedRepairPairs = ["source_path", "source_row", "replacement_id", ...fields.map(([key]) => key)]
  .map((key) => `'${key}', source.repair_${key}`).join(", ");
const savedRepairSelect = `, CASE WHEN matched_repair_id IS NOT NULL
  THEN json_object('id', matched_repair_id, ${savedRepairPairs}, 'release_date', ${releaseDateLookup("source.repair_model")})
  END AS matched_repair_json`;
const savedSlotsSelect = ", " + slotFields.map(([key]) => key).join(", ");

type RowWithRepair = WorkbookRow & { matched_repair_json?: string | null };

function readSavedRepair({ matched_repair_json, ...activation }: RowWithRepair): WorkbookRow {
  if (!matched_repair_json) return { ...activation, matched_repair: null };
  const repair = JSON.parse(matched_repair_json) as Omit<MatchedRepair, "created_date_resolution">;
  return {
    ...activation,
    activation_model: activation.model,
    model: repair.model,
    release_date: repair.release_date,
    matched_repair: {
      ...repair,
      created_date_resolution: resolveRepairCreatedDate(repair.created_date, repair.sr_no),
    },
  };
}

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function readWorkbookRows(request: Request, kind: ImportKind) {
  const { table, fields, search } = schemas[kind];
  const keys = fields.map(([key]) => key);
  const extraMetadata = kind === "replacement" ? "source_sheet, " : kind === "repair" ? "replacement_id, " : "";
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: `Sign in to view your ${kind} records.` }, 401);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);

  const url = new URL(request.url);
  const fillCreatedDate = kind === "repair" && url.searchParams.get("fill_created_date") === "1";
  const releaseDate = (kind === "activation" || url.searchParams.get("include_release_date") === "1") && kind !== "replacement"
    ? `, ${releaseDateLookup()} AS release_date`
    : "";
  const before = Number(url.searchParams.get("before"));
  const term = (url.searchParams.get("q") ?? "").trim().slice(0, 120);
  const conditions = ["owner_id = ?"];
  const bindings: (string | number)[] = [owner];
  const model = normalizeFilter(url.searchParams.get("model"));

  if (Number.isSafeInteger(before) && before > 0) {
    conditions.push("id < ?");
    bindings.push(before);
  }
  if (kind === "repair" || kind === "activation") {
    if (model) {
      conditions.push("model = ? COLLATE NOCASE");
      bindings.push(model);
    }
  }
  if (kind === "activation") {
    const order = normalizeFilter(url.searchParams.get("order"));
    if (order) {
      conditions.push("orders = ? COLLATE NOCASE");
      bindings.push(order);
    }
  }
  if (kind === "repair") {
    const problem = normalizeFilter(url.searchParams.get("problem"));
    const part = normalizeFilter(url.searchParams.get("part"));
    addRepairFilters({ problem, part }, conditions, bindings, "source");
  }
  if (term) {
    const pattern = "%" + term.replace(/[\\%_]/g, "\\$&") + "%";
    conditions.push("(" + search.map((key) => `${key} LIKE ? ESCAPE '\\'`).join(" OR ") + ")");
    bindings.push(...search.map(() => pattern));
  }
  try {
    const rows = await env.DB.prepare(
      `SELECT id, source_path, source_row, imported_at, ${extraMetadata}${keys.join(", ")}${releaseDate}${kind === "activation" ? savedRepairSelect + savedSlotsSelect : ""}
       FROM ${table} source WHERE ${conditions.join(" AND ")} ORDER BY id DESC LIMIT 51`,
    ).bind(...bindings).all<RowWithRepair>();
    const page = rows.results.slice(0, 50);
    return json({
      rows: kind === "activation" ? page.map(readSavedRepair) : fillCreatedDate ? page.map((row) => ({
        ...row,
        created_date_resolution: resolveRepairCreatedDate(row.created_date, row.sr_no),
      })) : page,
      next: rows.results.length > 50 ? page.at(-1)?.id : null,
    });
  } catch {
    return json({ error: `Could not load ${kind} records. Try again.` }, 503);
  }
}

export async function saveWorkbookRows(request: Request, kind: ImportKind) {
  const schema = schemas[kind];
  const { table, fields } = schema;
  const keys = fields.map(([key]) => key);
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: `Sign in to import ${kind} records.` }, 401);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);
  const origin = request.headers.get("Origin");
  if (request.headers.get("Sec-Fetch-Site") === "cross-site" ||
      (origin && origin !== new URL(request.url).origin)) {
    return json({ error: "Open Product Database directly to import records." }, 403);
  }
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
    return json({ error: "Expected a JSON batch." }, 415);
  }

  if (Number(request.headers.get("Content-Length")) > requestLimit) {
    return json({ error: "This batch is too large." }, 413);
  }
  const reader = request.body?.getReader();
  if (!reader) return json({ error: "Missing import batch." }, 400);
  const decoder = new TextDecoder();
  let input = "";
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > requestLimit) {
        await reader.cancel();
        return json({ error: "This batch is too large." }, 413);
      }
      input += decoder.decode(value, { stream: true });
    }
    input += decoder.decode();
  } catch {
    return json({ error: "Could not read the import batch." }, 400);
  }

  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    return json({ error: "Invalid import batch." }, 400);
  }
  if (!payload || typeof payload !== "object") return json({ error: "Invalid import batch." }, 400);
  const { hash, path, rows, sheet } = payload;
  const keepSheet = kind === "replacement";
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) ||
      typeof path !== "string" || !path || path.endsWith("/") || path.length > 1500 ||
      !Array.isArray(rows) || !rows.length || rows.length > importBatchLimits[kind] ||
      (keepSheet && (typeof sheet !== "string" || !sheet || sheet.length > 128))) {
    return json({ error: "Invalid source file or batch size." }, 400);
  }
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== keys.length + 1 ||
        !Number.isSafeInteger(row[0]) || row[0] < 2 || row[0] > 1_048_576 ||
        row.slice(1).some((value) => value !== null && (typeof value !== "string" || value.length > 32767)) ||
        !row.slice(1).some((value) => value !== null && value !== "")) {
      return json({ error: "Invalid import row." }, 400);
    }
  }

  const filename = path.slice(path.lastIndexOf("/") + 1);
  const rowValues = keys.map((_, index) => `json_extract(incoming.cells, '$[${index}]')`);
  const sameRow = keys.map((key, index) => `saved.${key} IS ${rowValues[index]}`).join(" AND ");
  // Seek by owner, SR number and barcode before comparing the full row and filename.
  const savedLookup = `${table} AS saved${"matchIndex" in schema ? ` INDEXED BY ${schema.matchIndex}` : ""}`;
  const sameImportKind = kind === "repair" ? " AND saved.replacement_id IS NULL" : "";
  const bindings = [JSON.stringify(rows), owner, hash, path, new Date().toISOString(), filename];
  if (keepSheet) bindings.push(sheet);
  try {
    const result = await env.DB.prepare(
      `WITH incoming AS (
         SELECT min(json_extract(value, '$[0]')) AS source_row, json_remove(value, '$[0]') AS cells
         FROM json_each(?1) GROUP BY cells
       )
       INSERT INTO ${table} (owner_id, source_hash, source_path, imported_at, source_row, ${keys.join(", ")}${keepSheet ? ", source_sheet" : ""})
       SELECT ?2, ?3, ?4, ?5, incoming.source_row, ${rowValues.join(", ")}${keepSheet ? ", ?7" : ""}
       FROM incoming
       WHERE NOT EXISTS (
         SELECT 1 FROM ${savedLookup}
         WHERE saved.owner_id = ?2 AND ${sameRow} AND ${savedFilename} = lower(?6)${sameImportKind}
       )
       ORDER BY incoming.source_row
       ON CONFLICT (owner_id, source_hash, source_row) DO NOTHING`,
    ).bind(...bindings).run();
    const inserted = result.meta.changes;
    return json({ inserted, skipped: rows.length - inserted });
  } catch {
    return json({ error: "This batch could not be saved. Retry the import to resume." }, 503);
  }
}
