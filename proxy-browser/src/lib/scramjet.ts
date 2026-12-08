import type { Controller as ScramjetController, Frame } from "@mercuryworkshop/scramjet-controller";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
export type ScramjetFrameLike = Pick<
  Frame,
  "element" | "prefix" | "go" | "back" | "forward" | "reload"
>;
let ready: Promise<ScramjetController> | null = null;

async function start(): Promise<ScramjetController> {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Service workers are unavailable. Open the site over HTTPS.");
  }

  const registration = await navigator.serviceWorker.register(`${BASE}/sw.js`, {
    scope: `${BASE}/`,
  });
  await navigator.serviceWorker.ready;

  const serviceworker = navigator.serviceWorker.controller ?? registration.active;
  if (!serviceworker) {
    throw new Error("Scramjet's service worker did not become active.");
  }

  const [{ Controller }, { LibcurlClient }] = await Promise.all([
    import("@mercuryworkshop/scramjet-controller"),
    import("@mercuryworkshop/libcurl-transport"),
  ]);
  const websocketProtocol = location.protocol === "https:" ? "wss:" : "ws:";
  const wispUrl = `${websocketProtocol}//${location.host}/api/wisp/`;
  const controller = new Controller({
    serviceworker,
    transport: new LibcurlClient({ wisp: wispUrl }),
    config: {
      prefix: `${BASE}/scramjet/`,
      scramjetPath: `${BASE}/scramjet/scramjet.js`,
      injectPath: `${BASE}/controller/controller.inject.js`,
      wasmPath: `${BASE}/scramjet/scramjet.wasm`,
    },
  });
  await controller.wait();

  return controller;
}

export function getScramjet(): Promise<ScramjetController> {
  ready ??= start().catch((error: unknown) => {
    ready = null;
    throw error;
  });
  return ready;
}

export function getScramjetTargetUrl(
  frame: ScramjetFrameLike,
  frameUrl: string,
): string | null {
  try {
    const current = new URL(frameUrl);
    const framePrefix = new URL(frame.prefix, current.origin);
    if (
      current.origin !== framePrefix.origin ||
      !current.pathname.startsWith(framePrefix.pathname)
    ) {
      return null;
    }

    const encodedTarget = current.pathname.slice(framePrefix.pathname.length);
    if (!encodedTarget) return null;
    const target = new URL(decodeURIComponent(encodedTarget));
    if (!["http:", "https:"].includes(target.protocol)) return null;
    if (current.hash) target.hash = current.hash;
    return target.href;
  } catch {
    return null;
  }
}
