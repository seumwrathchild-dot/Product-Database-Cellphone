import type { RecordFilters } from "./record-filters";

export const repairTokenRules = {
  problems: { delimiter: ",", label: "substr(token, 1, instr(token || '_', '_') - 1)" },
  used_spare_parts: {
    delimiter: "),",
    label: "CASE WHEN substr(token, -1) = ')' THEN token ELSE token || ')' END",
  },
} as const;

// Match the Excel categories and part names inside delimited repair cells.
function tokenMatch(field: keyof typeof repairTokenRules, from: "source" | "repair") {
  const column = `${from}.${field}`;
  const { delimiter, label } = repairTokenRules[field];
  return `CASE WHEN instr(lower(coalesce(${column}, '')), lower(?)) > 0 THEN EXISTS (
    WITH RECURSIVE tokens(rest, token) AS (
      VALUES(coalesce(${column}, '') || '${delimiter}', '')
      UNION ALL
      SELECT substr(rest, instr(rest, '${delimiter}') + ${delimiter.length}),
             trim(substr(rest, 1, instr(rest, '${delimiter}') - 1))
      FROM tokens WHERE rest != ''
    )
    SELECT 1 FROM tokens WHERE token != '' AND ${label} = ? COLLATE NOCASE
  ) ELSE 0 END`;
}

export function addRepairFilters({ problem, part }: Pick<RecordFilters, "problem" | "part">, conditions: string[], bindings: (string | number)[], from: "source" | "repair") {
  if (problem) {
    conditions.push(tokenMatch("problems", from));
    bindings.push(problem, problem);
  }
  if (part) {
    conditions.push(tokenMatch("used_spare_parts", from));
    bindings.push(part.replace(/\)$/, ""), part.endsWith(")") ? part : part + ")");
  }
}
