import type { IncomingMessage, Server as HttpServer } from "node:http";
import { Router, type IRouter } from "express";
import WebSocket, { WebSocketServer } from "ws";
import { logger } from "../lib/logger";

const router: IRouter = Router();

const BLOCKED_HOSTS = [
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "169.254.169.254",
];

function htmlDecode(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(parseInt(d, 10)));
}

// Root-relative proxy path — always resolves against the browser's current origin,
// so we never embed localhost or internal addresses into the rewritten HTML.
const PROXY_PATH = "/api/proxy?url=";
const PROXY_WEBSOCKET_PATH = "/api/proxy-ws";

function rewriteUrl(url: string, pageUrl: string): string {
  const t = htmlDecode(url.trim());
  if (
    !t ||
    t.startsWith("data:") ||
    t.startsWith("blob:") ||
    t.startsWith("javascript:") ||
    t.startsWith("#") ||
    t.startsWith("mailto:") ||
    t.startsWith("tel:") ||
    t.startsWith("about:") ||
    t.includes(PROXY_PATH)  // already proxied (relative or absolute form)
  )
    return url;

  // Non-web protocols like steam://, magnet://, etc. — pass through untouched
  const colonIdx = t.indexOf(":");
  if (
    colonIdx !== -1 &&
    !t.startsWith("//") &&
    !t.startsWith("http:") &&
    !t.startsWith("https:")
  ) {
    const proto = t.slice(0, colonIdx).toLowerCase();
    if (!/^[a-z][a-z0-9+\-.]*$/.test(proto) || proto.length > 20) return url;
    if (!["http", "https"].includes(proto)) return url;
  }

  try {
    // Handle protocol-relative URLs
    const normalized = t.startsWith("//") ? "https:" + t : t;
    const abs = new URL(normalized, pageUrl).href;
    if (abs.startsWith("http://") || abs.startsWith("https://")) {
      return PROXY_PATH + encodeURIComponent(abs);
    }
  } catch {
    /* ignore */
  }
  return url;
}

function rewriteSrcset(srcset: string, pageUrl: string): string {
  return srcset
    .split(",")
    .map((part) => {
      const trimmed = part.trim();
      const spaceIdx = trimmed.search(/\s/);
      if (spaceIdx === -1) return rewriteUrl(trimmed, pageUrl);
      return rewriteUrl(trimmed.slice(0, spaceIdx), pageUrl) + trimmed.slice(spaceIdx);
    })
    .join(", ");
}

function resolveResourceBase(html: string, pageUrl: string): string {
  const baseMatch = html.match(
    /<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/i,
  );
  const rawBase = baseMatch?.[1] ?? baseMatch?.[2] ?? baseMatch?.[3];
  if (!rawBase) return pageUrl;

  try {
    return new URL(htmlDecode(rawBase), pageUrl).href;
  } catch {
    return pageUrl;
  }
}

function injectSiteCompatibility(html: string, pageUrl: string): string {
  let hostname: string;
  try {
    hostname = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return html;
  }

  // Roblox's EnvironmentUrls bootstrap falls back to window.location.hostname
  // and throws for the proxy hostname before React can mount. Roblox supports
  // this metadata as an explicit environment override, so provide the
  // production value for proxied Roblox pages.
  if (
    hostname !== "roblox.com" &&
    !hostname.endsWith(".roblox.com")
  ) {
    return html;
  }
  if (/<meta\b[^>]*name\s*=\s*["']environment-meta["']/i.test(html)) {
    return html;
  }

  const environmentMeta =
    '<meta name="environment-meta" data-domain="roblox.com" data-is-testing-site="false">';
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${environmentMeta}`);
  }
  return environmentMeta + html;
}

function rewriteHtmlUrls(
  html: string,
  pageUrl: string,
  resourceBase = resolveResourceBase(html, pageUrl),
): string {
  // A remote <base> URL cannot work after proxying because the browser would
  // resolve relative URLs against the proxy endpoint's path/query. Resolve
  // everything against the original base directory first, then remove it.
  html = html.replace(/<base\b[^>]*>/gi, "");

  // Extract and protect <script> CONTENT — we must NOT rewrite inside JS code.
  // But we DO rewrite the src= attribute on the <script> tag itself.
  const scripts: string[] = [];
  html = html.replace(/(<script[^>]*>)([\s\S]*?)(<\/script>)/gi, (_, open, content, close) => {
    const idx = scripts.push(content) - 1;
    return `${open}\x00SCRIPT${idx}\x00${close}`;
  });

  // Extract and protect inline <style> blocks for separate CSS url() rewriting
  const styles: string[] = [];
  html = html.replace(/<style(\s[^>]*)?>[\s\S]*?<\/style>/gi, (match) => {
    const inner = match.replace(/(^<style[^>]*>)([\s\S]*?)(<\/style>$)/i, (_, open, css, close) => {
      return open + rewriteCssUrls(css, resourceBase) + close;
    });
    const idx = styles.push(inner) - 1;
    return `\x00STYLE${idx}\x00`;
  });

  // Now safely rewrite HTML attributes only
  const rw = (u: string) => rewriteUrl(u, resourceBase);

  html = html.replace(/\bsrc\s*=\s*"([^"]*)"/gi, (_, u) => `src="${rw(u)}"`);
  html = html.replace(/\bsrc\s*=\s*'([^']*)'/gi, (_, u) => `src='${rw(u)}'`);

  html = html.replace(/\bhref\s*=\s*"([^"]*)"/gi, (_, u) => `href="${rw(u)}"`);
  html = html.replace(/\bhref\s*=\s*'([^']*)'/gi, (_, u) => `href='${rw(u)}'`);

  html = html.replace(/\baction\s*=\s*"([^"]*)"/gi, (_, u) => `action="${rw(u)}"`);
  html = html.replace(/\baction\s*=\s*'([^']*)'/gi, (_, u) => `action='${rw(u)}'`);

  html = html.replace(/\bsrcset\s*=\s*"([^"]*)"/gi, (_, u) => `srcset="${rewriteSrcset(u, resourceBase)}"`);
  html = html.replace(/\bsrcset\s*=\s*'([^']*)'/gi, (_, u) => `srcset='${rewriteSrcset(u, resourceBase)}'`);

  html = html.replace(/\bposter\s*=\s*"([^"]*)"/gi, (_, u) => `poster="${rw(u)}"`);
  html = html.replace(/\bposter\s*=\s*'([^']*)'/gi, (_, u) => `poster='${rw(u)}'`);

  html = html.replace(/\bdata-src\s*=\s*"([^"]*)"/gi, (_, u) => `data-src="${rw(u)}"`);
  html = html.replace(/\bdata-src\s*=\s*'([^']*)'/gi, (_, u) => `data-src='${rw(u)}'`);

  // Common lazy-load data attributes
  for (const attr of ["data-lazy", "data-original", "data-background", "data-bg", "data-image", "data-lazyload", "data-lazy-src"]) {
    const re1 = new RegExp(`\\b${attr}\\s*=\\s*"([^"]*)"`, "gi");
    const re2 = new RegExp(`\\b${attr}\\s*=\\s*'([^']*)'`, "gi");
    html = html.replace(re1, (_, u) => `${attr}="${rw(u)}"`);
    html = html.replace(re2, (_, u) => `${attr}='${rw(u)}'`);
  }

  // Inline style attributes — rewrite url() inside style="..."
  html = html.replace(/\bstyle\s*=\s*"([^"]*)"/gi, (_, css) => {
    const rewritten = rewriteCssUrls(css, resourceBase).replace(/"/g, "&quot;");
    return `style="${rewritten}"`;
  });
  html = html.replace(/\bstyle\s*=\s*'([^']*)'/gi, (_, css) => {
    const rewritten = rewriteCssUrls(css, resourceBase).replace(/'/g, "&#39;");
    return `style='${rewritten}'`;
  });

  // Strip X-Frame-Options and CSP meta tags
  html = html.replace(
    /<meta[^>]+http-equiv\s*=\s*["']?(content-security-policy|x-frame-options)["']?[^>]*\/?>/gi,
    ""
  );

  // Restore protected blocks
  html = html.replace(/\x00STYLE(\d+)\x00/g, (_, i) => styles[parseInt(i)]);
  html = html.replace(/\x00SCRIPT(\d+)\x00/g, (_, i) => scripts[parseInt(i)]);

  return html;
}

function rewriteCssUrls(css: string, pageUrl: string): string {
  return css.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (_, quote, u) => {
    return `url(${quote}${rewriteUrl(u.trim(), pageUrl)}${quote})`;
  });
}

function rewriteJavaScriptUrls(script: string, pageUrl: string): string {
  const rewriteLiteral = (url: string): string => rewriteUrl(url, pageUrl);

  // ES module chunks are resolved relative to the proxy URL, not the
  // original remote script URL. Rewrite the URL-bearing module expressions
  // while leaving the rest of the bundle untouched.
  script = script.replace(
    /\bimport\s*\(\s*(["'`])([^"'`]+)\1\s*\)/g,
    (_, quote, url) => `import(${quote}${rewriteLiteral(url)}${quote})`,
  );
  script = script.replace(
    /\bimportScripts\s*\(\s*(["'`])([^"'`]+)\1\s*\)/g,
    (_, quote, url) => `importScripts(${quote}${rewriteLiteral(url)}${quote})`,
  );
  script = script.replace(
    /\bnew\s+(SharedWorker|Worker)\s*\(\s*(["'`])([^"'`]+)\2/g,
    (_, workerType, quote, url) =>
      `new ${workerType}(${quote}${rewriteLiteral(url)}${quote}`,
  );
  script = script.replace(
    /\bnew\s+URL\s*\(\s*(["'`])([^"'`]+)\1\s*,\s*import\.meta\.url\s*\)/g,
    (_, quote, url) => `new URL(${quote}${rewriteLiteral(url)}${quote}, import.meta.url)`,
  );

  return script;
}

// Injected at top of <head> — intercepts ALL resource loading.
// Uses root-relative PROXY_PATH so the browser resolves it against its own origin.
function buildInterceptor(pageUrl: string, resourceBase = pageUrl): string {
  const safeProxy = PROXY_PATH.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const safeWebSocketProxy = PROXY_WEBSOCKET_PATH
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'");
  const safeBase = resourceBase.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const pageHost = new URL(pageUrl).hostname.toLowerCase();
  const cookiePrefix = cookiePrefixForHost(pageHost);
  const safeCookiePrefix = cookiePrefix.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `<script>
(function() {
  try {
    var PROXY = '${safeProxy}';
     var WEBSOCKET_PROXY = '${safeWebSocketProxy}?url=';
    var BASE = '${safeBase}';
    var COOKIE_PREFIX = '${safeCookiePrefix}';

    function isRobloxProtocol(url) {
      return /^roblox(?:-client|-player|mobile):/i.test(String(url || '').trim());
    }

    function requestRobloxClient(url) {
      var value = String(url || '').trim();
      if (!isRobloxProtocol(value)) return false;
      try {
        window.top.postMessage({ type: 'proxy-external-protocol', url: value }, '*');
      } catch(e) {}
      return true;
    }

    function px(url) {
      if (!url) return url;
      var s = String(url).trim();
      if (!s || s.startsWith('data:') || s.startsWith('blob:') ||
          s.startsWith('javascript:') || s.startsWith('#') ||
          s.startsWith('mailto:') || s.startsWith('tel:') ||
          s.indexOf(PROXY) !== -1) return s;
      try {
        var norm = s.startsWith('//') ? 'https:' + s : s;
        var abs = (norm.startsWith('http://') || norm.startsWith('https://'))
          ? norm : new URL(norm, BASE).href;
        if (abs.startsWith('http://') || abs.startsWith('https://'))
          return PROXY + encodeURIComponent(abs);
      } catch(e) {}
      return s;
    }

    function absoluteHttpUrl(url) {
      try {
        var s = String(url || '').trim();
        var norm = s.startsWith('//') ? 'https:' + s : s;
        var abs = (norm.startsWith('http://') || norm.startsWith('https://'))
          ? norm : new URL(norm, BASE).href;
        return abs.startsWith('http://') || abs.startsWith('https://') ? abs : null;
      } catch(e) { return null; }
    }

     function websocketProxyUrl(url) {
       try {
         var s = String(url || '').trim();
         if (!s || s.indexOf(WEBSOCKET_PROXY) !== -1) return s;
         var norm = s.startsWith('//') ? 'https:' + s : s;
         var abs = new URL(norm, BASE);
         if (abs.protocol === 'http:') abs.protocol = 'ws:';
         else if (abs.protocol === 'https:') abs.protocol = 'wss:';
         if (abs.protocol === 'ws:' || abs.protocol === 'wss:') {
            // The WebSocket constructor requires an absolute ws:/wss: URL;
            // a relative /api/... proxy path is not accepted by browsers.
            var proxy = new URL(WEBSOCKET_PROXY.split('?')[0], window.location.href);
            proxy.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            proxy.searchParams.set('url', abs.href);
            return proxy.href;
         }
       } catch(e) {}
       return url;
     }

    function notifyNavigation(url) {
      var abs = absoluteHttpUrl(url);
      if (!abs) return false;
      try {
        if (window.parent === window.top) {
          window.top.postMessage({ type: 'proxy-navigate', url: abs }, '*');
        } else {
          // A nested game's redirects belong in that game frame, not the
          // browser shell. The frame's location is our proxy origin, so keep
          // the target proxied instead of navigating to the upstream directly.
          window.location.href = PROXY + encodeURIComponent(abs);
        }
      } catch(e) {}
      return true;
    }

    function upstreamNavigationUrl(rawUrl) {
      try {
        var resolved = new URL(String(rawUrl || ''), BASE);
        var proxyPath = new URL(PROXY, window.location.href).pathname;
        if (resolved.pathname === proxyPath) {
          var target = resolved.searchParams.get('url');
          if (target) resolved = new URL(target);
        }
        if (resolved.hostname === 'duckduckgo.com' ||
            resolved.hostname.endsWith('.duckduckgo.com')) {
          var trackedTarget = resolved.pathname === '/l/'
            ? resolved.searchParams.get('uddg') : null;
          if (trackedTarget) {
            var destination = new URL(trackedTarget);
            if (destination.protocol === 'http:' || destination.protocol === 'https:')
              return destination.href;
          }
        }
        if (resolved.protocol === 'http:' || resolved.protocol === 'https:')
          return resolved.href;
      } catch(e) {}
      return null;
    }

    // Keep page links inside the proxy browser. Some search pages use
    // tracking/redirect URLs or target="_blank"; navigating the iframe
    // directly can leave the browser chrome showing a stale address.
    document.addEventListener('click', function(event) {
      try {
        if (event.defaultPrevented || event.button !== 0 ||
            event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        var anchor = event.target && event.target.closest
          ? event.target.closest('a[href]') : null;
        if (!anchor || anchor.hasAttribute('download')) return;
        var href = anchor.getAttribute('href') || anchor.href;
        if (!href || href.charAt(0) === '#') return;
        var destination = upstreamNavigationUrl(href);
        if (!destination) return;
        event.preventDefault();
        notifyNavigation(destination);
      } catch(e) {}
    }, true);

    // GET forms append fields to the proxy endpoint's own query string,
    // replacing the URL parameter. Build the target URL first.
    document.addEventListener('submit', function(event) {
      try {
        var form = event.target;
        if (!(form instanceof HTMLFormElement) ||
            String(form.method || 'get').toLowerCase() !== 'get') return;
        var destination = upstreamNavigationUrl(form.getAttribute('action') || form.action);
        if (!destination) return;
        var target = new URL(destination);
        var fields = new FormData(form);
        var submitter = event.submitter;
        if (submitter && submitter.name && !submitter.disabled)
          fields.append(submitter.name, submitter.value);
        fields.forEach(function(value, name) {
          if (typeof value === 'string') target.searchParams.append(name, value);
        });
        event.preventDefault();
        notifyNavigation(target.href);
      } catch(e) {}
    }, true);

    // Patch fetch
    var _fetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      try {
        var url = input instanceof Request ? input.url : String(input);
        var p = px(url);
        if (p !== url) {
          input = input instanceof Request ? new Request(p, input) : p;
        }
      } catch(e) {}
      return _fetch(input, init);
    };

     // Keep WebSocket handshakes inside the server-side proxy. The browser
     // supplies cookies and application headers to this same-origin endpoint;
     // the server bridge forwards them to the target socket.
     try {
       var NativeWebSocket = window.WebSocket;
       if (NativeWebSocket) {
         var ProxiedWebSocket = function(url, protocols) {
           var proxied = websocketProxyUrl(url);
           return arguments.length > 1
             ? new NativeWebSocket(proxied, protocols)
             : new NativeWebSocket(proxied);
         };
         ProxiedWebSocket.prototype = NativeWebSocket.prototype;
         try { Object.setPrototypeOf(ProxiedWebSocket, NativeWebSocket); } catch(e) {}
         window.WebSocket = ProxiedWebSocket;
       }
     } catch(e) {}

    // Patch XHR without losing the native prototype/constants that libraries
    // use for instanceof checks and ready-state comparisons.
    var _XHR = window.XMLHttpRequest;
    var _ProxiedXHR = function() {
      var xhr = new _XHR();
      var _open = xhr.open.bind(xhr);
      xhr.open = function(method, url) {
        var rest = Array.prototype.slice.call(arguments, 2);
        try { url = px(String(url)); } catch(e) {}
        return _open.apply(xhr, [method, url].concat(rest));
      };
      return xhr;
    };
    _ProxiedXHR.prototype = _XHR.prototype;
    try { Object.setPrototypeOf(_ProxiedXHR, _XHR); } catch(e) {}
    window.XMLHttpRequest = _ProxiedXHR;

    // Analytics and form libraries frequently use sendBeacon for POSTs.
    try {
      var _beacon = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
      if (_beacon) {
        navigator.sendBeacon = function(url, data) {
          return _beacon(px(String(url)), data);
        };
      }
    } catch(e) {}

    // Patch element .src property setter (img, video, audio, script, source, iframe)
    function patchSrc(proto) {
      try {
        var desc = Object.getOwnPropertyDescriptor(proto, 'src');
        if (!desc || !desc.set) return;
        var origSet = desc.set, origGet = desc.get;
        Object.defineProperty(proto, 'src', {
          set: function(v) {
            try {
              if (requestRobloxClient(v)) {
                origSet.call(this, 'about:blank');
              } else {
                origSet.call(this, px(String(v)));
              }
            } catch(e) { try { origSet.call(this, v); } catch(_) {} }
          },
          get: origGet, configurable: true,
        });
      } catch(e) {}
    }
    patchSrc(HTMLImageElement.prototype);
    patchSrc(HTMLScriptElement.prototype);
    patchSrc(HTMLVideoElement.prototype);
    patchSrc(HTMLAudioElement.prototype);
    patchSrc(HTMLSourceElement.prototype);
    patchSrc(HTMLIFrameElement.prototype);

    // Game engines commonly load their runtime in workers or service workers.
    // Those URLs are not present in HTML attributes, so catch them at runtime.
    function patchWorkerConstructor(name) {
      try {
        var Original = window[name];
        if (!Original) return;
        window[name] = function(url, options) {
          return new Original(px(String(url)), options);
        };
        window[name].prototype = Original.prototype;
      } catch(e) {}
    }
    patchWorkerConstructor('Worker');
    patchWorkerConstructor('SharedWorker');

    try {
      if (navigator.serviceWorker && navigator.serviceWorker.register) {
        var register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
        navigator.serviceWorker.register = function(scriptURL, options) {
          return register(px(String(scriptURL)), options);
        };
      }
    } catch(e) {}

    try {
      var NativeEventSource = window.EventSource;
      if (NativeEventSource) {
        window.EventSource = function(url, options) {
          return new NativeEventSource(px(String(url)), options);
        };
        window.EventSource.prototype = NativeEventSource.prototype;
      }
    } catch(e) {}

    // Patch URL-valued DOM properties used by late-created links and forms.
    function patchUrlProperty(proto, property) {
      try {
        var desc = Object.getOwnPropertyDescriptor(proto, property);
        if (!desc || !desc.set) return;
        var origSet = desc.set, origGet = desc.get;
        Object.defineProperty(proto, property, {
          set: function(v) { try { origSet.call(this, px(String(v))); } catch(e) { origSet.call(this, v); } },
          get: origGet, configurable: true,
        });
      } catch(e) {}
    }
    patchUrlProperty(HTMLAnchorElement.prototype, 'href');
    patchUrlProperty(HTMLLinkElement.prototype, 'href');
    patchUrlProperty(HTMLFormElement.prototype, 'action');

    // Keep SPA route changes inside the proxy instead of navigating the iframe
    // to the unproxied target origin.
    try {
      var _pushState = history.pushState.bind(history);
      var _replaceState = history.replaceState.bind(history);
      history.pushState = function(state, title, url) {
        return _pushState(state, title, url == null ? url : px(String(url)));
      };
      history.replaceState = function(state, title, url) {
        return _replaceState(state, title, url == null ? url : px(String(url)));
      };
    } catch(e) {}

    // Script-driven redirects otherwise bypass rewritten anchors/forms.
    try {
      var _locationAssign = Location.prototype.assign;
      var _locationReplace = Location.prototype.replace;
      Location.prototype.assign = function(url) {
        if (notifyNavigation(url)) return;
        return _locationAssign.call(this, url);
      };
      Location.prototype.replace = function(url) {
        if (notifyNavigation(url)) return;
        return _locationReplace.call(this, url);
      };
    } catch(e) {}

    // Keep each proxied site's document.cookie isolated on the proxy origin.
    // Server Set-Cookie headers use the same prefix (see rewriteSetCookie).
    try {
      var cookieDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
      if (cookieDescriptor && cookieDescriptor.get && cookieDescriptor.set) {
        Object.defineProperty(Document.prototype, 'cookie', {
          configurable: true,
          get: function() {
            var raw = cookieDescriptor.get.call(this) || '';
            return raw.split('; ').filter(function(part) {
              return part.indexOf(COOKIE_PREFIX) === 0;
            }).map(function(part) {
              return part.slice(COOKIE_PREFIX.length);
            }).join('; ');
          },
          set: function(value) {
            var parts = String(value).split(';');
            var pair = parts.shift() || '';
            var equals = pair.indexOf('=');
            if (equals > 0 && pair.slice(0, equals).indexOf(COOKIE_PREFIX) !== 0) {
              pair = COOKIE_PREFIX + pair;
            }
            cookieDescriptor.set.call(this, [pair].concat(parts).join(';'));
          }
        });
      }
    } catch(e) {}

    // Patch window.open
    var _wopen = window.open;
    window.open = function(url, t, f) {
      if (requestRobloxClient(url)) return null;
      try { url = px(String(url || '')); } catch(e) {}
      return _wopen ? _wopen.call(window, url, t, f) : null;
    };

    // Roblox's launcher uses hidden iframes and links for its native protocol.
    // Keep those attempts inside the proxy and let the top-level app offer an
    // explicit user-activated handoff to the locally installed Roblox client.
    document.addEventListener('click', function(event) {
      try {
        var element = event.target && event.target.closest
          ? event.target.closest('a') : null;
        if (!element) return;
        var href = element.getAttribute('href') || element.href || '';
        if (requestRobloxClient(href)) event.preventDefault();
      } catch(e) {}
    }, true);

    // Patch setAttribute to catch late src/href assignments
    var _setAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
      try {
        var n = name.toLowerCase();
        if ((n === 'src' || n === 'href' || n === 'action' || n === 'data-src' ||
             n === 'data-lazy' || n === 'data-original' || n === 'data-background') && value) {
          value = px(String(value));
        }
      } catch(e) {}
      return _setAttribute.call(this, name, value);
    };

  } catch(e) {}
})();
</script>`;
}

// Shared headers for fetching target URLs
function buildFetchHeaders(
  req: Parameters<Parameters<IRouter["get"]>[1]>[0],
  targetUrl: URL,
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/*,audio/*,video/*,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "identity",
    "Upgrade-Insecure-Requests": "1",
    Referer: `${targetUrl.origin}/`,
  };

  // Preserve application headers used by real interactions (CSRF tokens,
  // authorization, requested-with, tracing, and API negotiation). Drop only
  // hop-by-hop or proxy-origin headers that would be incorrect upstream.
  const blockedHeaders = new Set([
    "connection",
    "content-length",
    "content-type",
    "cookie",
    "host",
    "origin",
    "referer",
    "transfer-encoding",
    "upgrade",
    "accept-encoding",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
  ]);
  for (const [name, rawValue] of Object.entries(req.headers)) {
    const lowerName = name.toLowerCase();
    if (blockedHeaders.has(lowerName) || lowerName.startsWith("sec-")) continue;
    if (typeof rawValue === "string") headers[lowerName] = rawValue;
    else if (Array.isArray(rawValue)) headers[lowerName] = rawValue.join(", ");
  }

  // Media elements use Range requests for progressive playback and seeking.
  // Forward the conditional headers too so CDNs can return 206/304 correctly.
  for (const name of [
    "accept",
    "accept-language",
    "range",
    "if-range",
    "if-none-match",
    "if-modified-since",
  ]) {
    const value = req.get(name);
    if (value) headers[name] = value;
  }

  // Proxied JSON/API calls need the target page's origin rather than the
  // browser app's origin for origin checks and game backends.
  if (req.get("origin")) headers.Origin = targetUrl.origin;

  const cookieHeader = readProxyCookies(req.get("cookie"), targetUrl.hostname);
  if (cookieHeader) headers.Cookie = cookieHeader;

  return headers;
}

function cookiePrefixForHost(hostname: string): string {
  return `__proxy_${Buffer.from(cookieScopeForHostname(hostname)).toString("base64url")}_`;
}

function cookieScopeForHostname(hostname: string): string {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  // A proxied site's subdomains must share cookies just as they do in a
  // normal browser, while unrelated site families remain isolated.
  const multipartSuffixes = new Set([
    "co.uk",
    "org.uk",
    "ac.uk",
    "com.au",
    "net.au",
    "org.au",
    "co.jp",
    "co.nz",
    "com.br",
  ]);
  const labels = normalized.split(".");
  if (labels.length < 2 || /^[\d.]+$/.test(normalized)) return normalized;
  const suffix = labels.slice(-2).join(".");
  return multipartSuffixes.has(suffix)
    ? labels.slice(-3).join(".")
    : suffix;
}

function readProxyCookies(rawCookie: string | undefined, hostname: string): string {
  if (!rawCookie) return "";
  const prefix = cookiePrefixForHost(hostname);
  return rawCookie
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(prefix))
    .map((part) => part.slice(prefix.length))
    .filter((part) => part.includes("="))
    .join("; ");
}

function isBlockedHostname(hostname: string): boolean {
  return BLOCKED_HOSTS.some(
    (blocked) => hostname === blocked || hostname.endsWith(`.${blocked}`),
  );
}

function buildWebSocketHeaders(
  req: IncomingMessage,
  targetUrl: URL,
): Record<string, string> {
  const targetOrigin = `${targetUrl.protocol === "wss:" ? "https:" : "http:"}//${targetUrl.host}`;
  const headers: Record<string, string> = {
    "User-Agent":
      req.headers["user-agent"]?.toString() ??
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Accept-Language": req.headers["accept-language"]?.toString() ?? "en-US,en;q=0.9",
    Origin: targetOrigin,
    Referer: `${targetOrigin}/`,
  };

  // Forward application headers from the browser handshake while letting ws
  // generate the hop-by-hop WebSocket headers for the upstream connection.
  const blockedHeaders = new Set([
    "connection",
    "content-length",
    "cookie",
    "host",
    "origin",
    "referer",
    "sec-websocket-extensions",
    "sec-websocket-key",
    "sec-websocket-protocol",
    "sec-websocket-version",
    "transfer-encoding",
    "upgrade",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
  ]);
  for (const [name, rawValue] of Object.entries(req.headers)) {
    const lowerName = name.toLowerCase();
    if (blockedHeaders.has(lowerName) || rawValue === undefined) continue;
    if (typeof rawValue === "string") headers[lowerName] = rawValue;
    else if (Array.isArray(rawValue)) headers[lowerName] = rawValue.join(", ");
  }

  const cookieHeader = readProxyCookies(
    typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
    targetUrl.hostname,
  );
  if (cookieHeader) headers.Cookie = cookieHeader;

  return headers;
}

function rewriteWebSocketSetCookies(
  rawCookies: string[] | undefined,
  hostname: string,
): string[] {
  if (!rawCookies?.length) return [];
  const prefix = cookiePrefixForHost(hostname);

  return rawCookies.flatMap((cookie) => {
    const parts = cookie.split(";");
    const pair = parts.shift() ?? "";
    const equals = pair.indexOf("=");
    if (equals <= 0) return [];

    const name = pair.slice(0, equals).trim();
    const value = pair.slice(equals + 1);
    const attributes = parts.filter((part) => {
      const attributeName = part.trim().split("=")[0]?.toLowerCase();
      return attributeName !== "domain" && attributeName !== "path";
    });
    return [[`${prefix}${name}=${value}`, ...attributes, "Path=/api"].join(";")];
  });
}

function rejectWebSocketUpgrade(
  socket: Parameters<NonNullable<Parameters<HttpServer["on"]>[1]>>[1],
  status: number,
  message: string,
): void {
  if (socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${status} ${message}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(message)}\r\n` +
      "\r\n" +
      message,
  );
}

function rawDataLength(data: WebSocket.RawData): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  }
  return data.byteLength;
}

function validWebSocketCloseCode(code: number): boolean {
  return (
    (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999)
  );
}

function boundedWebSocketCloseReason(reason: Buffer | string): string {
  const text = typeof reason === "string" ? reason : reason.toString();
  let bounded = "";
  let byteLength = 0;
  for (const character of text) {
    const characterLength = Buffer.byteLength(character);
    if (byteLength + characterLength > 123) break;
    bounded += character;
    byteLength += characterLength;
  }
  return bounded;
}

function closeWebSocketSafely(
  socket: WebSocket,
  code: number,
  reason: Buffer | string,
): void {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) {
    return;
  }
  const safeCode = validWebSocketCloseCode(code) ? code : 1011;
  socket.close(safeCode, boundedWebSocketCloseReason(reason));
}

function relayWebSocketConnection(
  client: WebSocket,
  upstream: WebSocket,
  targetUrl: URL,
): void {
  const pendingMessages: Array<{
    data: WebSocket.RawData;
    isBinary: boolean;
  }> = [];
  let pendingBytes = 0;
  let relayClosed = false;
  const maxPendingBytes = 4 * 1024 * 1024;

  const terminateUpstream = () => {
    if (
      upstream.readyState === WebSocket.OPEN ||
      upstream.readyState === WebSocket.CONNECTING
    ) {
      upstream.terminate();
    }
  };

  client.on("message", (data, isBinary) => {
    if (relayClosed) return;
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary: isBinary });
      return;
    }

    pendingBytes += rawDataLength(data);
    if (pendingBytes > maxPendingBytes) {
      relayClosed = true;
      client.close(1009, "WebSocket proxy buffer exceeded");
      terminateUpstream();
      return;
    }
    pendingMessages.push({ data, isBinary });
  });

  upstream.on("message", (data, isBinary) => {
    if (!relayClosed && client.readyState === WebSocket.OPEN) {
      client.send(data, { binary: isBinary });
    }
  });

  upstream.on("close", (code, reason) => {
    if (relayClosed) return;
    relayClosed = true;
    closeWebSocketSafely(client, code, reason);
  });

  upstream.on("error", (error) => {
    relayClosed = true;
    if (
      client.readyState === WebSocket.OPEN ||
      client.readyState === WebSocket.CONNECTING
    ) {
      client.close(1011, "Upstream WebSocket error");
    }
    // Keep the target host in logs, but never include its query string.
    logger.warn(
      { err: error, target: targetUrl.host },
      "Upstream WebSocket connection failed",
    );
  });

  client.on("close", (code, reason) => {
    if (relayClosed) {
      terminateUpstream();
      return;
    }
    relayClosed = true;
    if (upstream.readyState === WebSocket.OPEN) {
      closeWebSocketSafely(upstream, code, reason);
    } else {
      terminateUpstream();
    }
    pendingMessages.length = 0;
  });

  client.on("error", () => {
    relayClosed = true;
    terminateUpstream();
  });

  if (upstream.readyState === WebSocket.OPEN) {
    for (const message of pendingMessages) {
      upstream.send(message.data, { binary: message.isBinary });
    }
    pendingMessages.length = 0;
    pendingBytes = 0;
  }
}

export function attachProxyWebSocketServer(server: HttpServer): void {
  server.on("upgrade", (req, socket, head) => {
    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url ?? "", "http://proxy.internal");
    } catch {
      return;
    }
    if (requestUrl.pathname !== PROXY_WEBSOCKET_PATH) return;

    const rawTarget = requestUrl.searchParams.get("url");
    if (!rawTarget) {
      rejectWebSocketUpgrade(socket, 400, "Missing WebSocket target URL");
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(rawTarget);
    } catch {
      rejectWebSocketUpgrade(socket, 400, "Invalid WebSocket target URL");
      return;
    }

    if (!["ws:", "wss:"].includes(targetUrl.protocol)) {
      rejectWebSocketUpgrade(
        socket,
        400,
        "Only ws and wss URLs are supported",
      );
      return;
    }
    if (isBlockedHostname(targetUrl.hostname.toLowerCase())) {
      rejectWebSocketUpgrade(socket, 403, "Access to this host is not allowed");
      return;
    }

    const offeredProtocols = req.headers["sec-websocket-protocol"]
      ?.toString()
      .split(",")
      .map((protocol) => protocol.trim())
      .filter(Boolean);
    const upstreamHeaders = buildWebSocketHeaders(req, targetUrl);
    const upstream = new WebSocket(
      targetUrl.toString(),
      offeredProtocols?.length ? offeredProtocols : undefined,
      {
        headers: upstreamHeaders,
        handshakeTimeout: 30000,
      },
    );
    let rewrittenUpstreamCookies: string[] = [];
    upstream.once("upgrade", (response) => {
      const setCookies = response.headers["set-cookie"];
      rewrittenUpstreamCookies = rewriteWebSocketSetCookies(
        Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : undefined,
        targetUrl.hostname,
      );
    });

    let accepted = false;
    const rejectIfNotAccepted = (status: number, message: string) => {
      if (!accepted) rejectWebSocketUpgrade(socket, status, message);
    };

    const upstreamErrorBeforeAccept = (error: Error) => {
      if (!accepted) {
        rejectIfNotAccepted(502, "Unable to connect to upstream WebSocket");
      }
      void error;
    };

    upstream.once("error", upstreamErrorBeforeAccept);
    upstream.once("open", () => {
      upstream.removeListener("error", upstreamErrorBeforeAccept);
      if (socket.destroyed) {
        upstream.terminate();
        return;
      }

      const downstreamServer = new WebSocketServer({
        noServer: true,
        clientTracking: false,
        handleProtocols: () => upstream.protocol,
      });
      downstreamServer.on("headers", (headers) => {
        for (const cookie of rewrittenUpstreamCookies) {
          headers.push(`Set-Cookie: ${cookie}`);
        }
      });
      downstreamServer.handleUpgrade(req, socket, head, (client) => {
        accepted = true;
        relayWebSocketConnection(client, upstream, targetUrl);
        downstreamServer.close();
      });
    });

    socket.once("close", () => {
      if (!accepted) upstream.terminate();
    });
    socket.once("error", () => {
      if (!accepted) upstream.terminate();
    });
  });
}

function rewriteSetCookies(
  response: Response,
  hostname: string,
): string[] {
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const cookies = getSetCookie ? getSetCookie.call(response.headers) : [];
  const prefix = cookiePrefixForHost(hostname);

  return cookies.map((cookie) => {
    const parts = cookie.split(";");
    const pair = parts.shift() ?? "";
    const equals = pair.indexOf("=");
    if (equals <= 0) return cookie;

    const name = pair.slice(0, equals).trim();
    const value = pair.slice(equals + 1);
    const attributes = parts.filter((part) => {
      const attributeName = part.trim().split("=")[0]?.toLowerCase();
      return attributeName !== "domain" && attributeName !== "path";
    });
    return [
      `${prefix}${name}=${value}`,
      ...attributes,
      "Path=/api",
    ].join(";");
  });
}

function copyMediaHeaders(response: Response, res: Parameters<Parameters<IRouter["get"]>[1]>[1]): void {
  for (const name of [
    "accept-ranges",
    "content-range",
    "content-length",
    "etag",
    "last-modified",
    "cache-control",
    "expires",
    "vary",
    "content-disposition",
  ]) {
    const value = response.headers.get(name);
    if (value) res.setHeader(name, value);
  }
}

async function streamUpstreamResponse(
  response: Response,
  res: Parameters<Parameters<IRouter["get"]>[1]>[1],
): Promise<void> {
  if (!response.body) {
    res.status(502).json({ error: "Empty response body" });
    return;
  }

  res.status(response.status);
  const reader = response.body.getReader();
  let clientClosed = false;
  res.on("close", () => {
    clientClosed = true;
    void reader.cancel();
  });
  while (true) {
    const { done, value } = await reader.read();
    if (done || clientClosed) break;
    res.write(Buffer.from(value));
  }
  if (!clientClosed) res.end();
}


async function handleProxyRequest(
  req: Parameters<Parameters<IRouter["get"]>[1]>[0],
  res: Parameters<Parameters<IRouter["get"]>[1]>[1],
  body?: string | Buffer,
  bodyContentType?: string,
): Promise<void> {
  const { url } = req.query;

  if (!url || typeof url !== "string") {
    res.status(400).json({ error: "Missing or invalid url parameter" });
    return;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(url);
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  if (!["http:", "https:"].includes(targetUrl.protocol)) {
    res.status(400).json({ error: "Only http and https URLs are supported" });
    return;
  }

  const hostname = targetUrl.hostname.toLowerCase();
  if (isBlockedHostname(hostname)) {
    res.status(403).json({ error: "Access to this host is not allowed" });
    return;
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Access-Control-Allow-Origin", "*");

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    const fetchOptions: RequestInit = {
      method: req.method,
      signal: controller.signal,
      headers: buildFetchHeaders(req, targetUrl),
      redirect: "follow",
    };

    if (body !== undefined && !["GET", "HEAD"].includes(req.method)) {
      fetchOptions.body = body;
      if (bodyContentType) {
        (fetchOptions.headers as Record<string, string>)["Content-Type"] =
          bodyContentType;
      }
    }

    const response = await fetch(targetUrl.toString(), fetchOptions);
    clearTimeout(timeout);

    const contentType =
      response.headers.get("content-type") ?? "application/octet-stream";
    const finalUrl = response.url || targetUrl.toString();

    res.setHeader("Content-Type", contentType);
    res.setHeader("X-Proxied-Url", finalUrl);
    res.setHeader("X-Proxy-Status", String(response.status));
    res.setHeader("Access-Control-Allow-Origin", "*");

    const setCookies = rewriteSetCookies(response, new URL(finalUrl).hostname);
    if (setCookies.length > 0) res.setHeader("Set-Cookie", setCookies);

    const isHtml =
      contentType.includes("text/html") ||
      contentType.includes("application/xhtml");
    const isCss = contentType.includes("text/css");
    const isJavaScript =
      contentType.includes("javascript") ||
      contentType.includes("ecmascript");
    const isEventStream = contentType.includes("text/event-stream");
    const isText =
      isHtml ||
      isCss ||
      isJavaScript ||
      isEventStream ||
      contentType.includes("text/") ||
      contentType.includes("application/json") ||
      contentType.includes("application/javascript") ||
      contentType.includes("application/xml") ||
      contentType.includes("+xml") ||
      contentType.includes("+json");

    if (isHtml) {
      // These headers describe the upstream origin and otherwise prevent the
      // rewritten page from running inside the proxy iframe.
      for (const header of [
        "content-security-policy",
        "content-security-policy-report-only",
        "x-frame-options",
        "cross-origin-embedder-policy",
        "cross-origin-opener-policy",
        "cross-origin-resource-policy",
      ]) {
        res.removeHeader(header);
      }
      let html = await response.text();
      html = injectSiteCompatibility(html, finalUrl);
      const resourceBase = resolveResourceBase(html, finalUrl);
      html = rewriteHtmlUrls(html, finalUrl, resourceBase);
      const interceptor = buildInterceptor(finalUrl, resourceBase);
      if (/<head[^>]*>/i.test(html)) {
        html = html.replace(/<head([^>]*)>/i, `<head$1>${interceptor}`);
      } else if (/<html[^>]*>/i.test(html)) {
        html = html.replace(/<html([^>]*)>/i, `<html$1><head>${interceptor}</head>`);
      } else {
        html = `<head>${interceptor}</head>` + html;
      }
      res.status(response.status).send(html);
    } else if (isCss) {
      const css = await response.text();
      res.status(response.status).send(rewriteCssUrls(css, finalUrl));
    } else if (isJavaScript) {
      const script = await response.text();
      res.status(response.status).send(rewriteJavaScriptUrls(script, finalUrl));
    } else if (isEventStream) {
      // EventSource consumers need incremental delivery; buffering with
      // response.text() would make live updates appear to do nothing.
      await streamUpstreamResponse(response, res);
    } else if (isText) {
      res.status(response.status).send(await response.text());
    } else {
      copyMediaHeaders(response, res);
      // Preserve 206 Partial Content (and 304/416) so video/audio elements
      // can buffer and seek instead of receiving a misleading full 200.
      await streamUpstreamResponse(response, res);
    }
    clearTimeout(timeout);
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.name === "AbortError"
          ? "Request timed out"
          : err.message
        : "Unknown error";
    req.log.error({ err, url }, "Proxy fetch failed");
    res.status(502).json({ error: message });
  }
}

router.all("/proxy", async (req, res): Promise<void> => {
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(req.method)) {
    res.status(405).json({ error: "Method not supported by proxy" });
    return;
  }

  let body: string | Buffer | undefined;
  const contentType = req.get("content-type") ?? "";
  if (!["GET", "HEAD", "DELETE", "OPTIONS"].includes(req.method)) {
    if (Buffer.isBuffer(req.body)) {
      body = req.body;
    } else if (typeof req.body === "string") {
      body = req.body;
    } else if (req.body && typeof req.body === "object") {
      body = contentType.includes("application/json")
        ? JSON.stringify(req.body)
        : new URLSearchParams(req.body as Record<string, string>).toString();
    } else {
      body = "";
    }
  }

  await handleProxyRequest(req, res, body, contentType || undefined);
});

export default router;
