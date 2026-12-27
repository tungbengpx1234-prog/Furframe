// Test-only fault injection around the native D1 binding (same approach as the Codex r3 review wrapper).
// Product source and SQL stay unmodified; batch delegates to native D1.
import worker from "../worker/index.ts";

export default {
  async fetch(request: Request, env: { DB: D1Database } & Record<string, unknown>): Promise<Response> {
    let committed = false;
    let faultUsed = false;
    const fault = request.headers.get("x-review-fault") === "post-batch-read";
    const originals = new WeakMap<object, unknown>();
    function wrap(raw: any, sql: string): any {
      const wrapped = {
        bind(...params: unknown[]) {
          return wrap(raw.bind(...params), sql);
        },
        async first(...args: unknown[]) {
          if (fault && committed && !faultUsed && /^\s*SELECT amount_cents, flagged, flag_reasons FROM ledger WHERE id/i.test(sql)) {
            faultUsed = true;
            throw new Error("test injected post-batch receipt query failure");
          }
          return raw.first(...args);
        },
        all(...args: unknown[]) {
          return raw.all(...args);
        },
        run(...args: unknown[]) {
          return raw.run(...args);
        },
        raw(...args: unknown[]) {
          return raw.raw(...args);
        },
      };
      originals.set(wrapped, raw);
      return wrapped;
    }
    const db = {
      prepare(sql: string) {
        return wrap(env.DB.prepare(sql), sql);
      },
      async batch(statements: any[]) {
        const sqls = statements.map((s) => (s as { __sql?: string }).__sql ?? "");
        const result = await env.DB.batch(statements.map((s) => (originals.get(s) ?? s) as D1PreparedStatement));
        void sqls;
        committed = true;
        return result;
      },
      exec(sql: string) {
        return env.DB.exec(sql);
      },
    };
    try {
      const response = await worker.fetch(request, { ...env, DB: db } as never);
      const h = new Headers(response.headers);
      h.set("x-review-batch-committed", String(committed));
      h.set("x-review-fault-used", String(faultUsed));
      return new Response(response.body, { status: response.status, headers: h });
    } catch (error) {
      return Response.json(
        { reviewInjectedFailure: faultUsed, error: String(error) },
        { status: 500, headers: { "x-review-batch-committed": String(committed), "x-review-fault-used": String(faultUsed) } },
      );
    }
  },
};
