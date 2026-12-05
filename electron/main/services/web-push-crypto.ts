// ============================================================================
// Web Push Cryptographic Primitives (Zero External Dependencies)
// Implements:
//   - RFC 8292: Voluntary Application Server Identification (VAPID) ES256 JWT
//   - RFC 8291 + RFC 8188: Web Push Message Encryption (aes128gcm)
// ============================================================================

import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
  type JsonWebKey,
} from "node:crypto";

export interface VapidKeySet {
  /** 65-byte uncompressed P-256 public key encoded as base64url (87 chars) */
  publicKey: string;
  /** JWK representation of the P-256 private key */
  privateKeyJwk: JsonWebKey;
  /** Contact URI required by VAPID `sub` claim (e.g. mailto:notifications@codemux.app) */
  subject: string;
}

export interface PushSubscriptionKeys {
  /** Receiver's uncompressed P-256 public key (base64url) */
  p256dh: string;
  /** Receiver's 16-byte authentication secret (base64url) */
  auth: string;
}

export interface EncryptWebPushOptions {
  /** Override 16-byte salt (for deterministic test vectors) */
  salt?: Buffer;
  /** Override ephemeral server P-256 private key (for deterministic test vectors) */
  serverPrivateKey?: Buffer;
  /** Record size for RFC 8188 header (defaults to 4096) */
  recordSize?: number;
}

const DEFAULT_VAPID_SUBJECT = "mailto:notifications@codemux.app";
const WEBPUSH_KEY_INFO_PREFIX = Buffer.from("WebPush: info\0", "ascii");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "ascii");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "ascii");

function decodeBase64Flexible(input: string): Buffer {
  const normalized = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padLen), "base64");
}

/** Generate a fresh P-256 VAPID keypair. */
export function generateVapidKeys(subject = DEFAULT_VAPID_SUBJECT): VapidKeySet {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pubJwk = publicKey.export({ format: "jwk" });
  const privJwk = privateKey.export({ format: "jwk" });
  if (!pubJwk.x || !pubJwk.y) {
    throw new Error("Failed to export P-256 JWK coordinates");
  }
  const uncompressed = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(pubJwk.x, "base64url"),
    Buffer.from(pubJwk.y, "base64url"),
  ]);
  return {
    publicKey: uncompressed.toString("base64url"),
    privateKeyJwk: privJwk,
    subject,
  };
}

/** Build the RFC 8292 `Authorization: vapid t=<jwt>, k=<publicKey>` header value. */
export function buildVapidAuthorizationHeader(
  endpoint: string,
  vapid: VapidKeySet,
  expEpochSec = Math.floor(Date.now() / 1000) + 12 * 3600,
): string {
  const audience = new URL(endpoint).origin;
  const headerB64 = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      aud: audience,
      exp: expEpochSec,
      sub: vapid.subject || DEFAULT_VAPID_SUBJECT,
    }),
    "utf8",
  ).toString("base64url");

  const signingInput = `${headerB64}.${payloadB64}`;
  const privateKey = createPrivateKey({ key: vapid.privateKeyJwk, format: "jwk" });
  const signature = sign("sha256", Buffer.from(signingInput, "ascii"), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  const jwt = `${signingInput}.${signature.toString("base64url")}`;
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

/** Verify a VAPID JWT signature against its uncompressed P-256 `publicKey` (for self-checks & unit tests). */
export function verifyVapidJwt(jwt: string, publicKeyBase64Url: string): { aud: string; exp: number; sub: string } {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error("Invalid VAPID JWT format");
  const rawPub = decodeBase64Flexible(publicKeyBase64Url);
  if (rawPub.length !== 65 || rawPub[0] !== 0x04) {
    throw new Error("Invalid uncompressed P-256 public key");
  }
  const publicKey = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: rawPub.subarray(1, 33).toString("base64url"),
      y: rawPub.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
  const valid = verify(
    "sha256",
    Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    decodeBase64Flexible(parts[2]),
  );
  if (!valid) throw new Error("VAPID JWT signature verification failed");
  return JSON.parse(decodeBase64Flexible(parts[1]).toString("utf8"));
}

/**
 * Encrypt a UTF-8 or binary payload according to RFC 8291 + RFC 8188 (`aes128gcm`).
 */
export function encryptWebPushPayload(
  plaintext: string | Buffer,
  keys: PushSubscriptionKeys,
  options?: EncryptWebPushOptions,
): Buffer {
  const uaPublic = decodeBase64Flexible(keys.p256dh);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid subscription p256dh public key (expected 65-byte uncompressed P-256 point)");
  }
  const authSecret = decodeBase64Flexible(keys.auth);
  if (authSecret.length !== 16) {
    throw new Error("Invalid subscription auth secret (expected 16 bytes)");
  }

  const ecdh = createECDH("prime256v1");
  if (options?.serverPrivateKey) {
    ecdh.setPrivateKey(options.serverPrivateKey);
  } else {
    ecdh.generateKeys();
  }
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const salt = options?.salt ?? randomBytes(16);
  if (salt.length !== 16) {
    throw new Error("Salt must be 16 bytes");
  }

  const recordSize = options?.recordSize ?? 4096;
  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8");
  if (plainBuf.length + 1 + 16 > recordSize) {
    throw new Error(`Web Push payload (${plainBuf.length} bytes) exceeds record size (${recordSize})`);
  }

  const keyInfo = Buffer.concat([WEBPUSH_KEY_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  // Single final record: append 0x02 record delimiter (RFC 8188 §2)
  const paddedPlaintext = Buffer.concat([plainBuf, Buffer.from([0x02])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(paddedPlaintext), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 §2.1 binary header: salt (16) || rs (4, BE) || idlen (1) || keyid (65)
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext]);
}

/**
 * Decrypt an RFC 8291 `aes128gcm` Web Push body using the receiver's P-256 keypair + auth secret.
 * Used in unit tests to verify standard compliance including RFC 8291 Appendix A test vectors.
 */
export function decryptWebPushPayload(
  encryptedBody: Buffer,
  receiverPrivateKey: Buffer,
  receiverPublicKey: Buffer,
  authSecret: Buffer,
): Buffer {
  if (encryptedBody.length < 21) {
    throw new Error("Encrypted body too short for aes128gcm header");
  }
  const salt = encryptedBody.subarray(0, 16);
  const idlen = encryptedBody.readUInt8(20);
  if (encryptedBody.length < 21 + idlen + 17) {
    throw new Error("Encrypted body truncated");
  }
  const asPublic = encryptedBody.subarray(21, 21 + idlen);
  const ciphertextWithTag = encryptedBody.subarray(21 + idlen);
  const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
  const authTag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(receiverPrivateKey);
  const ecdhSecret = ecdh.computeSecret(asPublic);

  const keyInfo = Buffer.concat([WEBPUSH_KEY_INFO_PREFIX, receiverPublicKey, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Strip trailing 0x00 padding bytes back to the 0x02 delimiter (RFC 8188 §2)
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  if (end < 0 || padded[end] !== 0x02) {
    throw new Error("Invalid RFC 8188 record delimiter");
  }
  return padded.subarray(0, end);
}
