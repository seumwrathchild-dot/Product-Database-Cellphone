"use client";

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import {
  onAuthStateChanged,
  reauthenticateWithPopup,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import { Database } from "lucide-react";
import {
  auth,
  clearCachedDriveAccessToken,
  createGoogleAuthProvider,
  extractDriveAccessToken,
  getCachedDriveAccessToken,
  googleProvider,
} from "../lib/firebase";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import {
  ensureUserProfile,
  loadDataStepUpdatesFromFirestore,
  loadWorkflowFromFirestore,
} from "../lib/firestore-store";
import type { SavedWorkflow } from "../lib/record-filters";
import type { DataStepUpdates } from "../lib/data-step-updates";
import { ProductWorkspace } from "./product-workspace";

type FirebaseAuthContextValue = {
  user: User | null;
  uid: string | null;
  authReady: boolean;
  driveAccessToken: string | null;
  signIn: () => Promise<void>;
  requestDriveAccessToken: (options?: { forceConsent?: boolean }) => Promise<string>;
  clearDriveAccessToken: () => void;
  logOut: () => Promise<void>;
};

const FirebaseAuthContext = createContext<FirebaseAuthContextValue | null>(null);

export function useFirebaseAuth(): FirebaseAuthContextValue {
  const ctx = useContext(FirebaseAuthContext);
  if (!ctx) throw new Error("useFirebaseAuth must be used inside FirebaseWorkspaceShell.");
  return ctx;
}

type BootResult = {
  key: string;
  workflow: SavedWorkflow | null;
  dataUpdates: DataStepUpdates | null;
  error: string;
};

type CachedBootPayload = {
  workflow: SavedWorkflow | null;
  dataUpdates: DataStepUpdates | null;
};

function readCachedBootPayload(uid: string): CachedBootPayload | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`product-db:boot:${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedBootPayload>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      workflow: parsed.workflow ?? null,
      dataUpdates: parsed.dataUpdates ?? null,
    };
  } catch {
    return null;
  }
}

function writeCachedBootPayload(uid: string, payload: CachedBootPayload): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`product-db:boot:${uid}`, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function FirebaseWorkspaceShell({ children }: { children?: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [driveAccessToken, setDriveAccessToken] = useState<string | null>(() => getCachedDriveAccessToken());
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState("");
  const [bootAttempt, setBootAttempt] = useState(0);
  const [bootResult, setBootResult] = useState<BootResult | null>(null);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      setAuthError("");
      if (!nextUser) {
        clearCachedDriveAccessToken();
        setDriveAccessToken(null);
        setBootResult(null);
      } else {
        setDriveAccessToken(getCachedDriveAccessToken());
      }
    });
    return () => unsubscribe();
  }, []);

  const bootKey = user ? `${user.uid}:${bootAttempt}` : "";
  const cachedBoot = user ? readCachedBootPayload(user.uid) : null;

  useEffect(() => {
    if (!authReady || !user || !bootKey) return;
    let cancelled = false;

    // Ensure user profile quietly in the background without blocking workspace boot.
    void ensureUserProfile(user.uid, user.email, user.displayName).catch(() => {});

    void (async () => {
      try {
        const [workflow, dataUpdates] = await Promise.all([
          loadWorkflowFromFirestore(user.uid),
          loadDataStepUpdatesFromFirestore(user.uid),
        ]);
        writeCachedBootPayload(user.uid, { workflow, dataUpdates });
        if (!cancelled) {
          setBootResult({ key: bootKey, workflow, dataUpdates, error: "" });
        }
      } catch (error) {
        if (!cancelled) {
          setBootResult({
            key: bootKey,
            workflow: null,
            dataUpdates: null,
            error: formatFirestoreErrorMessage(error, "Could not connect to your Firestore workspace."),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authReady, user, bootKey]);

  const hasBootForKey = bootResult?.key === bootKey;
  const bootError = hasBootForKey ? bootResult.error : "";
  const resolvedWorkflow = hasBootForKey ? bootResult.workflow : (cachedBoot?.workflow ?? null);
  const resolvedDataUpdates = hasBootForKey ? bootResult.dataUpdates : (cachedBoot?.dataUpdates ?? null);
  const bootLoading = Boolean(user) && !hasBootForKey && !cachedBoot;

  const signIn = useCallback(async () => {
    if (signingIn) return;
    setSigningIn(true);
    setAuthError("");
    try {
      const result = await signInWithPopup(auth, googleProvider);
      const token = extractDriveAccessToken(result);
      setDriveAccessToken(token);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
        setAuthError("Sign-in popup was closed before completing.");
      } else if (code === "auth/popup-blocked") {
        setAuthError("Popup was blocked by your browser. Allow popups for this site and try again.");
      } else {
        setAuthError(error instanceof Error ? error.message : "Could not sign in with Google.");
      }
    } finally {
      setSigningIn(false);
    }
  }, [signingIn]);

  const clearDriveAccessToken = useCallback(() => {
    clearCachedDriveAccessToken();
    setDriveAccessToken(null);
  }, []);

  const requestDriveAccessToken = useCallback(async (options?: { forceConsent?: boolean }): Promise<string> => {
    const existing = !options?.forceConsent ? getCachedDriveAccessToken() : null;
    if (existing) {
      setDriveAccessToken(existing);
      return existing;
    }

    const provider = createGoogleAuthProvider(true);
    const params: Record<string, string> = {};
    if (auth.currentUser?.email) {
      params.login_hint = auth.currentUser.email;
    }
    if (options?.forceConsent) {
      params.prompt = "consent select_account";
    }
    if (Object.keys(params).length) {
      provider.setCustomParameters(params);
    }

    try {
      const result = auth.currentUser
        ? await reauthenticateWithPopup(auth.currentUser, provider)
        : await signInWithPopup(auth, provider);
      const token = extractDriveAccessToken(result);
      if (!token) {
        throw new Error("Google Drive permission was not granted. Please try again and allow Drive access.");
      }
      setDriveAccessToken(token);
      return token;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
        throw new Error("Google Drive sign-in popup was closed before completing.");
      }
      if (code === "auth/popup-blocked") {
        throw new Error("Popup was blocked by your browser. Allow popups for this site and try again.");
      }
      throw error;
    }
  }, []);

  const logOut = useCallback(async () => {
    clearCachedDriveAccessToken();
    setDriveAccessToken(null);
    await signOut(auth);
  }, []);

  const contextValue: FirebaseAuthContextValue = {
    user,
    uid: user?.uid ?? null,
    authReady,
    driveAccessToken,
    signIn,
    requestDriveAccessToken,
    clearDriveAccessToken,
    logOut,
  };

  return (
    <FirebaseAuthContext.Provider value={contextValue}>
      {!authReady ? (
        <>
          <header className="app-header">
            <div className="topbar">
              <div className="brand">
                <span className="brand-icon"><Database size={20} /></span>
                Product Database
              </div>
            </div>
          </header>
          <main className="panel signed-out" aria-busy="true">
            <h1>Loading Product Database…</h1>
            <p className="muted">Checking your workspace session.</p>
          </main>
        </>
      ) : !user ? (
        <>
          <header className="app-header">
            <div className="topbar">
              <div className="brand">
                <span className="brand-icon"><Database size={20} /></span>
                Product Database
              </div>
            </div>
          </header>
          <main className="panel signed-out">
            <h1>Sign in to Product Database</h1>
            <p className="muted">
              Sign in with your Google account to access your private Firestore database and import
              repair folders directly from Google Drive.
            </p>
            <button
              type="button"
              className="gsi-material-button"
              onClick={() => void signIn()}
              disabled={signingIn}
            >
              <div className="gsi-material-button-state" />
              <div className="gsi-material-button-content-wrapper">
                <div className="gsi-material-button-icon" aria-hidden="true">
                  <svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
                    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
                    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
                    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
                    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
                    <path fill="none" d="M0 0h48v48H0z" />
                  </svg>
                </div>
                <span className="gsi-material-button-contents">
                  {signingIn ? "Signing in…" : "Sign in with Google"}
                </span>
              </div>
            </button>
            {authError && <p className="notice" role="alert">{authError}</p>}
          </main>
        </>
      ) : bootLoading || (!cachedBoot && Boolean(bootError)) ? (
        <>
          <header className="app-header">
            <div className="topbar">
              <div className="brand">
                <span className="brand-icon"><Database size={20} /></span>
                Product Database
              </div>
              <div className="workspace-account">
                <span className="private-label">{user.email ?? user.displayName ?? "Signed in"}</span>
                <button className="workspace-signout" type="button" onClick={() => void logOut()}>
                  Sign out
                </button>
              </div>
            </div>
          </header>
          <main className="panel signed-out" aria-busy={bootLoading}>
            {bootError ? (
              <>
                <h1>Could not load workspace</h1>
                <p className="notice" role="alert">{bootError}</p>
                <div style={{ marginTop: 16 }}>
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => setBootAttempt((n) => n + 1)}
                  >
                    Try again
                  </button>
                </div>
              </>
            ) : (
              <>
                <h1>Opening your Firestore workspace…</h1>
                <p className="muted">Loading saved workflow settings and update history.</p>
              </>
            )}
          </main>
        </>
      ) : (
        children ?? (
          <ProductWorkspace
            key={user.uid}
            initialWorkflow={resolvedWorkflow}
            initialDataUpdates={resolvedDataUpdates}
          />
        )
      )}
    </FirebaseAuthContext.Provider>
  );
}
