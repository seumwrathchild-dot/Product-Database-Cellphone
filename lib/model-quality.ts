import type { PhoneType } from "./release-dates";

// Cutoffs in tenths of a percentage point. The user supplied 1–6m;
// 7–24m extend the average monthly increase and round to one decimal.
// Columns are Smart Yellow, Smart Red, Feature Yellow, Feature Red.
const thresholds = [
  [12, 17, 8, 15], // 1m
  [20, 25, 15, 20], // 2m
  [30, 37, 23, 30], // 3m
  [40, 46, 29, 35], // 4m
  [46, 51, 35, 45], // 5m
  [53, 58, 45, 55], // 6m
  [61, 66, 52, 63], // 7m
  [69, 74, 60, 71], // 8m
  [78, 83, 67, 79], // 9m
  [86, 91, 75, 87], // 10m
  [94, 99, 82, 95], // 11m
  [102, 107, 89, 103], // 12m
  [110, 115, 97, 111], // 13m
  [119, 124, 104, 119], // 14m
  [127, 132, 112, 127], // 15m
  [135, 140, 119, 135], // 16m
  [143, 148, 126, 143], // 17m
  [151, 156, 134, 151], // 18m
  [160, 165, 141, 159], // 19m
  [168, 173, 149, 167], // 20m
  [176, 181, 156, 175], // 21m
  [184, 189, 163, 183], // 22m
  [192, 197, 171, 191], // 23m
  [201, 206, 178, 199], // 24m
] as const;

export function modelQuality(phoneType: PhoneType | null, ageMonths: number | null, rateTenths: number | null) {
  if (!phoneType || ageMonths === null || rateTenths === null) return null;
  const month = Math.max(1, Math.min(ageMonths, thresholds.length));
  const [smartYellow, smartRed, featureYellow, featureRed] = thresholds[month - 1];
  const yellow = phoneType === "Smart Phone" ? smartYellow : featureYellow;
  const red = phoneType === "Smart Phone" ? smartRed : featureRed;
  const color = rateTenths >= red ? "Red" : rateTenths >= yellow ? "Yellow" : "Green";
  return { color, month, yellow, red };
}
