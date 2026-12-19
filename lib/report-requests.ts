import { auth } from "./firebase";
import { formatFirestoreErrorMessage } from "./firestore-errors";
import {
  loadHandsetAgeFromFirestore,
  loadRankingChoicesFromFirestore,
  loadReturnDetailsFromFirestore,
  loadReturnRankingsFromFirestore,
} from "./firestore-store";
import type { HandsetAgeGrouping, HandsetAgeReport } from "./handset-age-report";
import type { RankingKind, ReturnFilters } from "./report-return-filters";
import type { ReturnDetailsPage } from "./return-details";
import type { ReturnRanking, ReturnRankingsReport } from "./return-rankings";

function requireSignedInUid(): string {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error("Sign in to view reports.");
  return uid;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("The request was aborted.", "AbortError");
  }
}

export async function loadHandsetAge(
  model: string,
  filters: ReturnFilters,
  grouping: HandsetAgeGrouping,
  signal?: AbortSignal,
): Promise<HandsetAgeReport> {
  throwIfAborted(signal);
  const uid = requireSignedInUid();
  try {
    const result = await loadHandsetAgeFromFirestore(uid, model, filters, grouping);
    throwIfAborted(signal);
    return result;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error(formatFirestoreErrorMessage(error, "Could not load handset age. Try again."));
  }
}

export async function loadReturnRankings(
  model: string,
  filters: ReturnFilters,
  signal: AbortSignal,
): Promise<ReturnRankingsReport> {
  throwIfAborted(signal);
  const uid = requireSignedInUid();
  try {
    const result = await loadReturnRankingsFromFirestore(uid, model, filters);
    throwIfAborted(signal);
    return result;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error(formatFirestoreErrorMessage(error, "Could not load return rankings."));
  }
}

export async function loadReturnDetails(
  model: string,
  filters: ReturnFilters,
  before: string | null,
  { signal, exportBatch }: { signal?: AbortSignal; exportBatch?: boolean } = {},
): Promise<ReturnDetailsPage> {
  throwIfAborted(signal);
  const uid = requireSignedInUid();
  try {
    const result = await loadReturnDetailsFromFirestore(uid, model, filters, before, Boolean(exportBatch));
    throwIfAborted(signal);
    return result;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error(formatFirestoreErrorMessage(error, "Could not load repair and replacement details. Try again."));
  }
}

export async function loadRankingChoices(
  model: string,
  filters: ReturnFilters,
  kind: RankingKind,
  search: string,
  signal: AbortSignal,
): Promise<{ choices: ReturnRanking[] }> {
  throwIfAborted(signal);
  const uid = requireSignedInUid();
  try {
    const result = await loadRankingChoicesFromFirestore(uid, model, filters, kind, search);
    throwIfAborted(signal);
    return result;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error(formatFirestoreErrorMessage(error, "Could not load filter choices."));
  }
}
