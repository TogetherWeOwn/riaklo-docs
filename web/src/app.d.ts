import type { WorkerEnv } from '$lib/server/platform';

declare global {
  namespace App {
    interface Error { message: string; requestId: string; canExport?: boolean }
    interface Locals {
      requestId: string;
      deniedSave?: { signedIn: boolean; canExport: boolean };
    }
    interface Platform { env: WorkerEnv }
  }
}

export {};
