export type ReturnFilters = { problem: string; part: string };
export type RankingKind = "problems" | "parts";

export const emptyReturnFilters: ReturnFilters = { problem: "", part: "" };
export const rankingFilter = { problems: "problem", parts: "part" } as const;

export function readReturnFilters(params: URLSearchParams): ReturnFilters | null {
  const problem = params.get("problem") ?? "";
  const part = params.get("part") ?? "";
  if (problem.length > 2000 || part.length > 2000) return null;
  return { problem, part };
}

export function modelReportParams(model: string, filters: ReturnFilters) {
  const params = new URLSearchParams({ model });
  if (filters.problem) params.set("problem", filters.problem);
  if (filters.part) params.set("part", filters.part);
  return params;
}
