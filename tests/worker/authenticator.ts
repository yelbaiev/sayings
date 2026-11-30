/**
 * A software passkey, for tests.
 *
 * Does what a phone's authenticator does, with real cryptography: makes a P-256 key, answers a
 * registration with a "none" attestation, and signs a login challenge. Enough for the server's
 * verification to run for real, so the tests around it pin our handling of a genuine ceremony
 * rather than of a mock that agrees with it.
 */

type Json = Record<string, unknown>;

const text = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte);
  return btoa(out).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromB64url(value: string): Uint8Array {
  const raw = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/* Just enough CBOR: small integers, byte strings, text strings and maps. */

function head(major: number, length: number): Uint8Array {
  if (length < 24) return Uint8Array.of((major << 5) | length);
  if (length < 256) return Uint8Array.of((major << 5) | 24, length);
  return Uint8Array.of((major << 5) | 25, length >> 8, length & 0xff);
}

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

function cbor(value: Cbor): Uint8Array {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") {
    const bytes = text.encode(value);
    return concat(head(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) return concat(head(2, value.length), value);
  return concat(head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]));
}

/** WebCrypto signs as r‖s; WebAuthn carries ECDSA signatures as DER. */
function toDer(raw: Uint8Array): Uint8Array {
  const int = (bytes: Uint8Array) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const trimmed = bytes.slice(start);
    const body = trimmed[0]! & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
    return concat(Uint8Array.of(0x02, body.length), body);
  };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

export interface TestPasskey {
  id: string;
  /** Answers `navigator.credentials.create()`. */
  register(options: { challenge: string }, origin: string): Promise<Json>;
  /** Answers `navigator.credentials.get()`. */
  login(options: { challenge: string }, origin: string): Promise<Json>;
}

export async function createPasskey(): Promise<TestPasskey> {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  const credentialId = crypto.getRandomValues(new Uint8Array(16));
  const id = b64url(credentialId);
  let counter = 0;

  const clientData = (type: string, challenge: string, origin: string) =>
    text.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  const counterBytes = () => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, counter);
    return bytes;
  };

  return {
    id,

    async register(options, origin) {
      const rpIdHash = await sha256(text.encode(new URL(origin).hostname));
      const coseKey = cbor(
        new Map<number | string, Cbor>([
          [1, 2], // kty: EC2
          [3, -7], // alg: ES256
          [-1, 1], // crv: P-256
          [-2, fromB64url(jwk.x!)],
          [-3, fromB64url(jwk.y!)],
        ]),
      );
      const authData = concat(
        rpIdHash,
        Uint8Array.of(0x45), // user present, user verified, attested credential data
        counterBytes(),
        new Uint8Array(16), // aaguid
        Uint8Array.of(credentialId.length >> 8, credentialId.length & 0xff),
        credentialId,
        coseKey,
      );
      const attestationObject = cbor(
        new Map<number | string, Cbor>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      );
      return {
        id,
        rawId: id,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64url(clientData("webauthn.create", options.challenge, origin)),
          attestationObject: b64url(attestationObject),
          transports: ["internal"],
        },
      };
    },

    async login(options, origin) {
      counter += 1;
      const rpIdHash = await sha256(text.encode(new URL(origin).hostname));
      const authData = concat(rpIdHash, Uint8Array.of(0x05), counterBytes());
      const clientDataJSON = clientData("webauthn.get", options.challenge, origin);
      const signed = concat(authData, await sha256(clientDataJSON));
      const signature = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, signed),
      );
      return {
        id,
        rawId: id,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64url(clientDataJSON),
          authenticatorData: b64url(authData),
          signature: b64url(toDer(signature)),
        },
      };
    },
  };
}
