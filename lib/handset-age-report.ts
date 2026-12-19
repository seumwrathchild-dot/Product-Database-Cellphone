export type HandsetAgeGrouping = "month" | "order";

export type HandsetAgeBucket = {
  groupKey: string | null;
  ageSlot: string | null;
  quantity: number;
  maxAgeMonth?: number | null;
};

type HandsetAgeCounts = {
  activated: number;
  repairs: Record<number, number>;
};

type HandsetAgeCohort = HandsetAgeCounts & ({ activationMonth: number } | { order: string });

export type HandsetAgeReport = { lastMonth: number; cohorts: HandsetAgeCohort[] };

function slotMonth(slot: string | null) {
  const month = Number(slot?.match(/^([1-9]\d*)m$/)?.[1]);
  return Number.isSafeInteger(month) ? month : null;
}

export function buildHandsetAgeReport(buckets: HandsetAgeBucket[], grouping: HandsetAgeGrouping): HandsetAgeReport {
  const byOrder = grouping === "order";
  const cohorts = new Map<number | string, HandsetAgeCounts & { group: number | string }>();
  let lastMonth = 1;
  for (const bucket of buckets) {
    const group = byOrder ? bucket.groupKey : slotMonth(bucket.groupKey);
    const ageMonth = slotMonth(bucket.ageSlot);
    // The order report uses the model's full age range, including rows without an order.
    if (byOrder) lastMonth = Math.max(lastMonth, bucket.maxAgeMonth ?? 0, ageMonth ?? 0);
    if (group === null || group === "") continue;
    if (bucket.maxAgeMonth) lastMonth = Math.max(lastMonth, bucket.maxAgeMonth);
    const key = typeof group === "string" ? group.toLowerCase() : group;
    const cohort = cohorts.get(key) ?? { group, activated: 0, repairs: {} };
    // VBA lists orders case-insensitively, then counts rows with the first spelling.
    if (cohort.group !== group) continue;
    cohort.activated += bucket.quantity;
    if (ageMonth !== null) {
      cohort.repairs[ageMonth] = (cohort.repairs[ageMonth] ?? 0) + bucket.quantity;
      lastMonth = Math.max(lastMonth, ageMonth);
    }
    cohorts.set(key, cohort);
  }
  const rows = [...cohorts.values()];
  if (!byOrder) rows.sort((a, b) => Number(a.group) - Number(b.group));
  return {
    lastMonth,
    cohorts: rows.map(({ group, ...counts }) => (
      typeof group === "number" ? { activationMonth: group, ...counts } : { order: group, ...counts }
    )),
  };
}

function returnRate(returns: number, activated: number) {
  return activated > 0 ? returns / activated : null;
}

function handsetAgeCells(cohort: HandsetAgeCounts, months: number[]) {
  let running = Object.entries(cohort.repairs).reduce(
    (total, [month, quantity]) => Number(month) < months[0] ? total + quantity : total,
    0,
  );
  return months.map((month) => {
    const quantity = cohort.repairs[month] ?? 0;
    running += quantity;
    // The VBA leaves zero counts and unchanged cumulative percentages blank.
    return { quantity, cumulativeReturns: running, cumulative: quantity ? returnRate(running, cohort.activated) : null };
  });
}

export function handsetAgeRows(report: HandsetAgeReport, months: number[]) {
  return report.cohorts.map((cohort) => {
    const totalReturns = Object.values(cohort.repairs).reduce((sum, count) => sum + count, 0);
    return {
      label: "order" in cohort ? cohort.order : `${cohort.activationMonth}m`,
      activated: cohort.activated,
      totalReturns,
      totalRate: returnRate(totalReturns, cohort.activated),
      cells: handsetAgeCells(cohort, months),
    };
  });
}

export function handsetAgeTotals(rows: ReturnType<typeof handsetAgeRows>, monthCount: number) {
  let activated = 0;
  let totalReturns = 0;
  const months = Array.from({ length: monthCount }, () => ({ quantity: 0, cumulativeReturns: 0 }));
  for (const row of rows) {
    activated += row.activated;
    totalReturns += row.totalReturns;
    row.cells.forEach(({ quantity, cumulativeReturns }, index) => {
      months[index].quantity += quantity;
      months[index].cumulativeReturns += cumulativeReturns;
    });
  }
  return {
    activated,
    totalReturns,
    totalRate: returnRate(totalReturns, activated),
    months: months.map(({ quantity, cumulativeReturns }) => ({
      quantity, cumulative: returnRate(cumulativeReturns, activated),
    })),
  };
}
