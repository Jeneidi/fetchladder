/**
 * Chrome DevTools Protocol client: WebSocket JSON-RPC, nothing more.
 *
 * Zero dependencies, because Node exposes a global WebSocket and CDP is
 * WebSocket JSON-RPC. This is original work speaking a public protocol, not a
 * port of anyone's implementation.
 */

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export type EventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

export class CdpError extends Error {
  override readonly name = "CdpError";
}

export class Cdp {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private handlers = new Map<string, Set<EventHandler>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev: MessageEvent) => this.onMessage(String(ev.data)));
    ws.addEventListener("close", () => this.failAll(new CdpError("CDP connection closed")));
    ws.addEventListener("error", () => this.failAll(new CdpError("CDP connection error")));
  }

  static connect(url: string, timeoutMs = 15_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new CdpError(`timed out connecting to ${url}`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new Cdp(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new CdpError(`could not connect to ${url}`));
      });
    });
  }

  private onMessage(raw: string): void {
    let msg: CdpMessage;
    try {
      msg = JSON.parse(raw) as CdpMessage;
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      if (msg.error) slot.reject(new CdpError(`${msg.error.message} (code ${msg.error.code})`));
      else slot.resolve((msg.result ?? {}) as never);
      return;
    }

    if (msg.method) {
      for (const fn of this.handlers.get(msg.method) ?? []) fn(msg.params ?? {}, msg.sessionId);
    }
  }

  private failAll(err: Error): void {
    this.closed = true;
    for (const slot of this.pending.values()) slot.reject(err);
    this.pending.clear();
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError(`cannot send ${method}: connection closed`));
    const id = this.nextId++;
    const payload: CdpMessage = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: never) => void, reject });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        reject(new CdpError(`could not send ${method}: ${String(err)}`));
      }
    });
  }

  /** Subscribe to a CDP event. Returns an unsubscribe function. */
  on(method: string, handler: EventHandler): () => void {
    const set = this.handlers.get(method) ?? new Set<EventHandler>();
    set.add(handler);
    this.handlers.set(method, set);
    return () => set.delete(handler);
  }

  /** Resolve when `method` fires, or reject on timeout. */
  once(method: string, timeoutMs: number, predicate?: (params: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const off = this.on(method, (params) => {
        if (predicate && !predicate(params)) return;
        off();
        clearTimeout(timer);
        resolve(params);
      });
      const timer = setTimeout(() => {
        off();
        reject(new CdpError(`timed out waiting for ${method} after ${timeoutMs}ms`));
      }, timeoutMs).unref(); // A failed navigation can close the socket before the load event.
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}
