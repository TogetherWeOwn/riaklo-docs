import { error, type RequestEvent } from '@sveltejs/kit';

export interface WorkerEnv {
  APP_NAME?: string;
  DATA_LIFECYCLE_ENABLED?: string;
  DOCS_TEST_ENABLED?: string;
  DOCS_ORIGIN?: string;
  CORE_ISSUER?: string;
  CORE_CLIENT_ID?: string;
  CORE_AUTH?: Fetcher;
  SIGNIN_RATE_LIMIT?: RateLimit;
  DOCS_COOKIE_KEY?: string;
  CF_WEB_ANALYTICS_TOKEN?: string;
  SUPPORT_INTAKE_ENABLED?: string;
  SUPPORT_REPORT_ORIGIN?: string;
  GIT_SHA?: string;
  DOCUMENTS?: Fetcher;
}

export function preview(event: RequestEvent) {
  const env = event.locals.env;
  return env?.DOCS_TEST_ENABLED === 'true'
    && env.DOCS_ORIGIN === event.url.origin
    && /^ts-[a-z\d-]+-web\.[a-z\d-]+\.workers\.dev$/.test(event.url.hostname);
}

export function failRequest(event: RequestEvent, status: number, message: string): never {
  error(status, { message, requestId: event.locals.requestId });
}
