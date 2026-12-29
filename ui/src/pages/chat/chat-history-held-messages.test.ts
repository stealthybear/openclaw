import { expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { requestSharedHistory } from "./chat-history-request.ts";

const row = (id: string) => ({ role: "assistant", content: id, __openclaw: { id } });

it("puts back the history rows it already received", async () => {
  const pages: unknown[] = [
    {
      messages: [row("a"), row("b")],
      activity: [{ messageId: "b", items: ["tool"] }],
      stateRevision: { messages: ["A", "B"] },
    },
    {
      messages: [1, row("c")],
      activity: [{ messageId: "b", items: ["tool", "note"] }],
      stateRevision: { messages: ["B", "C"] },
    },
    { messages: [0, 1], stateRevision: { messages: ["B", "C"] } },
    { messages: [row("x")], stateRevision: { messages: ["X"] } },
    { messages: [row("x")], stateRevision: { messages: ["X"] } },
  ];
  const request = vi.fn(async (_method: string, _params: unknown) => pages.shift());
  const connection = { request, connectionGeneration: 1 };
  const client = connection as unknown as GatewayBrowserClient;
  const owner = {};
  const read = async (sessionKey = "agent:main:claude") => {
    const page = await requestSharedHistory(
      null,
      client,
      sessionKey,
      "chat.history",
      sessionKey,
      undefined,
      owner,
      { isCurrent: () => true },
    );
    return "messages" in page ? page.messages : undefined;
  };
  await read();
  await expect(read()).resolves.toEqual([{ ...row("b"), activity: ["tool", "note"] }, row("c")]);
  await expect(read()).resolves.toEqual([row("b"), row("c")]);
  await expect(read("agent:main:other")).resolves.toEqual([row("x")]);
  expect(request.mock.calls.map(([, params]) => params)).toMatchObject([
    { knownState: {} },
    { knownState: { messages: ["A", "B"] } },
    { knownState: { messages: ["B", "C"] } },
    { sessionKey: "agent:main:other" },
  ]);
  connection.connectionGeneration = 2;
  await read("agent:main:other");
  for (const call of [3, 4]) {
    expect(request.mock.calls[call]?.[1]).not.toHaveProperty("knownState.messages");
  }
});
