import { createECDH } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildVapidAuthorizationHeader,
  decryptWebPushPayload,
  encryptWebPushPayload,
  generateVapidKeys,
  verifyVapidJwt,
} from "../../../../electron/main/services/web-push-crypto";
import {
  validatePushEndpoint,
  WebPushService,
} from "../../../../electron/main/services/web-push-service";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createReceiverSubscription(endpoint = "https://web.push.apple.com/QHx9vK2mTestEndpoint") {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const publicKey = ecdh.getPublicKey();
  const privateKey = ecdh.getPrivateKey();
  const authSecret = Buffer.from("0102030405060708090a0b0c0d0e0f10", "hex");
  return {
    endpoint,
    privateKey,
    publicKey,
    authSecret,
    keys: {
      p256dh: publicKey.toString("base64url"),
      auth: authSecret.toString("base64url"),
    },
  };
}

describe("web-push-crypto", () => {
  it("decrypts the official RFC 8291 Appendix A aes128gcm wire vector and round-trips UTF-8 payloads", () => {
    const plaintext = "When I grow up, I want to be a watermelon";
    const uaPrivate = Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url");
    const uaPublic = Buffer.from(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      "base64url",
    );
    const authSecret = Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url");
    const officialWireBody = Buffer.from(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
      "base64url",
    );

    // 1. Official RFC 8291 Appendix A wire payload decrypts cleanly
    const decryptedOfficial = decryptWebPushPayload(officialWireBody, uaPrivate, uaPublic, authSecret);
    expect(decryptedOfficial.toString("utf8")).toBe(plaintext);

    // 2. Round-trip encrypt + decrypt with UTF-8 Chinese + emoji payload
    const chinesePayload = JSON.stringify({ title: "✅ Architecture Lab", body: "会话已完成（耗时 32s）" });
    const encrypted = encryptWebPushPayload(chinesePayload, {
      p256dh: uaPublic.toString("base64url"),
      auth: authSecret.toString("base64url"),
    });
    expect(encrypted.readUInt32BE(16)).toBe(4096);
    expect(encrypted.readUInt8(20)).toBe(65);
    const roundTripped = decryptWebPushPayload(encrypted, uaPrivate, uaPublic, authSecret);
    expect(roundTripped.toString("utf8")).toBe(chinesePayload);
  });

  it("generates valid P-256 VAPID keys and signs verifiable ES256 Authorization headers", () => {
    const vapid = generateVapidKeys("mailto:notifications@codemux.app");
    const header = buildVapidAuthorizationHeader("https://web.push.apple.com/abc/123", vapid, 1_900_000_000);
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    expect(match![2]).toBe(vapid.publicKey);

    const claims = verifyVapidJwt(match![1], vapid.publicKey);
    expect(claims).toEqual({
      aud: "https://web.push.apple.com",
      exp: 1_900_000_000,
      sub: "mailto:notifications@codemux.app",
    });
  });
});

describe("validatePushEndpoint", () => {
  it("accepts public HTTPS push endpoints and rejects insecure or private hosts", () => {
    expect(validatePushEndpoint("https://web.push.apple.com/QH123").hostname).toBe("web.push.apple.com");
    expect(validatePushEndpoint("https://fcm.googleapis.com/fcm/send/xyz").hostname).toBe("fcm.googleapis.com");

    for (const bad of [
      "http://web.push.apple.com/QH123",
      "https://localhost:8233/push",
      "https://127.0.0.1/push",
      "https://192.168.1.10/push",
      "https://[::1]/push",
      "https://internal.local/push",
      "https://user:pass@web.push.apple.com/QH123",
    ]) {
      expect(() => validatePushEndpoint(bad)).toThrow();
    }
  });
});

describe("WebPushService", () => {
  it("persists subscriptions across restarts, delivers encrypted session alerts, and prunes 410 Gone endpoints", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codemux-webpush-test-"));
    tmpDirs.push(dir);
    const storePath = path.join(dir, "web-push.json");

    const delivered: Array<{ url: string; headers: Record<string, string>; body: Buffer }> = [];
    let nextStatus = 201;

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const headersObj: Record<string, string> = {};
      const rawHeaders = init?.headers as Record<string, string>;
      for (const [k, v] of Object.entries(rawHeaders ?? {})) {
        headersObj[k] = v;
      }
      delivered.push({
        url: String(input),
        headers: headersObj,
        body: Buffer.from(init?.body as Uint8Array),
      });
      return new Response("", { status: nextStatus });
    });

    const receiver = createReceiverSubscription();
    const service1 = new WebPushService({ storePath, fetchImpl: mockFetch });
    const subStatus = service1.subscribe({
      endpoint: receiver.endpoint,
      keys: receiver.keys,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)",
    });
    expect(subStatus.subscribed).toBe(true);
    expect(subStatus.subscriptionCount).toBe(1);

    // Reload from disk in a fresh service instance
    const fakeEm = Object.assign(new EventEmitter(), {
      listCatalogs: () => [],
      listEngines: () => [],
      listSessions: async () => [],
      getSession: async (id: string) => ({
        id,
        engineType: "copilot",
        title: "Architecture Lab",
        directory: "Q:/Projects/architecture-lab",
        time: { created: 1000, updated: 2000 },
      }),
      listMessages: async () => [],
    });

    const service2 = new WebPushService({ storePath, fetchImpl: mockFetch });
    service2.init(fakeEm as any);
    expect(service2.getStatus(receiver.endpoint)).toMatchObject({
      vapidPublicKey: subStatus.vapidPublicKey,
      subscriptionCount: 1,
      subscribed: true,
    });

    // Simulate active turn -> completion on EngineManager
    fakeEm.emit("message.updated", {
      sessionId: "conv_arch_1",
      message: {
        id: "msg_1",
        sessionId: "conv_arch_1",
        role: "assistant",
        parts: [{ type: "text", id: "p1", sessionId: "conv_arch_1", messageId: "msg_1", text: "Working..." }],
        time: { created: 10_000 },
      },
    });
    fakeEm.emit("message.updated", {
      sessionId: "conv_arch_1",
      message: {
        id: "msg_1",
        sessionId: "conv_arch_1",
        role: "assistant",
        parts: [{ type: "text", id: "p1", sessionId: "conv_arch_1", messageId: "msg_1", text: "All done!" }],
        time: { created: 10_000, completed: 42_000 },
      },
    });

    await expect.poll(() => delivered.length).toBe(1);
    expect(delivered[0].url).toBe(receiver.endpoint);
    expect(delivered[0].headers["Content-Encoding"]).toBe("aes128gcm");
    expect(delivered[0].headers["Urgency"]).toBe("high");
    expect(delivered[0].headers["TTL"]).toBe("86400");

    const decryptedJson = JSON.parse(
      decryptWebPushPayload(
        delivered[0].body,
        receiver.privateKey,
        receiver.publicKey,
        receiver.authSecret,
      ).toString("utf8"),
    );
    expect(decryptedJson).toMatchObject({
      title: "✅ Architecture Lab",
      url: "/chat?session=conv_arch_1",
      sessionId: "conv_arch_1",
      kind: "completed",
    });
    expect(decryptedJson.body).toContain("会话已完成（耗时 32s）");

    // When APNs / FCM responds with 410 Gone, subscription is pruned automatically
    nextStatus = 410;
    const testResult = await service2.sendTestNotification(receiver.endpoint);
    expect(testResult.ok).toBe(false);
    expect(service2.getStatus(receiver.endpoint)).toMatchObject({
      subscriptionCount: 0,
      subscribed: false,
    });

    service2.shutdown();
  });
});
