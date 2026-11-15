import React from "react";
import { Button } from "./components/ui/button.js";

/**
 * Without this, one error while drawing anything makes React remove the whole window and leave it
 * blank. It shows what happened and a way back instead. Saved chats and sessions are not affected.
 */
export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error?: Error }
> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error): void {
    console.error(`Kairo could not draw the window: ${error.message}`);
  }

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 p-8 text-center">
        <h1 className="m-0 text-lg font-medium">Something went wrong</h1>
        <p className="m-0 max-w-[480px] text-sm text-muted-foreground">
          {this.state.error.message}
        </p>
        <Button onClick={() => window.location.reload()}>Reload Kairo</Button>
      </div>
    );
  }
}
