"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";
import { Database, ShieldAlert } from "lucide-react";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class FirestoreErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: formatFirestoreErrorMessage(error, "Something went wrong while communicating with Firestore."),
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Workspace ErrorBoundary caught an error:", error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <>
        <header className="app-header">
          <div className="topbar">
            <div className="brand">
              <span className="brand-icon"><Database size={20} /></span>
              Product Database
            </div>
          </div>
        </header>
        <main className="panel signed-out" role="alert">
          <div className="import-top">
            <div className="folder-icon"><ShieldAlert size={24} strokeWidth={1.6} /></div>
            <div>
              <h1>Workspace error</h1>
              <p>{this.state.message}</p>
            </div>
          </div>
          <div style={{ marginTop: 18 }}>
            <button
              type="button"
              className="button primary"
              onClick={() => this.setState({ hasError: false, message: "" })}
            >
              Reload workspace
            </button>
          </div>
        </main>
      </>
    );
  }
}
