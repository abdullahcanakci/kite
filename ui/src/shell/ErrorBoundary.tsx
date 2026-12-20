import { Component, type ErrorInfo, type ReactNode } from "react";

interface State {
  error: Error | null;
}

/**
 * The one class component in the panel: React has no hook for catching render errors. Shows a
 * plain recovery screen instead of a blank page.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Panel crashed", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="full-page">
        <div className="full-page-card" role="alert">
          <h1 className="full-page-title">Something went wrong</h1>
          <p className="muted">The panel hit an error it could not recover from. Reloading usually fixes it; nothing you saved is lost.</p>
          <pre className="mono full-page-detail">{this.state.error.message}</pre>
          <div>
            <button type="button" className="btn btn-filled" onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        </div>
      </div>
    );
  }
}
