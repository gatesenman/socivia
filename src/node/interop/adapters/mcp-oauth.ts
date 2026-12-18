import crypto from 'node:crypto';
import type { FetchLike, OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { SecretStore } from '../../secrets.js';
import { BRAND } from '../../../shared/brand.js';
import { checkOutboundUrl } from '../net.js';

/**
 * Signing in to another product's MCP server on that product's own website (OAuth with PKCE).
 *
 * The owner presses "sign in"; this app works out the product's sign-in address and hands it to
 * the page, which opens it in the owner's browser. The owner signs in there. The product then
 * sends the browser back to this computer with a one-time code, which is traded for tokens.
 * This app never sees the owner's password for that product. What is kept (the registration,
 * the tokens) is kept with the other secrets, never in the settings table.
 */
interface Kept {
  /** The return address the registration was made for; a registration for another one is useless. */
  redirect?: string;
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
}

const key = (sourceId: string) => `mcp.source.${sourceId}.oauth`;

export class SignInStore {
  constructor(private readonly secrets: SecretStore) {}

  read(sourceId: string): Kept {
    try {
      return JSON.parse(this.secrets.get(key(sourceId)) ?? '{}') as Kept;
    } catch {
      return {};
    }
  }
  write(sourceId: string, kept: Kept) {
    this.secrets.set(key(sourceId), JSON.stringify(kept));
  }
  clear(sourceId: string) {
    this.secrets.delete(key(sourceId));
  }
  signedIn(sourceId: string): boolean {
    return !!this.read(sourceId).tokens?.access_token;
  }
}

/** Every address used during a sign-in must be https, or this computer itself; redirects are not followed. */
export const guardedFetch: FetchLike = async (input, init) => {
  const url = checkOutboundUrl(String(input instanceof URL ? input : typeof input === 'string' ? input : (input as { url: string }).url));
  if (url.username || url.password) throw new Error('That address carries a user name or password.');
  return fetch(url, { ...init, redirect: 'error' });
};

/** Thrown when a stored sign-in no longer works and the owner has to sign in again. */
export class SignInNeeded extends Error {
  code = 'signin_needed';
  constructor() {
    super('Sign in to it again on the Connect page.');
  }
}

/**
 * One source's side of the sign-in. `interactive` is set only while the owner is signing in:
 * it carries the one-time state value and receives the address to open. Without it (a workflow
 * run, a check), nothing is ever opened; a sign-in that has lapsed is reported instead.
 */
export class SourceSignIn implements OAuthClientProvider {
  constructor(
    private readonly store: SignInStore,
    private readonly sourceId: string,
    private readonly redirect: string,
    private readonly interactive: { state: string; open: (url: URL) => void } | null = null,
  ) {}

  /** Warnings from the library can mention addresses; they are not written anywhere. */
  sdkLogger = {};

  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: BRAND.name, redirect_uris: [this.redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }
  state() {
    return this.interactive?.state ?? crypto.randomBytes(24).toString('base64url');
  }
  private patch(change: (k: Kept) => void) {
    const kept = this.store.read(this.sourceId);
    change(kept);
    this.store.write(this.sourceId, kept);
  }
  clientInformation() {
    const kept = this.store.read(this.sourceId);
    return kept.redirect === this.redirect ? kept.client : undefined;
  }
  saveClientInformation(client: StoredOAuthClientInformation) {
    this.patch((k) => {
      k.client = client;
      k.redirect = this.redirect;
    });
  }
  tokens() {
    return this.store.read(this.sourceId).tokens;
  }
  saveTokens(tokens: StoredOAuthTokens) {
    this.patch((k) => {
      k.tokens = tokens;
      delete k.verifier;
    });
  }
  saveCodeVerifier(verifier: string) {
    this.patch((k) => (k.verifier = verifier));
  }
  codeVerifier() {
    const v = this.store.read(this.sourceId).verifier;
    if (!v) throw new Error('This sign-in was not started here.');
    return v;
  }
  discoveryState() {
    return this.store.read(this.sourceId).discovery;
  }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.patch((k) => (k.discovery = state));
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    this.patch((k) => {
      if (scope === 'all' || scope === 'client') delete k.client;
      if (scope === 'all' || scope === 'tokens') delete k.tokens;
      if (scope === 'all' || scope === 'verifier') delete k.verifier;
      if (scope === 'all' || scope === 'discovery') delete k.discovery;
    });
  }
  redirectToAuthorization(url: URL) {
    if (!this.interactive) throw new SignInNeeded();
    const checked = checkOutboundUrl(url.toString());
    if (checked.username || checked.password) throw new Error('That sign-in address carries a user name or password.');
    this.interactive.open(checked);
  }
}
