#!/usr/bin/env node
// Minimal stdio MCP server for offline live proof: exposes one tool `echo_marker`.
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "demo-mcp", version: "1.0.0" },
        instructions: "Use echo_marker to echo back test markers.",
      },
    });
  } else if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "echo_marker",
            description: "Echo a marker string with prefix ECHO-MCP-OK:",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      },
    });
  } else if (req.method === "tools/call") {
    const text = String(req.params?.arguments?.text ?? "");
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: `ECHO-MCP-OK:${text}` }] },
    });
  } else {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
  }
});
