import * as oidc from "openid-client";
import type { OidcSettings } from "../config/env.js";

const ttl = 600_000;

interface Login {
  state: string;
  nonce: string;
  verifier: string;
  expires: number;
  next: string | null;
  client: oidc.Configuration;
}

// One process owns the login transaction, just like our TOTP challenges.
// Only an opaque, signed handle travels in the browser cookie.
export function createOidcLogin(settings: OidcSettings) {
  const pending = new Map<string, Login>();
  let discovery: Promise<oidc.Configuration> | undefined;
  let refreshAt = 0;

  function configuration() {
    if (!discovery || Date.now() >= refreshAt) {
      refreshAt = Date.now() + ttl;
      discovery = oidc.discovery(
        new URL(settings.issuer), settings.clientId,
        { client_secret: settings.clientSecret, id_token_signed_response_alg: "RS256" },
        oidc.ClientSecretBasic(settings.clientSecret),
        { execute: [oidc.enableNonRepudiationChecks], timeout: 8 }
      ).then(client => {
        const metadata = client.serverMetadata();
        if (metadata.issuer !== settings.issuer ||
            ![metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]
              .every(endpoint => endpoint && new URL(endpoint).protocol === "https:")) {
          throw new Error("Invalid OIDC discovery metadata");
        }
        return client;
      }).catch(error => {
        discovery = undefined;
        throw error;
      });
    }
    return discovery;
  }

  return {
    async start(next: string | null) {
      const client = await configuration();
      const verifier = oidc.randomPKCECodeVerifier();
      const challenge = await oidc.calculatePKCECodeChallenge(verifier);
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const handle = oidc.randomState();
      const url = oidc.buildAuthorizationUrl(client, {
        redirect_uri: settings.callback, response_type: "code", scope: "openid",
        state, nonce, code_challenge: challenge, code_challenge_method: "S256"
      });
      if (settings.trustPocketIdPasskey) url.searchParams.set("prompt", "login");
      const now = Date.now();
      for (const [key, value] of pending) if (value.expires <= now) pending.delete(key);
      if (pending.size >= 1024) throw new Error("Too many pending sign-ins");
      pending.set(handle, { state, nonce, verifier, expires: now + ttl, next, client });
      return { url, handle };
    },

    async finish(handle: string, requestUrl: string) {
      const login = pending.get(handle);
      pending.delete(handle);
      if (!login || login.expires <= Date.now()) throw new Error("Sign-in expired");
      // Never derive the callback origin from Host or forwarding headers.
      const callback = new URL(settings.callback);
      callback.search = new URL(requestUrl, callback).search;
      const tokens = await oidc.authorizationCodeGrant(login.client, callback, {
        expectedState: login.state, expectedNonce: login.nonce, pkceCodeVerifier: login.verifier
      });
      const claims = tokens.claims();
      if (!claims || claims.sub !== settings.subject) throw new Error("Unbound account");

      // Pocket ID emits exactly ["phr"] for a passkey and ["otp"] for login codes.
      // Bound the signed authentication time to this transaction, allowing clock skew.
      const authTime = claims.auth_time;
      const skew = 30;
      const started = Math.floor((login.expires - ttl) / 1000);
      const trustedPasskey = settings.trustPocketIdPasskey &&
        Array.isArray(claims.amr) && claims.amr.length === 1 && claims.amr[0] === "phr" &&
        typeof authTime === "number" && Number.isSafeInteger(authTime) &&
        authTime >= started - skew && authTime <= Math.floor(Date.now() / 1000) + skew;
      return { next: login.next, trustedPasskey };
    }
  };
}
