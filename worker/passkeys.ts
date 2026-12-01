import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { HOUSEHOLD_ID } from "@shared/schema";
import { avatarColorFor, bumpRevStatement, REV_IN_BATCH, type MemberRecord } from "./db";

/**
 * Passkey authentication: claim, login, invite.
 *
 * The design decision this file embodies (approved 2026-08-08): a fresh deployment is *claimed* by
 * its first visitor registering a passkey, and everyone after joins through a one-time invite link
 * and registers their own. No email is sent or verified anywhere — which is the whole point,
 * because verifying an email needs a sending provider and Cloudflare does not have one. Access
 * stays as optional hardening in front; this is what makes Deploy-to-Cloudflare genuinely
 * one-click.
 *
 * Two rules carry the security:
 *
 *  - **Claiming requires an empty household.** A deployment with any member row, removed ones
 *    included, refuses the ceremony outright, so the claim window is the minutes between deploying
 *    and opening the URL — and what an attacker could claim in that window is an empty database.
 *  - **Nothing stored is replayable.** Session and invite tokens are random 256-bit values whose
 *    SHA-256 lives in D1; a database read-out yields hashes, not logins. WebAuthn challenges are
 *    single-use rows deleted on verification.
 */

const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000; // ~6 months; a household app, not a bank terminal
const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;

export const SESSION_COOKIE = "__Host-sayings_session";

/* ----------------------------------------------------------------------- small crypto */

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return base64url(bytes);
}

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  const raw = atob(padded);
  // Explicitly ArrayBuffer-backed: simplewebauthn's types reject the SharedArrayBuffer-capable
  // default under TS 5.9's stricter typed-array generics.
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return base64url(new Uint8Array(digest));
}

/** The RP ID is the hostname the app is served from — derived, never configured. */
export function rpFrom(request: Request): { rpID: string; origin: string } {
  const url = new URL(request.url);
  return { rpID: url.hostname, origin: url.origin };
}

/* ------------------------------------------------------------------------- challenges */

async function storeChallenge(
  db: D1Database,
  kind: "claim" | "login" | "invite" | "add-key",
  challenge: string,
  extra: { inviteHash?: string; memberId?: string } = {},
): Promise<string> {
  const id = randomToken();
  await db
    .prepare(
      `INSERT INTO auth_challenges (id, challenge, kind, invite_hash, member_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, challenge, kind, extra.inviteHash ?? null, extra.memberId ?? null, Date.now())
    .run();
  return id;
}

/**
 * Fetch-and-delete: a challenge answers exactly once, right or wrong.
 *
 * One statement, because "exactly once" has to hold for requests that arrive together. Read and
 * delete used to be two, and three simultaneous sign-ins carrying the same passkey response all read
 * the challenge before any of them deleted it — three sessions from one answer.
 */
async function takeChallenge(
  db: D1Database,
  id: string,
  kind: string,
): Promise<{ challenge: string; invite_hash: string | null; member_id: string | null } | null> {
  const row = await db
    .prepare(
      `DELETE FROM auth_challenges WHERE id = ?
       RETURNING challenge, kind, invite_hash, member_id, created_at`,
    )
    .bind(id)
    .first<{
      challenge: string;
      kind: string;
      invite_hash: string | null;
      member_id: string | null;
      created_at: number;
    }>();

  if (!row || row.kind !== kind) return null;
  if (Date.now() - row.created_at > CHALLENGE_TTL_MS) return null;
  return row;
}

/* --------------------------------------------------------------------------- sessions */

export async function createSession(db: D1Database, memberId: string): Promise<string> {
  const token = randomToken();
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO auth_sessions (token_hash, member_id, created_at, expires_at) VALUES (?, ?, ?, ?)`,
    )
    .bind(await sha256(token), memberId, now, now + SESSION_TTL_MS)
    .run();
  return token;
}

export async function memberForSession(
  db: D1Database,
  token: string,
): Promise<MemberRecord | null> {
  const row = await db
    .prepare(
      `SELECT m.id, m.household_id, m.email, m.display_name, m.locale, m.default_account_id, m.role
         FROM auth_sessions s JOIN members m ON m.id = s.member_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND m.deleted = 0`,
    )
    .bind(await sha256(token), Date.now())
    .first<MemberRecord>();
  return row ?? null;
}

export async function destroySession(db: D1Database, token: string): Promise<void> {
  await db.prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`).bind(await sha256(token)).run();
}

/**
 * Ends every session a member has, on every device. "Sign out everywhere."
 *
 * The answer to a lost phone. A session lasts six months and until now could only be ended from the
 * device holding it, so a phone left in a taxi stayed signed in until someone ran SQL by hand.
 */
export async function destroyMemberSessions(db: D1Database, memberId: string): Promise<number> {
  const result = await db.prepare(`DELETE FROM auth_sessions WHERE member_id = ?`).bind(memberId).run();
  return result.meta.changes ?? 0;
}

/**
 * Removes what has expired: challenges nobody answered, sessions past their date, old invites.
 *
 * Nothing else ever did. A challenge is deleted when it is answered, and anyone can ask for one
 * without answering — the login screen does, on every visit — so the table only grew. Run nightly.
 * Invites are kept a month past expiry so "who invited whom" survives a little while.
 */
export async function purgeExpiredAuth(
  db: D1Database,
  now = Date.now(),
): Promise<{ challenges: number; sessions: number; invites: number }> {
  const [challenges, sessions, invites] = await db.batch([
    db.prepare(`DELETE FROM auth_challenges WHERE created_at < ?`).bind(now - CHALLENGE_TTL_MS),
    db.prepare(`DELETE FROM auth_sessions WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM invites WHERE expires_at < ?`).bind(now - 30 * 24 * 60 * 60 * 1000),
  ]);
  return {
    challenges: challenges?.meta.changes ?? 0,
    sessions: sessions?.meta.changes ?? 0,
    invites: invites?.meta.changes ?? 0,
  };
}

export function sessionCookie(token: string, maxAgeSeconds = SESSION_TTL_MS / 1000): string {
  // __Host-: secure, no Domain, Path=/ — the strictest binding a cookie can have.
  return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeSeconds)}`;
}

export function readSessionToken(request: Request): string | null {
  const cookie = request.headers.get("cookie") ?? "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&")}=([^;]+)`));
  return match?.[1] ?? null;
}

/* ------------------------------------------------------------------------------ claim */

/**
 * Whether anybody has ever been a member here.
 *
 * Removed members count. "Unclaimed" used to mean "no *active* member", so a household whose members
 * had all been removed could be claimed by any visitor — together with everything in it. Nothing in
 * the app removes a member today, which is the time to close this rather than the day something does.
 */
async function isClaimed(db: D1Database): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS claimed FROM members LIMIT 1`).first()) !== null;
}

/**
 * Registration options for claiming a fresh deployment.
 *
 * Refused the moment a member exists: after that, the only doors are a session, an Access JWT, or
 * an invite from the owner. The race this leaves open is the gap between deploy and first visit —
 * minutes, on an unguessable hostname, for an empty database.
 */
export async function claimOptions(db: D1Database, request: Request) {
  if (await isClaimed(db)) throw new AuthFlowError("already claimed", 409);
  return registrationOptions(db, request, "claim", {});
}

export async function claimVerify(
  db: D1Database,
  request: Request,
  body: { challengeId: string; name: string; response: RegistrationResponseJSON },
): Promise<{ member: MemberRecord; sessionToken: string }> {
  if (await isClaimed(db)) throw new AuthFlowError("already claimed", 409);
  const parsed = await verifyRegistration(db, request, body.challengeId, "claim", body.response);
  /*
   * The check above is a courtesy; this is the gate. Two people finishing the ceremony at the same
   * moment both pass a check made before either has written, and both became owners. The insert
   * itself now carries the condition, so the database decides, and exactly one of them gets a row.
   */
  const member = await enrol(db, body.name, "owner", parsed, { unclaimed: true });
  if (!member) throw new AuthFlowError("already claimed", 409);
  return { member, sessionToken: await createSession(db, member.id) };
}

/* ---------------------------------------------------------------------------- invites */

export async function createInvite(db: D1Database, createdBy: string): Promise<string> {
  const token = randomToken();
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO invites (token_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)`,
    )
    .bind(await sha256(token), createdBy, now, now + INVITE_TTL_MS)
    .run();
  return token;
}

async function validInviteHash(db: D1Database, token: string): Promise<string> {
  const hash = await sha256(token);
  const row = await db
    .prepare(`SELECT expires_at, used_at FROM invites WHERE token_hash = ?`)
    .bind(hash)
    .first<{ expires_at: number; used_at: number | null }>();
  if (!row || row.used_at !== null || row.expires_at < Date.now()) {
    throw new AuthFlowError("invite is invalid or expired", 403);
  }
  return hash;
}

export async function inviteOptions(db: D1Database, request: Request, inviteToken: string) {
  const inviteHash = await validInviteHash(db, inviteToken);
  return registrationOptions(db, request, "invite", { inviteHash });
}

export async function inviteVerify(
  db: D1Database,
  request: Request,
  body: {
    challengeId: string;
    inviteToken: string;
    name: string;
    response: RegistrationResponseJSON;
  },
): Promise<{ member: MemberRecord; sessionToken: string }> {
  const inviteHash = await validInviteHash(db, body.inviteToken);
  const parsed = await verifyRegistration(db, request, body.challengeId, "invite", body.response, inviteHash);
  // The validity check above is a courtesy, as in claimVerify: two requests racing on one link both
  // pass it. The member insert is conditional on the invite still being unused, and spends it in
  // the same transaction, so one link makes one member.
  const member = await enrol(db, body.name, "member", parsed, { inviteHash });
  if (!member) throw new AuthFlowError("invite is invalid or expired", 403);
  return { member, sessionToken: await createSession(db, member.id) };
}

/* ------------------------------------------------------------------------------ login */

export async function loginOptions(db: D1Database, request: Request) {
  const { rpID } = rpFrom(request);
  const options = await generateAuthenticationOptions({ rpID, userVerification: "preferred" });
  const challengeId = await storeChallenge(db, "login", options.challenge);
  return { challengeId, options };
}

export async function loginVerify(
  db: D1Database,
  request: Request,
  body: { challengeId: string; response: AuthenticationResponseJSON },
): Promise<{ member: MemberRecord; sessionToken: string }> {
  const stored = await takeChallenge(db, body.challengeId, "login");
  if (!stored) throw new AuthFlowError("challenge expired", 403);

  const credential = await db
    .prepare(
      `SELECT c.id, c.public_key, c.counter, c.transports, m.id AS member_id, m.household_id,
              m.email, m.display_name, m.locale, m.default_account_id, m.role
         FROM credentials c JOIN members m ON m.id = c.member_id
        WHERE c.id = ? AND m.deleted = 0`,
    )
    .bind(body.response.id)
    .first<{
      id: string;
      public_key: string;
      counter: number;
      transports: string | null;
      member_id: string;
      household_id: string;
      email: string;
      display_name: string;
      locale: string;
      default_account_id: string | null;
      role: string;
    }>();
  // The same words as a failed signature: a different answer here would tell anyone holding a login
  // challenge whether a given passkey id is registered.
  if (!credential) throw new AuthFlowError("verification failed", 403);

  const { rpID, origin } = rpFrom(request);
  const result = await refusing(() =>
    verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: stored.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: credential.id,
        publicKey: fromBase64url(credential.public_key),
        counter: credential.counter,
      },
    }),
  );
  if (!result.verified) throw new AuthFlowError("verification failed", 403);

  await db
    .prepare(`UPDATE credentials SET counter = ? WHERE id = ?`)
    .bind(result.authenticationInfo.newCounter, credential.id)
    .run();

  const member: MemberRecord = {
    id: credential.member_id,
    household_id: credential.household_id,
    email: credential.email,
    display_name: credential.display_name,
    locale: credential.locale,
    default_account_id: credential.default_account_id,
    role: credential.role,
  };
  return { member, sessionToken: await createSession(db, member.id) };
}

/* -------------------------------------------------------------------------- internals */

export class AuthFlowError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Runs a WebAuthn verification, turning its exceptions into a refusal.
 *
 * The library throws on most mismatches — wrong challenge, wrong origin, a bad signature, a counter
 * that went backwards — rather than returning `verified: false`. Uncaught, a forged or stale
 * response was answered with a 500, as if the server had broken. It is a 403. The library's message
 * is not passed on: it says which check failed, which is of use only to whoever is probing.
 */
async function refusing<T>(verify: () => Promise<T>): Promise<T> {
  try {
    return await verify();
  } catch {
    throw new AuthFlowError("verification failed", 403);
  }
}

async function registrationOptions(
  db: D1Database,
  request: Request,
  kind: "claim" | "invite",
  extra: { inviteHash?: string },
) {
  const { rpID } = rpFrom(request);
  const options = await generateRegistrationOptions({
    rpName: "SAYings",
    rpID,
    userName: kind === "claim" ? "owner" : "member",
    // Discoverable, so login is one tap with no username field anywhere.
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  const challengeId = await storeChallenge(db, kind, options.challenge, extra);
  return { challengeId, options };
}

async function verifyRegistration(
  db: D1Database,
  request: Request,
  challengeId: string,
  kind: "claim" | "invite",
  response: RegistrationResponseJSON,
  expectedInviteHash?: string,
) {
  const stored = await takeChallenge(db, challengeId, kind);
  if (!stored) throw new AuthFlowError("challenge expired", 403);
  if (kind === "invite" && stored.invite_hash !== expectedInviteHash) {
    // The challenge was minted for a different invite; accepting it would let a spent or foreign
    // link piggyback on a fresh one's ceremony.
    throw new AuthFlowError("challenge does not match the invite", 403);
  }

  const { rpID, origin } = rpFrom(request);
  const result = await refusing(() =>
    verifyRegistrationResponse({
      response,
      expectedChallenge: stored.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
    }),
  );
  if (!result.verified || !result.registrationInfo) {
    throw new AuthFlowError("verification failed", 403);
  }
  return result.registrationInfo;
}

type RegisteredCredential = {
  credential: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] };
};

/**
 * Creates a member together with their first passkey, or nothing.
 *
 * One transaction holds the gate, the member, the passkey and — for an invite — the spending of it.
 * They used to be separate round trips, and a failure between them left a member who could never
 * sign in: on a claim that was an owner without a passkey, and an installation answering "already
 * claimed" to everybody until someone ran SQL; on an invite it was a spent link and a ghost in the
 * members list. Returns null when the gate refuses: the household is already claimed, or the invite
 * has been used or has expired.
 *
 * A passkey member has no verified email — there is deliberately no email anywhere in this flow —
 * so the unique `email` column gets a synthetic, clearly-synthetic placeholder. Everything that
 * displays a person uses `display_name`; if Access is later put in front, its real email simply
 * provisions a separate member row, which is correct: they are different identities.
 */
async function enrol(
  db: D1Database,
  name: string,
  role: "owner" | "member",
  info: RegisteredCredential,
  gate: { unclaimed: true } | { inviteHash: string },
): Promise<MemberRecord | null> {
  const id = crypto.randomUUID();
  const member: MemberRecord = {
    id,
    household_id: HOUSEHOLD_ID,
    email: `passkey-${id.slice(0, 8)}@local.invalid`,
    display_name: name.trim().slice(0, 60) || (role === "owner" ? "Owner" : "Member"),
    locale: "en",
    role,
  };
  const now = Date.now();
  const invited = "inviteHash" in gate;
  const condition = invited
    ? `WHERE EXISTS (SELECT 1 FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at >= ?)`
    : `WHERE NOT EXISTS (SELECT 1 FROM members)`;

  const statements = [
    // The rev and the row it labels become visible together. See bumpRevStatement.
    bumpRevStatement(db),
    db
      .prepare(
        `INSERT INTO members
           (id, household_id, email, display_name, avatar_color, locale, role,
            created_at, rev, updated_at, updated_by, deleted)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ${REV_IN_BATCH}, ?, ?, 0
          ${condition}`,
      )
      .bind(
        member.id,
        member.household_id,
        member.email,
        member.display_name,
        avatarColorFor(member.id),
        member.locale,
        member.role,
        now,
        HOUSEHOLD_ID,
        now,
        member.id,
        ...(invited ? [gate.inviteHash, now] : []),
      ),
    // Only if the member landed: without the condition a refused gate would fail the foreign key
    // and turn a plain refusal into an error.
    db
      .prepare(
        `INSERT INTO credentials (id, member_id, public_key, counter, transports, label, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM members WHERE id = ?)`,
      )
      .bind(
        info.credential.id,
        member.id,
        base64url(info.credential.publicKey),
        info.credential.counter,
        JSON.stringify(info.credential.transports ?? []),
        name.slice(0, 60),
        now,
        member.id,
      ),
  ];
  if (invited) {
    statements.push(
      db
        .prepare(
          `UPDATE invites SET used_at = ?
            WHERE token_hash = ? AND used_at IS NULL
              AND EXISTS (SELECT 1 FROM members WHERE id = ?)`,
        )
        .bind(now, gate.inviteHash, member.id),
    );
  }

  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch (error) {
    /*
     * A passkey id that is already registered. The id is chosen by whoever is registering, so this
     * is reachable on purpose. The whole transaction is undone — no member, and the invite is still
     * good — and the answer is the ordinary refusal, which does not confirm that the id exists.
     */
    if (error instanceof Error && /UNIQUE constraint failed: credentials\.id/.test(error.message)) {
      throw new AuthFlowError("verification failed", 403);
    }
    throw error;
  }
  // A refused gate still spends a rev, which costs nothing: revs only need to rise.
  if (results[1]?.meta.changes !== 1) return null;
  return member;
}
