import { syncBuiltinESMExports } from "node:module";
import workerThreads, { isMainThread, threadId } from "node:worker_threads";

const channelName = process.env.OPENCLAW_SANDBOX_BENCH_CHANNEL;
const postBroadcastMethod = "postMessage";
const postBroadcast = (channel, payload) => {
  channel[postBroadcastMethod](payload);
};

if (channelName) {
  const preloadArgs = ["--import", import.meta.filename];
  const NativeWorker = workerThreads.Worker;
  workerThreads.Worker = class extends NativeWorker {
    constructor(filename, options = {}) {
      const execArgv = options.execArgv ?? process.execArgv;
      const nextExecArgv = [...execArgv];
      for (let index = 0; index < preloadArgs.length; index += 2) {
        const flag = preloadArgs[index];
        const value = preloadArgs[index + 1];
        const existing = nextExecArgv.findIndex(
          (arg, pos) => arg === flag && nextExecArgv[pos + 1] === value,
        );
        if (existing === -1) {
          nextExecArgv.push(flag, value);
        }
      }
      super(filename, { ...options, execArgv: nextExecArgv });
    }
  };
  syncBuiltinESMExports();

  if (isMainThread) {
    const workers = new Set();
    const pending = new Map();
    const bc = new BroadcastChannel(channelName);
    bc.unref();

    bc.addEventListener("message", (event) => {
      const data = event.data;
      if (!data || typeof data !== "object") {
        return;
      }
      if (data.type === "worker-ready" && typeof data.threadId === "number") {
        workers.add(data.threadId);
        return;
      }
      if (data.type === "worker-snapshot" && typeof data.id === "string") {
        const waiter = pending.get(data.id);
        if (!waiter) {
          return;
        }
        waiter.replies.set(data.threadId, data);
        if (waiter.replies.size >= waiter.expected) {
          waiter.finish();
        }
      }
    });

    const collectWorkers = (id) =>
      new Promise((resolve) => {
        const expected = workers.size;
        if (expected === 0) {
          resolve([]);
          return;
        }
        const replies = new Map();
        const finish = () => {
          clearTimeout(timer);
          pending.delete(id);
          resolve([...replies.values()]);
        };
        const timer = setTimeout(finish, 150);
        timer.unref();
        pending.set(id, { expected, replies, finish });
        postBroadcast(bc, { type: "snapshot-request", id });
      });

    if (process.send) {
      process.on("message", (message) => {
        if (
          !message ||
          typeof message !== "object" ||
          message.channel !== channelName ||
          typeof message.id !== "string"
        ) {
          return;
        }
        void (async () => {
          try {
            const workerSnapshots = await collectWorkers(message.id);
            const totalCpu = process.cpuUsage();
            const mainCpu = process.threadCpuUsage();
            const memory = process.memoryUsage();
            const resource = process.resourceUsage();
            let workerCpuUs = 0;
            let workerJsonParseCalls = 0;
            let registryEntryJsonParseCalls = 0;
            for (const entry of workerSnapshots) {
              workerCpuUs += Number(entry.workerCpuUs ?? 0);
              workerJsonParseCalls += Number(entry.workerJsonParseCalls ?? 0);
              registryEntryJsonParseCalls += Number(entry.registryEntryJsonParseCalls ?? 0);
            }
            process.send?.({
              channel: channelName,
              id: message.id,
              snapshot: {
                totalCpuUs: totalCpu.user + totalCpu.system,
                mainCpuUs: mainCpu.user + mainCpu.system,
                workerCpuUs,
                workerCount: workerSnapshots.length,
                workerJsonParseCalls,
                registryEntryJsonParseCalls,
                rssBytes: memory.rss,
                heapUsedBytes: memory.heapUsed,
                maxRssKiB: resource.maxRSS,
              },
            });
          } catch (error) {
            process.send?.({
              channel: channelName,
              id: message.id,
              error: String(error),
            });
          }
        })();
      });
      process.channel?.unref();
    }
  } else {
    let workerJsonParseCalls = 0;
    let registryEntryJsonParseCalls = 0;
    const nativeJsonParse = JSON.parse;
    JSON.parse = function patchedJsonParse(text, reviver) {
      workerJsonParseCalls += 1;
      if (
        typeof text === "string" &&
        (text.includes('"containerName"') || text === "{malformed-json")
      ) {
        registryEntryJsonParseCalls += 1;
      }
      return nativeJsonParse.call(this, text, reviver);
    };

    const bc = new BroadcastChannel(channelName);
    bc.unref();
    bc.addEventListener("message", (event) => {
      const data = event.data;
      if (!data || typeof data !== "object" || data.type !== "snapshot-request") {
        return;
      }
      const cpu = process.threadCpuUsage();
      postBroadcast(bc, {
        type: "worker-snapshot",
        id: data.id,
        threadId,
        workerCpuUs: cpu.user + cpu.system,
        workerJsonParseCalls,
        registryEntryJsonParseCalls,
      });
    });
    postBroadcast(bc, { type: "worker-ready", threadId });
  }
}
