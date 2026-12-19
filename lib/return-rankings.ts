import { addRepairFilters, repairTokenRules } from "./repair-filters";
import { rankingFilter, type RankingKind, type ReturnFilters } from "./report-return-filters";

export type ReturnRanking = { label: string; count: number };

export type ReturnRankingsReport = {
  activationTotal: number;
  srTotal: number;
  problems: ReturnRanking[];
  parts: ReturnRanking[];
};

function rankings(field: keyof typeof repairTokenRules, searchChoices = false) {
  const { delimiter, label } = repairTokenRules[field];
  return `SELECT json_group_array(json_object('label', label, 'count', qty)) FROM (
    WITH RECURSIVE tokens(sr_no, rest, token) AS (
      SELECT sr_no, ${field} || '${delimiter}', '' FROM model_repairs WHERE trim(${field}) <> ''
      UNION ALL
      SELECT sr_no, substr(rest, instr(rest, '${delimiter}') + ${delimiter.length}),
             trim(substr(rest, 1, instr(rest, '${delimiter}') - 1))
      FROM tokens WHERE rest <> ''
    ),
    labels AS (SELECT sr_no, ${label} AS label FROM tokens WHERE token <> '')
    SELECT min(label) AS label, count(DISTINCT sr_no COLLATE NOCASE) AS qty
    FROM labels WHERE label <> '' ${searchChoices ? "AND instr(lower(label), lower(?)) > 0" : ""}
    GROUP BY label COLLATE NOCASE
    ORDER BY qty DESC, label COLLATE NOCASE LIMIT ${searchChoices ? 60 : 10}
  )`;
}

export function returnRankingsQuery(owner: string, model: string, filters: ReturnFilters, choices?: RankingKind, search = "") {
  const bindings = [owner, model];
  const conditions = ["owner_id = ?1", "model = ?2 COLLATE NOCASE", "trim(sr_no) <> ''"];
  const scope = choices ? { ...filters, [rankingFilter[choices]]: "" } : filters;
  addRepairFilters(scope, conditions, bindings, "source");
  const repairs = `WITH model_repairs AS MATERIALIZED (
    SELECT trim(sr_no) AS sr_no, problems, used_spare_parts
    FROM "Repair Table" source WHERE ${conditions.join(" AND ")}
  )`;
  if (choices) {
    bindings.push(search);
    const field = choices === "problems" ? "problems" : "used_spare_parts";
    return { sql: `${repairs} SELECT (${rankings(field, true)}) AS choices`, bindings };
  }
  return {
    sql: `${repairs} SELECT
      (SELECT count(DISTINCT nullif(trim(barcode_1), '') COLLATE NOCASE) FROM "Activation Table"
        WHERE owner_id = ?1 AND model = ?2 COLLATE NOCASE) AS activationTotal,
      (SELECT count(*) FROM model_repairs) AS srTotal,
      (${rankings("problems")}) AS problems,
      (${rankings("used_spare_parts")}) AS parts`,
    bindings,
  };
}
