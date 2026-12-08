import type { SandboxLimits, SandboxOutcome } from './code-sandbox.js';

export interface WorkerRun {
  readonly type: 'run';
  readonly code: string;
  readonly catalog: [string, string[]][];
  readonly limits: SandboxLimits;
  readonly deadline: number;
}

export type WorkerRequest =
  | {
      readonly type: 'call';
      readonly id: number;
      readonly server: string;
      readonly tool: string;
      readonly args: Record<string, unknown>;
      readonly timeoutMs: number;
    }
  | {
      readonly type: 'lookup';
      readonly id: number;
      readonly kind: 'search' | 'describe';
      readonly args: unknown[];
      readonly timeoutMs: number;
    };

export type WorkerReply =
  | { readonly type: 'reply'; readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly type: 'reply'; readonly id: number; readonly ok: false; readonly error: string };

export interface WorkerDone {
  readonly type: 'done';
  readonly outcome: SandboxOutcome;
}
