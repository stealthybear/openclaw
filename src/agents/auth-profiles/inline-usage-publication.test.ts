import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "./credential-fixtures.test-support.js";
import { publishInlineAuthFailure } from "./inline-usage-publication.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./path-resolve.native.js";
import { buildPersistedAuthProfileSecretsStore } from "./persisted.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  getOwnedRuntimeAuthProfileStoreSnapshotAtDatabasePath,
  getRuntimeAuthProfileStoreSnapshotCore,
  noteRuntimeAuthProfileStorePersistedMutation,
  setRuntimeAuthProfileStoreSnapshot,
} from "./runtime-snapshots.js";
import { resolveAuthProfileDatabasePath } from "./sqlite.js";
import { buildPersistedAuthProfileState } from "./state.js";
import type { AuthProfileStore } from "./types.js";

const profileId = "anthropic:manual";
const usageWrite = {
  credentialsChanged: false,
  profileSetChanged: false,
  stateChanged: true,
  selectionChanged: false,
  profileIds: [profileId],
};
const credential = {
  ...createApiKeyCredential("anthropic", "resolved-key"),
  keyRef: { source: "file", provider: "vault", id: "/anthropic" } as const,
};
const unchanged: AuthProfileStore["profiles"] = { [profileId]: credential };
const replaced: AuthProfileStore["profiles"] = {
  [profileId]: createApiKeyCredential("anthropic", "replacement-key"),
};
const removed: AuthProfileStore["profiles"] = {};
const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-inline-pub-"));

afterEach(() => clearRuntimeAuthProfileStoreSnapshots());
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("publishInlineAuthFailure", () => {
  it.each([
    {
      name: "keeps a resolved key and the new usage after another usage write",
      key: "resolved-key",
    },
    {
      name: "loads the new key after another write replaces it",
      winner: { credentialsChanged: true },
      profiles: replaced,
      key: "replacement-key",
    },
    {
      name: "drops a profile another write removes",
      winner: { profileSetChanged: true },
      profiles: removed,
    },
    {
      name: "clears the snapshot when conflicts never stop",
      conflicts: 10,
      reads: 4,
      cleared: true,
    },
    {
      name: "clears the snapshot when the store cannot be read",
      readError: new Error("sqlite read failed"),
      reads: 1,
      cleared: true,
    },
  ])(
    "$name",
    async ({
      winner,
      profiles = unchanged,
      conflicts = 1,
      readError,
      reads = 2,
      key,
      cleared = false,
    }) => {
      const agentDir = path.join(root, "agents", "main", "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      const env: NodeJS.ProcessEnv = { ...process.env, OPENCLAW_STATE_DIR: root };
      await withEnvAsync(env, async () => {
        prepareSharedAuthStoreOwnershipForNative(env);
        setRuntimeAuthProfileStoreSnapshot(
          createAuthProfileStoreFixture({ [profileId]: credential }),
          agentDir,
        );
        const databasePath = resolveAuthProfileDatabasePath(agentDir);
        const snapshot = getOwnedRuntimeAuthProfileStoreSnapshotAtDatabasePath(databasePath);
        if (snapshot?.owner.kind !== "resolved") {
          throw new Error("expected a resolved snapshot owner");
        }
        const owner = { ...snapshot.owner, databasePath, env };
        const usageStats = { [profileId]: { lastUsed: 42 } };
        const before = { ...createAuthProfileStoreFixture(unchanged), usageStats };
        const after = { ...createAuthProfileStoreFixture(profiles), usageStats };
        let readCount = 0;

        await publishInlineAuthFailure(
          owner,
          { publication: usageWrite },
          async () => {
            readCount += 1;
            if (readError) {
              throw readError;
            }
            const interrupted = readCount <= conflicts;
            if (interrupted) {
              noteRuntimeAuthProfileStorePersistedMutation(
                agentDir,
                { ...usageWrite, ...winner },
                owner,
              );
            }
            const saved = interrupted ? before : after;
            return {
              store: { status: "readable", raw: buildPersistedAuthProfileSecretsStore(saved) },
              state: { status: "readable", raw: buildPersistedAuthProfileState(saved) },
              cacheable: false,
            };
          },
          () => {},
        );

        expect(readCount).toBe(reads);
        const current = getRuntimeAuthProfileStoreSnapshotCore(agentDir);
        expect(current === undefined).toBe(cleared);
        expect(current?.profiles[profileId]).toEqual(
          key ? expect.objectContaining({ key }) : undefined,
        );
        if (key) {
          expect(current?.usageStats?.[profileId]?.lastUsed).toBe(42);
        }
      });
    },
  );
});
