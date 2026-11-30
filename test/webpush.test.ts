import { describe, expect, it } from "vitest";
import {
  base64UrlDecode,
  base64UrlEncode,
  ecdhParams,
  encryptPayload,
  publicKeyToJwk,
  vapidAuthorization,
} from "../src/webpush";

const encoder = new TextEncoder();

async function importSenderKeys(privateKey: string, publicKey: string): Promise<CryptoKeyPair> {
  const publicRaw = base64UrlDecode(publicKey);
  const jwk = { ...publicKeyToJwk(publicRaw), d: privateKey };
  return {
    privateKey: await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]),
    publicKey: await crypto.subtle.importKey(
      "raw",
      publicRaw,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      [],
    ),
  };
}

async function hmac(key: Uint8Array, data: Uint8Array) {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

/** Receiver-side decryption, written independently of the sender code. */
async function decrypt(
  body: Uint8Array,
  receiver: CryptoKeyPair,
  authSecret: Uint8Array,
): Promise<string> {
  const salt = body.slice(0, 16);
  const idLength = body[20];
  const senderPublic = body.slice(21, 21 + idLength);
  const ciphertext = body.slice(21 + idLength);
  const receiverPublic = new Uint8Array((await crypto.subtle.exportKey("raw", receiver.publicKey)) as ArrayBuffer);

  const senderKey = await crypto.subtle.importKey(
    "raw",
    senderPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhParams(senderKey), receiver.privateKey, 256),
  );
  const info = new Uint8Array([
    ...encoder.encode("WebPush: info\0"),
    ...receiverPublic,
    ...senderPublic,
    1,
  ]);
  const ikm = await hmac(await hmac(authSecret, shared), info);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, encoder.encode("Content-Encoding: aes128gcm\0\x01"))).slice(0, 16);
  const nonce = (await hmac(prk, encoder.encode("Content-Encoding: nonce\0\x01"))).slice(0, 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  expect(plain[plain.length - 1]).toBe(2);
  return new TextDecoder().decode(plain.slice(0, -1));
}

describe("encryptPayload", () => {
  it("matches the RFC 8291 appendix A test vector", async () => {
    const senderKeys = await importSenderKeys(
      "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    );
    const body = await encryptPayload(
      {
        p256dh:
          "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      encoder.encode("When I grow up, I want to be a watermelon"),
      { salt: base64UrlDecode("DGv6ra1nlYgDCS1FRnbzlw"), senderKeys },
    );
    expect(base64UrlEncode(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("round-trips with a freshly generated receiver key", async () => {
    const receiver = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const authSecret = crypto.getRandomValues(new Uint8Array(16));
    const p256dh = base64UrlEncode(
      (await crypto.subtle.exportKey("raw", receiver.publicKey)) as ArrayBuffer,
    );
    const message = JSON.stringify({ title: "Mañana", body: "1 h: 03:00–04:00 · 0,089 €/kWh" });

    const body = await encryptPayload(
      { p256dh, auth: base64UrlEncode(authSecret) },
      encoder.encode(message),
    );

    expect(await decrypt(body, receiver, authSecret)).toBe(message);
  });
});

describe("vapidAuthorization", () => {
  it("produces a JWT verifiable with the public key", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const publicKey = base64UrlEncode((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
    const privateKeyJwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;

    const header = await vapidAuthorization(
      "https://fcm.googleapis.com/fcm/send/abc",
      { publicKey, privateKeyJwk, subject: "mailto:test@example.com" },
      1_700_000_000_000,
    );

    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, jwtHeader, claims, signature, key] = match!;
    expect(key).toBe(publicKey);
    expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(claims)))).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_700_000_000 + 12 * 3600,
      sub: "mailto:test@example.com",
    });
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pair.publicKey,
      base64UrlDecode(signature),
      encoder.encode(`${jwtHeader}.${claims}`),
    );
    expect(valid).toBe(true);
  });
});
