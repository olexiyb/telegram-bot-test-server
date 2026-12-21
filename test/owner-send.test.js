// Owner-send model contract: existing owner tests cover reads and injected
// errors, not outgoing mutation, native-long transport or account/peer dedup.
// Exercise the public client over real loopback HTTP; no Telegram connection.
import { afterEach, describe, expect, it } from "vitest";
import { createOwnerClient, ownerApi, startTestServer } from "../src/index.js";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});
async function setup() {
  const server = await startTestServer({ botToken: "123456:TEST-TOKEN" });
  cleanups.push(() => server.stop());
  const owner = await server.createOwner({ firstName: "Ana" });
  const client = await connect(server, owner.id);
  const { id: peer } = await server.addOwnerDialog(owner.id, {
    kind: "private",
    id: 501,
    firstName: "Sam",
    unreadCount: 2,
  });
  return { server, owner, client, peer };
}
async function connect(server, userId) {
  const client = createOwnerClient({
    origin: server.origin,
    userId,
    session: "fake-session",
  });
  await client.connect();
  cleanups.push(() => client.destroy());
  return client;
}
async function request(client, peer, randomId, message = "Hello 🪻") {
  return new ownerApi.messages.SendMessage({
    peer: await client.getInputEntity(peer),
    randomId,
    message,
    noWebpage: true,
  });
}
const mapping = (result) =>
  result.updates.find((update) => update.className === "UpdateMessageID");
const message = (result) =>
  result.updates.find((update) =>
    ["UpdateNewMessage", "UpdateNewChannelMessage"].includes(update.className),
  ).message;

describe("owner raw plain-text sending", () => {
  it("returns native update mappings and adds outgoing private/channel messages without changing unread counts", async () => {
    const { server, owner, client, peer } = await setup();
    const { id: channel } = await server.addOwnerDialog(owner.id, {
      kind: "channel",
      id: 701,
      title: "News",
    });
    await server.addOwnerMessages(owner.id, peer, [
      { id: 4, date: 1000, text: "Earlier" },
    ]);
    for (const [target, randomId, updateClass] of [
      [peer, 9223372036854775807n, "UpdateNewMessage"],
      [channel, -9223372036854775808n, "UpdateNewChannelMessage"],
    ]) {
      const result = await client.invoke(
        await request(client, target, randomId),
      );
      expect(result.className).toBe("Updates");
      expect(mapping(result)).toMatchObject({
        randomId: String(randomId),
        id: message(result).id,
      });
      expect(result.updates[1].className).toBe(updateClass);
      expect(message(result)).toMatchObject({
        className: "Message",
        out: true,
        message: "Hello 🪻",
        chatId: target,
      });
      const history = await client.getMessages(target, { limit: 1 });
      expect(history[0]).toEqual(message(result));
      expect(history[0].id).toBe(target === peer ? 5 : 1);
    }
    expect(
      (await client.getDialogs({})).find((dialog) => dialog.id === peer),
    ).toMatchObject({
      unreadCount: 2,
      message: { out: true, message: "Hello 🪻" },
    });
    const sends = (await server.getOwnerCalls(owner.id)).filter(
      (call) => call.args.request?.className === "messages.SendMessage",
    );
    expect(sends[0].args.request.randomId).toBe("9223372036854775807");
    expect(sends[1].args.request.randomId).toBe("-9223372036854775808");
    expect(JSON.stringify(sends)).not.toContain("Hello 🪻");
    expect(sends[0].args.request.message).toBe("[redacted]");
  });

  it("deduplicates across sessions only within the same account and peer, returning original text on changed-body replay", async () => {
    const { server, owner, client, peer } = await setup();
    const randomId = { toString: () => "9007199254740993" };
    const original = await client.invoke(
      await request(client, peer, randomId, "original"),
    );
    const secondSession = await connect(server, owner.id);
    expect(
      await secondSession.invoke(
        await request(secondSession, peer, randomId, "different"),
      ),
    ).toEqual(original);
    expect(
      (await client.getMessages(peer, {})).map((item) => item.message),
    ).toEqual(["original"]);
    const { id: otherPeer } = await server.addOwnerDialog(owner.id, {
      kind: "private",
      id: 502,
      firstName: "Kim",
    });
    expect(
      message(
        await client.invoke(
          await request(client, otherPeer, randomId, "other peer"),
        ),
      ).message,
    ).toBe("other peer");
    const otherOwner = await server.createOwner({ firstName: "Beta" });
    await server.addOwnerDialog(otherOwner.id, {
      kind: "private",
      id: 501,
      firstName: "Sam",
    });
    const otherClient = await connect(server, otherOwner.id);
    expect(
      message(
        await otherClient.invoke(
          await request(otherClient, peer, randomId, "other owner"),
        ),
      ).message,
    ).toBe("other owner");
    expect((await client.getMessages(peer, {}))[0].message).toBe("original");
  });

  it("reserves delayed sends before application so an overlapping duplicate is rejected without creating a second message", async () => {
    const { server, owner, client, peer } = await setup();
    const payload = await request(client, peer, "42");
    await server.failOwnerCall(owner.id, {
      method: "invoke",
      peerId: peer,
      delayMs: 200,
    });
    const first = client.invoke(payload);
    try {
      for (let n = 0; n < 40; n++) {
        if (
          (await server.getOwnerCalls(owner.id)).some(
            (call) => call.args.request?.randomId === "42",
          )
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      await expect(client.invoke(payload)).rejects.toMatchObject({
        code: 400,
        errorMessage: "RANDOM_ID_DUPLICATE",
      });
      const accepted = await first;
      expect(await client.invoke(payload)).toEqual(accepted);
      expect(await client.getMessages(peer, {})).toHaveLength(1);
    } finally {
      await first.catch(() => {});
    }
  });

  it("applies a dropped-response send once and recovers its exact mapping after reconnect with the same native ID", async () => {
    const { server, owner, client, peer } = await setup();
    const payload = await request(client, peer, "-9007199254740993");
    await server.failOwnerCall(owner.id, {
      method: "invoke",
      peerId: peer,
      preset: "dropped",
    });
    await expect(client.invoke(payload)).rejects.toThrow("TIMEOUT");
    expect(await client.getMessages(peer, {})).toHaveLength(1);
    await client.disconnect();
    await client.connect();
    const result = await client.invoke(payload);
    expect(mapping(result).randomId).toBe("-9007199254740993");
    expect((await client.getMessages(peer, {})).map((item) => item.id)).toEqual(
      [mapping(result).id],
    );
    expect(
      (await server.getOwnerCalls(owner.id))
        .filter((call) => call.method === "invoke")
        .map((call) => call.outcome),
    ).toEqual(["dropped", "ok"]);
  });

  it("targets permission, flood and revoked faults to nested request peers and releases rejected native reservations", async () => {
    const { server, owner, client, peer } = await setup();
    const { id: other } = await server.addOwnerDialog(owner.id, {
      kind: "private",
      id: 502,
      firstName: "Kim",
    });
    for (const [preset, expected] of [
      [
        "permission_denied",
        { code: 403, errorMessage: "CHAT_WRITE_FORBIDDEN" },
      ],
      ["flood_wait", { code: 420, seconds: 17 }],
      [
        "reconnect_required",
        { code: 401, errorMessage: "AUTH_KEY_UNREGISTERED" },
      ],
    ]) {
      await server.failOwnerCall(owner.id, {
        method: "invoke",
        peerId: peer,
        preset,
        seconds: 17,
      });
      await client.invoke(await request(client, other, "72"));
      await expect(
        client.invoke(await request(client, peer, "72")),
      ).rejects.toMatchObject(expected);
      expect(await client.getMessages(peer, {})).toHaveLength(0);
    }
    expect(
      message(await client.invoke(await request(client, peer, "72"))).out,
    ).toBe(true);
    expect(await client.getMessages(peer, {})).toHaveLength(1);
  });

  it("fails closed for unsafe random IDs, unsupported send options and oversized text without mutating history", async () => {
    const { client, peer } = await setup();
    for (const randomId of [
      0,
      "0",
      "01",
      "9223372036854775808",
      "-9223372036854775809",
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        client.invoke(await request(client, peer, randomId)),
      ).rejects.toMatchObject({ code: "OWNER_CLIENT_INVALID_ARGUMENT" });
    }
    const payload = await request(client, peer, "11");
    await expect(
      client.invoke({ ...payload, scheduleDate: 2000 }),
    ).rejects.toMatchObject({ code: "OWNER_CLIENT_UNSUPPORTED" });
    await expect(
      client.invoke({ ...payload, message: "a".repeat(4097) }),
    ).rejects.toMatchObject({ errorMessage: "MESSAGE_TOO_LONG", code: 400 });
    await expect(
      client.invoke({ ...payload, message: "" }),
    ).rejects.toMatchObject({ errorMessage: "MESSAGE_EMPTY", code: 400 });
    expect(await client.getMessages(peer, {})).toHaveLength(0);
  });

  it("rechecks owner authorization after entity resolution and after a delayed send starts", async () => {
    const { server, owner, client, peer } = await setup();
    const payload = await request(client, peer, "55");
    await server.failOwnerCall(owner.id, { method: "invoke", delayMs: 100 });
    const pending = client.invoke(payload);
    await server.updateOwner(owner.id, { authorized: false });
    await expect(pending).rejects.toMatchObject({
      code: 401,
      errorMessage: "AUTH_KEY_UNREGISTERED",
    });
    await server.updateOwner(owner.id, { authorized: true });
    expect(await client.getMessages(peer, {})).toHaveLength(0);
    expect(message(await client.invoke(payload)).out).toBe(true);
  });
});
