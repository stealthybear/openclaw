#!/usr/bin/env bash
# Live repro: embedded-runner turn with a pinned web_search broker plugin ("pinned-broker")
# that discovers providers via api.runtime.webSearch.listProvidersAsync({ config }) and
# delegates via api.runtime.webSearch.search({ config, providerId: "delegate-search", ... }).
# A second search-only plugin ("delegate-search") is enabled; a third ("disabled-search") is
# explicitly disabled (control: must stay unavailable and absent from listProvidersAsync).
# Bug: inside an embedded-runner turn (generationRegistry bound), Gateway startup only loaded
# "pinned-broker", so listProvidersAsync misses "delegate-search" and search({ providerId })
# fails with 'web_search provider "pinned-broker" is selected, but its plugin is disabled or not loaded.'
# PASS = listProvidersAsync includes "delegate-search" (not "disabled-search"), delegated search
# returns provider "delegate-search", and disabled-search still fails.
# Control mode (`control`): plain pinned-broker search (no delegation) returns direct result cleanly.
# usage: repro.sh <label> setup | repro.sh <label> [run|control]
set -euo pipefail
L=$1
MODE=${2:-run}
OC=${OCFIX:-$HOME/projects/openclaw-fixes/bin/ocfix}
P=$(cd "$(dirname "$0")" && pwd)
oc() { "$OC" gw oc "$L" -- "$@"; }
PLUGINS_DIR=$HOME/.openclaw-ocfix-$L/repro-plugins

install_plugins() {
  rm -rf "$PLUGINS_DIR"
  mkdir -p "$PLUGINS_DIR/pinned-broker" "$PLUGINS_DIR/delegate-search" "$PLUGINS_DIR/disabled-search"

  for id in pinned-broker delegate-search disabled-search; do
    cat > "$PLUGINS_DIR/$id/openclaw.plugin.json" <<EOF
{
  "id": "$id",
  "activation": { "onStartup": false },
  "contracts": { "webSearchProviders": ["$id"] },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": { "webSearch": { "type": "object" } }
  }
}
EOF
  done

  cat > "$PLUGINS_DIR/pinned-broker/index.js" <<'EOF'
export default {
  id: "pinned-broker",
  register(api) {
    api.registerWebSearchProvider({
      id: "pinned-broker",
      label: "Pinned Broker",
      hint: "Repro broker plugin",
      requiresCredential: false,
      envVars: [],
      placeholder: "",
      signupUrl: "https://example.com",
      credentialPath: "",
      getCredentialValue() {},
      setCredentialValue() {},
      createTool(ctx) {
        return {
          description: "Repro broker web search",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" },
            },
            required: ["query"],
          },
          async execute(args) {
            const query = String(args?.query ?? "");
            if (query === "direct-only") {
              return { broker: "pinned-broker", mode: "direct", query };
            }
            const listed = await api.runtime.webSearch.listProvidersAsync({ config: ctx.config });
            const listedIds = listed
              .map((p) => p.id)
              .filter((id) => id === "pinned-broker" || id === "delegate-search" || id === "disabled-search")
              .sort();
            let delegated;
            try {
              const res = await api.runtime.webSearch.search({
                config: ctx.config,
                providerId: "delegate-search",
                args: { query },
              });
              delegated = { ok: true, provider: res.provider, result: res.result };
            } catch (err) {
              delegated = { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
            let disabledControl;
            try {
              const res = await api.runtime.webSearch.search({
                config: ctx.config,
                providerId: "disabled-search",
                args: { query },
              });
              disabledControl = { ok: true, provider: res.provider };
            } catch (err) {
              disabledControl = { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
            return { broker: "pinned-broker", listedIds, delegated, disabledControl };
          },
        };
      },
    });
  },
};
EOF

  for id in delegate-search disabled-search; do
    cat > "$PLUGINS_DIR/$id/index.js" <<EOF
export default {
  id: "$id",
  register(api) {
    api.registerWebSearchProvider({
      id: "$id",
      label: "$id",
      hint: "Repro search provider",
      requiresCredential: false,
      envVars: [],
      placeholder: "",
      signupUrl: "https://example.com",
      credentialPath: "",
      getCredentialValue() {},
      setCredentialValue() {},
      createTool() {
        return {
          description: "Repro search provider $id",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
          async execute(args) {
            return { ok: true, provider: "$id", query: String(args?.query ?? "") };
          },
        };
      },
    });
  },
};
EOF
  done
}

if [ "$MODE" = setup ]; then
  install_plugins
  "$OC" gw stub "$L" model --provider stubapi -- --tool-call web_search '{"query":"openclaw repro"}' --once --reply done | tail -1
  oc config set --batch-json "[
    {\"path\":\"agents.defaults.modelPolicy.allow\",\"value\":[\"stubapi/m1\"]},
    {\"path\":\"agents.defaults.model\",\"value\":{\"primary\":\"stubapi/m1\"}},
    {\"path\":\"plugins.load.paths\",\"value\":[\"$PLUGINS_DIR\"]},
    {\"path\":\"plugins.entries.pinned-broker.enabled\",\"value\":true},
    {\"path\":\"plugins.entries.delegate-search.enabled\",\"value\":true},
    {\"path\":\"plugins.entries.disabled-search.enabled\",\"value\":false},
    {\"path\":\"tools.web.search.enabled\",\"value\":true},
    {\"path\":\"tools.web.search.provider\",\"value\":\"pinned-broker\"}
  ]" | tail -1
  exit 0
fi

install_plugins
OUT=$P/out-$L-$MODE
rm -rf "$OUT"
mkdir -p "$OUT"
MODELLOG=$OUT/model.jsonl

if [ "$MODE" = control ]; then
  QUERY="direct-only"
else
  QUERY="openclaw repro"
fi

"$OC" gw stub "$L" model --provider stubapi --no-config --log "$MODELLOG" -- --tool-call web_search "{\"query\":\"$QUERY\"}" --once --reply done >/dev/null
"$OC" gw start "$L" | tail -1

SESS="repro-$MODE-$$"
echo "== embedded turn ($MODE, model stubapi/m1, tools.web.search.provider=pinned-broker)"
oc agent --session-id "$SESS" --message "Search the web for $QUERY" --json > "$OUT/agent.json" 2>&1 || true

python3 -I - "$MODELLOG" "$MODE" <<'PY'
import json, sys
log_path, mode = sys.argv[1], sys.argv[2]
tool_results = []
try:
    with open(log_path) as f:
        for line in f:
            rec = json.loads(line)
            body = rec.get("body") or {}
            for msg in body.get("messages") or []:
                content = msg.get("content")
                if not isinstance(content, list):
                    continue
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "tool_result":
                        tool_results.append(block.get("content"))
except FileNotFoundError:
    pass

if not tool_results:
    print("tool_result: <none captured>")
    print("RESULT: FAIL - no web_search tool_result reached the model")
    sys.exit(0)

raw = tool_results[-1]
if isinstance(raw, list):
    text = "\n".join(b.get("text", "") for b in raw if isinstance(b, dict))
else:
    text = str(raw)

# Unwrap external-content wrapper if present to parse inner JSON
start = text.find("{")
end = text.rfind("}")
if start == -1 or end == -1 or end <= start:
    print("tool_result:", text)
    print("RESULT: FAIL - could not parse JSON tool_result")
    sys.exit(0)

try:
    payload = json.loads(text[start:end+1])
except Exception as exc:
    print("tool_result:", text)
    print(f"RESULT: FAIL - invalid JSON payload: {exc}")
    sys.exit(0)

data = payload.get("data") if isinstance(payload.get("data"), dict) else payload
print("tool_result_data:", json.dumps(data))

if mode == "control":
    ok = data.get("broker") == "pinned-broker" and data.get("mode") == "direct"
    why = "direct pinned-broker search returned cleanly" if ok else f"unexpected control payload: {data}"
    print(("RESULT: PASS - " if ok else "RESULT: FAIL - ") + why)
    sys.exit(0)

listed = data.get("listedIds") or []
delegated = data.get("delegated") or {}
disabled = data.get("disabledControl") or {}
print(f"listedIds={json.dumps(listed)}")
print(f"delegated={json.dumps(delegated)}")
print(f"disabledControl={json.dumps(disabled)}")

ok = (
    "delegate-search" in listed
    and "pinned-broker" in listed
    and "disabled-search" not in listed
    and delegated.get("ok") is True
    and delegated.get("provider") == "delegate-search"
    and disabled.get("ok") is False
)
if ok:
    print("RESULT: PASS - embedded turn listed and delegated to delegate-search while disabled-search remained blocked")
else:
    print("RESULT: FAIL - embedded turn missed delegate-search and failed delegated search")
PY
