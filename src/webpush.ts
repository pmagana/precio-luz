// Web Push with VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291),
// implemented on WebCrypto so it runs in Cloudflare Workers without Node APIs.

export interface PushSubscriptionData {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url. */
  publicKey: string;
  /** Private key as a JWK (includes x, y and d). */
  privateKeyJwk: JsonWebKey;
  /** "mailto:" or "https:" contact for push services. */
  subject: string;
}

export interface PushOptions {
  /** Seconds the push service keeps the message if the device is offline. */
  ttl: number;
  /** Messages with the same topic replace each other while undelivered. */
  topic?: string;
  urgency?: "very-low" | "low" | "normal" | "high";
}

const encoder = new TextEncoder();
const RECORD_SIZE = 4096;

export function base64UrlEncode(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

async function hmacSha256(key: Uint8Array, data: Uint8Array) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

/** ECDH parameters; workers-types names the standard `public` field `$public`. */
export function ecdhParams(publicKey: CryptoKey): SubtleCryptoDeriveKeyAlgorithm {
  return { name: "ECDH", public: publicKey } as unknown as SubtleCryptoDeriveKeyAlgorithm;
}

/** Converts an uncompressed P-256 public key into JWK coordinates. */
export function publicKeyToJwk(raw: Uint8Array): JsonWebKey {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error("Invalid P-256 public key");
  return {
    kty: "EC",
    crv: "P-256",
    x: base64UrlEncode(raw.slice(1, 33)),
    y: base64UrlEncode(raw.slice(33, 65)),
  };
}

export interface EncryptionOverrides {
  /** Fixed salt, for test vectors only. */
  salt?: Uint8Array;
  /** Fixed sender key pair, for test vectors only. */
  senderKeys?: CryptoKeyPair;
}

/** Encrypts a payload for one subscription, returning the request body. */
export async function encryptPayload(
  keys: PushSubscriptionData["keys"],
  payload: Uint8Array,
  overrides: EncryptionOverrides = {},
): Promise<Uint8Array> {
  const receiverPublic = base64UrlDecode(keys.p256dh);
  const authSecret = base64UrlDecode(keys.auth);

  const senderKeys =
    overrides.senderKeys ??
    ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair);
  const senderPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", senderKeys.publicKey)) as ArrayBuffer,
  );

  const receiverKey = await crypto.subtle.importKey(
    "raw",
    receiverPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      ecdhParams(receiverKey),
      senderKeys.privateKey,
      256,
    ),
  );

  // RFC 8291 section 3.4: combine the ECDH secret with the auth secret.
  const keyInfo = concat(
    encoder.encode("WebPush: info\0"),
    receiverPublic,
    senderPublic,
    new Uint8Array([1]),
  );
  const ikm = await hmacSha256(await hmacSha256(authSecret, sharedSecret), keyInfo);

  // RFC 8188: derive the content encryption key and nonce from the salt.
  const salt = overrides.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);
  const cek = (
    await hmacSha256(prk, encoder.encode("Content-Encoding: aes128gcm\0\x01"))
  ).slice(0, 16);
  const nonce = (await hmacSha256(prk, encoder.encode("Content-Encoding: nonce\0\x01"))).slice(
    0,
    12,
  );

  // Single record: payload followed by the 0x02 last-record delimiter.
  if (payload.length + 1 + 16 > RECORD_SIZE) throw new Error("Payload too large");
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      aesKey,
      concat(payload, new Uint8Array([2])),
    ),
  );

  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = senderPublic.length;
  return concat(header, senderPublic, ciphertext);
}

/** Builds the VAPID Authorization header for a push endpoint. */
export async function vapidAuthorization(
  endpoint: string,
  vapid: VapidKeys,
  now = Date.now(),
): Promise<string> {
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = base64UrlEncode(
    encoder.encode(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(now / 1000) + 12 * 3600,
        sub: vapid.subject,
      }),
    ),
  );
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    { ...vapid.privateKeyJwk, key_ops: ["sign"] },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  // WebCrypto returns the raw r||s signature that JWS ES256 expects.
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    encoder.encode(`${header}.${claims}`),
  );
  return `vapid t=${header}.${claims}.${base64UrlEncode(signature)}, k=${vapid.publicKey}`;
}

/** Sends one encrypted push message. */
export async function sendPush(
  subscription: PushSubscriptionData,
  payload: string,
  vapid: VapidKeys,
  options: PushOptions,
): Promise<Response> {
  const body = await encryptPayload(subscription.keys, encoder.encode(payload));
  const headers: Record<string, string> = {
    Authorization: await vapidAuthorization(subscription.endpoint, vapid),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(options.ttl),
    Urgency: options.urgency ?? "normal",
  };
  if (options.topic) headers.Topic = options.topic;
  return fetch(subscription.endpoint, { method: "POST", headers, body });
}
