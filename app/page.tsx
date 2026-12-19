import { FirebaseWorkspaceShell } from "./firebase-provider";
import { FirestoreErrorBoundary } from "./firestore-error-boundary";

export const dynamic = "force-dynamic";

export default function Home() {
  return (
    <FirestoreErrorBoundary>
      <FirebaseWorkspaceShell />
    </FirestoreErrorBoundary>
  );
}
