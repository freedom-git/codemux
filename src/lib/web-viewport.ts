import { isElectron } from "./platform";

export interface WebViewportMetrics {
  width: number;
  height: number;
  offsetTop: number;
  offsetLeft: number;
  keyboardOpen: boolean;
  pinchZoomed: boolean;
}

const PINCH_SCALE_EPSILON = 0.01;
const KEYBOARD_HEIGHT_THRESHOLD_PX = 120;
const SETTLE_DELAYS_MS = [120, 320] as const;

function isEditableElement(element: Element | null | undefined): boolean {
  if (!element) return false;
  const tagName = element.tagName?.toUpperCase();
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
    return !(element as HTMLInputElement).readOnly && !(element as HTMLInputElement).disabled;
  }
  return Boolean((element as HTMLElement).isContentEditable);
}

export function measureWebViewport(win: Window, doc: Document): WebViewportMetrics {
  const viewport = win.visualViewport;
  if (viewport && Math.abs(viewport.scale - 1) > PINCH_SCALE_EPSILON) {
    return {
      width: viewport.width,
      height: viewport.height,
      offsetTop: Math.max(0, viewport.offsetTop),
      offsetLeft: Math.max(0, viewport.offsetLeft),
      keyboardOpen: false,
      pinchZoomed: true,
    };
  }

  const height = viewport ? viewport.height : win.innerHeight;
  const width = viewport ? viewport.width : win.innerWidth;
  const offsetTop = viewport ? Math.max(0, viewport.offsetTop) : 0;
  const offsetLeft = viewport ? Math.max(0, viewport.offsetLeft) : 0;
  const layoutHeight = Math.max(doc.documentElement?.clientHeight ?? 0, win.innerHeight ?? 0);
  const keyboardOpen =
    isEditableElement(doc.activeElement) && layoutHeight - height > KEYBOARD_HEIGHT_THRESHOLD_PX;

  return {
    width,
    height,
    offsetTop,
    offsetLeft,
    keyboardOpen,
    pinchZoomed: false,
  };
}

export function applyWebViewport(win: Window, doc: Document): boolean {
  const metrics = measureWebViewport(win, doc);
  if (metrics.pinchZoomed) return false;

  const hadDocumentScroll = win.scrollY !== 0 || win.scrollX !== 0;
  if (hadDocumentScroll) {
    win.scrollTo(0, 0);
  }

  // Re-measure after resetting document scroll in case synchronous layout updated offsetTop.
  const settled = hadDocumentScroll ? measureWebViewport(win, doc) : metrics;
  const rootStyle = doc.documentElement.style;
  rootStyle.setProperty("--web-viewport-height", `${settled.height}px`);
  rootStyle.setProperty("--web-viewport-width", `${settled.width}px`);
  rootStyle.setProperty("--web-viewport-offset-top", `${settled.offsetTop}px`);
  rootStyle.setProperty("--web-viewport-offset-left", `${settled.offsetLeft}px`);
  rootStyle.setProperty("--web-viewport-offset", `${settled.offsetTop}px`);
  doc.documentElement.classList.toggle("web-keyboard-open", settled.keyboardOpen);
  return hadDocumentScroll;
}

/**
 * Locks the Web / PWA root container to the live visualViewport so mobile
 * browser chrome, iOS status bars, and on-screen keyboards never clip the
 * bottom composer or push the 40px top menu bar off-screen.
 *
 * No-op inside Electron BrowserWindow shells.
 */
export function initWebViewport(
  win: Window | undefined = typeof window !== "undefined" ? window : undefined,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
  options?: { force?: boolean },
): () => void {
  if (!win || !doc) return () => {};
  if (!options?.force && isElectron()) return () => {};

  doc.documentElement.classList.add("web-client");

  let rafId: number | null = null;
  const timerIds = new Set<ReturnType<typeof setTimeout>>();

  const clearScheduled = () => {
    if (rafId !== null && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    for (const id of timerIds) clearTimeout(id);
    timerIds.clear();
  };

  const sync = () => {
    const hadScroll = applyWebViewport(win, doc);
    if (hadScroll && rafId === null && typeof win.requestAnimationFrame === "function") {
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        applyWebViewport(win, doc);
      });
    }
  };

  const syncWithSettle = () => {
    clearScheduled();
    sync();
    if (typeof win.requestAnimationFrame === "function") {
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        applyWebViewport(win, doc);
      });
    }
    for (const delay of SETTLE_DELAYS_MS) {
      const id = setTimeout(() => {
        timerIds.delete(id);
        applyWebViewport(win, doc);
      }, delay);
      timerIds.add(id);
    }
  };

  sync();

  const viewport = win.visualViewport;
  viewport?.addEventListener("resize", sync);
  viewport?.addEventListener("scroll", sync);
  win.addEventListener("resize", sync);
  win.addEventListener("scroll", sync, { passive: true });
  win.addEventListener("orientationchange", syncWithSettle);
  win.addEventListener("pageshow", syncWithSettle);
  doc.addEventListener("focusin", syncWithSettle);
  doc.addEventListener("focusout", syncWithSettle);

  return () => {
    clearScheduled();
    viewport?.removeEventListener("resize", sync);
    viewport?.removeEventListener("scroll", sync);
    win.removeEventListener("resize", sync);
    win.removeEventListener("scroll", sync);
    win.removeEventListener("orientationchange", syncWithSettle);
    win.removeEventListener("pageshow", syncWithSettle);
    doc.removeEventListener("focusin", syncWithSettle);
    doc.removeEventListener("focusout", syncWithSettle);
  };
}
