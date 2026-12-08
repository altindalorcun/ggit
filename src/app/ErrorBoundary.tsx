import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { describeError, logError } from "./diagnostics";
import { Button } from "../design/primitives";

function Fallback() {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        height: "100vh",
        padding: 24,
        textAlign: "center",
        color: "var(--text-primary)",
      }}
    >
      <h1 style={{ margin: 0, fontSize: 18 }}>{t("errors.unexpectedTitle")}</h1>
      <p style={{ margin: 0, maxWidth: 420, color: "var(--text-secondary)" }}>
        {t("errors.unexpectedBody")}
      </p>
      <Button onClick={() => window.location.reload()}>{t("errors.reload")}</Button>
    </div>
  );
}

interface State {
  failed: boolean;
}

/** Last line of defence: a render error shows a calm fallback instead of a blank window. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("ggit: unexpected render error", error, info.componentStack);
    logError(`render error: ${describeError(error)}`);
  }

  render() {
    return this.state.failed ? <Fallback /> : this.props.children;
  }
}
