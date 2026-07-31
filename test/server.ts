/**
 * A local static server for the fixtures, so the router and the browser tier
 * are tested against real HTTP rather than a mock of it. No network access.
 */

import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const FIXTURES = new URL("../../test/fixtures/", import.meta.url);

export interface Route {
  file?: string;
  body?: string;
  status?: number;
  contentType?: string;
  /** Send a redirect to this location instead of a body. */
  redirectTo?: string;
  headers?: Record<string, string>;
}

export interface TestServer {
  origin: string;
  /** How many times each path was requested. */
  hits: Map<string, number>;
  close(): Promise<void>;
}

export function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), "utf8");
}

export async function startServer(routes: Record<string, Route>): Promise<TestServer> {
  const hits = new Map<string, number>();

  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "/").split("#")[0] ?? "/";
    hits.set(path, (hits.get(path) ?? 0) + 1);

    const route = routes[path] ?? routes[path.split("?")[0] ?? path];

    if (!route) {
      if (path.startsWith("/robots.txt")) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("User-agent: *\nAllow: /\n");
        return;
      }
      res.writeHead(404, { "content-type": "text/html" });
      res.end("<html><body><h1>Not found</h1></body></html>");
      return;
    }

    if (route.redirectTo) {
      res.writeHead(route.status ?? 302, { location: route.redirectTo });
      res.end();
      return;
    }

    const body = route.body ?? (route.file ? fixture(route.file) : "");
    res.writeHead(route.status ?? 200, {
      "content-type": route.contentType ?? "text/html; charset=utf-8",
      ...route.headers,
    });
    res.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
