import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import {
  buildAppUrl,
  normalizeHash,
  parseAppUrl,
  type AppRoute,
} from "../utils/router.ts";

export function isModifiedClick(e: MouseEvent): boolean {
  return (
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey ||
    e.button !== 0
  );
}

export interface RouterLinkProps {
  href: string;
  onClick: (e: MouseEvent<HTMLAnchorElement>) => void;
}

export interface RouterControls {
  route: AppRoute;
  externalHashSeq: number;
  navigate: (next: AppRoute, opts?: { replace?: boolean }) => void;
  setHash: (hash: string, opts?: { replace?: boolean }) => void;
  linkProps: (next: AppRoute, opts?: { replace?: boolean }) => RouterLinkProps;
}

function readCurrentRoute(): AppRoute {
  return parseAppUrl(
    window.location.pathname,
    window.location.search,
    window.location.hash,
  );
}

export function useRouter(): RouterControls {
  const [route, setRoute] = useState<AppRoute>(() => readCurrentRoute());
  const [externalHashSeq, setExternalHashSeq] = useState<number>(() =>
    normalizeHash(window.location.hash) ? 1 : 0,
  );
  const routeRef = useRef<AppRoute>(route);
  routeRef.current = route;

  useEffect(() => {
    const syncFromWindow = () => {
      const next = readCurrentRoute();
      routeRef.current = next;
      setRoute(next);
      setExternalHashSeq((s) => s + 1);
    };
    window.addEventListener("popstate", syncFromWindow);
    window.addEventListener("hashchange", syncFromWindow);
    return () => {
      window.removeEventListener("popstate", syncFromWindow);
      window.removeEventListener("hashchange", syncFromWindow);
    };
  }, []);

  const navigate = useCallback(
    (next: AppRoute, opts?: { replace?: boolean }) => {
      const targetUrl = buildAppUrl(next);
      const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (targetUrl !== currentUrl) {
        if (opts?.replace) {
          window.history.replaceState(null, "", targetUrl);
        } else {
          window.history.pushState(null, "", targetUrl);
        }
      }
      routeRef.current = next;
      setRoute(next);
    },
    [],
  );

  const setHash = useCallback(
    (hash: string, opts?: { replace?: boolean }) => {
      const next: AppRoute = {
        ...routeRef.current,
        hash: normalizeHash(hash),
      };
      navigate(next, opts);
    },
    [navigate],
  );

  const linkProps = useCallback(
    (next: AppRoute, opts?: { replace?: boolean }): RouterLinkProps => ({
      href: buildAppUrl(next),
      onClick: (e: MouseEvent<HTMLAnchorElement>) => {
        if (isModifiedClick(e)) return;
        e.preventDefault();
        navigate(next, opts);
      },
    }),
    [navigate],
  );

  return { route, externalHashSeq, navigate, setHash, linkProps };
}

export function useScrollToElement(
  elementId: string | null,
  triggerKey: number | string,
): void {
  const lastTriggerRef = useRef<string | null>(null);

  useEffect(() => {
    if (!elementId || !triggerKey) return;
    const key = `${triggerKey}:${elementId}`;
    if (lastTriggerRef.current === key) return;
    lastTriggerRef.current = key;

    const id = elementId;
    const raf = window.requestAnimationFrame(() => {
      const el = document.getElementById(id);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [elementId, triggerKey]);
}
