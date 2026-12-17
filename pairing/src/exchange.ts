import { CLOCK_SKEW_MS, TTL_MS, failure, generation, randomCode, randomToken, requestTime, valid,
  type Action, type Cancellation, type Publication, type Redemption, type Result } from "./contract";
import { elect, type Objects, type RecordValue } from "./objects";

export interface Limits { entries: number; misses: number }
export const limits: Limits = { entries: 256, misses: 10 };

interface Entry { code: string; request: string; ticket: string; cancel: string; expires: number }

/** Shared short-code logic. Only immutable create/read primitives arbitrate races. */
export class Exchange {
  constructor(private readonly store: Objects, private readonly budget: Limits = limits,
    private readonly nextCode = randomCode, private readonly clock = Date.now) {
    for (const value of Object.values(budget)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid exchange limit");
    }
  }

  async execute(kind: Action, body: unknown, source: string, now: number): Promise<Result> {
    if (!valid(kind, body) || !Number.isSafeInteger(now) || now < 0 || source.length > 128)
      return failure(400, "invalid_request");
    const started = this.clock();
    // Include time spent awaiting storage without requiring a mutable test clock.
    const current = () => now + Math.max(0, this.clock() - started);
    if (kind !== "cancel") {
      const time = requestTime((body as Publication | Redemption).request_id);
      if (time > now + CLOCK_SKEW_MS) return failure(400, "invalid_request");
      if (time + TTL_MS <= now) return failure(kind === "publish" ? 410 : 404, "code_unavailable");
    }
    if (kind === "publish") return this.publish(body as Publication, current);
    if (kind === "cancel") return this.cancel(body as Cancellation, current());
    return this.redeem(body as Redemption, source, now, current);
  }

  private async publish(body: Publication, now: () => number): Promise<Result> {
    const time = requestTime(body.request_id);
    const expires = Math.min(time + TTL_MS, now() + TTL_MS, body.expires_at_ms ?? Infinity);
    if (expires <= now()) return failure(410, "code_expired");
    const prefix = generation(time);
    const publication = `${prefix}publish/${body.request_id}`;
    let record = await this.store.get(publication);
    if (!record) {
      const residue = Math.floor(time / TTL_MS) % 3;
      for (let attempt = 0; attempt < 16; attempt++) {
        if (expires <= now()) return failure(410, "code_expired");
        const random = Number(this.nextCode());
        if (!Number.isInteger(random) || random < 0 || random >= 999_999) continue;
        const code = (Math.floor(random / 3) * 3 + residue).toString().padStart(6, "0");
        // Mobile handles this code locally without contacting the exchange.
        if (code === "888888") continue;
        if (!await this.slot(`${prefix}capacity/`, this.budget.entries, now())) return failure(503, "capacity");
        const entry: Entry = { code, request: body.request_id, ticket: body.ticket, cancel: randomToken(), expires };
        const candidate = { expires, value: JSON.stringify(entry) };
        if (!await this.store.create(`${prefix}pin/${code}`, candidate)) continue;
        // Orphan candidates are never redeemable: redemption verifies this election.
        record = await elect(this.store, publication, candidate);
        break;
      }
    }
    if (!record) return failure(503, "capacity");
    const entry = JSON.parse(record.value) as Entry;
    if (entry.expires <= now()) return failure(410, "code_expired");
    if (entry.ticket !== body.ticket || await this.store.get(`${prefix}cancel/${entry.code}`))
      return failure(409, "request_conflict");
    return { status: 201, body: { code: entry.code, cancel_token: entry.cancel, expires_at_ms: entry.expires } };
  }

  private async redeem(body: Redemption, source: string, started: number, now: () => number): Promise<Result> {
    const claim = `${generation(requestTime(body.request_id))}request/${body.request_id}`;
    const origin = `${generation(started)}attempts/${await digest(sourceKey(source))}/`;
    const attempt = await digest(`${body.request_id}/${body.code}`);
    const receipt = `${origin}receipt/${attempt}`;
    const [bound, prior] = await Promise.all([this.store.get(claim), this.store.get(receipt)]);
    // A bound request may only recover its original claim. Check the binding
    // before looking up any PIN so a retry cannot probe other codes.
    if (bound && !bound.value.endsWith(`/${body.code}`)) return failure(409, "request_conflict");
    let release = prior?.value;
    if (!bound && !release) {
      release = await this.reserve(origin, attempt, receipt, started);
      if (!release) {
        console.warn("Pairing rate limited", { action: "redeem", scope: "source" });
        return failure(429, "rate_limited");
      }
    }
    const found = await this.find(body.code, now());
    if (!found) return failure(404, "code_unavailable");
    const { entry, prefix } = found;
    const publication = await this.store.get(`${prefix}publish/${entry.request}`);
    if (!publication || (JSON.parse(publication.value) as Entry).code !== body.code
      || await this.store.get(`${prefix}cancel/${body.code}`)) return failure(404, "code_unavailable");
    const binding = bound ?? await elect(this.store, claim, { expires: requestTime(body.request_id) + TTL_MS, value: `${prefix}${body.code}` });
    if (binding.value !== `${prefix}${body.code}`) return failure(409, "request_conflict");
    const winnerKey = `${prefix}claim/${body.code}`;
    const winner = (bound && await this.store.get(winnerKey))
      ?? await elect(this.store, winnerKey, { expires: entry.expires, value: body.request_id });
    if (winner.value !== body.request_id || entry.expires <= now()) return failure(404, "code_unavailable");
    if (release && (!prior || !await this.store.get(release)))
      await this.store.create(release, { expires: started + TTL_MS, value: "1" });
    // Recheck cancellation and expiry after the last asynchronous write.
    if (await this.store.get(`${prefix}cancel/${body.code}`)) return failure(404, "code_unavailable");
    if (entry.expires <= now() || requestTime(body.request_id) + TTL_MS <= now()) return failure(404, "code_unavailable");
    return { status: 200, body: { ticket: entry.ticket, expires_at_ms: entry.expires } };
  }

  private async cancel(body: Cancellation, now: number): Promise<Result> {
    const found = await this.find(body.code, now);
    if (!found) return { status: 204 };
    // A wrong token answers like an unknown code, so cancel cannot be used to
    // probe which codes are live outside the redeem budget.
    if (found.entry.cancel !== body.cancel_token) return { status: 204 };
    await this.store.create(`${found.prefix}cancel/${body.code}`, { expires: found.entry.expires, value: "cancelled" });
    return { status: 204 };
  }

  private async find(code: string, now: number): Promise<{ entry: Entry; prefix: string } | null> {
    const bucket = Math.floor(now / TTL_MS);
    // Residues distinguish all potentially live generations, including clock skew.
    const selected = [bucket - 1, bucket, bucket + 1].find(value => value >= 0 && value % 3 === Number(code) % 3);
    if (selected === undefined) return null;
    const prefix = generation(selected * TTL_MS);
    const record = await this.store.get(`${prefix}pin/${code}`);
    if (!record || record.expires <= now) return null;
    return { entry: JSON.parse(record.value) as Entry, prefix };
  }

  // Reserve before inspecting a PIN, including across concurrent workers.
  // Each slot can be reused after a win by advancing to a new immutable key.
  // Exact retries share the reservation, changing the PIN needs a new one.
  private async reserve(prefix: string, attempt: string, receipt: string, now: number): Promise<string | undefined> {
    const start = parseInt(attempt.slice(0, 8), 16) % this.budget.misses;
    const expires = now - now % TTL_MS + TTL_MS;
    for (let offset = 0; offset < this.budget.misses; offset++) {
      const lane = `${prefix}${(start + offset) % this.budget.misses}/`;
      const index = await this.firstFree(`${lane}released/`, Number.MAX_SAFE_INTEGER);
      const key = `${lane}${index}`;
      let holder = await this.store.get(key);
      if (!holder && !await this.store.create(key, { expires, value: attempt })) {
        holder = await this.store.get(key);
        if (!holder) throw new Error("Attempt reservation is not visible");
      }
      if (holder && holder.value !== attempt) continue;
      // The first choice may have been busy on the original request. Pin its
      // actual slot, releasing a duplicate if simultaneous retries picked two.
      const release = `${lane}released/${index}`;
      if (await this.store.create(receipt, { expires, value: release })) return release;
      const prior = await this.store.get(receipt);
      if (!prior) throw new Error("Attempt receipt is not visible");
      if (prior.value !== release) await this.store.create(release, { expires, value: "1" });
      return prior.value;
    }
    return (await this.store.get(receipt))?.value;
  }

  private async slot(prefix: string, maximum: number, now: number): Promise<boolean> {
    const expires = now - now % TTL_MS + TTL_MS;
    let index = await this.firstFree(prefix, maximum);
    while (index < maximum) {
      if (await this.store.create(`${prefix}${index}`, { expires, value: "1" })) return true;
      index++;
    }
    return false;
  }

  private async firstFree(prefix: string, bound: number): Promise<number> {
    // Occupied slots form an immutable prefix. Search for its end without
    // making a remote read per previous request in a busy minute.
    if (!await this.store.get(`${prefix}0`)) return 0;
    let low = 0, high = 1;
    while (high < bound && await this.store.get(`${prefix}${high}`)) {
      low = high;
      high = Math.min(bound, high * 2);
    }
    while (low + 1 < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (await this.store.get(`${prefix}${mid}`)) low = mid;
      else high = mid;
    }
    return high;
  }
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The rate-limit identity of a client address. One IPv6 host commonly holds a
 * whole /64, so IPv6 addresses key on that prefix; an IPv4-mapped address keys
 * on its IPv4 address. IPv4 addresses and other strings are kept as given.
 */
export function sourceKey(source: string): string {
  let text = source;
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const groups = ipv6Groups(text);
  if (!groups) return source;
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff)
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  return `${groups.slice(0, 4).map(group => group.toString(16)).join(":")}::/64`;
}

function ipv6Groups(text: string): number[] | null {
  if (!text.includes(":")) return null;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    const fields = part.split(":");
    for (const [index, field] of fields.entries()) {
      if (index === fields.length - 1 && field.includes(".")) {
        const octets = field.split(".");
        if (octets.length !== 4 || !octets.every(octet => /^(0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255)) return null;
        const [first, second, third, fourth] = octets.map(Number);
        groups.push(first * 256 + second, third * 256 + fourth);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(field)) {
        groups.push(parseInt(field, 16));
      } else {
        return null;
      }
    }
    return groups;
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return null;
  // An IPv4 tail is valid only at the very end of the address.
  if (halves.length === 2 && halves[0].includes(".")) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}
