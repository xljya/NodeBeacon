import { test, expect } from "./fixtures";
import { E2E_OWNER_EMAIL, E2E_OWNER_PASSWORD } from "../playwright.config";

test("owner can sign in and lands on the official dashboard", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Username").fill(E2E_OWNER_EMAIL);
  await page.getByLabel("Password").fill(E2E_OWNER_PASSWORD);
  await page.getByRole("button", { name: "Login", exact: true }).click();
  await page.waitForURL("**/admin/dashboard");
  await expect(page.locator(".km-admin-page")).toBeVisible();
});

test("shows the authenticator step only after credentials and supports recovery codes", async ({ page }) => {
  await page.route("**/api/auth/me", async (route) => {
    await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: { code: "unauthorized", message: "Not signed in" } }) });
  });
  await page.route("**/api/auth/session", async (route) => {
    await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: { code: "unauthorized", message: "Not signed in" } }) });
  });
  await page.route("**/api/auth/config", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ passwordLoginEnabled: true, githubLoginEnabled: false }) });
  });
  await page.route("**/api/auth/challenge", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ required: false }) });
  });
  await page.route("**/api/auth/login", async (route) => {
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({ status: "second_factor_required", methods: ["totp", "recovery_code"] })
    });
  });

  await page.goto("/login");
  await expect(page.getByLabel("Authenticator code")).toHaveCount(0);
  await page.getByLabel("Username").fill("owner@example.com");
  await page.getByLabel("Password").fill("password");
  await page.getByRole("button", { name: "Login", exact: true }).click();

  await expect(page.getByLabel("Authenticator code")).toBeVisible();
  await expect(page.getByLabel("Password")).toHaveCount(0);
  await page.getByRole("button", { name: "Use a recovery code" }).click();
  await expect(page.getByLabel("Recovery code")).toBeVisible();
  await expect(page.getByRole("button", { name: "Use an authenticator code" })).toBeVisible();
});

test("logout returns to the login page", async ({ ownerPage }) => {
  await ownerPage.getByRole("button", { name: "Logout" }).click();
  await ownerPage.waitForURL("**/login");
  await expect(ownerPage.locator(".km-login-card")).toBeVisible();
});

for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
  for (const colorScheme of ["dark", "light"] as const) {
    test(`OIDC stays optional at ${width} in ${colorScheme} mode`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const errors: string[] = [];
      page.on("pageerror", e => errors.push(e.message));
      await page.route("**/api/auth/config", route => route.fulfill({
        json: { githubLoginEnabled: true, passwordLoginEnabled: true, oidcProviderName: "Pocket ID" }
      }));
      await page.route("**/api/auth/oidc?*", route => route.fulfill({
        status: 302, headers: { location: "/login?error=oidc_failed" }
      }));
      await page.goto("/login?next=%2Fadmin%2Flogs");
      const button = page.getByRole("button", { name: /Pocket ID/ });
      await expect(button).toBeVisible();
      await expect(page.getByRole("button", { name: /GitHub/ })).toBeVisible();
      await expect(page.getByLabel("Password")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await button.focus();
      await expect(button).toBeFocused();
      const start = page.waitForRequest("**/api/auth/oidc?next=%2Fadmin%2Flogs");
      await button.press("Enter");
      await start;
      await expect(page.getByText(/OpenID Connect sign-in failed/)).toBeVisible();
      await expect(page.getByLabel("Password")).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}
