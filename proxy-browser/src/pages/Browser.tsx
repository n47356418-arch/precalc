import { useState, useRef, useCallback, useEffect } from "react";
import {
  ArrowLeft,
  ArrowRight,
  RotateCw,
  X,
  Shield,
  Globe,
  Lock,
  AlertCircle,
  Home,
  BookmarkPlus,
  Bookmark,
  Maximize2,
  Minimize2,
  Gamepad2,
} from "lucide-react";
import {
  getScramjet,
  getScramjetTargetUrl,
  type ScramjetFrameLike,
} from "@/lib/scramjet";

const API_BASE = "/api";

interface HistoryEntry {
  url: string;
  title?: string;
}

interface BookmarkEntry {
  url: string;
  title: string;
}

const BLOCKED_DOMAINS: string[] = [];
const DUCKDUCKGO_HOME = "https://duckduckgo.com/?ia=web";

function isBlockedDomain(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return BLOCKED_DOMAINS.some((d) => d.replace(/^www\./, "") === host);
  } catch {
    return false;
  }
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+\.[a-z]{2,}/i.test(trimmed)) return `https://${trimmed}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}&ia=web`;
}

function getDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function isHttps(url: string): boolean {
  return url.startsWith("https://");
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

function proxyUrl(targetUrl: string): string {
  return `${API_BASE}/proxy?url=${encodeURIComponent(targetUrl)}`;
}

const QUICK_ACCESS = [
  { label: "DuckDuckGo", url: DUCKDUCKGO_HOME, icon: "🔍" },
  { label: "Wikipedia", url: "https://en.wikipedia.org", icon: "📖" },
  { label: "Hacker News", url: "https://news.ycombinator.com", icon: "🗞️" },
  { label: "GitHub", url: "https://github.com", icon: "🐙" },
];

const GAME_SITES = [
  { label: "CrazyGames", url: "https://www.crazygames.com", icon: "🎮" },
  { label: "now.gg", url: "https://now.gg", icon: "☁️" },
  { label: "Roblox (now.gg)", url: "https://now.gg/apps/roblox-corporation/5349/roblox.html", icon: "🟥" },
  { label: "Coolmath Games", url: "https://www.coolmathgames.com", icon: "🧮" },
  { label: "Roblox", url: "https://www.roblox.com/games", icon: "🟥" },
  { label: "Poki", url: "https://poki.com", icon: "🎮" },
  { label: "2048", url: "https://play2048.co", icon: "🔢" },
  { label: "Chess.com", url: "https://www.chess.com/play/online", icon: "♟️" },
  { label: "Wordle", url: "https://www.nytimes.com/games/wordle/index.html", icon: "🟩" },
  { label: "Tetris", url: "https://tetris.com/play-tetris", icon: "🧱" },
  { label: "Pac-Man", url: "https://freepacman.org", icon: "👻" },
  { label: "Snake", url: "https://playsnake.org", icon: "🐍" },
];

const LOAD_TIMEOUT_MS = 20_000;
// Game sites (CrazyGames, now.gg) keep loading ads, SDKs and streams long after
// the page is usable, so give them far longer before treating it as a failure.
const GAME_LOAD_TIMEOUT_MS = 90_000;

function gameSiteHelp(url: string): string {
  try {
    const hostname = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    if (hostname === "now.gg" || hostname.endsWith(".now.gg")) {
      return "now.gg did not finish loading. It is often slow behind the proxy, or the site is blocking the proxy server's IP address. Try again, or open it in a regular browser tab.";
    }
    if (hostname === "crazygames.com" || hostname.endsWith(".crazygames.com")) {
      return "Some CrazyGames titles need browser features or live connections that this proxy may not support. Try the official site in a regular browser tab.";
    }
    if (hostname === "roblox.com" || hostname.endsWith(".roblox.com")) {
      return "roblox.com launches games in the Roblox app and cannot play inside this browser. To play in the browser, use now.gg's Roblox page.";
    }
  } catch {
    // Use the general load message for URLs that cannot be parsed.
  }
  return "The site did not finish loading through the proxy. It may require browser features or connections the proxy does not support.";
}

function isKnownGameSite(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return (
      hostname === "now.gg" ||
      hostname.endsWith(".now.gg") ||
      hostname === "crazygames.com" ||
      hostname.endsWith(".crazygames.com") ||
      hostname === "roblox.com" ||
      hostname.endsWith(".roblox.com")
    );
  } catch {
    return false;
  }
}

export default function Browser() {
  const [addressInput, setAddressInput] = useState("");
  const [currentUrl, setCurrentUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [externalLaunchUrl, setExternalLaunchUrl] = useState<string | null>(null);
  const [navigationHistory, setNavigationHistory] = useState<{
    entries: HistoryEntry[];
    index: number;
  }>({ entries: [], index: -1 });
  const [bookmarks, setBookmarks] = useState<BookmarkEntry[]>([]);
  const [showBookmarks, setShowBookmarks] = useState(false);
  const [pageTitle, setPageTitle] = useState("");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [activeTab, setActiveTab] = useState<"web" | "games">("web");
  const [iframeVisible, setIframeVisible] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const frameRef = useRef<ScramjetFrameLike | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const loadTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frameUrlPollRef = useRef<number | null>(null);

  const clearLoadTimeout = useCallback(() => {
    if (loadTimeoutRef.current) {
      clearTimeout(loadTimeoutRef.current);
      loadTimeoutRef.current = null;
    }
  }, []);

  const startLoadTimeout = useCallback(
    (url: string) => {
      clearLoadTimeout();
      loadTimeoutRef.current = setTimeout(
        () => {
          // If the frame is already showing a proxied page, the site is just
          // slow to finish loading. Reveal it instead of replacing it with an error.
          try {
            const frame = frameRef.current;
            const href = frame?.element.contentWindow?.location.href;
            if (frame && href && getScramjetTargetUrl(frame, href)) {
              setLoading(false);
              setIframeVisible(true);
              return;
            }
          } catch {
            // Cross-origin transition: fall through to the error state.
          }
          setLoading(false);
          setIframeVisible(false);
          setError(gameSiteHelp(url));
        },
        isKnownGameSite(url) ? GAME_LOAD_TIMEOUT_MS : LOAD_TIMEOUT_MS,
      );
    },
    [clearLoadTimeout],
  );

  useEffect(
    () => () => {
      clearLoadTimeout();
      if (frameUrlPollRef.current) {
        clearInterval(frameUrlPollRef.current);
        frameUrlPollRef.current = null;
      }
    },
    [clearLoadTimeout],
  );

  const history = navigationHistory.entries;
  const historyIndex = navigationHistory.index;
  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex >= 0 && historyIndex < history.length - 1;
  const isBookmarked = bookmarks.some((b) => b.url === currentUrl);
  const domain = currentUrl ? getDomain(currentUrl) : "";

  // Listen for navigation messages from the injected script
  useEffect(() => {
    const handler = (e: MessageEvent) => {
      if (e.data?.type === "proxy-navigate" && typeof e.data.url === "string") {
        navigate(e.data.url);
      }
      if (
        e.data?.type === "proxy-external-protocol" &&
        typeof e.data.url === "string" &&
        /^roblox(?:-client|-player|mobile):/i.test(e.data.url.trim())
      ) {
        setExternalLaunchUrl(e.data.url.trim());
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onUrlChange = useCallback((url: string) => {
    setCurrentUrl(url);
    setAddressInput(url);
    setPageTitle(getDomain(url));
    setNavigationHistory((prev) => {
      if (prev.entries[prev.index] && sameUrl(prev.entries[prev.index].url, url)) {
        return prev;
      }
      const entries = prev.entries.slice(0, prev.index + 1);
      entries.push({ url, title: getDomain(url) });
      return { entries, index: entries.length - 1 };
    });
  }, []);

  const startFrameUrlPolling = useCallback(
    (frame: ScramjetFrameLike) => {
      if (frameUrlPollRef.current) clearInterval(frameUrlPollRef.current);

      let lastObservedUrl = "";
      try {
        const href = frame.element.contentWindow?.location.href;
        if (href) lastObservedUrl = getScramjetTargetUrl(frame, href) ?? "";
      } catch {
        // The iframe may still be on its initial blank document.
      }

      frameUrlPollRef.current = window.setInterval(() => {
        try {
          const href = frame.element.contentWindow?.location.href;
          if (!href) return;
          const targetUrl = getScramjetTargetUrl(frame, href);
          if (!targetUrl || targetUrl === lastObservedUrl) return;

          lastObservedUrl = targetUrl;
          clearLoadTimeout();
          setLoading(false);
          setIframeVisible(true);
          onUrlChange(targetUrl);
        } catch {
          // Ignore the brief cross-origin transition while a frame navigates.
        }
      }, 500);
    },
    [clearLoadTimeout, onUrlChange],
  );

  const navigate = useCallback(
    (rawUrl: string, pushHistory = true) => {
      const url = normalizeUrl(rawUrl);
      if (!url) return;

      if (isBlockedDomain(url)) {
        clearLoadTimeout();
        setError(
          "Google actively blocks server-side proxy requests. Try DuckDuckGo — it works great!"
        );
        setCurrentUrl(url);
        setAddressInput(url);
        setIframeVisible(false);
        setLoading(false);
        return;
      }

      setLoading(true);
      setError(null);
      setExternalLaunchUrl(null);
      setIframeVisible(false);
      setCurrentUrl(url);
      setAddressInput(url);
      setPageTitle(getDomain(url));

      // Scramjet handles the page and its runtime requests. Keep the existing
      // server proxy as a fallback if service-worker or transport setup fails.
      const iframe = iframeRef.current;
      if (iframe) {
        getScramjet()
          .then((scramjet) => {
            if (!frameRef.current) {
              frameRef.current = scramjet.createFrame(iframe);
            }
            startFrameUrlPolling(frameRef.current);
            frameRef.current.go(url);
          })
          .catch(() => {
            const fallbackFrame = iframeRef.current;
            if (fallbackFrame) fallbackFrame.src = proxyUrl(url);
          });
      }

      startLoadTimeout(url);

      if (pushHistory) {
        setNavigationHistory((prev) => {
          const entries = prev.entries.slice(0, prev.index + 1);
          return {
            entries: [...entries, { url, title: getDomain(url) }],
            index: entries.length,
          };
        });
      }
    },
    [clearLoadTimeout, startFrameUrlPolling, startLoadTimeout]
  );

  const goBack = () => {
    if (!canGoBack) return;
    const newIndex = historyIndex - 1;
    const entry = history[newIndex];
    if (!entry) return;
    setNavigationHistory((prev) => {
      const safeIndex = Math.min(newIndex, prev.entries.length - 1);
      return safeIndex >= 0 ? { ...prev, index: safeIndex } : prev;
    });
    navigate(entry.url, false);
  };

  const goForward = () => {
    if (!canGoForward) return;
    const newIndex = historyIndex + 1;
    const entry = history[newIndex];
    if (!entry) return;
    setNavigationHistory((prev) => {
      const safeIndex = Math.min(newIndex, prev.entries.length - 1);
      return safeIndex >= 0 ? { ...prev, index: safeIndex } : prev;
    });
    navigate(entry.url, false);
  };

  const refresh = () => {
    if (currentUrl) navigate(currentUrl, false);
  };

  const toggleBookmark = () => {
    if (isBookmarked) {
      setBookmarks((prev) => prev.filter((b) => b.url !== currentUrl));
    } else if (currentUrl) {
      setBookmarks((prev) => [
        ...prev,
        { url: currentUrl, title: pageTitle || getDomain(currentUrl) },
      ]);
    }
  };

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      containerRef.current?.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  };

  useEffect(() => {
    const handler = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", handler);
    return () => document.removeEventListener("fullscreenchange", handler);
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") navigate(addressInput);
    else if (e.key === "Escape") {
      setAddressInput(currentUrl);
      inputRef.current?.blur();
    }
  };

  const handleIframeLoad = () => {
    try {
      const loc = iframeRef.current?.contentWindow?.location;

      // Ignore the initial about:blank load — don't let it cover the start page
      if (!loc || loc.href === "about:blank") return;

      clearLoadTimeout();
      setLoading(false);
      setIframeVisible(true);

      // Sync address bar when the iframe navigates via a link click
      const iframeUrl = new URL(loc.href);
      const realUrl =
        (frameRef.current &&
          getScramjetTargetUrl(frameRef.current, iframeUrl.href)) ||
        iframeUrl.searchParams.get("url");
      if (realUrl && realUrl !== currentUrl) {
        setCurrentUrl(realUrl);
        setAddressInput(realUrl);
        setPageTitle(getDomain(realUrl));
        setNavigationHistory((prev) => {
          if (prev.entries[prev.index]?.url === realUrl) return prev;
          const entries = prev.entries.slice(0, prev.index + 1);
          entries.push({ url: realUrl, title: getDomain(realUrl) });
          return { entries, index: entries.length - 1 };
        });
      }

      const title = iframeRef.current?.contentDocument?.title;
      if (title) {
        setPageTitle(title);
        setNavigationHistory((prev) => {
          if (prev.index < 0 || !prev.entries[prev.index]) return prev;
          const entries = [...prev.entries];
          entries[prev.index] = { ...entries[prev.index], title };
          return { ...prev, entries };
        });
      }
    } catch {
      // Cross-origin iframe (navigated away from our proxy) — still show it
      clearLoadTimeout();
      setLoading(false);
      setIframeVisible(true);
    }
  };

  const handleIframeError = () => {
    clearLoadTimeout();
    setLoading(false);
    setIframeVisible(false);
    setError(gameSiteHelp(currentUrl));
  };

  const secure = currentUrl && isHttps(currentUrl);

  return (
    <div
      ref={containerRef}
      className="flex flex-col h-screen bg-[#1e1e2e] text-white overflow-hidden"
    >
      {/* Top bar */}
      <div className="flex flex-col bg-[#161622] border-b border-white/10 shadow-xl flex-shrink-0">
        <div className="flex items-center gap-2 px-3 py-2">
          {/* Nav buttons */}
          <div className="flex items-center gap-1">
            <NavBtn onClick={goBack} disabled={!canGoBack} title="Back">
              <ArrowLeft size={15} />
            </NavBtn>
            <NavBtn onClick={goForward} disabled={!canGoForward} title="Forward">
              <ArrowRight size={15} />
            </NavBtn>
            <NavBtn onClick={refresh} disabled={!currentUrl || loading} title="Refresh">
              {loading ? <X size={15} /> : <RotateCw size={15} />}
            </NavBtn>
            <NavBtn onClick={() => navigate(DUCKDUCKGO_HOME)} title="Home">
              <Home size={15} />
            </NavBtn>
          </div>

          {/* Address bar */}
          <div className="flex-1 flex items-center bg-[#2a2a3e] rounded-full border border-white/10 hover:border-white/20 focus-within:border-violet-500/60 focus-within:bg-[#2e2e44] transition-all px-3 gap-2 group">
            <div className="flex-shrink-0 text-white/40 group-focus-within:text-violet-400 transition-colors">
              {currentUrl ? (
                secure ? (
                  <Lock size={12} className="text-emerald-400" />
                ) : (
                  <Globe size={12} />
                )
              ) : (
                <Globe size={12} />
              )}
            </div>
            <input
              ref={inputRef}
              type="text"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              onKeyDown={handleKeyDown}
              onFocus={(e) => e.target.select()}
              placeholder="Search or enter URL..."
              className="flex-1 bg-transparent text-sm py-1.5 outline-none text-white placeholder-white/30 min-w-0"
              spellCheck={false}
              autoComplete="off"
            />
          </div>

          {/* Right actions */}
          <div className="flex items-center gap-1">
            <NavBtn onClick={toggleBookmark} disabled={!currentUrl} title={isBookmarked ? "Remove bookmark" : "Add bookmark"} active={isBookmarked}>
              {isBookmarked ? (
                <Bookmark size={15} fill="currentColor" className="text-yellow-400" />
              ) : (
                <BookmarkPlus size={15} />
              )}
            </NavBtn>
            <NavBtn onClick={() => setShowBookmarks((v) => !v)} title="Bookmarks" active={showBookmarks}>
              <Shield size={15} />
            </NavBtn>
            <NavBtn onClick={toggleFullscreen} title={isFullscreen ? "Exit fullscreen" : "Fullscreen"}>
              {isFullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </NavBtn>
          </div>
        </div>

        {/* Bookmarks bar */}
        {showBookmarks && (
          <div className="flex items-center gap-1 px-4 py-1.5 border-t border-white/5 overflow-x-auto scrollbar-hide">
            {bookmarks.length === 0 ? (
              <span className="text-xs text-white/30">
                No bookmarks yet — click the bookmark icon to save a page.
              </span>
            ) : (
              bookmarks.map((b) => (
                <button
                  key={b.url}
                  onClick={() => navigate(b.url)}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded text-xs text-white/70 hover:text-white hover:bg-white/10 transition-colors whitespace-nowrap flex-shrink-0"
                >
                  <Globe size={10} />
                  {b.title || getDomain(b.url)}
                </button>
              ))
            )}
          </div>
        )}
      </div>

      {/* Content area */}
      <div className="flex-1 relative overflow-hidden">
        {/* Loading bar */}
        {loading && (
          <div className="absolute top-0 left-0 right-0 z-20 h-0.5 overflow-hidden">
            <div className="h-full w-full bg-gradient-to-r from-violet-500 via-fuchsia-400 to-violet-500 animate-pulse" />
          </div>
        )}

        {/* Start page */}
        {!loading && !currentUrl && !error && (
          <div className="h-full overflow-y-auto bg-gradient-to-b from-[#1e1e2e] to-[#161622]">
            <div className="flex flex-col items-center gap-8 px-6 py-10 max-w-2xl mx-auto">
              <div className="flex flex-col items-center gap-3">
                <div className="w-16 h-16 rounded-2xl bg-violet-600/20 border border-violet-500/30 flex items-center justify-center">
                  <Globe size={32} className="text-violet-400" />
                </div>
                <div className="text-center">
                  <h1 className="text-2xl font-bold text-white">Proxy Browser</h1>
                  <p className="text-white/40 text-sm mt-1">
                    Browse and play games through a server-side proxy
                  </p>
                </div>
              </div>

              <div className="flex gap-1 bg-white/5 rounded-xl p-1 w-full max-w-xs">
                <TabBtn active={activeTab === "web"} onClick={() => setActiveTab("web")}>
                  <Globe size={13} /> Web
                </TabBtn>
                <TabBtn active={activeTab === "games"} onClick={() => setActiveTab("games")}>
                  <Gamepad2 size={13} /> Games
                </TabBtn>
              </div>

              {activeTab === "web" && (
                <div className="w-full flex flex-col gap-2">
                  <p className="text-white/30 text-xs uppercase tracking-wider font-medium">
                    Quick access
                  </p>
                  {QUICK_ACCESS.map(({ label, url, icon }) => (
                    <button
                      key={url}
                      onClick={() => navigate(url)}
                      className="flex items-center gap-3 px-4 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 hover:border-white/20 transition-all text-left group w-full"
                    >
                      <span className="text-lg flex-shrink-0">{icon}</span>
                      <div>
                        <div className="text-sm font-medium text-white group-hover:text-violet-300 transition-colors">{label}</div>
                        <div className="text-xs text-white/30">{getDomain(url)}</div>
                      </div>
                      <ArrowRight size={13} className="ml-auto text-white/20 group-hover:text-white/40 transition-colors" />
                    </button>
                  ))}
                </div>
              )}

              {activeTab === "games" && (
                <div className="w-full flex flex-col gap-3">
                  <p className="text-white/30 text-xs uppercase tracking-wider font-medium">
                    Game sites
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {GAME_SITES.map(({ label, url, icon }) => (
                      <button
                        key={url}
                        onClick={() => navigate(url)}
                        className="flex items-center gap-3 px-3 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 hover:border-violet-500/40 transition-all text-left group"
                      >
                        <span className="text-xl flex-shrink-0">{icon}</span>
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-white group-hover:text-violet-300 transition-colors truncate">{label}</div>
                          <div className="text-xs text-white/30 truncate">{getDomain(url)}</div>
                        </div>
                      </button>
                    ))}
                  </div>
                  <p className="text-white/20 text-xs text-center mt-1">
                    Some games need a regular browser or their own app to play.
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Error state */}
        {error && !loading && (
          <div className="flex flex-col items-center justify-center h-full gap-6 bg-gradient-to-b from-[#1e1e2e] to-[#161622] px-8">
            <div className="w-14 h-14 rounded-2xl bg-red-500/15 border border-red-500/25 flex items-center justify-center">
              <AlertCircle size={26} className="text-red-400" />
            </div>
            <div className="text-center max-w-md">
              <h2 className="text-xl font-semibold text-white mb-2">
                  {isBlockedDomain(currentUrl)
                    ? "Site blocks proxies"
                    : isKnownGameSite(currentUrl)
                      ? "This game site may not work here"
                      : "Failed to load page"}
              </h2>
              <p className="text-white/50 text-sm">{error}</p>
              {domain && <p className="text-white/30 text-xs mt-1">{domain}</p>}
            </div>
            <div className="flex flex-wrap gap-3 justify-center">
              {isKnownGameSite(currentUrl) && (
                <button
                  onClick={() => window.open(currentUrl, "_blank", "noopener,noreferrer")}
                  className="flex items-center gap-2 px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-sm font-medium transition-colors"
                >
                  Open official site
                </button>
              )}
              {isBlockedDomain(currentUrl) ? (
                <button
                  onClick={() => navigate(DUCKDUCKGO_HOME)}
                  className="flex items-center gap-2 px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-sm font-medium transition-colors"
                >
                  🔍 Open DuckDuckGo
                </button>
              ) : (
                <button
                  onClick={refresh}
                  className="flex items-center gap-2 px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-sm font-medium transition-colors"
                >
                  <RotateCw size={13} /> Try again
                </button>
              )}
              <button
                onClick={() => { setError(null); setExternalLaunchUrl(null); setCurrentUrl(""); setAddressInput(""); setIframeVisible(false); }}
                className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-white text-sm font-medium transition-colors"
              >
                New tab
              </button>
            </div>
          </div>
        )}

        {/* Loading spinner */}
        {loading && !iframeVisible && (
          <div className="flex flex-col items-center justify-center h-full gap-4 bg-[#1e1e2e]">
            <div className="flex items-center gap-3 text-white/50">
              <RotateCw size={18} className="animate-spin text-violet-400" />
              <span className="text-sm">Loading {domain || "page"}...</span>
            </div>
          </div>
        )}

        {externalLaunchUrl && (
          <div className="absolute left-4 right-4 top-4 z-20 flex items-center justify-between gap-4 rounded-xl border border-violet-400/30 bg-[#241d3d]/95 px-4 py-3 shadow-2xl backdrop-blur">
            <div className="min-w-0">
              <p className="text-sm font-medium text-white">Roblox is ready to launch</p>
              <p className="mt-0.5 text-xs text-white/55">
                Roblox experiences run in the Roblox app, not inside a web iframe.
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                onClick={() => { window.location.href = externalLaunchUrl; }}
                className="rounded-lg bg-violet-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-violet-500"
              >
                Open Roblox
              </button>
              <button
                onClick={() => setExternalLaunchUrl(null)}
                className="rounded-lg px-2 py-2 text-xs text-white/50 transition-colors hover:bg-white/10 hover:text-white"
                aria-label="Dismiss Roblox launch notice"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* The iframe — uses src= for proper resource loading */}
        <iframe
          ref={iframeRef}
          title="Proxy Browser"
          allow="accelerometer; autoplay; camera; clipboard-read; clipboard-write; encrypted-media; fullscreen; gamepad; geolocation; gyroscope; keyboard-map; microphone; payment; picture-in-picture; pointer-lock; screen-wake-lock; storage-access; web-share; xr-spatial-tracking"
          onLoad={handleIframeLoad}
          onError={handleIframeError}
          className={`absolute inset-0 w-full h-full border-0 bg-white transition-opacity duration-300 ${
            iframeVisible ? "opacity-100" : "opacity-0 pointer-events-none"
          }`}
        />
      </div>

      {/* Status bar */}
      <div className="flex items-center justify-between px-4 py-1 bg-[#161622] border-t border-white/5 text-xs text-white/25 flex-shrink-0">
        <div className="flex items-center gap-3">
          {currentUrl && (
            <>
              {secure ? (
                <span className="flex items-center gap-1 text-emerald-400/60">
                  <Lock size={9} /> Secure
                </span>
              ) : (
                <span className="flex items-center gap-1 text-yellow-400/60">
                  <AlertCircle size={9} /> Not secure
                </span>
              )}
              <span>{domain}</span>
            </>
          )}
        </div>
        <div className="flex items-center gap-3">
          <span>{history.length} page{history.length !== 1 ? "s" : ""} visited</span>
          <span>{bookmarks.length} bookmark{bookmarks.length !== 1 ? "s" : ""}</span>
        </div>
      </div>
    </div>
  );
}

function NavBtn({
  children,
  onClick,
  disabled,
  title,
  active,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  active?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
        active
          ? "bg-white/15 text-violet-400"
          : "hover:bg-white/10 text-white/70 hover:text-white"
      }`}
    >
      {children}
    </button>
  );
}

function TabBtn({
  children,
  active,
  onClick,
}: {
  children: React.ReactNode;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm font-medium transition-all ${
        active ? "bg-violet-600 text-white shadow" : "text-white/50 hover:text-white/80"
      }`}
    >
      {children}
    </button>
  );
}
