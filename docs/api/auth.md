# Authentication UI endpoints

`GET /api/auth/session` is the public, no-store session probe used by shared
page chrome. It always returns HTTP 200:

```json
{ "user": null }
```

With a valid signed server session it returns the same public account object as
`/api/auth/me`. It never creates a session and never returns secrets.

`GET /api/auth/me` keeps its strict authenticated semantics and returns 401
without a valid session. Login, second factor and logout remain under
`/api/auth/*`.

## Owner login with OpenID Connect

Configure one confidential provider using Authorization Code, S256 PKCE,
RS256 ID tokens, HTTPS discovery and client_secret_basic. Register exactly
`https://<your-host>/api/auth/oidc/callback`. Set `PUBLIC_BASE_URL` to the
HTTPS origin without a path. Set `OIDC_ISSUER` to the exact issuer, plus
`OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `OIDC_OWNER_SUB` in the server
environment. Use the stable subject assigned to this client, never an email
address. Optional `OIDC_PROVIDER_NAME` sets the button label. Provision the
local Owner first. There is no automatic account creation or linking.

- GET /api/auth/config and GET /api/admin/account include only the optional
  public label `oidcProviderName` for the provider. Missing configuration
  disables this method. Password and GitHub do not depend on discovery.
- GET /api/auth/oidc?next=… starts a ten-minute single-use transaction
  with a signed, HTTP-only cookie. The API holds the verifier and nonce
  in memory, so a process restart requires starting login again.
- GET /api/auth/oidc/callback verifies state, PKCE, signature, issuer,
  audience, nonce, time claims and exact subject. Only the existing Owner
  can sign in. Only local Admin paths are accepted. By default, enabled
  TOTP requires a second factor for all login methods.
- Set `OIDC_TRUST_POCKET_ID_PASSKEY=true` only for a trusted Pocket ID issuer
  that requires fresh passkey verification and controls its own AMR claims.
  NodeBeacon requests `prompt=login`. A verified owner ID token with exactly
  `amr=["phr"]` and an integer `auth_time` within the current authorization
  transaction (30 seconds of clock tolerance) satisfies the second factor.
  Login codes, missing or ambiguous proof and older authentication still
  require local TOTP when enabled. Invalid tokens are rejected. The login
  audit records `pocket_id_passkey` for accepted proof. Password and GitHub
  keep local TOTP. Set the flag to false and restart to restore the default.
- Failed exchanges redirect to /login?error=oidc_failed. Do not log
  callback query strings in reverse proxies. Remove the OIDC settings
  and restart to disable this method without changing the database.
