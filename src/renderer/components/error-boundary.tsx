import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import i18n from "@/i18n";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Optional label shown in the fallback to identify the failed region. */
  label?: string;
  /** Compact inline fallback for small regions (e.g. a single tool card). */
  inline?: boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Catches render errors in a subtree so a single broken component cannot
 * unmount the entire React root (which would leave a blank window).
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary]", this.props.label ?? "region", error, info);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const message = error.message || String(error);
    if (this.props.inline) {
      return (
        <div className="rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          {i18n.t("common:error.renderFailed")}
          <span className="ml-1 font-mono text-xs opacity-80">{message}</span>
        </div>
      );
    }

    return (
      <div className="flex h-dvh w-dvw flex-col items-center justify-center gap-4 bg-background p-6 text-foreground">
        <div className="flex max-w-md flex-col items-center gap-2 text-center">
          <h1 className="text-lg font-semibold">
            {i18n.t("common:error.renderFailed")}
          </h1>
          <p className="text-sm text-muted-foreground wrap-break-word font-mono">
            {message}
          </p>
        </div>
        <div className="flex gap-2">
          <Button onClick={this.handleReset}>
            {i18n.t("common:error.retry")}
          </Button>
          <Button variant="outline" onClick={() => window.location.reload()}>
            {i18n.t("common:error.reload")}
          </Button>
        </div>
      </div>
    );
  }
}
