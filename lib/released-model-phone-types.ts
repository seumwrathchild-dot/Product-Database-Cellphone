import catalog from "./released-model-phone-types.json";
import { releaseDateModelKey, type PhoneType } from "./release-dates";

// Defaults for release dates imported before phone types were saved.
// Command File V03's Released Date sheet takes priority over Released Date.xlsx.
const phoneTypesByModel = new Map(Object.entries(catalog) as [string, PhoneType][]);

export function modelPhoneType(model: string, savedType: PhoneType | null): PhoneType | null {
  return savedType ?? phoneTypesByModel.get(releaseDateModelKey(model)) ?? null;
}
