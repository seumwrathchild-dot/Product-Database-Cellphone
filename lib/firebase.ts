import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, type Auth, type UserCredential } from "firebase/auth";
import { doc, getDocFromServer, getFirestore, type Firestore } from "firebase/firestore";
import firebaseConfig from "../firebase-applet-config.json";

const app: FirebaseApp = getApps().length ? getApp() : initializeApp(firebaseConfig);

const PROVISIONED_FIRESTORE_DATABASE_ID =
  "ai-studio-productdatabasec-eef67a5d-ce9f-4bb6-bffa-8fe86bd5acfa";
const firestoreDatabaseId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  PROVISIONED_FIRESTORE_DATABASE_ID;

// Always bind explicitly to the provisioned named Firestore database.
export const db: Firestore = getFirestore(app, firestoreDatabaseId);
export const auth: Auth = getAuth(app);

export const GOOGLE_DRIVE_SCOPES = [
  "https://www.googleapis.com/auth/drive",
] as const;

export function createGoogleAuthProvider(includeDriveScopes = true): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  if (includeDriveScopes) {
    for (const scope of GOOGLE_DRIVE_SCOPES) {
      provider.addScope(scope);
    }
  }
  provider.setCustomParameters({ prompt: "select_account" });
  return provider;
}

export const googleProvider = createGoogleAuthProvider(true);

// Keep OAuth access tokens strictly in memory (never localStorage or sessionStorage).
let cachedDriveAccessToken: string | null = null;

export function getCachedDriveAccessToken(): string | null {
  return cachedDriveAccessToken;
}

export function setCachedDriveAccessToken(token: string | null): void {
  cachedDriveAccessToken = token;
}

export function extractDriveAccessToken(result: UserCredential): string | null {
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const token = credential?.accessToken ?? null;
  if (token) cachedDriveAccessToken = token;
  return token;
}

export function clearCachedDriveAccessToken(): void {
  cachedDriveAccessToken = null;
}

let connectionChecked = false;

export async function testConnection(): Promise<void> {
  if (typeof window === "undefined" || connectionChecked) return;
  connectionChecked = true;
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
    // Permission errors on /test/connection confirm live connectivity to Firestore.
  }
}

if (typeof window !== "undefined") {
  void testConnection();
}
