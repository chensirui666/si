import {
  McpAuthRequiredError, McpConnectionClosedError, McpHttpError, McpOAuthAuthorizationRequiredError,
  McpSessionExpiredError, McpTimeoutError,
} from '@agent-learning/mcp';

export const retryDelays = [250, 1_000];
export const connectTimeout = 15_000;

export const authorizationRequired = (error: unknown) =>
  error instanceof McpAuthRequiredError || error instanceof McpOAuthAuthorizationRequiredError;

export function offlineConnectionError(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause ?? error : error;
  return Boolean(cause && typeof cause === 'object' && 'code' in cause
    && ['ENETDOWN', 'ENETUNREACH', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENONET'].includes(String(cause.code)));
}

export function transientConnectionError(error: unknown): boolean {
  if (error instanceof McpSessionExpiredError) return true;
  if (error instanceof McpHttpError) {
    return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501);
  }
  return error instanceof TypeError || error instanceof McpTimeoutError || error instanceof McpConnectionClosedError;
}
