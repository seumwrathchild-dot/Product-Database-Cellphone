import { readWorkbookRows, saveWorkbookRows } from "../../../lib/workbook-api";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return readWorkbookRows(request, "repair");
}

export function POST(request: Request) {
  return saveWorkbookRows(request, "repair");
}
