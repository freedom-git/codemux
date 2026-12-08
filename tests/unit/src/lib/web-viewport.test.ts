import { afterEach, describe, expect, it, vi } from "vitest";
import { initWebViewport, measureWebViewport } from "../../../../src/lib/web-viewport";

function createMockDom(options?: {
  electron?: boolean;
  innerHeight?: number;
  innerWidth?: number;
  clientHeight?: number;
  viewportHeight?: number;
  viewportWidth?: number;
  offsetTop?: number;
  offsetLeft?: number;
  scale?: number;
  scrollY?: number;
}) {
  const classes = new Set<string>();
  const styleProps = new Map<string, string>();

  const classList = {
    add: (cls: string) => { classes.add(cls); },
    remove: (cls: string) => { classes.delete(cls); },
    contains: (cls: string) => classes.has(cls),
    toggle: (cls: string, force?: boolean) => {
      const next = force ?? !classes.has(cls);
      if (next) classes.add(cls);
      else classes.delete(cls);
      return next;
    },
  };

  const viewportTarget = new EventTarget();
  const visualViewport = Object.assign(viewportTarget, {
    width: options?.viewportWidth ?? options?.innerWidth ?? 393,
    height: options?.viewportHeight ?? options?.innerHeight ?? 793,
    offsetTop: options?.offsetTop ?? 0,
    offsetLeft: options?.offsetLeft ?? 0,
    pageTop: options?.offsetTop ?? 0,
    pageLeft: options?.offsetLeft ?? 0,
    scale: options?.scale ?? 1,
    onresize: null,
    onscroll: null,
  }) as unknown as VisualViewport;

  const docTarget = new EventTarget();
  const doc = Object.assign(docTarget, {
    activeElement: null as Element | null,
    documentElement: {
      clientHeight: options?.clientHeight ?? options?.innerHeight ?? 793,
      classList,
      style: {
        setProperty: (key: string, val: string) => { styleProps.set(key, val); },
        getPropertyValue: (key: string) => styleProps.get(key) ?? "",
      },
    },
  }) as unknown as Document;

  const winTarget = new EventTarget();
  const win = Object.assign(winTarget, {
    innerWidth: options?.innerWidth ?? 393,
    innerHeight: options?.innerHeight ?? 793,
    scrollX: 0,
    scrollY: options?.scrollY ?? 0,
    visualViewport,
    scrollTo: vi.fn((x: number, y: number) => {
      win.scrollX = x;
      win.scrollY = y;
    }),
    requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }),
    cancelAnimationFrame: vi.fn(),
  }) as unknown as Window & {
    scrollX: number;
    scrollY: number;
    visualViewport: {
      width: number;
      height: number;
      offsetTop: number;
      offsetLeft: number;
      scale: number;
      dispatchEvent: (e: Event) => boolean;
    };
  };

  if (options?.electron) {
    (globalThis as Record<string, unknown>).window = { electronAPI: {} };
  } else {
    delete (globalThis as Record<string, unknown>).window;
  }

  return { win, doc, classes, styleProps };
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).window;
  vi.useRealTimers();
});

describe("initWebViewport", () => {
  it("skips web-client lock inside Electron BrowserWindow", () => {
    const { win, doc, classes, styleProps } = createMockDom({ electron: true });
    const dispose = initWebViewport(win, doc);

    expect(classes.has("web-client")).toBe(false);
    expect(styleProps.size).toBe(0);
    dispose();
  });

  it("applies live visualViewport dimensions, resets stray document scroll, and tracks keyboard offset", () => {
    const { win, doc, classes, styleProps } = createMockDom({
      innerHeight: 793,
      clientHeight: 793,
      viewportHeight: 793,
      scrollY: 54,
    });

    const dispose = initWebViewport(win, doc);
    expect(classes.has("web-client")).toBe(true);
    expect(win.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(win.scrollY).toBe(0);
    expect(styleProps.get("--web-viewport-height")).toBe("793px");
    expect(styleProps.get("--web-viewport-offset-top")).toBe("0px");
    expect(classes.has("web-keyboard-open")).toBe(false);

    // Simulate focusing textarea and opening iOS keyboard (height shrinks + visualViewport pans)
    Object.assign(doc, {
      activeElement: { tagName: "TEXTAREA", readOnly: false, disabled: false },
    });
    win.visualViewport.height = 457;
    win.visualViewport.offsetTop = 260;
    win.visualViewport.dispatchEvent(new Event("resize"));

    expect(styleProps.get("--web-viewport-height")).toBe("457px");
    expect(styleProps.get("--web-viewport-offset-top")).toBe("260px");
    expect(classes.has("web-keyboard-open")).toBe(true);

    // Simulate keyboard dismissal via focusout settle ticks
    vi.useFakeTimers();
    Object.assign(doc, { activeElement: null });
    doc.dispatchEvent(new Event("focusout"));
    win.visualViewport.height = 793;
    win.visualViewport.offsetTop = 0;
    vi.advanceTimersByTime(350);

    expect(styleProps.get("--web-viewport-height")).toBe("793px");
    expect(styleProps.get("--web-viewport-offset-top")).toBe("0px");
    expect(classes.has("web-keyboard-open")).toBe(false);
    dispose();
  });

  it("tolerates minor scale float jitter while avoiding scroll fights during pinch zoom", () => {
    const { win, doc, styleProps } = createMockDom({
      viewportHeight: 793,
      scale: 1.004,
      scrollY: 20,
    });

    const dispose = initWebViewport(win, doc);
    expect(win.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(styleProps.get("--web-viewport-height")).toBe("793px");

    // Genuine pinch-zoom (>1.01): should pause scrollTo and CSS updates
    (win.scrollTo as ReturnType<typeof vi.fn>).mockClear();
    win.visualViewport.scale = 1.5;
    win.visualViewport.height = 528;
    win.scrollY = 120;
    expect(measureWebViewport(win, doc).pinchZoomed).toBe(true);
    win.visualViewport.dispatchEvent(new Event("scroll"));

    expect(win.scrollTo).not.toHaveBeenCalled();
    expect(styleProps.get("--web-viewport-height")).toBe("793px");
    dispose();
  });
});
