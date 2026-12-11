import {
  matchEndpoint,
  summarizeContractReads,
  type ApiContract,
  type ContractObservation,
  type ContractRead,
} from "@flare-bench/core";

/**
 * Records what a grader reads from the app under test.
 *
 * While installed, every `fetch` to the app returns a response whose JSON
 * body and headers note each field and header the grader looks at. Nothing a
 * grader does changes: values, equality, iteration and `JSON.stringify` all
 * behave as before (serializing a body does not count as reading it). The
 * record is what makes a task's contract enforceable — see
 * `packages/core/src/contract.ts`.
 */
export class ContractObserver {
  private readonly reads = new Map<string, ContractRead>();
  private readonly origins = new Set<string>();

  constructor(
    baseUrl: string,
    private readonly contract: ApiContract | undefined,
  ) {
    this.watch(baseUrl);
  }

  /** Also observes responses from another server running the same app (another build context). */
  watch(baseUrl: string): void {
    this.origins.add(new URL(baseUrl).origin);
  }

  private record(endpoint: string, kind: ContractRead["kind"], path: string, present: boolean): void {
    const key = `${endpoint}\u0000${kind}\u0000${path}`;
    let read = this.reads.get(key);
    if (!read) {
      read = { endpoint, kind, path, present: 0, absent: 0 };
      this.reads.set(key, read);
    }
    if (present) read.present += 1;
    else read.absent += 1;
  }

  private wrap<T>(value: T, endpoint: string, path: string): T {
    if (value === null || typeof value !== "object") return value;
    const isArray = Array.isArray(value);
    return new Proxy(value as object, {
      get: (target, prop, receiver) => {
        if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
        // Serializing for a log line is not a read; hand JSON.stringify the plain value.
        if (prop === "toJSON" && !Object.hasOwn(target, "toJSON")) return () => target;
        if (prop === "then" && !Object.hasOwn(target, "then")) return undefined;
        if (isArray) {
          const element = /^\d+$/.test(prop);
          const got = Reflect.get(target, prop, receiver);
          return element ? this.wrap(got, endpoint, `${path}[]`) : got;
        }
        const got = Reflect.get(target, prop, receiver);
        if (typeof got === "function" && !Object.hasOwn(target, prop)) return got;
        const childPath = path ? `${path}.${prop}` : prop;
        this.record(endpoint, "field", childPath, got !== undefined && got !== null);
        return this.wrap(got, endpoint, childPath);
      },
    }) as T;
  }

  /** The endpoint a request to the app belongs to, falling back to the literal path. */
  private endpointFor(method: string, pathname: string): string {
    return matchEndpoint(this.contract, method, pathname) ?? `${method.toUpperCase()} ${pathname}`;
  }

  /**
   * Observes a value the grader obtained some other way than `fetch` — a
   * parsed WebSocket message — as a response on `endpoint`.
   */
  observe<T>(endpoint: string, value: T): T {
    return this.wrap(value, endpoint, "");
  }

  private observeResponse(res: Response, endpoint: string): Response {
    const originalJson = res.json.bind(res);
    Object.defineProperty(res, "json", {
      configurable: true,
      value: async () => this.wrap(await originalJson(), endpoint, ""),
    });
    const headers = res.headers;
    const originalGet = headers.get.bind(headers);
    Object.defineProperty(headers, "get", {
      configurable: true,
      value: (name: string) => {
        const got = originalGet(name);
        this.record(endpoint, "header", name.toLowerCase(), got !== null);
        return got;
      },
    });
    return res;
  }

  /** Wraps the global `fetch` until the returned function is called. */
  install(): () => void {
    const original = globalThis.fetch;
    const observed: typeof fetch = async (input, init) => {
      const res = await original(input, init);
      try {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        // The runtime's own endpoints are the harness talking to workerd, not to the app.
        if (!this.origins.has(url.origin) || url.pathname.startsWith("/cdn-cgi/")) return res;
        const method = init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
        return this.observeResponse(res, this.endpointFor(method, url.pathname));
      } catch {
        return res;
      }
    };
    globalThis.fetch = observed;
    return () => {
      if (globalThis.fetch === observed) globalThis.fetch = original;
    };
  }

  result(): ContractObservation {
    const reads = [...this.reads.values()].sort(
      (a, b) => a.endpoint.localeCompare(b.endpoint) || a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path),
    );
    return summarizeContractReads(this.contract, reads);
  }
}
