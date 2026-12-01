import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  claimOptions,
  claimVerify,
  createInvite,
  inviteOptions,
  inviteVerify,
  loginOptions,
  loginVerify,
  memberForSession,
} from "../../worker/passkeys";
import { createPasskey, type TestPasskey } from "./authenticator";
import { resetHousehold } from "./helpers";

/**
 * The passkey ceremonies end to end, with a software authenticator doing the phone's part.
 *
 * passkeys.test.ts covers the gates around a ceremony. This covers the step in the middle, which
 * had no test at all: that a genuine response is accepted, and that one for another challenge,
 * another site, a removed member or with a forged signature is refused — as a refusal, not as a
 * server error.
 */

const ORIGIN = "https://app.example.workers.dev";
const request = (origin = ORIGIN) => new Request(`${origin}/api/auth/x`, { method: "POST" });

// The ceremony bodies are typed by the WebAuthn library; the test authenticator builds plain JSON.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = (value: Record<string, unknown>) => value as any;

async function claim(passkey: TestPasskey, name = "Owner") {
  const { challengeId, options } = await claimOptions(env.DB, request());
  return claimVerify(env.DB, request(), body({ challengeId, name, response: await passkey.register(options, ORIGIN) }));
}

async function login(passkey: TestPasskey) {
  const { challengeId, options } = await loginOptions(env.DB, request());
  return loginVerify(env.DB, request(), body({ challengeId, response: await passkey.login(options, ORIGIN) }));
}

const refused = { status: 403 };

beforeEach(resetHousehold);

describe("claiming an installation", () => {
  it("makes the first person the owner and signs them in", async () => {
    const passkey = await createPasskey();
    const { member, sessionToken } = await claim(passkey, "  Serhii  ");

    expect(member).toMatchObject({ role: "owner", display_name: "Serhii" });
    expect(await memberForSession(env.DB, sessionToken)).toMatchObject({ id: member.id });

    const stored = await env.DB.prepare(`SELECT member_id, counter FROM credentials WHERE id = ?`)
      .bind(passkey.id)
      .first();
    expect(stored).toEqual({ member_id: member.id, counter: 0 });
  });

  it("refuses a second claim once there is an owner", async () => {
    await claim(await createPasskey());
    await expect(claim(await createPasskey())).rejects.toMatchObject({ status: 409 });
  });

  it("gives the installation to exactly one of two people finishing at the same moment", async () => {
    // Both start while it is unclaimed, so both hold a valid challenge and pass the first check.
    const [first, second] = [await createPasskey(), await createPasskey()];
    const [a, b] = [await claimOptions(env.DB, request()), await claimOptions(env.DB, request())];

    const results = await Promise.allSettled([
      claimVerify(env.DB, request(), body({ challengeId: a.challengeId, name: "A", response: await first.register(a.options, ORIGIN) })),
      claimVerify(env.DB, request(), body({ challengeId: b.challengeId, name: "B", response: await second.register(b.options, ORIGIN) })),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409 });

    const members = await env.DB.prepare(`SELECT COUNT(*) AS n FROM members`).first<{ n: number }>();
    const keys = await env.DB.prepare(`SELECT COUNT(*) AS n FROM credentials`).first<{ n: number }>();
    expect(members!.n).toBe(1);
    expect(keys!.n).toBe(1);
  });

  it("stays claimed when every member has been removed", async () => {
    // "Unclaimed" once meant "no active member", which handed a household whose members had all
    // been removed, and everything in it, to the next visitor.
    await claim(await createPasskey());
    await env.DB.prepare(`UPDATE members SET deleted = 1`).run();

    await expect(claimOptions(env.DB, request())).rejects.toMatchObject({ status: 409 });
    await expect(claim(await createPasskey())).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a response made for another site", async () => {
    const passkey = await createPasskey();
    const { challengeId, options } = await claimOptions(env.DB, request());
    const response = await passkey.register(options, "https://evil.example");
    await expect(
      claimVerify(env.DB, request(), body({ challengeId, name: "X", response })),
    ).rejects.toMatchObject(refused);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM members`).first<{ n: number }>())!.n).toBe(0);
  });
});

describe("signing in", () => {
  it("accepts the passkey that was registered, and moves its counter on", async () => {
    const passkey = await createPasskey();
    const { member } = await claim(passkey);

    const { member: back, sessionToken } = await login(passkey);
    expect(back.id).toBe(member.id);
    expect(await memberForSession(env.DB, sessionToken)).toMatchObject({ id: member.id });

    await login(passkey);
    const stored = await env.DB.prepare(`SELECT counter FROM credentials WHERE id = ?`).bind(passkey.id).first();
    expect(stored).toEqual({ counter: 2 });
  });

  it("refuses the same response a second time", async () => {
    const passkey = await createPasskey();
    await claim(passkey);
    const { challengeId, options } = await loginOptions(env.DB, request());
    const response = await passkey.login(options, ORIGIN);

    await loginVerify(env.DB, request(), body({ challengeId, response }));
    await expect(loginVerify(env.DB, request(), body({ challengeId, response }))).rejects.toMatchObject(refused);
  });

  it("makes one session from one response, however many requests carry it", async () => {
    const passkey = await createPasskey();
    await claim(passkey);
    await env.DB.prepare(`DELETE FROM auth_sessions`).run();
    const { challengeId, options } = await loginOptions(env.DB, request());
    const response = await passkey.login(options, ORIGIN);

    // Together, so each one starts before any other has finished with the challenge.
    const results = await Promise.allSettled(
      [1, 2, 3].map(() => loginVerify(env.DB, request(), body({ challengeId, response }))),
    );

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const sessions = await env.DB.prepare(`SELECT COUNT(*) AS n FROM auth_sessions`).first<{ n: number }>();
    expect(sessions!.n).toBe(1);
  });

  it("refuses an answer to a different challenge", async () => {
    const passkey = await createPasskey();
    await claim(passkey);
    const asked = await loginOptions(env.DB, request());
    const other = await loginOptions(env.DB, request());
    const response = await passkey.login(other.options, ORIGIN);

    await expect(
      loginVerify(env.DB, request(), body({ challengeId: asked.challengeId, response })),
    ).rejects.toMatchObject(refused);
  });

  it("refuses a response signed on another site", async () => {
    const passkey = await createPasskey();
    await claim(passkey);
    const { challengeId, options } = await loginOptions(env.DB, request());
    const response = await passkey.login(options, "https://evil.example");
    await expect(loginVerify(env.DB, request(), body({ challengeId, response }))).rejects.toMatchObject(refused);
  });

  it("refuses a forged signature: a known passkey's id with someone else's key", async () => {
    const real = await createPasskey();
    await claim(real);
    const forger = await createPasskey();
    const { challengeId, options } = await loginOptions(env.DB, request());
    const response = { ...(await forger.login(options, ORIGIN)), id: real.id, rawId: real.id };

    await expect(loginVerify(env.DB, request(), body({ challengeId, response }))).rejects.toMatchObject(refused);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM auth_sessions`).first<{ n: number }>())!.n).toBe(1);
  });

  it("refuses a passkey nobody registered", async () => {
    await claim(await createPasskey());
    const stranger = await createPasskey();
    await expect(login(stranger)).rejects.toMatchObject(refused);
  });

  it("refuses the passkey of a member who has been removed", async () => {
    const passkey = await createPasskey();
    const { member } = await claim(passkey);
    await env.DB.prepare(`UPDATE members SET deleted = 1 WHERE id = ?`).bind(member.id).run();
    await expect(login(passkey)).rejects.toMatchObject(refused);
  });
});

describe("joining by invite", () => {
  async function join(passkey: TestPasskey, inviteToken: string) {
    const { challengeId, options } = await inviteOptions(env.DB, request(), inviteToken);
    return inviteVerify(
      env.DB,
      request(),
      body({ challengeId, inviteToken, name: "Partner", response: await passkey.register(options, ORIGIN) }),
    );
  }

  it("adds a member with their own passkey, once", async () => {
    const { member: owner } = await claim(await createPasskey());
    const inviteToken = await createInvite(env.DB, owner.id);

    const partnerKey = await createPasskey();
    const { member } = await join(partnerKey, inviteToken);
    expect(member).toMatchObject({ role: "member", display_name: "Partner" });
    expect((await login(partnerKey)).member.id).toBe(member.id);

    await expect(join(await createPasskey(), inviteToken)).rejects.toMatchObject(refused);
  });

  it("does not let a challenge made for one invite be spent on another", async () => {
    const { member: owner } = await claim(await createPasskey());
    const [one, two] = [await createInvite(env.DB, owner.id), await createInvite(env.DB, owner.id)];
    const passkey = await createPasskey();
    const { challengeId, options } = await inviteOptions(env.DB, request(), one);

    await expect(
      inviteVerify(
        env.DB,
        request(),
        body({ challengeId, inviteToken: two, name: "X", response: await passkey.register(options, ORIGIN) }),
      ),
    ).rejects.toMatchObject(refused);
  });

  it("makes one member when two people finish on the same link at the same moment", async () => {
    const { member: owner } = await claim(await createPasskey());
    const inviteToken = await createInvite(env.DB, owner.id);
    // Both start while the link is good, so both hold a valid challenge and pass the first check.
    const [first, second] = [await createPasskey(), await createPasskey()];
    const [a, b] = [
      await inviteOptions(env.DB, request(), inviteToken),
      await inviteOptions(env.DB, request(), inviteToken),
    ];

    const results = await Promise.allSettled([
      inviteVerify(env.DB, request(), body({ challengeId: a.challengeId, inviteToken, name: "A", response: await first.register(a.options, ORIGIN) })),
      inviteVerify(env.DB, request(), body({ challengeId: b.challengeId, inviteToken, name: "B", response: await second.register(b.options, ORIGIN) })),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject(refused);
    const members = await env.DB.prepare(`SELECT COUNT(*) AS n FROM members`).first<{ n: number }>();
    const keys = await env.DB.prepare(`SELECT COUNT(*) AS n FROM credentials`).first<{ n: number }>();
    expect(members!.n).toBe(2);
    expect(keys!.n).toBe(2);
  });

  it("leaves nothing behind, and the link still good, when the passkey cannot be saved", async () => {
    // A passkey id that is already registered: the id is the registrant's to choose. This used to
    // spend the invite and leave a member with no passkey, who could never sign in.
    const ownerKey = await createPasskey();
    const { member: owner } = await claim(ownerKey);
    const inviteToken = await createInvite(env.DB, owner.id);

    await expect(join(ownerKey, inviteToken)).rejects.toMatchObject(refused);
    const members = await env.DB.prepare(`SELECT COUNT(*) AS n FROM members`).first<{ n: number }>();
    expect(members!.n).toBe(1);

    const { member } = await join(await createPasskey(), inviteToken);
    expect(member.role).toBe("member");
  });

  it("refuses a link that expired while the passkey prompt was open", async () => {
    const { member: owner } = await claim(await createPasskey());
    const inviteToken = await createInvite(env.DB, owner.id);
    const passkey = await createPasskey();
    const { challengeId, options } = await inviteOptions(env.DB, request(), inviteToken);
    await env.DB.prepare(`UPDATE invites SET expires_at = 1`).run();

    await expect(
      inviteVerify(env.DB, request(), body({ challengeId, inviteToken, name: "Late", response: await passkey.register(options, ORIGIN) })),
    ).rejects.toMatchObject(refused);
    const members = await env.DB.prepare(`SELECT COUNT(*) AS n FROM members`).first<{ n: number }>();
    expect(members!.n).toBe(1);
  });
});
