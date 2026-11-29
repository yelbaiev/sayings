import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../../worker/index";
import { safeReturnPath } from "../../worker/auth";
import { createSession, destroyMemberSessions, purgeExpiredAuth } from "../../worker/passkeys";
import { setHouseholdCurrencies } from "../../worker/db";
import { handleSync } from "../../worker/sync";
import { accountRow, resetHousehold, testMember, txRow } from "./helpers";

/**
 * The Worker as a whole: which routes answer whom.
 *
 * Every other worker test calls a function. None of them called the app, so nothing checked the one
 * property that is decided by the *order* of registrations in worker/index.ts — whether a route sits
 * above or below the authentication wall. `/api/version` sat above it for several releases under a
 * comment saying it was authenticated.
 */

const ORIGIN = "https://app.example.workers.dev";

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  return worker.fetch!(
    new Request(`${ORIGIN}${path}`, init) as never,
    env as never,
    ctx,
  ) as Promise<Response>;
}

async function signedIn(): Promise<{ Cookie: string }> {
  await env.DB.prepare(
    `INSERT INTO members (id, household_id, email, display_name, avatar_color, locale, role,
                          created_at, rev, updated_at, updated_by, deleted)
     VALUES (?, 'hh_default', ?, 'Test', '#3E63DD', 'en', 'owner', 1, 1, 1, ?, 0)`,
  )
    .bind(testMember.id, testMember.email, testMember.id)
    .run();
  const token = await createSession(env.DB, testMember.id);
  return { Cookie: `__Host-sayings_session=${token}` };
}

/** Not signed in. 401 with Access configured, 403 without — either way, not the data. */
function expectRefusal(response: Response): void {
  expect([401, 403]).toContain(response.status);
}

beforeEach(resetHousehold);

describe("the authentication wall", () => {
  it.each(["/api/version", "/api/me", "/api/fx", "/api/backups/latest"])(
    "refuses %s without a session",
    async (path) => {
      const response = await call(path);
      expectRefusal(response);
      expect(response.headers.get("content-type")).toContain("application/json");
      // And it says which door to show, which is all an unauthenticated caller is told.
      expect(Object.keys((await response.json()) as object).sort()).toEqual(["authState", "error"]);
    },
  );

  it("refuses a write without a session", async () => {
    const response = await call("/api/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ since: 0, changes: [] }),
    });
    expectRefusal(response);
  });

  it("answers /api/version to a signed-in member", async () => {
    const response = await call("/api/version", { headers: await signedIn() });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { current: string }).current).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("leaves health open, with nothing in it worth having", async () => {
    const response = await call("/api/health");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["configured", "ok", "schema"]);
  });

  it("answers an unknown route in JSON, which the client relies on", async () => {
    const response = await call("/api/no-such-thing", { headers: await signedIn() });
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
  });
});

describe("request size", () => {
  it("refuses an oversized body before reading it", async () => {
    const response = await call("/api/household/currencies", {
      method: "PUT",
      headers: { ...(await signedIn()), "Content-Type": "application/json" },
      body: JSON.stringify({ base: "UAH", enabled: ["UAH"], padding: "x".repeat(70 * 1024) }),
    });
    expect(response.status).toBe(413);
  });

  it("refuses a malformed passkey body with a 400, not a crash", async () => {
    const response = await call("/api/auth/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response: "not an object" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("the reauth return path", () => {
  it("keeps an ordinary path", () => {
    expect(safeReturnPath("/history?add=expense#x")).toBe("/history?add=expense#x");
  });

  it.each([
    ["a tab before the second slash", "/\t/evil.example"],
    ["a newline", "/\n/evil.example"],
    ["a backslash anywhere", "/a\\..\\\\evil.example"],
    ["protocol-relative", "//evil.example"],
    ["an absolute URL", "https://evil.example/"],
  ])("refuses %s", (_name, to) => {
    expect(safeReturnPath(to)).toBe("/");
  });

  it("does not redirect off-site through the route itself", async () => {
    const response = await call(`/api/reauth?to=${encodeURIComponent("/\t/evil.example")}`, {
      redirect: "manual",
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
  });
});

describe("sessions", () => {
  it("signs a member out everywhere", async () => {
    const first = await signedIn();
    const second = { Cookie: `__Host-sayings_session=${await createSession(env.DB, testMember.id)}` };

    const response = await call("/api/auth/logout-all", { method: "POST", headers: first });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ended: number }).ended).toBe(2);

    // The other device's session is gone too — the point of the button.
    expectRefusal(await call("/api/me", { headers: second }));
  });

  it("clears out what has expired, and only that", async () => {
    await signedIn();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO auth_sessions (token_hash, member_id, created_at, expires_at) VALUES ('old', ?, 1, ?)`,
      ).bind(testMember.id, now - 1000),
      env.DB.prepare(
        `INSERT INTO auth_challenges (id, challenge, kind, created_at) VALUES ('stale', 'c', 'login', ?)`,
      ).bind(now - 60 * 60_000),
      env.DB.prepare(
        `INSERT INTO auth_challenges (id, challenge, kind, created_at) VALUES ('fresh', 'c', 'login', ?)`,
      ).bind(now),
    ]);

    const purged = await purgeExpiredAuth(env.DB, now);
    expect(purged).toMatchObject({ challenges: 1, sessions: 1 });

    const left = await env.DB.prepare(`SELECT id FROM auth_challenges`).all<{ id: string }>();
    expect(left.results.map((row) => row.id)).toEqual(["fresh"]);
    const sessions = await env.DB.prepare(`SELECT COUNT(*) AS n FROM auth_sessions`).first<{ n: number }>();
    expect(sessions!.n).toBe(1);
    expect(await destroyMemberSessions(env.DB, testMember.id)).toBe(1);
  });
});

describe("the currency setting", () => {
  it("will not relabel the base once entries are priced in it", async () => {
    await handleSync(env.DB, testMember, {
      since: 0,
      changes: [
        { table: "accounts", row: accountRow() },
        { table: "transactions", row: txRow() },
      ],
    });
    await expect(setHouseholdCurrencies(env.DB, { base: "EUR", enabled: ["EUR", "UAH"] })).rejects.toThrow(
      /already priced/,
    );
    // Adding a currency, base unchanged, is still fine.
    await expect(
      setHouseholdCurrencies(env.DB, { base: "UAH", enabled: ["UAH", "EUR", "PLN"] }),
    ).resolves.toMatchObject({ base: "UAH" });
  });
});
