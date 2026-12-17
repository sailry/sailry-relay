import { BlobObjects } from "./blob";
import { cleanup } from "./cleanup";
import { generation, MAX_BODY_BYTES, TTL_MS } from "./contract";
import { Exchange } from "./exchange";
import { handle, json } from "./http";
import { report } from "./diagnostics";
import type { ManagedObjects } from "./objects";

interface Context { request: Request; clientIp?: string }

export async function serve(context: Context, objects: ManagedObjects): Promise<Response> {
  const { request } = context;
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/healthz" && !url.search) return json(200, { ok: true });
  let stage: "cleanup" | "request" = "cleanup";
  try {
    if (request.method === "GET" && url.pathname === "/internal/cleanup" && !url.search) {
      const now = Date.now();
      // A public, idempotent maintenance route cannot delete live generations.
      // Native schedules call it; one pass per minute bounds abusive invocations.
      if (!await objects.create(`${generation(now)}maintenance`, { expires: now + TTL_MS, value: "1" })) return json(204);
      let cursor: string | undefined;
      for (let page = 0; page < 16 && Date.now() - now < 45_000; page++) {
        const result = await cleanup(objects, now, cursor);
        cursor = result.cursor;
        if (!cursor) break;
      }
      return json(204);
    }
    // Request-driven cleanup drains old data; logical expiry does not depend on it.
    // Unknown routes never cause storage writes or maintenance work.
    if (request.method === "POST" && /^\/v1\/codes(?:\/redeem|\/cancel)?$/.test(url.pathname) && !url.search) {
      try { await cleanup(objects, Date.now()); }
      catch (error) { report("cleanup", error); }
    }
    // EdgeOne's Node wrapper shadows `body` with its own parsed value; a copy
    // restores the standard stream that bounded body reading requires.
    stage = "request";
    const exchange = new Exchange(objects);
    const source = context.clientIp ?? "unknown";
    let input: Request;
    try {
      input = new Request(request);
    } catch (error) {
      // Some invocations have already consumed the stream while parsing JSON.
      // Never attempt a second read. Reapply byte limits and schema validation.
      if (!(error instanceof TypeError) || request.method !== "POST") throw error;
      const parsed: unknown = Object.getOwnPropertyDescriptor(request, "body")?.value;
      if (!parsed || (typeof parsed !== "string" && Object.getPrototypeOf(parsed) !== Object.prototype)) {
        if (request.bodyUsed || request.body?.locked) return json(400, { error: "invalid_body" });
        throw error;
      }
      if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) return json(413, { error: "invalid_body" });
      const text = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
      if (text.length > MAX_BODY_BYTES) return json(413, { error: "invalid_body" });
      input = new Request(request.url, { method: request.method, body: text });
    }
    return await handle(input, exchange, source);
  } catch (error) { report(stage, error); return json(503, { error: "unavailable" }); }
}

export default async function onRequest(context: Context): Promise<Response> {
  // Construct in the request scope: deployed SDK credentials are platform-owned.
  try { return await serve(context, new BlobObjects()); }
  catch (error) { report("storage_init", error); return json(503, { error: "unavailable" }); }
}
