"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  ChevronLeft,
  ChevronRight,
  CircleUser,
  Clock3,
  Compass,
  DownloadCloud,
  EyeOff,
  FolderCog,
  Layers,
  LayoutGrid,
  Library,
  ListFilter,
  ListVideo,
  Mail,
  MousePointerClick,
  Palette,
  PlayCircle,
  Rocket,
  Search as SearchIcon,
  ShieldCheck,
  Sparkles,
  UserRound,
  Users,
  Wifi,
  X,
} from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/auth-context";
import { hasSeenTour, markToured, REPLAY_WALKTHROUGH_EVENT, TOUR_VERSION } from "@/lib/tour";
import { isDemoId, setDemoMode, setDemoViewer, TOUR_STATE_KEY } from "@/lib/demo";

interface Step {
  icon: React.ReactNode;
  title: string;
  body: string;
  /** What each control in the highlighted area does. */
  points?: string[];
  /** Page the step is shown on; the tour opens it first. */
  route?: string;
  /** data-tour id to spotlight; when present + on-screen the window anchors to it. */
  target?: string;
}

const SPOTLIGHT_PAD = 8; // px of breathing room around a highlighted element
const GAP = 12; // px between the highlighted element and the window
const TARGET_WAIT_MS = 4000; // how long a step waits for its page to draw the target

/** The example show the tour opens (lib/demo.ts). */
const DEMO_TITLE = 990_000_001;

function readTourState(): { step?: number; returnTo?: string } | null {
  try {
    return JSON.parse(sessionStorage.getItem(TOUR_STATE_KEY) ?? "null") as { step?: number; returnTo?: string } | null;
  } catch {
    return null;
  }
}

/** "/library/?a=1" and "/library?a=1" are the same page (trailingSlash export). */
const samePage = (a: string, b: string) => a.replace(/\/(?=\?|$)/, "") === b.replace(/\/(?=\?|$)/, "");

/** First visible element carrying the given data-tour id (breakpoint-safe). */
function findTarget(id: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(`[data-tour="${id}"]`))) {
    const r = el.getBoundingClientRect();
    if (r.width > 4 && r.height > 4) return el;
  }
  return null;
}

/**
 * The walkthrough: a guided tour that opens every page the account can use and
 * spotlights its controls in anchored windows. While it runs the app shows
 * placeholder titles, users and downloads (lib/demo.ts) and nothing is saved,
 * so the tour looks the same for every account and never shows real data.
 * Shows once per account (see {@link hasSeenTour}); re-openable from the
 * account menu. Copied from Shiori's onboarding-walkthrough.tsx.
 * Hub twin: feature-renzo .../ui/onboarding/.
 */
export function Walkthrough() {
  const { user, loading: isLoading, gate, updateUser } = useAuth();
  const canManage = user?.role === "owner" || user?.role === "manager";
  const canOwner = user?.role === "owner";
  // Sign-in, setup and offline gates come first.
  const isWizardActive = gate.kind !== "none";
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();

  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number; arrow: number; placement: "top" | "bottom" | "center" }>({
    top: 0,
    left: 0,
    arrow: 0,
    placement: "center",
  });
  const winRef = useRef<HTMLDivElement | null>(null);
  const dismissedRef = useRef(false);
  const returnToRef = useRef<string>("/");

  const steps = useMemo<Step[]>(() => {
    const title = `/title/?id=${DEMO_TITLE}`;
    const list: Step[] = [
      {
        icon: <Compass className="h-7 w-7" />,
        title: "Move around",
        route: "/",
        target: "nav",
        body: "Every page lives here: on a wide screen as tabs, on a phone behind the ☰ menu. The tour now opens each one in turn.",
      },
      {
        icon: <SearchIcon className="h-7 w-7" />,
        title: "Find anything",
        route: "/",
        target: "search",
        body: "Search every anime and film on AniList by name. ⌘/Ctrl+K jumps here from anywhere.",
      },
      {
        icon: <Sparkles className="h-7 w-7" />,
        title: "Discover",
        route: "/",
        target: "discover-spotlight",
        body: "This season's trending titles. These are examples; yours come from AniList. View title opens one.",
      },
      {
        icon: <LayoutGrid className="h-7 w-7" />,
        title: "Browse rows",
        route: "/",
        target: "browse-row",
        body: "Trending, recommended for you, and new this season. More opens the whole list. Click a cover for its page.",
      },
      {
        icon: <EyeOff className="h-7 w-7" />,
        title: "18+ titles",
        route: "/",
        target: "adult-toggle",
        body: "Hides or shows adult titles. The same choice is in the account menu, and it remembers it.",
      },
      {
        icon: <Library className="h-7 w-7" />,
        title: "Library",
        route: "/library/",
        target: "series-card",
        body: "Everything you've added, as covers, with how many episodes are on the server. Click a cover to open it.",
      },
      {
        icon: <ListFilter className="h-7 w-7" />,
        title: "Filter the library",
        route: "/library/",
        target: "library-filters",
        body: "Show one folder, or one list, such as your watchlist or favourites.",
      },
      {
        icon: <FolderCog className="h-7 w-7" />,
        title: "Arrange and import",
        route: "/library/",
        target: "library-view",
        body: "How the library is laid out:",
        points: ["Sort and card size", "New folder: group titles your way", "Import AniList / MAL: bring in your lists"],
      },
      {
        icon: <MousePointerClick className="h-7 w-7" />,
        title: "A title's page",
        route: title,
        target: "series-actions",
        body: "Everything about one show. The buttons:",
        points: [
          "Play: picks up where you stopped",
          "Watchlist and Favourite",
          "Add to library",
          "Track: sync progress to AniList, MyAnimeList or Kitsu",
          "Auto-download: fetch new episodes as they air",
        ],
      },
      {
        icon: <Layers className="h-7 w-7" />,
        title: "Seasons",
        route: title,
        target: "title-seasons",
        body: "Every season and extra of the show, in order. Click one to jump to it.",
      },
      {
        icon: <ListVideo className="h-7 w-7" />,
        title: "Episodes",
        route: title,
        target: "title-episodes",
        body: "Click an episode to play it. Each one shows whether it's on the server, downloading or not out yet, and you can download a single episode or the whole season.",
      },
      {
        icon: <PlayCircle className="h-7 w-7" />,
        title: "The player",
        body: "The built-in player has subtitles, double-tap to skip, a countdown to the next episode, and remembers your place on every device.",
      },
      {
        icon: <Bell className="h-7 w-7" />,
        title: "Updates",
        route: "/updates/",
        target: "feed-group",
        body: "New episodes and seasons of what you follow, newest first. Click one to watch it.",
      },
      {
        icon: <Clock3 className="h-7 w-7" />,
        title: "History",
        route: "/history/",
        target: "feed-group",
        body: "What you've watched, by day. Click a row to carry on.",
      },
      {
        icon: <DownloadCloud className="h-7 w-7" />,
        title: "Downloads",
        route: "/downloads/",
        target: "queue-filters",
        body: "Episodes being fetched to the server. Filter them by status, and retry the failed ones.",
      },
      {
        icon: <DownloadCloud className="h-7 w-7" />,
        title: "Auto-download",
        route: "/downloads/",
        target: "autodl",
        body: "When the auto-downloader last ran, how many titles it watches, and anything that stops it. Run now starts it straight away.",
      },
      {
        icon: <Wifi className="h-7 w-7" />,
        title: "Online and offline",
        route: "/downloads/",
        target: "mode-pill",
        body: "Shows whether the server is reachable. Tap it for episodes saved on this device, which you can watch without a connection.",
      },
      {
        icon: <UserRound className="h-7 w-7" />,
        title: "Your account",
        route: "/account/",
        target: "section-nav",
        body: "Settings for you alone:",
        points: [
          "Account: picture, email, password",
          "Required credentials: your debrid service, subtitles and trackers",
          "Library: where new titles go and how they're tracked",
          "Devices: where you're signed in, and TV pairing",
        ],
      },
      {
        icon: <Palette className="h-7 w-7" />,
        title: "Appearance",
        route: "/appearance/",
        target: "appearance-themes",
        body: "Pick a theme or your own accent colour. It saves to your account, so every device you use gets it.",
      },
      ...(canManage
        ? [
            {
              icon: <Users className="h-7 w-7" />,
              title: "Users",
              route: "/users/",
              target: "users-list",
              body: "Invite people with a link, change their role, and stop someone downloading. Everyone gets their own library and progress.",
            },
          ]
        : []),
      ...(canOwner
        ? [
            {
              icon: <Mail className="h-7 w-7" />,
              title: "Server settings",
              route: "/settings/",
              target: "smtp",
              body: "Only the owner sees this: the email server that sends password resets and invites.",
            },
          ]
        : []),
      {
        icon: <CircleUser className="h-7 w-7" />,
        title: "Account menu",
        route: "/",
        target: "account",
        body: canManage
          ? "Users, your account, settings, appearance, 18+ and sign out are all here, and Take a tour brings this tour back."
          : "Your account, appearance, 18+ and sign out are all here, and Take a tour brings this tour back.",
      },
    ];
    if (canManage) {
      list.push({
        icon: <ShieldCheck className="h-7 w-7" />,
        title: "That's the tour",
        route: "/",
        body: "Get started brings your own library back. Invite people from Users; each gets their own library and progress.",
      });
    }
    return list;
  }, [canManage, canOwner]);

  const total = steps.length + 1; // +1 welcome
  const isWelcome = step === 0;
  const isLast = step === total - 1;
  const content = isWelcome ? undefined : steps[step - 1];
  const targetId = content?.target;

  // Placeholder data on, every cached real answer dropped, so each page the
  // tour opens shows example content only.
  const begin = useCallback((at = 0, returnTo?: string) => {
    returnToRef.current = returnTo ?? window.location.pathname + window.location.search;
    setDemoViewer(user ?? null);
    setDemoMode(true);
    void queryClient.resetQueries();
    setStep(at);
    setOpen(true);
  }, [user, queryClient]);

  // Auto-open once per account, after the server setup wizard is done; or
  // carry on a tour a page load interrupted.
  useEffect(() => {
    if (isLoading || isWizardActive || dismissedRef.current || open || !user) return;
    const saved = readTourState();
    if (saved) begin(saved.step ?? 0, saved.returnTo);
    else if (!hasSeenTour(user)) begin();
  }, [user, isLoading, isWizardActive, open, begin]);

  useEffect(() => {
    if (open) sessionStorage.setItem(TOUR_STATE_KEY, JSON.stringify({ step, returnTo: returnToRef.current }));
  }, [open, step]);

  // Replay on demand (account menu).
  useEffect(() => {
    const onReplay = () => {
      dismissedRef.current = false;
      begin();
    };
    window.addEventListener(REPLAY_WALKTHROUGH_EVENT, onReplay);
    return () => window.removeEventListener(REPLAY_WALKTHROUGH_EVENT, onReplay);
  }, [begin]);

  const close = useCallback(() => {
    dismissedRef.current = true;
    sessionStorage.removeItem(TOUR_STATE_KEY);
    setOpen(false);
    setDemoMode(false);
    // Placeholder titles exist nowhere else: asking the server for one would
    // send it to AniList, so they are dropped instead of refetched.
    queryClient.removeQueries({ predicate: (q) => q.queryKey.some(isDemoId) });
    void queryClient.resetQueries();
    router.push(returnToRef.current.startsWith("/watch") || !returnToRef.current ? "/" : returnToRef.current);
    if (!hasSeenTour(user)) {
      void markToured(user);
      updateUser({ tourVersion: TOUR_VERSION });
    }
  }, [user, queryClient, router, updateUser]);

  // Open the page the step belongs to.
  const route = open ? content?.route : undefined;
  useEffect(() => {
    if (!route) return;
    if (!samePage(window.location.pathname + window.location.search, route)) router.push(route);
  }, [route, router]);

  const next = useCallback(() => {
    setStep((s) => (s >= total - 1 ? (close(), s) : s + 1));
  }, [total, close]);
  const back = useCallback(() => setStep((s) => Math.max(0, s - 1)), []);

  // Track the highlighted element's rect (recompute on resize/scroll).
  useEffect(() => {
    if (!open || !targetId) {
      setRect(null);
      return;
    }
    let raf = 0;
    let scrolled = false;
    const measure = () => {
      raf = 0;
      const el = findTarget(targetId);
      if (el && !scrolled) {
        scrolled = true;
        const r = el.getBoundingClientRect();
        if (r.top < 0 || r.bottom > window.innerHeight) el.scrollIntoView({ block: "center" });
      }
      setRect(el ? el.getBoundingClientRect() : null);
    };
    const onMove = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    setRect(null);
    // The page may still be opening or loading: keep looking for a while, and
    // follow the target if the layout shifts under it.
    const started = Date.now();
    const poll = window.setInterval(() => {
      if (Date.now() - started > TARGET_WAIT_MS) window.clearInterval(poll);
      onMove();
    }, 150);
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      window.clearInterval(poll);
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [open, targetId, step, pathname]);

  // Place the window relative to the highlighted rect (or center it).
  useLayoutEffect(() => {
    if (!open) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const win = winRef.current;
    const w = win?.offsetWidth ?? Math.min(360, vw - 24);
    const h = win?.offsetHeight ?? 240;
    const margin = 12;

    if (!rect) {
      setPos({ top: Math.max(margin, (vh - h) / 2), left: Math.max(margin, (vw - w) / 2), arrow: 0, placement: "center" });
      return;
    }
    // Prefer below the target, flip above if it would run off the bottom. A
    // target too tall for either (a whole column) gets the window over its
    // lower edge instead, without an arrow.
    const below = rect.bottom + GAP;
    const fitsBelow = below + h + margin <= vh;
    const fitsAbove = rect.top - GAP - h >= margin;
    const targetCx = rect.left + rect.width / 2;
    const left = Math.min(Math.max(margin, targetCx - w / 2), vw - w - margin);
    if (!fitsBelow && !fitsAbove) {
      setPos({ top: Math.max(margin, vh - h - margin * 2), left, arrow: 0, placement: "center" });
      return;
    }
    const top = fitsBelow ? below : rect.top - GAP - h;
    const arrow = Math.min(Math.max(16, targetCx - left), w - 16);
    setPos({ top, left, arrow, placement: fitsBelow ? "bottom" : "top" });
  }, [rect, open, step, total]);

  // Keyboard: Esc skips, arrows navigate.
  useEffect(() => {
    if (!open) return;
    // Captured first, so the reader underneath doesn't also turn a page.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      else if (e.key === "ArrowRight") next();
      else if (e.key === "ArrowLeft") back();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close, next, back]);

  if (!open) return null;

  const spotlight = rect
    ? {
        top: rect.top - SPOTLIGHT_PAD,
        left: rect.left - SPOTLIGHT_PAD,
        width: rect.width + SPOTLIGHT_PAD * 2,
        height: rect.height + SPOTLIGHT_PAD * 2,
      }
    : null;

  const anchored = pos.placement !== "center";

  return (
    <div className="fixed inset-0 z-[100]" role="dialog" aria-modal="true" aria-label="Welcome walkthrough">
      {/* Backdrop — dims everything and swallows taps, so a stray click can't
          end a long tour or press a button underneath. When a target is spotlit
          the dimming is drawn by the spotlight's big box-shadow instead. */}
      <div className={`absolute inset-0 ${spotlight ? "" : "bg-black/70"}`} />

      {/* Spotlight cut-out around the highlighted element. */}
      {spotlight && (
        <div
          className="pointer-events-none absolute rounded-xl ring-2 ring-primary/70 transition-all duration-200"
          style={{
            top: spotlight.top,
            left: spotlight.left,
            width: spotlight.width,
            height: spotlight.height,
            boxShadow: "0 0 0 9999px rgba(0,0,0,0.72)",
          }}
        />
      )}

      {/* The window */}
      <div
        ref={winRef}
        className="absolute w-[min(400px,calc(100vw-24px))] overflow-hidden rounded-2xl border border-border bg-card shadow-2xl transition-[top,left] duration-200"
        style={{ top: pos.top, left: pos.left }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Arrow pointing at the target (anchored steps only). */}
        {anchored && (
          <div
            className="absolute h-3 w-3 rotate-45 border-border bg-card"
            style={
              pos.placement === "bottom"
                ? { top: -6, left: pos.arrow - 6, borderLeftWidth: 1, borderTopWidth: 1 }
                : { bottom: -6, left: pos.arrow - 6, borderRightWidth: 1, borderBottomWidth: 1 }
            }
          />
        )}

        <button
          type="button"
          onClick={close}
          aria-label="Skip"
          className="absolute right-3 top-3 z-10 inline-flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="px-5 pb-4 pt-5">
          {isWelcome ? (
            <div className="flex flex-col items-center text-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/renzo-banner.png" alt="Renzo" className="h-11 w-auto sm:h-12" />
              <h2 className="mt-5 text-lg font-semibold tracking-tight">
                Welcome{user?.username ? `, ${user.username}` : ""}!
              </h2>
              <p className="mt-2 break-words text-sm leading-relaxed text-muted-foreground">
                Your own anime server: discover, watch, track and download. This tour opens every page
                and shows what each button does, using example titles. Your own library is hidden
                until the tour ends, and nothing you click is saved.
              </p>
            </div>
          ) : (
            content && (
              <div>
                {/* Icon beside the title keeps the window short enough to sit
                    clear of the controls it points at. */}
                <div className="flex items-center gap-3 pr-8">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary [&>svg]:h-5 [&>svg]:w-5">
                    {content.icon}
                  </div>
                  <h2 className="text-base font-semibold tracking-tight">{content.title}</h2>
                </div>
                <p className="mt-2.5 break-words text-sm leading-relaxed text-muted-foreground">{content.body}</p>
                {content.points && (
                  <ul className="mt-2 space-y-1 text-sm leading-snug text-muted-foreground">
                    {content.points.map((p) => (
                      <li key={p} className="flex gap-2">
                        <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-primary" />
                        <span className="break-words">{p}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
          <button
            type="button"
            onClick={close}
            className="text-xs font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline"
          >
            {isLast ? " " : "Skip"}
          </button>

          <span className="text-xs tabular-nums text-muted-foreground" aria-label={`Step ${step + 1} of ${total}`}>
            {step + 1} / {total}
          </span>

          <div className="flex items-center gap-2">
            {step > 0 && (
              <Button variant="ghost" size="sm" onClick={back} className="gap-1 px-2">
                <ChevronLeft className="h-4 w-4" />
                Back
              </Button>
            )}
            <Button size="sm" onClick={next} className="gap-1">
              {isLast ? (
                <>
                  <Rocket className="h-4 w-4" />
                  Get started
                </>
              ) : (
                <>
                  Next
                  <ChevronRight className="h-4 w-4" />
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
