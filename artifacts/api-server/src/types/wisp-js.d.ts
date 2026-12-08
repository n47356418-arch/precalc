declare module "@mercuryworkshop/wisp-js/server" {
  import type { IncomingMessage } from "node:http";
  import type { Duplex } from "node:stream";

  export const server: {
    options: Record<string, unknown>;
    routeRequest(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  };
  export const logging: {
    set_level(level: unknown): void;
    NONE: unknown;
  };
}
