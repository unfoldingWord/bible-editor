import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PinnedLexHost } from "./components/PinnedLexBox";
import { Alert, Box, Button, CircularProgress, Link, Snackbar, Stack, Typography } from "@mui/material";
import { Shell } from "./components/Shell";
import { NotificationsMenu } from "./components/NotificationsMenu";
import { SyncWarningsIndicator } from "./components/SyncWarningsIndicator";
import { CommentAlertToasts } from "./components/CommentAlertToasts";
import { useBook } from "./hooks/useBook";
import { useAlerts } from "./hooks/useAlerts";
import {
  authLogout,
  devSignIn,
  fetchAuthMe,
  onAuthError,
  onAuthRecovered,
  resetAuthFailures,
  setReadOnlyReason,
  setRole,
  updateLastLocation,
  type MeResponse,
  type Role,
  type SystemAlert,
} from "./sync/api";
import { setPipelineUser } from "./sync/pipelineStore";
import { parseHashString, stripCommentParam, type Location } from "./lib/parseHash";

const AdminPanel = lazy(() =>
  import("./components/AdminPanel").then((m) => ({ default: m.AdminPanel })),
);

const NoteReviewScreen = lazy(() =>
  import("./components/noteReview/NoteReviewScreen").then((m) => ({ default: m.NoteReviewScreen })),
);

// OBA (Obadiah) is the shortest book in the canon — one chapter, 21 verses.
// Loads faster than ZEC on a cold cache and keeps the default landing page
// snappy. Bookmarks / direct links still win because parseHash only falls
// back to this when no hash is present.
const DEFAULT_BOOK = "OBA";

// Set when the user explicitly clicks "Sign out". Read at boot to suppress
// the dev-mode silent re-mint and show the signed-out screen instead.
// This is a UX flag only — auth state lives in HttpOnly cookies and is
// gone by the time we read this. Cleared on next successful sign-in.
const SIGNED_OUT_KEY = "bible-editor.signed_out";

function parseHash(): Location {
  return parseHashString(location.hash, DEFAULT_BOOK);
}

function isDefaultLoc(l: Location): boolean {
  return l.book === DEFAULT_BOOK && l.chapter === 1 && l.verse === 1 && l.commentId == null;
}

// Root comment id carried by a comment alert's deep link (`/#/GEN/1/3?c=42`).
function commentIdFromLink(linkUrl: string | null): number | null {
  const m = linkUrl?.match(/[?&]c=(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

// Auth gate. The API requires a valid Access cookie for every write, so we
// must have one before mounting the editor — otherwise every save 401s.
//
// Boot sequence:
//   1. If the URL has ?_auth_denied=1, the OAuth callback rejected this DCS
//      account (not on the editor allowlist). Show the denied screen.
//   2. Otherwise call /api/auth/me. The HttpOnly Access cookie is sent
//      automatically; we never see the token itself. On 200 → ready; on
//      401 → fall through.
//   3. If the user explicitly signed out (SIGNED_OUT_KEY), stay in missing
//      — block the dev silent re-mint so the "Sign in with Door43" flow
//      is required after logout.
//   4. In dev mode, attempt /api/auth/dev silent mint. If 404 (disabled)
//      or any other failure → missing.
//   5. In prod, fall straight to missing.
type AuthState =
  | { kind: "loading" }
  | { kind: "ready"; me: MeResponse | null; role: Role }
  | { kind: "missing" }                            // not signed in — show "Sign in with Door43"
  | { kind: "denied"; username: string | null }    // signed in but not on editor allowlist
  | { kind: "error"; message: string };

function isSignedOut(): boolean {
  try {
    return localStorage.getItem(SIGNED_OUT_KEY) === "1";
  } catch {
    return false;
  }
}

function clearSignedOutFlag() {
  try {
    localStorage.removeItem(SIGNED_OUT_KEY);
  } catch {
    /* private mode */
  }
}

function useAuthGate(): [AuthState, (s: AuthState) => void] {
  const [state, setState] = useState<AuthState>(() => {
    const params = new URLSearchParams(location.search);
    // Step 1: OAuth callback rejected this account (not on the allowlist).
    if (params.get("_auth_denied")) {
      const username = params.get("u");
      history.replaceState(null, "", location.pathname + location.hash);
      return { kind: "denied", username };
    }
    return { kind: "loading" };
  });

  // loading → /api/auth/me probe → ready/missing/denied/error. The Access
  // cookie (if any) rides automatically. A successful 200 also clears any
  // stale signed_out flag — implicit "we got back in" signal.
  useEffect(() => {
    if (state.kind !== "loading") return;
    let cancelled = false;
    fetchAuthMe()
      .then(async (me) => {
        if (cancelled) return;
        if (me && (me.role === "admin" || me.role === "editor" || me.role === "viewer")) {
          clearSignedOutFlag();
          setReadOnlyReason("viewer", me.role === "viewer");
          setRole(me.role);
          setState({ kind: "ready", me, role: me.role });
          return;
        }
        if (me && !me.role) {
          setState({ kind: "denied", username: me.username });
          return;
        }
        // me === null → 401, no cookie. Decide whether to silent-mint (dev)
        // or land on the sign-in screen.
        if (isSignedOut() || !import.meta.env.DEV) {
          setState({ kind: "missing" });
          return;
        }
        try {
          const devMe = await devSignIn("dev");
          if (cancelled) return;
          if (devMe.role !== "admin" && devMe.role !== "editor" && devMe.role !== "viewer") {
            setState({ kind: "denied", username: devMe.username });
            return;
          }
          clearSignedOutFlag();
          setReadOnlyReason("viewer", devMe.role === "viewer");
          setRole(devMe.role);
          setState({ kind: "ready", me: devMe, role: devMe.role });
        } catch (err: unknown) {
          if (cancelled) return;
          const status = (err as { status?: number })?.status;
          if (status === 404) {
            // DEV_AUTH_ENABLED=false (e.g. running prod build locally).
            setState({ kind: "missing" });
          } else {
            setState({ kind: "error", message: String(err) });
          }
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const status = (err as { status?: number })?.status;
        if (status === 403) {
          setState({ kind: "denied", username: null });
        } else {
          setState({ kind: "error", message: String(err) });
        }
      });
    return () => { cancelled = true; };
  }, [state.kind]);

  return [state, setState];
}

export function App() {
  const [loc, setLoc] = useState<Location>(() => parseHash());
  const [auth, setAuth] = useAuthGate();
  const [sessionExpired, setSessionExpired] = useState(false);
  // useBook is hoisted here so its chapter cache survives Shell remounts
  // (which happen when the user navigates between chapters via the URL).
  // Don't initialize it until auth is ready — the BookSummary fetch is now
  // gated and would otherwise burn a 401 every reload.
  const bookHook = useBook(loc.book, auth.kind === "ready");

  useEffect(() => {
    const handler = () => setLoc(parseHash());
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }, []);

  useEffect(() => onAuthError(() => setSessionExpired(true)), []);
  // Clear it once a request shows the session works again (api.ts fires
  // onAuthRecovered) — a transient network blip / timeout during one refresh
  // attempt must not leave "session expired" up forever while the outbox
  // drains fine. Not on a successful refresh alone (#1251): the refresh can
  // succeed while every request still fails auth, and clearing on it toggled
  // the banner on each refresh, restarting the alerts poll each time.
  useEffect(() => onAuthRecovered(() => setSessionExpired(false)), []);
  // The auth gate can also land back on "ready" via a path that never goes
  // through refreshAuthOnce() — dev mode's silent /api/auth/dev mint on a
  // cold load, or a fresh /api/auth/me 200. Either means the session is fine,
  // so any stale "session expired" toast raised earlier in the same boot
  // (e.g. a background request's 401 firing before the mint lands) must not
  // outlive it.
  useEffect(() => {
    if (auth.kind === "ready") {
      setSessionExpired(false);
      resetAuthFailures();
    }
  }, [auth.kind]);

  // Shell has acted on a `?c=<id>` deep link. Clear it from the URL AND from
  // our own state: replaceState fires no hashchange, so the hashchange listener
  // above will never observe the removal, and leaving `loc.commentId` set both
  // blocked a repeat click on the same alert link and kept isDefaultLoc false
  // for the rest of the session.
  const handleCommentConsumed = useCallback(() => {
    setLoc((prev) => (prev.commentId == null ? prev : { ...prev, commentId: undefined }));
    if (location.hash.includes("c=")) {
      history.replaceState(null, "", stripCommentParam(location.hash));
    }
  }, []);

  const navigate = (book: string, chapter: number, verse?: number) => {
    location.hash =
      verse !== undefined && verse > 1
        ? `#/${book}/${chapter}/${verse}`
        : `#/${book}/${chapter}`;
  };

  // Hydrate from server-side last-position. Fires once per auth session,
  // only when `loc` is the default book — a bookmarked deep link (which
  // makes `loc` non-default on mount) always wins. Reset on sign-out so the
  // next sign-in re-hydrates instead of stranding the user on the default.
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (auth.kind !== "ready" || hydratedRef.current) return;
    hydratedRef.current = true;
    const me = auth.me;
    if (!me?.lastBook || me.lastChapter === null || me.lastVerse === null) return;
    if (loc.review || loc.admin) return;
    if (!isDefaultLoc(loc)) return;
    navigate(me.lastBook, me.lastChapter, me.lastVerse);
  }, [auth, loc]);

  // Debounced push of the current location to the server so the next sign-in
  // on a different device / after a logout can land back here.
  useEffect(() => {
    if (auth.kind !== "ready") return;
    // The review and admin screens are not places to come back to.
    if (loc.review || loc.admin) return;
    const t = setTimeout(() => {
      void updateLastLocation(loc.book, loc.chapter, loc.verse);
    }, 1500);
    return () => clearTimeout(t);
  }, [auth.kind, loc.book, loc.chapter, loc.verse, loc.review, loc.admin]);

  // Must run before any of the early returns below — otherwise the hook is
  // conditionally invoked across renders (loading → ready calls one extra
  // hook), which violates Rules of Hooks. The hook itself no-ops while
  // auth is not "ready".
  // Stops polling once the session is known dead: each tick would otherwise
  // 401, re-drive a doomed refresh, and blank the bell under the snackbar.
  const { alerts, fresh, ackFresh, dismiss, refresh: refreshAlerts } = useAlerts(
    auth.kind === "ready" && !sessionExpired,
  );
  // Two collapsed homes in the TopBar, no full-width banner (issues #385/#441
  // for comments, #458 for the rest):
  //   • comment mentions/replies  → the top-right notifications bell.
  //   • everything else (door43 sync / export state warnings) → the collapsed
  //     "sync warnings" indicator. This used to be a fixed banner floated over
  //     the TopBar; for a "Door43 overwrote your edits" message the editor
  //     couldn't clear, it read as an un-dismissable barrier to navigation.
  // Split by source; `comment_mention` / `comment_reply` both start with
  // "comment".
  const warningAlerts = alerts.filter((a) => !a.source.startsWith("comment"));
  const notificationAlerts = alerts.filter((a) => a.source.startsWith("comment"));

  // Root comment ids whose thread is open in the popover right now. Reported by
  // Shell; used to clear the alert for a reply the user is already reading
  // (and to skip its toast), so the bell never nags about a thread in view.
  const viewedThreadIdsRef = useRef<Set<number>>(new Set());
  // Latest alerts for handleThreadsViewed, which reads them through this ref
  // so its identity stays stable: Shell's effect that reports the viewed
  // threads lists onCommentThreadsViewed in its deps, so a callback keyed on
  // `alerts` would re-run that effect on every alert refresh. Written in a
  // layout effect, not during render, so a render React throws away
  // (StrictMode's dev replay) never leaves it holding uncommitted alerts. Its
  // only reader is that Shell effect, a passive effect, and every layout
  // effect in a commit finishes before any passive one starts, so the reader
  // still sees this commit's alerts.
  const alertsRef = useRef<SystemAlert[]>(alerts);
  useLayoutEffect(() => {
    alertsRef.current = alerts;
  });
  // Each alert gets ONE automatic dismiss. Without this, a failing dismiss
  // POST would refetch, find the alert still there, and dismiss again — a
  // request loop for as long as the thread stayed open.
  const autoDismissedRef = useRef<Set<number>>(new Set());
  const dismissViewedAlerts = useCallback(
    (list: SystemAlert[]) => {
      const viewed = viewedThreadIdsRef.current;
      if (viewed.size === 0) return;
      for (const a of list) {
        if (!a.source.startsWith("comment")) continue;
        if (autoDismissedRef.current.has(a.id)) continue;
        const rootId = commentIdFromLink(a.linkUrl);
        if (rootId != null && viewed.has(rootId)) {
          autoDismissedRef.current.add(a.id);
          void dismiss(a.id);
        }
      }
    },
    [dismiss],
  );
  // Viewers cannot open comments at all (the API is editor-only), so a toast
  // whose View button leads nowhere would only confuse them. Alerts for a
  // thread already in view are filtered at render time, not just dismissed by
  // the effect below, so they never paint even for one frame.
  const commentsReadable = auth.kind === "ready" && auth.role !== "viewer";
  const freshCommentAlerts = useMemo(
    () =>
      commentsReadable
        ? fresh.filter((a) => {
            if (!a.source.startsWith("comment")) return false;
            const rootId = commentIdFromLink(a.linkUrl);
            return rootId == null || !viewedThreadIdsRef.current.has(rootId);
          })
        : [],
    [fresh, commentsReadable],
  );
  const handleThreadsViewed = useCallback(
    (rootIds: number[]) => {
      viewedThreadIdsRef.current = new Set(rootIds);
      dismissViewedAlerts(alertsRef.current);
    },
    [dismissViewedAlerts],
  );
  useEffect(() => {
    dismissViewedAlerts(alerts);
  }, [alerts, dismissViewedAlerts]);

  // Tab-title count: the cheapest "something is waiting for you" signal that
  // reaches a user who has the editor open in a background tab.
  useEffect(() => {
    const n = notificationAlerts.length;
    document.title = n > 0 ? `(${n}) Bible Editor` : "Bible Editor";
  }, [notificationAlerts.length]);

  const viewCommentAlert = useCallback(
    (a: SystemAlert) => {
      if (a.linkUrl && a.linkUrl.startsWith("/#/")) location.hash = a.linkUrl.slice(2);
      void dismiss(a.id);
    },
    [dismiss],
  );

  useEffect(() => {
    setPipelineUser(auth.kind === "ready" ? auth.me?.userId ?? null : null);
  }, [auth]);

  if (auth.kind === "loading") {
    return (
      <Stack alignItems="center" justifyContent="center" sx={{ height: "100vh" }} spacing={2}>
        <CircularProgress />
        <Typography variant="body2" color="text.secondary">signing in…</Typography>
      </Stack>
    );
  }
  if (auth.kind === "missing") {
    // After an explicit logout (signed_out flag set) we surface a "queued
    // edits are safe" reassurance line. First-time visitors with no token
    // see the bare "Sign in to continue" screen instead — they have no
    // queued edits to worry about.
    const wasSignedOut = isSignedOut();
    const devSignInClick = () => {
      clearSignedOutFlag();
      setAuth({ kind: "loading" });
    };
    return (
      <Stack alignItems="center" justifyContent="center" sx={{ height: "100vh" }} spacing={2}>
        <Typography variant="h6">
          {wasSignedOut ? "You're signed out" : "Sign in to continue"}
        </Typography>
        {wasSignedOut && (
          <Typography variant="body2" color="text.secondary">
            Queued edits stay in your browser until you sign back in.
          </Typography>
        )}
        <Button variant="contained" href="/api/auth/dcs/start" size="large">
          Sign in with Door43
        </Button>
        {import.meta.env.DEV && (
          <Button variant="text" size="small" onClick={devSignInClick}>
            Sign in (dev)
          </Button>
        )}
      </Stack>
    );
  }
  if (auth.kind === "denied") {
    return (
      <Stack alignItems="center" justifyContent="center" sx={{ height: "100vh", px: 4 }} spacing={2}>
        <Typography variant="h6">Not authorized</Typography>
        <Typography variant="body2" color="text.secondary" textAlign="center" sx={{ maxWidth: 480 }}>
          {auth.username
            ? `Your DCS account "${auth.username}" isn't on the editor allowlist for this app yet.`
            : `Your DCS account isn't on the editor allowlist for this app yet.`}
          {" "}If you should have access, ask an admin to add you.
        </Typography>
        <Button
          variant="outlined"
          onClick={() => {
            // Server-side: clear cookies via logout, then start the OAuth
            // dance. The user still has to sign out of DCS separately to
            // actually switch accounts (DCS session cookie is sticky).
            void authLogout().finally(() => {
              location.href = "/api/auth/dcs/start";
            });
          }}
          size="small"
        >
          Sign in with a different Door43 account
        </Button>
      </Stack>
    );
  }
  if (auth.kind === "error") {
    return (
      <Box sx={{ p: 4 }}>
        <Alert severity="error">auth failed: {auth.message}</Alert>
      </Box>
    );
  }

  const handleSignOut = async () => {
    // Server-side cleanup clears all three session cookies, revokes the
    // session row, and best-effort revokes the DCS access token. Set the
    // local UX flag so the next boot doesn't silent-mint in dev.
    await authLogout();
    try {
      localStorage.setItem(SIGNED_OUT_KEY, "1");
    } catch {
      /* private mode */
    }
    // Strip the URL hash too: leaving #/JON/3 around would confuse the next
    // boot into thinking the user requested a specific verse. Mirror that
    // into React state (replaceState doesn't fire hashchange) so the next
    // sign-in's hydration sees loc=default and pulls from the server.
    history.replaceState(null, "", location.pathname);
    setLoc({ book: DEFAULT_BOOK, chapter: 1, verse: 1 });
    hydratedRef.current = false;
    setAuth({ kind: "missing" });
  };

  const handleSessionExpired = () => {
    // Cookies are still set but the Access token expired and refresh failed
    // (e.g. session revoked). Send the user through OAuth in both dev and
    // prod — there's no silent recovery from this state.
    location.href = "/api/auth/dcs/start";
  };

  const isViewer = auth.kind === "ready" && auth.role === "viewer";

  // #/admin is a separate full-page panel, not part of Shell's book/chapter
  // view. Only admins get it; anyone else who types the URL sees a plain
  // "admins only" message instead of the panel.
  if (loc.admin) {
    // loc.book/chapter/verse are just the parser's defaults while on the
    // admin route (it never carries a real deep link) — prefer the user's
    // persisted last-visited location if we have one.
    const me = auth.kind === "ready" ? auth.me : null;
    const backToApp = () =>
      me?.lastBook && me.lastChapter != null && me.lastVerse != null
        ? navigate(me.lastBook, me.lastChapter, me.lastVerse)
        : navigate(loc.book, loc.chapter, loc.verse);
    if (auth.role !== "admin") {
      return (
        <Stack alignItems="center" justifyContent="center" sx={{ height: "100vh" }} spacing={2}>
          <Typography variant="h6">Admins only</Typography>
          <Typography variant="body2" color="text.secondary">
            This page is restricted to admins.
          </Typography>
          <Link
            component="button"
            onClick={backToApp}
            underline="always"
          >
            Back to the editor
          </Link>
        </Stack>
      );
    }
    return (
      <Suspense
        fallback={
          <Stack alignItems="center" justifyContent="center" sx={{ height: "100vh" }} spacing={2}>
            <CircularProgress />
          </Stack>
        }
      >
        <AdminPanel onClose={backToApp} />
      </Suspense>
    );
  }

  // #/review/BOOK/CH is the note review screen (AI note rewrites): a separate
  // full-page view like admin. Any signed-in user may open it; viewers see it
  // read-only (the screen checks isViewerReadOnly itself).
  if (loc.review) {
    return (
      <Suspense
        fallback={
          <Stack alignItems="center" justifyContent="center" sx={{ height: "100vh" }} spacing={2}>
            <CircularProgress />
          </Stack>
        }
      >
        <NoteReviewScreen
          book={loc.book}
          chapter={loc.chapter}
          onNavigate={(b, c) => {
            location.hash = `#/review/${b}/${c}`;
          }}
          onExit={() => navigate(loc.book, loc.chapter, 1)}
        />
      </Suspense>
    );
  }

  return (
    <Box sx={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      {isViewer && (
        <Alert severity="info" variant="filled" sx={{ borderRadius: 0, py: 0.5 }}>
          You're signed in as an <strong>unfoldingWord</strong> member — read-only access.
          Edits won't be saved. Ask an admin to add you to the editor allowlist if you need to edit.
        </Alert>
      )}
      <Box sx={{ flex: 1, minHeight: 0 }}>
        <Shell
          key={loc.book}
          book={loc.book}
          chapter={loc.chapter}
          initialVerse={loc.verse}
          onNavigate={navigate}
          bookHook={bookHook}
          onLogout={handleSignOut}
          meUserId={auth.kind === "ready" ? auth.me?.userId ?? null : null}
          isViewer={isViewer}
          initialCommentId={loc.commentId}
          onCommentConsumed={handleCommentConsumed}
          onCommentActivity={refreshAlerts}
          onCommentThreadsViewed={handleThreadsViewed}
          authReady={auth.kind === "ready"}
          notificationsMenu={
            <NotificationsMenu alerts={notificationAlerts} onDismiss={dismiss} />
          }
          syncWarnings={
            <SyncWarningsIndicator alerts={warningAlerts} onDismiss={dismiss} />
          }
        />
      </Box>
      <PinnedLexHost />
      <CommentAlertToasts alerts={freshCommentAlerts} onAck={ackFresh} onView={viewCommentAlert} />
      <Snackbar
        open={sessionExpired}
        anchorOrigin={{ vertical: "top", horizontal: "center" }}
        sx={{ pointerEvents: "none" }}
      >
        <Alert
          severity="warning"
          variant="filled"
          sx={{ pointerEvents: "auto" }}
          action={
            <Button color="inherit" size="small" onClick={handleSessionExpired}>
              Sign in
            </Button>
          }
        >
          Your session expired — sign in to keep saving. Queued edits will sync after sign-in.
        </Alert>
      </Snackbar>
    </Box>
  );
}
