import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildTestApp, OWNER_EMAIL, OWNER_PASSWORD } from "./helpers.js";
import { generateTotpCode } from "../src/services/totpService.js";

const issuer = "https://id.example";
const callback = "https://monitor.example/api/auth/oidc/callback";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const env = {
  OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "test-app", OIDC_CLIENT_SECRET: "test-secret",
  OIDC_PROVIDER_NAME: "Test SSO", OIDC_OWNER_SUB: "owner-sub", PUBLIC_BASE_URL: "https://monitor.example"
};

describe("Owner OpenID Connect", () => {
  let app: FastifyInstance;
  let params: URLSearchParams;
  let claims: Record<string, unknown>;
  let corrupt: boolean;
  let exchanges: number;

  beforeEach(async () => {
    corrupt = false;
    claims = {};
    exchanges = 0;
    app = await buildTestApp(env);
    vi.stubGlobal("fetch", async (url: URL | string, init: RequestInit) => {
      switch (String(url)) {
        case issuer + "/.well-known/openid-configuration":
          return Response.json({
            issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
            jwks_uri: issuer + "/keys", response_types_supported: ["code"],
            id_token_signing_alg_values_supported: ["RS256"], subject_types_supported: ["public"]
          });
        case issuer + "/keys":
          return Response.json({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256" }] });
        case issuer + "/token": {
          exchanges++;
          const form = new URLSearchParams(String(init.body));
          const challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
          if (challenge !== params.get("code_challenge") || form.get("redirect_uri") !== callback) throw Error("bad exchange");
          const now = Math.floor(Date.now() / 1000);
          const payload = encode({ alg: "RS256", kid: "test" }) + "." + encode({
            sub: env.OIDC_OWNER_SUB, aud: env.OIDC_CLIENT_ID, iss: issuer, nonce: params.get("nonce"),
            exp: now + 120, iat: now, ...claims
          });
          const sig = sign("RSA-SHA256", Buffer.from(corrupt ? "invalid" : payload), keys.privateKey);
          return Response.json({ access_token: "mock", token_type: "Bearer", id_token: payload + "." + sig.toString("base64url") });
        }
        default: throw Error("unexpected provider route");
      }
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await app.close();
  });

  async function start(next = "/admin/logs") {
    const res = await app.inject({ url: "/api/auth/oidc?next=" + encodeURIComponent(next), headers: { host: "other.example" } });
    expect(res.headers.location).toMatch(/^https:\/\/id\.example\/authorize\?/);
    params = new URL(res.headers.location!).searchParams;
    expect(params.get("redirect_uri")).toBe(callback);
    expect(params.get("scope")).toBe("openid");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("nonce")).toBeTruthy();
    const cookie = res.cookies.find(c => c.name === "nb_oidc")!;
    expect(cookie.httpOnly).toBe(true);
    return { url: "/api/auth/oidc/callback?code=test&state=" + params.get("state"), cookies: { nb_oidc: cookie.value } };
  }

  it("publishes only a label, logs in the bound owner and consumes state once", async () => {
    expect((await app.inject({ url: "/api/auth/config" })).json()).toEqual({
      githubLoginEnabled: false, passwordLoginEnabled: true, oidcProviderName: "Test SSO"
    });
    const req = await start();
    const res = await app.inject(req);
    expect(res.headers.location).toBe("/admin/logs");
    const session = res.cookies.find(c => c.name === "nb_session")!;
    expect((await app.inject({ url: "/api/auth/me", cookies: { nb_session: session.value } })).json().user.id).toBe("owner");
    expect((await app.inject(req)).headers.location).toBe("/login?error=oidc_failed");
    expect(exchanges).toBe(1);
  });

  it.each([{ sub: "another", email: OWNER_EMAIL }, { nonce: "different" }, { iss: "https://other.example" },
    { aud: "other" }, { exp: 1 }, { signature: "invalid" }])("rejects invalid identity %j", async invalid => {
    claims = invalid;
    corrupt = "signature" in invalid;
    const res = await app.inject(await start());
    expect(res.headers.location).toBe("/login?error=oidc_failed");
    expect(res.cookies.some(c => c.name === "nb_session")).toBe(false);
  });

  it("rejects unbound, wrong and expired state before exchange", async () => {
    const req = await start();
    expect((await app.inject({ url: req.url })).headers.location).toContain("oidc_failed");
    expect((await app.inject({ ...req, url: req.url + "x" })).headers.location).toContain("oidc_failed");
    const expired = await start();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601_000);
    expect((await app.inject(expired)).headers.location).toContain("oidc_failed");
    expect(exchanges).toBe(0);
  });

  it("drops external return paths", async () => {
    expect((await app.inject(await start("//other.example"))).headers.location).toBe("/admin");
  });

  it("keeps the existing second factor mandatory", async () => {
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: OWNER_EMAIL, password: OWNER_PASSWORD } });
    const cookies = { nb_session: login.cookies.find(c => c.name === "nb_session")!.value };
    const setup = await app.inject({ method: "POST", url: "/api/admin/2fa/setup", cookies, payload: { currentPassword: OWNER_PASSWORD } });
    const confirm = await app.inject({ method: "POST", url: "/api/admin/2fa/confirm", cookies, payload: { code: generateTotpCode(setup.json().secret) } });
    expect(confirm.statusCode).toBe(200);
    const res = await app.inject(await start());
    expect(res.headers.location).toBe("/login?step=second-factor&next=%2Fadmin%2Flogs");
    expect(res.cookies.some(c => c.name === "nb_session")).toBe(false);
    const challenge = res.cookies.find(c => c.name === "nb_login_challenge")!;
    const done = await app.inject({ method: "POST", url: "/api/auth/2fa", cookies: { nb_login_challenge: challenge.value }, payload: { code: confirm.json().recoveryCodes[0] } });
    expect(done.cookies.some(c => c.name === "nb_session")).toBe(true);
  });
});
