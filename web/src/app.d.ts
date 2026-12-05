import type { WorkerEnv } from '#lib/server/platform.ts';

declare global {
  namespace App {
    interface Error { message: string; requestId: string; retry?: 'signin' | 'open'; canExport?: boolean }
    interface Locals {
      env: WorkerEnv;
      verifiedSession?: boolean;
      dataFailureStatus?: number;
      requestId: string;
      retrySave?: boolean;
      deniedSave?: { signedIn: boolean; canExport: boolean };
    }
  }
}

export {};
