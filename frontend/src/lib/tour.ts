"use client";

import { api } from "@/lib/api";
import type { PublicUser } from "@/lib/types";

/**
 * Walkthrough gating, as Shiori's lib/utils/onboarding.ts. Whether an account
 * has seen the tour is stored on the server (`tourVersion`, POST
 * /api/account/tour), so it shows once per account and follows it across
 * devices. Bump {@link TOUR_VERSION} to show it to everyone again.
 */
export const TOUR_VERSION = 1;

/** Event the account menu's "Take a tour" dispatches to open it on demand. */
export const REPLAY_WALKTHROUGH_EVENT = "renzo:open-walkthrough";

export function hasSeenTour(user: PublicUser | null | undefined): boolean {
  if (!user) return true; // nothing to show when signed out
  return (user.tourVersion ?? 0) >= TOUR_VERSION;
}

/** Remember that this account finished (or skipped) the current tour. */
export async function markToured(user: PublicUser | null | undefined): Promise<void> {
  if (!user || hasSeenTour(user)) return;
  try {
    await api("/account/tour", { method: "POST", body: JSON.stringify({ version: TOUR_VERSION }) });
  } catch {
    // Non-fatal: they just might see the tour again next time.
  }
}

export function replayWalkthrough(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(REPLAY_WALKTHROUGH_EVENT));
}
