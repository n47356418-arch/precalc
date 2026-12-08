import type { Server as HttpServer } from "node:http";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";

export const WISP_PATH = "/api/wisp/";

export function attachWispServer(server: HttpServer): void {
  logging.set_level(logging.NONE);

  // The tunnel exists for web browsing only. Keep it away from private
  // networks and non-web services, and bound resource use per connection.
  // Game sites (CrazyGames, now.gg) open many concurrent connections, use
  // common alternate web ports, and broken IPv6 routes stall loads, so: allow
  // web-style ports, raise the concurrent-stream cap, and resolve IPv4 first.
  Object.assign(wisp.options, {
    allow_tcp_streams: true,
    allow_udp_streams: false,
    allow_direct_ip: true,
    allow_private_ips: false,
    allow_loopback_ips: false,
    port_whitelist: [80, 443, 2053, 2083, 2087, 2096, [8000, 9999]],
    stream_limit_total: 1024,
    dns_result_order: "ipv4first",
  });

  server.on("upgrade", (req, socket, head) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname === WISP_PATH || pathname === WISP_PATH.slice(0, -1)) {
      wisp.routeRequest(req, socket, head);
    }
  });
}
