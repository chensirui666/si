export type BrowserAuthFile = {
  version: 1;
  secret: string;
};


export type CredentialEndpoint = { baseUrl: string; api: string };
export type ApiKeyCredential = { type: 'api_key'; key?: string; env?: Record<string, string> };
export type OAuthCredential = { type: 'oauth'; access: string; refresh: string; expires: number; [field: string]: unknown };
export type Credential = ApiKeyCredential | OAuthCredential;
export type StoredCredential = (ApiKeyCredential & { endpoint?: CredentialEndpoint; nativeZai?: true }) | OAuthCredential;
export type AuthFile = Record<string, StoredCredential>;
export type CredentialInfo = { providerId: string; type: Credential['type'] };
export type CredentialReadOptions = { signal?: AbortSignal; endpoint?: CredentialEndpoint };

export type CredentialStatus =
  | { state: 'missing' }
  | { state: 'configured' }
  | { state: 'needs-confirmation'; message: string }
  | { state: 'error'; message: string };
