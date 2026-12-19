import { readWorkbookRows, saveWorkbookRows } from "../../../lib/workbook-api";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return readWorkbookRows(request, "replacement");
}

export function POST(request: Request) {
  return saveWorkbookRows(request, "replacement");
}
