import { error, type RequestEvent } from '@sveltejs/kit';

export interface WorkerEnv {
  APP_NAME?: string;
  DATA_LIFECYCLE_ENABLED?: string;
  DOCS_TEST_ENABLED?: string;
  DOCS_ENROLLMENT_PAUSED?: string;
  DOCS_READ_ONLY?: string;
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
  RELIABILITY_SIGNALS_ENABLED?: string;
  RELIABILITY_REQUESTS?: AnalyticsEngineDataset;
  DOCUMENTS?: Fetcher;
}

export function previewEnabled(env: WorkerEnv | undefined, url: URL) {
  return env?.DOCS_TEST_ENABLED === 'true'
    && env.DOCS_ORIGIN === url.origin
    && /^ts-[a-z\d-]+-web\.[a-z\d-]+\.workers\.dev$/.test(url.hostname);
}

export function preview(event: RequestEvent) {
  return previewEnabled(event.locals.env, event.url);
}

export function failRequest(event: RequestEvent, status: number, message: string, retry?: App.Error['retry']): never {
  if (event.isDataRequest && status >= 500) event.locals.dataFailureStatus = status;
  error(status, { message, requestId: event.locals.requestId, retry });
}
