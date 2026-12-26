import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

type Handler = (event: any) => void;

function quotaError() {
  const error = new Error("The quota has been exceeded.");
  error.name = "QuotaExceededError";
  return error;
}

function loadWorker(options: { putThrows?: boolean; openThrows?: boolean; matchThrows?: boolean }) {
  const handlers = new Map<string, Handler>();
  const puts: string[] = [];
  const networkBody = "model-bytes-from-network";
  const cache = {
    match: async () => {
      if (options.matchThrows) throw quotaError();
      return undefined;
    },
    put: async (request: { url: string }) => {
      puts.push(request.url);
      if (options.putThrows) throw quotaError();
    },
  };
  let fetches = 0;
  const context = vm.createContext({
    URL,
    Response,
    caches: {
      open: async () => {
        if (options.openThrows) throw quotaError();
        return cache;
      },
      keys: async () => [],
      delete: async () => true,
    },
    fetch: async () => {
      fetches += 1;
      return new Response(networkBody, { status: 200 });
    },
    self: {
      location: { origin: "https://furframe.test" },
      addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
      skipWaiting: async () => undefined,
    },
  });
  vm.runInContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), context);
  return {
    puts,
    fetches: () => fetches,
    async request(path: string): Promise<Response | null> {
      let responded: Promise<Response> | null = null;
      handlers.get("fetch")!({
        request: { url: `https://furframe.test${path}`, method: "GET" },
        respondWith: (value: Promise<Response>) => {
          responded = Promise.resolve(value);
        },
      });
      return responded ? await responded : null;
    },
  };
}

test("service worker still returns the network response when cache.put throws QuotaExceededError", async () => {
  const worker = loadWorker({ putThrows: true });
  const response = await worker.request("/models/furframe_lite_effb0_int8.onnx");
  assert.ok(response, "service worker must respond to model requests");
  assert.equal(response!.status, 200);
  assert.equal(await response!.text(), "model-bytes-from-network");
  assert.equal(worker.puts.length, 1, "the worker should still try to cache the response");
});

test("service worker still returns the network response when Cache Storage cannot be opened", async () => {
  const worker = loadWorker({ openThrows: true });
  const response = await worker.request("/ort/ort-wasm.wasm");
  assert.ok(response);
  assert.equal(await response!.text(), "model-bytes-from-network");
});

test("service worker falls back to the network when reading the cache throws", async () => {
  const worker = loadWorker({ matchThrows: true });
  const response = await worker.request("/samples/labrador.jpg");
  assert.ok(response);
  assert.equal(await response!.text(), "model-bytes-from-network");
});

test("service worker caches successful responses when storage works", async () => {
  const worker = loadWorker({});
  const response = await worker.request("/models/preprocessing.json");
  assert.ok(response);
  assert.equal(await response!.text(), "model-bytes-from-network");
  assert.deepEqual(worker.puts, ["https://furframe.test/models/preprocessing.json"]);
});
