import type { PhoneType } from "./release-dates";

// Command File V03, Released Date!K2:AH5. Each row has the four
// displayed percentage thresholds that the VBA reads for that month.
// Feature Yellow, Feature Pink, Smart Yellow, Smart Pink.
const thresholds: readonly (readonly [number, number, number, number])[] = [
  [0.409, 0.768, 1.86, 2.63], // 1m
  [0.993, 1.324, 3.25, 4.07], // 2m
  [1.749, 2.282, 4.47, 5.51], // 3m
  [2.641, 3.188, 5.96, 6.85], // 4m
  [3.166, 4.071, 6.41, 7.10], // 5m
  [3.678, 4.495, 7.19, 7.87], // 6m
  [4.481, 5.466, 8.62, 9.34], // 7m
  [5.160, 6.260, 9.70, 10.39], // 8m
  [5.839, 7.054, 10.77, 11.43], // 9m
  [6.518, 7.848, 11.85, 12.48], // 10m
  [7.196, 8.642, 12.92, 13.53], // 11m
  [7.875, 9.435, 14.00, 14.58], // 12m
  [8.554, 10.229, 15.07, 15.63], // 13m
  [9.232, 11.023, 16.15, 16.67], // 14m
  [9.911, 11.817, 17.22, 17.72], // 15m
  [10.590, 12.611, 18.30, 18.77], // 16m
  [11.268, 13.405, 19.37, 19.82], // 17m
  [11.947, 14.198, 20.45, 20.86], // 18m
  [12.626, 14.992, 21.53, 21.91], // 19m
  [13.304, 15.786, 22.60, 22.96], // 20m
  [13.983, 16.580, 23.68, 24.01], // 21m
  [14.662, 17.374, 24.75, 25.05], // 22m
  [15.340, 18.168, 25.83, 26.10], // 23m
  [16.019, 18.961, 26.90, 27.15], // 24m
];

export function handsetAgeThreshold(phoneType: PhoneType, month: number, rate: number | null) {
  const monthThresholds = thresholds[month - 1];
  if (!monthThresholds || rate === null) return null;
  const [featureYellow, featurePink, smartYellow, smartPink] = monthThresholds;
  const smart = phoneType === "Smart Phone";
  const yellow = smart ? smartYellow : featureYellow;
  const pink = smart ? smartPink : featurePink;
  if (rate >= pink / 100) return { color: "pink", cutoff: pink };
  if (rate >= yellow / 100) return { color: "yellow", cutoff: yellow };
  return null;
}
