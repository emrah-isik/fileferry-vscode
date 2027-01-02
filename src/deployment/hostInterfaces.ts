/**
 * What the deployment core needs from the program it runs in. VS Code is the
 * one host today. Its own types satisfy these interfaces, so the editor side
 * passes its objects as they are; the core never imports `vscode`.
 * `coreBoundary.test.ts` enforces that, type-only imports included.
 */

/** Somewhere to write lines the user can read. */
export interface OutputSink {
  appendLine(value: string): void;
}

/** An output that can be brought to the front. */
export interface RevealableOutput extends OutputSink {
  show(preserveFocus?: boolean): void;
}

/** The whole output channel, for the wrapper that masks secrets and stands in for it. */
export interface HostOutputChannel extends OutputSink {
  readonly name: string;
  append(value: string): void;
  replace(value: string): void;
  clear(): void;
  show(columnOrPreserveFocus?: number | boolean, preserveFocus?: boolean): void;
  hide(): void;
  dispose(): void;
}

/** Tells running work that the user cancelled it. */
export interface CancellationSignal {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}
