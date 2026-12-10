import type { CredentialEndpoint } from './types.js';

export function normalizeCredentialBaseUrl(value: string): string {
  const invalid = () => new Error('Use an HTTP(S) endpoint without credentials, a query, or a fragment.');
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed) || /[\s\\\x00-\x1f\x7f?#]/u.test(trimmed)) throw invalid();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalid();
  }
  if (url.username || url.password || /^https?:\/\/[^/]*@/i.test(trimmed)) throw invalid();
  return url.href.replace(/\/+$/, '');
}

export class CredentialReconfirmationError extends Error {}

export function credentialEndpointsMatch(left: CredentialEndpoint, right?: CredentialEndpoint): boolean {
  if (!right || left.api !== right.api) return false;
  if (left.baseUrl === right.baseUrl) return true;
  try {
    return normalizeCredentialBaseUrl(left.baseUrl) === normalizeCredentialBaseUrl(right.baseUrl);
  } catch {
    return false;
  }
}

export function validateCredentialEndpoint(saved: CredentialEndpoint, current?: CredentialEndpoint): void {
  if (!credentialEndpointsMatch(saved, current)) {
    throw new CredentialReconfirmationError('Confirm the API Key for the current address and protocol.');
  }
}
