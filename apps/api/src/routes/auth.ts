import { createOidcLogin } from "../services/oidcLogin.js";
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  buildApiError,
  type AuthConfigResponse,
  type AuthResponse,
  type AuthSessionResponse,
  type LoginRequest,
  type SecondFactorRequiredResponse
} from "@nodebeacon/shared";
import type { ApiEnv } from "../config/env.js";
import type { AuthService } from "../services/authService.js";
import type { SessionService } from "../services/sessionService.js";
import type { AuditService } from "../services/auditService.js";
import { buildAuthorizeUrl, exchangeCodeForIdentity } from "../services/githubOAuth.js";
import type { AuthChallengeService } from "../services/authChallengeService.js";
import { AUTH_CHALLENGE_COOKIE, AUTH_CHALLENGE_TTL_SECONDS } from "../services/authChallengeService.js";

const OAUTH_STATE_COOKIE = "nb_oauth_state";
const OAUTH_RETURN_COOKIE = "nb_oauth_return";

function sanitizeOauthReturnPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (
    (!path.startsWith("/admin/") && path !== "/admin" && !path.startsWith("/admin-v2/") && path !== "/admin-v2") ||
    path.startsWith("//") ||
    path.includes("://") ||
    path.includes("\\") ||
    /[\n\r\t]/.test(path)
  ) return null;
  if (path.length > 1024) return null;
  const normalized = new URL(path, "https://localhost");
  if (!/^\/admin(?:-v2)?(?:\/|$)/.test(normalized.pathname)) return null;
  return normalized.pathname + normalized.search;
}

function oauthLoginPath(returnPath: string | null): "/login" | "/login-v2" {
  return returnPath === "/admin-v2" || returnPath?.startsWith("/admin-v2/") ? "/login-v2" : "/login";
}

function oauthLoginRedirect(returnPath: string | null, params: Record<string, string>): string {
  const query = new URLSearchParams(params);
  if (returnPath) query.set("next", returnPath);
  return `${oauthLoginPath(returnPath)}?${query.toString()}`;
}

function setChallengeCookie(reply: FastifyReply, env: ApiEnv, token: string): void {
  reply.setCookie(AUTH_CHALLENGE_COOKIE, token, {
    signed: true,
    httpOnly: true,
    sameSite: "lax",
    secure: env.secureCookie,
    path: "/api/auth",
    maxAge: AUTH_CHALLENGE_TTL_SECONDS
  });
}

function clearChallengeCookie(reply: FastifyReply): void {
  reply.clearCookie(AUTH_CHALLENGE_COOKIE, { path: "/api/auth" });
}

function readChallengeToken(request: FastifyRequest): string | null {
  const raw = request.cookies[AUTH_CHALLENGE_COOKIE];
  if (!raw) return null;
  const unsigned = request.unsignCookie(raw);
  return unsigned.valid && unsigned.value ? unsigned.value : null;
}

function computeRedirectUri(env: ApiEnv, request: FastifyRequest): string {
  if (env.githubCallbackUrl) return env.githubCallbackUrl;
  const forwardedProto = (request.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim();
  const proto = forwardedProto || request.protocol;
  const host = request.headers.host ?? "localhost";
  const base = env.publicBaseUrl ?? `${proto}://${host}`;
  return `${base.replace(/\/+$/, "")}/api/auth/github/callback`;
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  env: ApiEnv,
  authService: AuthService,
  sessionService: SessionService,
  auditService: AuditService,
  challengeService: AuthChallengeService
): Promise<void> {
  // Public: lets the login page decide which sign-in methods to show.
  app.get("/api/auth/config", async (): Promise<AuthConfigResponse> => ({
    passwordLoginEnabled: authService.passwordLoginEnabled,
    oidcProviderName: authService.ownerConfigured ? env.oidc?.providerName : undefined,
    githubLoginEnabled: authService.githubLoginEnabled
  }));

  app.post(
    "/api/auth/login",
    // Only this route opts into rate limiting (plugin registered global:false).
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const body = request.body as Partial<LoginRequest> | undefined;
      const email = typeof body?.email === "string" ? body.email : "";
      const password = typeof body?.password === "string" ? body.password : "";

      if (!email || !password) {
        return reply.code(400).send(buildApiError("invalid_request", "email and password are required."));
      }
      if (!authService.passwordLoginEnabled) {
        return reply.code(503).send(buildApiError("owner_not_configured", "Password login is not configured."));
      }

      const user = await authService.verifyCredentials(email, password);
      if (!user) {
        return reply.code(401).send(buildApiError("invalid_credentials", "Invalid email or password."));
      }
      if (authService.totpEnabled) {
        const token = challengeService.create(user, "password");
        setChallengeCookie(reply, env, token);
        const response: SecondFactorRequiredResponse = { status: "second_factor_required", methods: ["totp", "recovery_code"] };
        return reply.code(202).send(response);
      }

      app.setSession(reply, user);
      auditService.record({ actor: user.id, action: "auth.login", payload: { method: "password" } });
      const response: AuthResponse = { user };
      return reply.send(response);
    }
  );

  app.get("/api/auth/challenge", async (request) => {
    const token = readChallengeToken(request);
    return { required: Boolean(token && challengeService.resolve(token)) };
  });

  // Public session probe for UI chrome. Unlike /api/auth/me it deliberately
  // returns 200 when signed out, avoiding expected 401 noise on public pages.
  app.get("/api/auth/session", async (request): Promise<AuthSessionResponse> => ({ user: request.user ?? null }));

  app.post(
    "/api/auth/2fa",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const token = readChallengeToken(request);
      const challenge = token ? challengeService.resolve(token) : null;
      if (!token || !challenge) {
        clearChallengeCookie(reply);
        return reply.code(401).send(buildApiError("challenge_expired", "The sign-in challenge has expired. Start again."));
      }
      const body = request.body as { code?: unknown } | undefined;
      const code = typeof body?.code === "string" ? body.code : "";
      if (!authService.verifySecondFactor(code)) {
        const failure = challengeService.recordFailure(token);
        if (failure.expired) clearChallengeCookie(reply);
        return reply.code(401).send(buildApiError(failure.expired ? "challenge_expired" : "invalid_second_factor", failure.expired ? "The sign-in challenge has expired. Start again." : "Invalid authenticator or recovery code."));
      }
      challengeService.consume(token);
      clearChallengeCookie(reply);
      app.setSession(reply, challenge.user);
      auditService.record({ actor: challenge.user.id, action: "auth.login", payload: { method: challenge.method, secondFactor: "totp_or_recovery" } });
      const response: AuthResponse = { user: challenge.user };
      return reply.send(response);
    }
  );

  app.post("/api/auth/2fa/cancel", async (request, reply) => {
    const token = readChallengeToken(request);
    if (token) challengeService.consume(token);
    clearChallengeCookie(reply);
    return reply.send({ status: "ok" });
  });

  app.post("/api/auth/logout", async (request, reply) => {
    if (request.sessionId) {
      sessionService.revoke(request.sessionId);
      if (request.user) {
        auditService.record({ actor: request.user.id, action: "auth.logout" });
      }
    }
    app.clearSession(reply);
    return reply.send({ status: "ok" });
  });

  app.get("/api/auth/me", async (request, reply) => {
    if (!request.user) {
      return reply.code(401).send(buildApiError("unauthorized", "Not authenticated."));
    }
    const response: AuthResponse = { user: request.user };
    return reply.send(response);
  });

  app.post("/api/auth/register", async (_request, reply) => {
    // Registration is closed: the owner is provisioned from the environment.
    return reply.code(403).send(buildApiError("registration_disabled", "Registration is disabled."));
  });

  // OIDC is independent of GitHub and password login. A provider outage
  // must not prevent the API starting or the other methods being used.
  const oidc = env.oidc && createOidcLogin(env.oidc);
  const cookieName = "nb_oidc";
  const cookiePath = "/api/auth/oidc";
  const failed = "/login?error=oidc_failed";
  const limit = { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } };

  app.get<{ Querystring: { next?: string } }>(cookiePath, limit, async (request, reply) => {
    if (!oidc || !authService.ownerConfigured) return reply.redirect(failed);
    try {
      const { handle, url } = await oidc.start(sanitizeOauthReturnPath(request.query.next));
      reply.setCookie(cookieName, handle, {
        signed: true, httpOnly: true, sameSite: "lax", secure: env.secureCookie,
        path: cookiePath, maxAge: 600
      });
      return reply.redirect(url.href);
    } catch {
      request.log.warn("OIDC sign-in unavailable");
      return reply.redirect(failed);
    }
  });

  app.get("/api/auth/oidc/callback", limit, async (request, reply) => {
    const raw = request.cookies[cookieName];
    const signed = raw && request.unsignCookie(raw);
    reply.clearCookie(cookieName, { path: cookiePath });
    reply.header("Referrer-Policy", "no-referrer");
    if (!oidc || !signed || !signed.valid || !signed.value) return reply.redirect(failed);
    let result: Awaited<ReturnType<typeof oidc.finish>>;
    try {
      result = await oidc.finish(signed.value, request.url);
    } catch {
      request.log.warn("OIDC sign-in rejected");
      return reply.redirect(failed);
    }
    const owner = authService.getUserById("owner");
    if (!owner || owner.role !== "owner") return reply.redirect(failed);
    const { next, trustedPasskey } = result;
    if (authService.totpEnabled && !trustedPasskey) {
      setChallengeCookie(reply, env, challengeService.create(owner, "oidc"));
      return reply.redirect(oauthLoginRedirect(next, { step: "second-factor" }));
    }
    clearChallengeCookie(reply);
    app.setSession(reply, owner);
    auditService.record({
      actor: owner.id, action: "auth.login",
      payload: trustedPasskey ? { method: "oidc", secondFactor: "pocket_id_passkey" } : { method: "oidc" }
    });
    return reply.redirect(next ?? "/admin");
  });

  // --- GitHub OAuth ---

  app.get<{ Querystring: { next?: string } }>("/api/auth/github", async (request, reply) => {
    const returnPath = sanitizeOauthReturnPath(request.query.next);
    if (!authService.githubLoginEnabled) {
      return reply.redirect(oauthLoginRedirect(returnPath, { error: "github_disabled" }));
    }
    const state = randomBytes(16).toString("hex");
    reply.setCookie(OAUTH_STATE_COOKIE, state, {
      signed: true,
      httpOnly: true,
      sameSite: "lax",
      secure: env.secureCookie,
      path: "/",
      maxAge: 600
    });
    if (returnPath) {
      reply.setCookie(OAUTH_RETURN_COOKIE, returnPath, {
        signed: true,
        httpOnly: true,
        sameSite: "lax",
        secure: env.secureCookie,
        path: "/api/auth",
        maxAge: 600
      });
    }
    const redirectUri = computeRedirectUri(env, request);
    return reply.redirect(buildAuthorizeUrl(env, state, redirectUri));
  });

  app.get("/api/auth/github/callback", async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string };
    const rawReturn = request.cookies[OAUTH_RETURN_COOKIE];
    const unsignedReturn = rawReturn ? request.unsignCookie(rawReturn) : { valid: false, value: null };
    const returnPath = unsignedReturn.valid ? sanitizeOauthReturnPath(unsignedReturn.value) : null;

    const clearOauthCookies = () => {
      reply.clearCookie(OAUTH_STATE_COOKIE, { path: "/" });
      reply.clearCookie(OAUTH_RETURN_COOKIE, { path: "/api/auth" });
    };

    if (!authService.githubLoginEnabled) {
      clearOauthCookies();
      return reply.redirect(oauthLoginRedirect(returnPath, { error: "github_disabled" }));
    }
    if (query.error || !query.code || !query.state) {
      clearOauthCookies();
      return reply.redirect(oauthLoginRedirect(returnPath, { error: "github_failed" }));
    }

    // CSRF: the state param must match the signed cookie we set.
    const rawState = request.cookies[OAUTH_STATE_COOKIE];
    const unsigned = rawState ? request.unsignCookie(rawState) : { valid: false, value: null };
    clearOauthCookies();
    if (!unsigned.valid || !unsigned.value || unsigned.value !== query.state) {
      return reply.redirect(oauthLoginRedirect(returnPath, { error: "github_failed" }));
    }

    try {
      const identity = await exchangeCodeForIdentity(env, query.code, computeRedirectUri(env, request));
      const owner = authService.resolveGithubOwner(identity.login, identity.email);
      if (!owner) {
        // Authenticated with GitHub, but not the bound owner account.
        request.log.warn({ login: identity.login }, "github login rejected: not the owner account");
        return reply.redirect(oauthLoginRedirect(returnPath, { error: "github_unbound" }));
      }
      if (authService.totpEnabled) {
        const token = challengeService.create(owner, "github");
        setChallengeCookie(reply, env, token);
        return reply.redirect(oauthLoginRedirect(returnPath, { step: "second-factor" }));
      }
      app.setSession(reply, owner);
      auditService.record({ actor: owner.id, action: "auth.login", payload: { method: "github" } });
      return reply.redirect(returnPath ?? "/admin");
    } catch (error) {
      request.log.error({ error }, "github oauth callback failed");
      return reply.redirect(oauthLoginRedirect(returnPath, { error: "github_failed" }));
    }
  });
}
