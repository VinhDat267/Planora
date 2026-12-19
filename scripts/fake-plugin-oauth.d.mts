import type { Server } from 'node:http';

export type FakePluginOAuthIssuerMode = 'valid' | 'omit' | 'wrong' | 'duplicate';

export type FakePluginOAuthTokenAuthMethod =
  | 'client_secret_post'
  | 'client_secret_basic'
  | 'none';

export interface FakePluginOAuthClientConfig {
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: FakePluginOAuthTokenAuthMethod;
  allowedRedirectUris?: string[];
}

export interface FakePluginOAuthServerOptions {
  port?: number;
  issuer?: string;
  wrongIssuer?: string;
  issuerMode?: FakePluginOAuthIssuerMode;
  clientId?: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: FakePluginOAuthTokenAuthMethod;
  allowedClients?: FakePluginOAuthClientConfig[];
  allowedRedirectUris?: string[];
  accessTokenTtlSeconds?: number;
  rotatingRefreshTokens?: boolean;
  defaultScope?: string;
}

export interface FakePluginOAuthStats {
  authorizeHits: number;
  authCodeTokenHits: number;
  refreshTokenHits: number;
  invalidGrantHits: number;
  lastAuthorizeRedirectUrl: string | null;
  issuedAccessTokens: string[];
  issuedRefreshTokens: string[];
}

export interface FakePluginOAuthServer {
  server: Server;
  origin: string;
  port: number;
  issuer: string;
  authorizeUrl: string;
  tokenUrl: string;
  stats: FakePluginOAuthStats;
  setIssuerMode(mode: FakePluginOAuthIssuerMode, customWrongIssuer?: string): void;
  setAccessTokenTtlSeconds(seconds: number): void;
  expireAccessToken(token: string): void;
  expireAllAccessTokens(): void;
  validateBearerToken(token: string): boolean;
  resetStats(): void;
  close(): Promise<void>;
}

export function startFakePluginOAuthServer(
  options?: FakePluginOAuthServerOptions,
): Promise<FakePluginOAuthServer>;
