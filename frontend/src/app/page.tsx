"use client";

// ---------------------------------------------------------------------------
// Discover (`/`, the old default tab) — port of loadBrowse/doSearch/
// showCategory (public/app.js:653-708) + the 18+ button on the ribbon.
// Three modes:
//   * browse   — Trending / Recommended / New & this season rows
//   * category — full wrapping grid of one row ("See all ›" / More tile)
//   * search   — results for the topbar query (shared search context); the
//                topbar already navigates here when the user types.
// Search wins over category; "‹ Back" clears search (old #discoverBack) or
// leaves the category view. The 18+ button (Shiori's) sits on the ribbon in
// every mode, on EVERY platform including TV, where it is a plain <button>
// that tvnav's D-pad discovery picks up.
// ---------------------------------------------------------------------------

import { useQueries, useQuery } from "@tanstack/react-query";
import { Play, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import React, { useEffect, useState } from "react";
import { toast } from "sonner";

import { AdultToggle, isHidden, useContentLevel } from "@/components/media/content-filter";
import { BrowseRowGrid, MediaGrid } from "@/components/media/media-grid";
import { SpotlightHero, type SpotlightItem } from "@/components/media/spotlight-hero";
import { AppShell } from "@/components/shell/app-shell";
import { RibbonSlot } from "@/components/shell/ribbon";
import { useAuth } from "@/contexts/auth-context";
import { useSearch } from "@/contexts/search-context";
import { api, ApiError } from "@/lib/api";
import { searchCards } from "@/lib/search";
import type { CardItem, TitleDetail } from "@/lib/types";

type CatKey = "trending" | "recommended" | "newSeason";

const CAT_LABELS: Record<CatKey, string> = {
  trending: "Trending",
  recommended: "Recommended",
  newSeason: "New & this season",
};
const CAT_URLS: Record<CatKey, string> = {
  trending: "/discover/trending",
  recommended: "/discover/recommended",
  newSeason: "/discover/new-season",
};

function useDiscoverRow(key: CatKey) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["discover", key],
    queryFn: () => api<CardItem[]>(CAT_URLS[key]),
    // 30 minutes, matching the server's browse-row cache (services/anilist.ts
    // LIST_TTL_MS). At the old 5 the client re-asked six times per server
    // cache entry — every one of those a chance to land on a cold cache and
    // spend an AniList request.
    staleTime: 1_800_000,
    gcTime: 1_800_000,
    enabled: !!user,
  });
}

function BackHeading({ heading, onBack }: { heading: string; onBack: () => void }) {
  return (
    <div className="search-head mb-1.5 flex items-center gap-3">
      <button
        type="button"
        onClick={onBack}
        className="rounded-full border border-border bg-card px-3 py-1.5 text-[13px] text-muted-foreground transition-colors hover:border-ring hover:text-foreground"
      >
        ‹ Back
      </button>
      <h2 className="min-w-0 truncate text-xl font-semibold tracking-tight">{heading}</h2>
    </div>
  );
}

/**
 * Shown on Discover while the account has neither AniList nor MyAnimeList
 * linked. Browsing works without one (public AniList data); what's missing is
 * list import, progress sync and auto-download. Dismissed per account.
 * Hub twin: DiscoverScreen.kt TrackerNote.
 */
function TrackerNote() {
  const { user } = useAuth();
  const key = `renzo:tracker-note-dismissed:${user?.id ?? ""}`;
  const [dismissed, setDismissed] = useState(true);
  useEffect(() => {
    try { setDismissed(localStorage.getItem(key) === "1"); } catch { setDismissed(false); }
  }, [key]);
  if (!user || user.anilistConnected || user.malConnected || dismissed) return null;
  return (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
      <p className="min-w-0 flex-1">
        <b>No AniList or MyAnimeList account linked.</b> You can browse and watch, but your list won&apos;t
        import, progress won&apos;t sync, and nothing on your Watching list auto-downloads.{" "}
        <Link href="/account/?section=credentials" className="font-medium text-primary hover:underline">
          Link an account ›
        </Link>
      </p>
      <button
        type="button"
        aria-label="Dismiss"
        className="shrink-0 text-muted-foreground hover:text-foreground"
        onClick={() => {
          try { localStorage.setItem(key, "1"); } catch { /* still hide for now */ }
          setDismissed(true);
        }}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

function DiscoverView() {
  const { user } = useAuth();
  const { active, debouncedQuery, searchType, clearSearch } = useSearch();
  const [category, setCategory] = useState<CatKey | null>(null);

  const trending = useDiscoverRow("trending");
  const recommended = useDiscoverRow("recommended");
  const newSeason = useDiscoverRow("newSeason");
  const rows: Record<CatKey, typeof trending> = { trending, recommended, newSeason };

  const q = debouncedQuery.trim();
  const search = useQuery({
    queryKey: ["discover-search", q, searchType],
    queryFn: () => searchCards(q, searchType),
    enabled: !!user && active,
  });

  // Typing replaces whatever was on screen (old doSearch showed searchWrap).
  useEffect(() => {
    if (active) setCategory(null);
  }, [active]);

  // Old: toast("Search failed: " + e.message); 401/402 already handled globally.
  useEffect(() => {
    const err = search.error;
    if (!err) return;
    if (err instanceof ApiError && (err.status === 401 || err.status === 402)) return;
    toast("Search failed: " + err.message);
  }, [search.error]);

  // Shiori's Browse: the ribbon, the spotlight over the first picks, then the
  // catalogue (here the three rows, scrolling as one page).
  return (
    <section id="view-discover" className="view active">
      <ContentRibbon />
      <TrackerNote />

      {active ? (
        <div id="searchWrap">
          <BackHeading heading={`Results for “${q}”`} onBack={clearSearch} />
          <MediaGrid items={search.data} loading={search.isPending} empty="Nothing here yet." hiddenNote />
        </div>
      ) : category ? (
        <div id="searchWrap">
          <BackHeading heading={CAT_LABELS[category]} onBack={() => setCategory(null)} />
          <MediaGrid items={rows[category].data} loading={rows[category].isPending} empty="Nothing here yet." />
        </div>
      ) : (
        <div id="browseWrap">
          <DiscoverSpotlight items={trending.data} />
          {(Object.keys(CAT_LABELS) as CatKey[]).map((key) => (
            <BrowseRowGrid
              key={key}
              title={CAT_LABELS[key]}
              items={rows[key].data}
              loading={rows[key].isPending}
              onMore={() => {
                setCategory(key);
                window.scrollTo(0, 0);
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}

const AIRING: Record<string, { label: string; color: string; ongoing?: boolean }> = {
  RELEASING: { label: "Airing", color: "#22c55e", ongoing: true },
  FINISHED: { label: "Finished", color: "#3b82f6" },
  NOT_YET_RELEASED: { label: "Upcoming", color: "#eab308" },
};

/**
 * Shiori's spotlight over the trending picks. Discover cards carry no
 * description or airing status; the title endpoint does (the server caches
 * it), so each slide fills in as its detail arrives.
 */
function DiscoverSpotlight({ items }: { items: CardItem[] | undefined }) {
  const router = useRouter();
  const [level] = useContentLevel();
  const picks = (items || []).filter((it) => it.id != null && !isHidden(it, level)).slice(0, 7);
  const details = useQueries({
    queries: picks.map((p) => ({
      queryKey: ["title", p.id],
      queryFn: () => api<TitleDetail>(`/titles/${p.id}`),
      staleTime: 1_800_000,
      retry: false,
    })),
  });
  if (!picks.length) return null;
  const slides: SpotlightItem[] = picks.map((p, i) => {
    const d = details[i]?.data;
    const st = d?.airingStatus ? AIRING[d.airingStatus.toUpperCase()] : undefined;
    const eps = d?.episodesTotal || d?.episodeCount;
    return {
      id: p.id!,
      title: p.title,
      author: p.year ? String(p.year) : undefined,
      description: d?.description ? d.description.replace(/<[^>]+>/g, " ").replace(/\s{2,}/g, " ").trim() : null,
      thumbnailUrl: p.poster,
      statusLabel: st?.label ?? (p.type === "movie" ? "Movie" : "Series"),
      statusColor: st?.color ?? "#71717a",
      ongoing: st?.ongoing,
      genres: p.genres?.length ? p.genres : d?.genres,
      meta: [p.year, eps ? `${eps} episodes` : null].filter(Boolean).join(" · ") || undefined,
    };
  });
  return (
    <div className="mb-8" data-tour="discover-spotlight">
      <SpotlightHero
        items={slides}
        eyebrow="TRENDING · THIS SEASON ON ANILIST"
        ctaLabel="View title"
        ctaIcon={Play}
        onCtaClick={(s) => router.push(`/title/?id=${s.id}`)}
        variant="browse"
      />
    </div>
  );
}

/** Shiori's library ribbon, Discover's share of it: the 18+ button. */
function ContentRibbon() {
  return (
    <RibbonSlot>
      <div className="flex w-full items-center gap-2" data-tour="adult-toggle">
        <AdultToggle />
      </div>
    </RibbonSlot>
  );
}

export default function DiscoverPage() {
  return (
    <AppShell>
      <DiscoverView />
    </AppShell>
  );
}
