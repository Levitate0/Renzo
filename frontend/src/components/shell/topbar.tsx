"use client";

// Topbar — Renzo's chrome in Shiori's command-bar style. Keeps the literal
// `topbar` class (tvnav chrome root). Layout (old index.html header):
//   [hamburger·mobile] [brand banner] [pill tabs·desktop] [search] [mode pill]
//   [status] [avatar menu] — below lg the search is Shiori's icon-that-opens-
//   a-field, so the phone bar matches Shiori's.
// The mobile drawer (Sheet) mirrors the tabs; the offline bar sits above and
// the purge prompt floats — all offline chrome hides itself on TV.

import { Menu, Search, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import React, { useEffect, useRef, useState } from "react";

import { AccountMenu } from "@/components/shell/account-menu";
import { useRibbonMount } from "@/components/shell/ribbon";
import { DrawerTabs, NavTabs } from "@/components/shell/nav-tabs";
import { ModePill, OfflineBar, PurgePrompt } from "@/components/shell/offline-status";
import { useHealthQuery } from "@/components/shell/queries";
import { SearchBox } from "@/components/shell/search-box";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useSearch } from "@/contexts/search-context";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { DebridHealth } from "@/lib/types";

const RD_SHORT: Record<DebridHealth, string> = {
  premium: "RD ✓",
  "not-premium": "RD ⚠ (free)",
  connected: "RD ✓",
  "not-connected": "RD ✗",
  invalid: "RD ✗",
};

/** Service status line (old #status / loadStatus). Hidden on TV via CSS.
 *  Shows the ACTIVE debrid provider — the old app read only realdebrid, so an
 *  AllDebrid-only account permanently displayed "RD ✗" next to working playback
 *  (confirmed audit finding); /health names the resolved provider in .debrid. */
function StatusLine() {
  const { data: h, isError, error } = useHealthQuery();
  let text = "…";
  // A 401 is a dead session, not an unreachable server — saying "offline" sent
  // people hunting for a network problem. The forced logout handles the rest.
  if (isError && error instanceof ApiError && error.status === 401) text = "signed out";
  else if (isError) text = "offline";
  else if (h) {
    const debrid =
      h.debrid === "alldebrid"
        ? (h.alldebrid === "invalid" || h.alldebrid === "not-connected" ? "AD ✗" : "AD ✓")
        : RD_SHORT[h.realdebrid] ?? "RD ✗";
    const tr = [h.trackers.anilist && "AniList", h.trackers.mal && "MAL", h.trackers.kitsu && "Kitsu"]
      .filter(Boolean)
      .join("+");
    text = [debrid, tr && `⇄ ${tr}`].filter(Boolean).join("  ·  ");
  }
  return (
    <div
      id="status"
      className="status hidden whitespace-nowrap text-xs text-muted-foreground min-[1800px]:block"
      title="Service status"
    >
      {text}
    </div>
  );
}

export function Topbar({ sticky = true }: {
  /** The watch page passes false: a sticky, translucent bar left the video
   *  sliding up underneath it whenever the page scrolled (short windows,
   *  episode list below), so there the bar scrolls away with the page. */
  sticky?: boolean;
} = {}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const pathname = usePathname();
  const { setTarget: setRibbonTarget, active: ribbonActive } = useRibbonMount();
  // Phones get Shiori's mobile search (command-bar.tsx <lg): an icon that
  // opens a focused field. Typing elsewhere navigates to `/`, which remounts
  // the shell, so a live query keeps the field open across that jump.
  const { query, setQuery } = useSearch();
  const [mobileSearchOpen, setMobileSearchOpen] = useState(() => query.trim() !== "");
  const toggledSearch = useRef(false);
  useEffect(() => {
    // Only a tap on the icon focuses; a remount with a live query must not
    // steal focus (SearchBox restores it itself after a typing jump).
    if (mobileSearchOpen && toggledSearch.current) document.getElementById("search")?.focus();
  }, [mobileSearchOpen]);

  // Close the drawer on navigation (Shiori's command-bar behavior).
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  return (
    <>
      <OfflineBar />
      <header
        className={cn("topbar z-30 border-b border-border bg-background/85 backdrop-blur-xl backdrop-saturate-150", sticky ? "sticky top-0" : "relative")}
        style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}
      >
        <div className="relative flex h-14 w-full items-center gap-3 px-3 lg:px-5">
          {/* Mobile hamburger -> drawer with the tab list */}
          <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
            <SheetTrigger asChild>
              <button
                id="navToggle"
                type="button"
                aria-label="Open menu"
                data-tour="nav"
                className="nav-toggle grid h-9 w-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground lg:hidden"
              >
                <Menu className="h-5 w-5" />
              </button>
            </SheetTrigger>
            <SheetContent
              side="left"
              className="nav-drawer w-72 overflow-auto p-0"
              style={{
                paddingTop: "env(safe-area-inset-top, 0px)",
                paddingBottom: "env(safe-area-inset-bottom, 0px)",
              }}
            >
              <SheetTitle className="sr-only">Navigation</SheetTitle>
              <div className="nav-drawer-head flex items-center border-b border-border px-4 py-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/renzo-banner.png" alt="Renzo" className="brand-logo h-8 w-auto" />
              </div>
              <DrawerTabs onNavigate={() => setDrawerOpen(false)} />
            </SheetContent>
          </Sheet>

          {/* Brand — the byte-preserved Renzo banner (never restyled) */}
          <Link href="/" className="brand flex shrink-0 items-center" aria-label="Renzo home">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/renzo-banner.png" alt="Renzo" className="brand-logo h-7 w-auto" />
          </Link>

          {/* Desktop pill tabs, centered BETWEEN brand and the right cluster by
              twin flex spacers. Shiori centers its pills absolutely in the bar,
              but Renzo's right cluster measures ~900px (search + type + mode
              pill + status + avatar) — absolute centering overlaps it at every
              width below ~2300px (user-reported at 1500-1950px). In-flow
              centering keeps the balanced look and makes overlap geometrically
              impossible: flex shrinks/scrolls the tabs instead. */}
          <div className="flex-1" />
          {/* nav-tabs-wrap: stable hook — on TV (body.tv-nav) CSS forces this
              visible and hides the hamburger at ANY viewport width. A TV's
              WebView viewport is ~960px (below lg), so it would otherwise get
              the phone chrome: a drawer in a Radix portal with a focus trap,
              which the D-pad cannot navigate (reported: focus locked to the
              hamburger, only the drawer's X reachable). */}
          <div className="nav-tabs-wrap hidden min-w-0 shrink overflow-x-auto [scrollbar-width:none] lg:flex" data-tour="nav">
            <NavTabs />
          </div>
          <div className="flex-1" />

          {/* One SearchBox (it owns the ⌘K handler and the focus hand-off):
              always shown at lg, only while opened below it. */}
          <div className={cn(mobileSearchOpen ? "flex" : "hidden", "min-w-0 lg:flex")}>
            <SearchBox />
          </div>
          <button
            type="button"
            onClick={() => {
              if (mobileSearchOpen && query) setQuery("");
              toggledSearch.current = true;
              setMobileSearchOpen((v) => !v);
            }}
            aria-label={mobileSearchOpen ? "Close search" : "Open search"}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground lg:hidden"
          >
            {mobileSearchOpen ? <X className="h-5 w-5" /> : <Search className="h-5 w-5" />}
          </button>
          {/* The open field needs the room, as on Shiori: the pill steps aside. */}
          <div className={mobileSearchOpen ? "hidden lg:contents" : "contents"}>
            <ModePill />
          </div>
          <StatusLine />
          <AccountMenu />
        </div>
        {/* Shiori's contextual ribbon (command-bar.tsx): pages portal their
            controls here via <RibbonSlot>; the row only shows while one is
            mounted. Inside the header, so it is part of the tvnav chrome. */}
        <div className={ribbonActive ? "border-t border-border/60 bg-background/60" : "hidden"}>
          <div
            ref={setRibbonTarget}
            className="flex h-12 items-center gap-2 overflow-x-auto px-3 [scrollbar-width:none] lg:px-5"
          />
        </div>
      </header>
      <PurgePrompt />
    </>
  );
}
