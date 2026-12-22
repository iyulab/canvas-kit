import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { CanvasKitRenderer, Scene, IDENTITY_TRANSFORM, viewToScene, fitTransform, zoomAt, sceneHasMotion } from '@canvas-kit/core';
import type { Transform, OverlayItem, Point, Rect, Size } from '@canvas-kit/core';

const DEFAULT_MIN_SCALE = 0.1;
const DEFAULT_MAX_SCALE = 10;
// wheel deltaY -> zoom factor. Negative deltaY (scroll up) zooms in.
const ZOOM_SENSITIVITY = 0.001;
// How long the line saying how to zoom stays, after the wheel scrolls past a viewer that zooms only with a modifier.
const WHEEL_HINT_MS = 1500;
// 이 거리(CSS px) 안에서 눌렀다 떼면 탭, 넘으면 팬.
const DEFAULT_TAP_THRESHOLD = 4;
// Keyboard: an arrow press pans this far (CSS px), Shift multiplies it; +/- zoom by this factor.
const KEY_PAN_STEP = 40;
const KEY_PAN_FAST = 4;
const KEY_ZOOM_STEP = 1.25;
const KEY_PAN: Record<string, [number, number]> = {
  ArrowLeft: [1, 0],
  ArrowRight: [-1, 0],
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
};
const KEY_SHORTCUTS = 'ArrowLeft ArrowRight ArrowUp ArrowDown Plus = -';
// The aim mark: a cross with an open middle (so the point it names stays visible), centred in a 28 px box.
const AIM_SIZE = 28;
const AIM_PATH = 'M14 2v8M14 18v8M2 14h8M18 14h8';
// 오버레이 아이템 DOM 표식 — 그 위에서 시작한 포인터는 탭으로 보고하지 않는다(아이템 몫).
const OVERLAY_ATTRIBUTE = 'data-ck-overlay';

// OverlayItem은 위치/크기만 core에서 정의한다 — 실제로 무엇을 그릴지(content)는
// UI 프레임워크에 의존하므로 여기(viewer)에서 React 노드로 확장한다.
export interface ViewerOverlayItem extends OverlayItem {
  content: React.ReactNode;
  /**
   * Whether the item takes the pointer. Default `true`: presses on it are its own — a button, a
   * widget with a tooltip — and not reported as taps. `false` for content that is only shown (a
   * drawing laid under the scene, a label, a watermark, a heatmap): the pointer passes through it,
   * so a press on it is the viewer's — a tap, the start of a pan — as if it were not there.
   */
  interactive?: boolean;
  /**
   * With the viewer's `cullOverlays`, `false` keeps this item rendered wherever it is — for content that must not be
   * torn down and built again as the view moves (a frame that holds state, a video that is playing). Default `true`.
   */
  cull?: boolean;
  /**
   * With the viewer's `summarizeOverlays`, what this item is drawn as on the canvas when there are too many items in the
   * view to keep each as page content: a point. Without it the item always stays page content.
   */
  summary?: OverlaySummary;
}

/**
 * A point on the canvas standing for an overlay item. `color` is a resolved color (`#rrggbb`, `rgb(...)`) — a canvas
 * cannot read a CSS variable.
 */
export interface OverlaySummary {
  shape: 'dot' | 'ring' | 'pin';
  color: string;
  /** A ring around the point, so an item that calls for attention still does when it is drawn small and still. */
  halo?: boolean;
  /**
   * A dashed, dotted or double ring close around the point, in `color` (a resolved color, as above) of its own — a second channel for
   * what the point's own color does not say (a value that is not current), so the two are never the same point.
   */
  edge?: { dash: 'dashed' | 'dotted' | 'double'; color: string };
}

export type { Transform };

/** A press and release that stayed within `tapThreshold` — i.e. not a pan. */
export interface ViewerTapEvent {
  /** The tapped point in scene coordinates, under the transform at the time of the tap. */
  scene: Point;
  /** The tapped point in client (viewport) coordinates, as on the DOM event (for a keyboard tap, the middle of the viewer). */
  client: Point;
  button: number;
  /** The DOM `pointerType` of a press (`"mouse"`, `"touch"`, `"pen"`), or `"keyboard"` for a tap made with Enter or Space. */
  pointerType: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

export interface FitToRectOptions {
  /** Space (CSS px) kept clear on every side of the rect. Default 0. */
  padding?: number;
  /**
   * Upper bound on the fitted scale for this call, within the viewer's own `minScale`/`maxScale` —
   * e.g. `1` shrinks a large rect to fit but never magnifies a small one past its natural size.
   */
  maxScale?: number;
}

export interface ViewerHandle {
  /**
   * Fits a scene rect into the current viewport (centered, `minScale`/`maxScale` respected) and
   * reports the result through `onTransformChange` — in uncontrolled mode the viewer also adopts it.
   * Called while a container-sized viewer is still unmeasured, the fit is held and applied once the
   * viewport has a size.
   */
  fitToRect(rect: Rect, options?: FitToRectOptions): void;
}

export interface ViewerProps {
  /**
   * Viewport size in CSS px. Omit either to follow the container's size along that axis — the
   * viewer then fills its parent (`100%`) and tracks resizes, keeping the transform as-is.
   */
  width?: number;
  height?: number;
  scene?: Scene;
  /**
   * 뷰의 pan/zoom 상태를 지정하면 controlled 모드로 동작한다 — Viewer는 자체적으로 이 값을
   * 바꾸지 않고, 상호작용으로 계산된 다음 값을 `onTransformChange`로만 보고한다. 생략하면
   * uncontrolled 모드로 동작해 Viewer가 내부 상태(초기값 identity)를 직접 소유·갱신한다.
   */
  transform?: Transform;
  /** transform이 바뀔 때(휠/드래그 상호작용 결과) 호출된다. controlled/uncontrolled 모두에서 호출됨. */
  onTransformChange?: (transform: Transform) => void;
  /**
   * Called with the viewport size (CSS px) once it is known and whenever it changes — for a
   * container-sized viewer, each time the container resizes. With it a controlling owner can keep
   * a rect fitted (`fitTransform`) as the viewport changes, for as long as it wants to.
   */
  onViewportResize?: (size: Size) => void;
  /**
   * What the wheel does over the viewer. `"zoom"` (the default): it zooms, and the page under the viewer does not
   * scroll. `"modified"`: it zooms only with Ctrl or ⌘ held (a trackpad pinch is one), and otherwise scrolls the page
   * as if the viewer were not there — for a viewer placed in a page that scrolls, where a wheel turned to scroll past
   * it should not get caught zooming it (the "cooperative" gestures of embedded maps). Drag and the keys still pan
   * and zoom.
   */
  wheel?: 'zoom' | 'modified';
  /**
   * With `wheel: "modified"`, the line shown briefly over the viewer when the wheel scrolls past it unmodified.
   * Default "Ctrl + scroll to zoom" ("⌘ + scroll to zoom" on a Mac).
   */
  wheelHint?: string;
  /** 휠 줌의 최소/최대 배율. 기본 0.1~10. `fitToRect`도 이 범위를 따른다. */
  minScale?: number;
  maxScale?: number;
  /**
   * 씬 좌표에 위치를 가진 DOM 콘텐츠(예: 데이터 바인딩 위젯) 목록. 각 아이템은
   * `transform`에 맞춰 캔버스와 동일한 좌표계로 pan/zoom된다.
   */
  overlays?: ViewerOverlayItem[];
  /**
   * Leaves out the overlay items that are well outside the view, so a scene with thousands of them stays smooth to pan,
   * zoom and update: only the items in view and a margin around it are in the page, the rest are not rendered at all
   * (their content is built again when they come into the margin). Off by default — an item outside the view is then
   * still in the page for a screen reader and the Tab key; with this on it is not until the view reaches it.
   *
   * `margin` is how far beyond the view an item is kept, as a fraction of the viewport size (default 0.5, so a pan of up
   * to half a view shows no gap). An item with `cull: false`, and the item that holds the focus, are always kept.
   * Nothing is left out until the viewport has a size.
   */
  cullOverlays?: boolean | { margin?: number };
  /**
   * Draws the items that have a `summary` as points on the canvas instead of as page content once there are too many
   * of them in the view — a page of thousands of boxes pans and zooms slowly however light each one is, a canvas of
   * thousands of points does not. `above` is how many such items in the view (and its margin) turns it on (default 500);
   * it turns off again below 0.8 × `above`, so a view at the edge does not flicker between the two. Off by default.
   *
   * While items are drawn as points they take no pointer, no focus and no tooltip, and a screen reader does not meet
   * them (one status line, `summaryLabel`, says so) — zoom in far enough to bring the count down and they are page
   * content again. An item without a `summary`, one with `cull: false`, and the item that holds the focus are never
   * summarized.
   */
  summarizeOverlays?: boolean | { above?: number };
  /** The line a screen reader is given while items are drawn as points. Default "N items are shown as a summary — zoom in to read them". */
  summaryLabel?: (count: number) => string;
  /**
   * Called when the pointer is pressed and released without moving past `tapThreshold`.
   * Presses that start on an overlay item are left to that item and not reported here — unless the
   * item is display-only (`interactive: false`).
   *
   * Also called from the keyboard, so a selection made by tapping is open to someone who cannot use a
   * pointer: with the viewer itself focused, Enter or Space taps the point at the middle of the viewport
   * (`pointerType: "keyboard"`), and the arrow keys and +/- move and zoom the scene under it. While
   * the keyboard is in use a small aim mark is drawn at that point (`--ck-viewer-aim`,
   * `--ck-viewer-aim-halo`). Shift, and Ctrl or ⌘ with Enter, are carried as they are on a click; a held
   * key taps once. Without `onTap` none of this is active and the keys are left to the page.
   */
  onTap?: (event: ViewerTapEvent) => void;
  /** Movement (CSS px) below which a press counts as a tap rather than a pan. Default 4. */
  tapThreshold?: number;
  /**
   * Applied to the container. The viewer's chrome reads `--ck-viewer-border` (default
   * `1px solid #ccc`) and `--ck-viewer-background` (default `transparent`), so a theme can
   * restyle it through those custom properties.
   */
  className?: string;
  style?: React.CSSProperties;
  /**
   * Accessible name of the viewer. It is focusable: the arrow keys pan (Shift for a larger step) and
   * `+`/`-` zoom around the middle, the keyboard counterparts of drag and wheel. Default "Canvas".
   */
  ariaLabel?: string;
}

// One overlay item's box. Memoized on the item, so a pan or zoom — which re-renders the viewer for its new transform —
// does not rebuild and re-diff the box of every item: the layer's own transform is what moves them.
const OverlayBox = memo(function OverlayBox({
  overlay,
  onFocusItem,
}: {
  overlay: ViewerOverlayItem;
  onFocusItem?: (id: string | null) => void;
}) {
  const interactive = overlay.interactive ?? true;
  return (
    <div
      data-testid={`overlay-${overlay.id}`}
      // Only an interactive item claims the presses that start on it; a display-only one is
      // also unmarked, so a press its content does receive still counts as the viewer's.
      {...(interactive && { [OVERLAY_ATTRIBUTE]: '' })}
      style={{
        position: 'absolute',
        left: overlay.x,
        top: overlay.y,
        width: overlay.width,
        height: overlay.height,
        pointerEvents: interactive ? 'auto' : 'none',
      }}
      // Said only when items are left out by position, to keep the one that holds the focus.
      {...(onFocusItem && {
        onFocus: () => onFocusItem(overlay.id),
        onBlur: (e: React.FocusEvent<HTMLDivElement>) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocusItem(null);
        },
      })}
    >
      {overlay.content}
    </div>
  );
});

function sameItems(a: ViewerOverlayItem[], b: ViewerOverlayItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// The boxes of a list of items. Memoized on the list's items, so the viewer re-rendering for a new transform — with the
// same `overlays`, or a list of the same items — costs nothing per item.
const OverlayList = memo(
  function OverlayList({
    overlays,
    onFocusItem,
  }: {
    overlays: ViewerOverlayItem[];
    onFocusItem?: (id: string | null) => void;
  }) {
    return (
      <>
        {overlays.map(overlay => (
          <OverlayBox key={overlay.id} overlay={overlay} onFocusItem={onFocusItem} />
        ))}
      </>
    );
  },
  (prev, next) => prev.onFocusItem === next.onFocusItem && sameItems(prev.overlays, next.overlays)
);

const DEFAULT_CULL_MARGIN = 0.5;

/** The items that are in the view or within `margin` (a fraction of the viewport) of it, plus the ones that opt out. */
function itemsNearView(
  overlays: ViewerOverlayItem[],
  transform: Transform,
  size: Size,
  margin: number,
  keptId: string | null
): ViewerOverlayItem[] {
  const scale = transform.scale;
  if (!(scale > 0) || !(size.width > 0) || !(size.height > 0)) return overlays;
  const reachX = (size.width * margin) / scale;
  const reachY = (size.height * margin) / scale;
  const left = -transform.x / scale - reachX;
  const top = -transform.y / scale - reachY;
  const right = (size.width - transform.x) / scale + reachX;
  const bottom = (size.height - transform.y) / scale + reachY;
  return overlays.filter(
    o =>
      o.cull === false ||
      o.id === keptId ||
      (o.x + o.width >= left && o.x <= right && o.y + o.height >= top && o.y <= bottom)
  );
}

const NO_OVERLAYS: ViewerOverlayItem[] = [];

const DEFAULT_SUMMARY_ABOVE = 500;
// Summarizing stops below this fraction of the count that started it.
const SUMMARY_RELEASE = 0.8;
// A point is never drawn smaller than this (CSS px) — a far view still shows where things are.
const SUMMARY_MIN_PX = 3;

const VISUALLY_HIDDEN: React.CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
};

function defaultSummaryLabel(count: number): string {
  return `${count} items are shown as a summary — zoom in to read them`;
}

/** Draws the items' summaries on a canvas laid over the whole viewport, under the same transform as the scene. */
function drawSummaries(canvas: HTMLCanvasElement, items: ViewerOverlayItem[], transform: Transform, ratio: number): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const item of items) {
    const summary = item.summary;
    if (!summary) continue;
    const radius = (Math.max(SUMMARY_MIN_PX, Math.min(item.width, item.height) * transform.scale) / 2) * ratio;
    const cx = ((item.x + item.width / 2) * transform.scale + transform.x) * ratio;
    const cy = ((item.y + item.height / 2) * transform.scale + transform.y) * ratio;
    ctx.fillStyle = summary.color;
    ctx.strokeStyle = summary.color;
    // The edge is sized in screen pixels, not as a fraction of the point: a point of 6 or 7 px (a far view of a crowd) would
    // otherwise get a hairline ring hugging it, where a dash, a dot and a double rule are one blur. A ring keeps clear air
    // around the point and a line no thinner than 1.75 px, so the three forms stay three.
    let edgeReach = 0;
    if (summary.edge) {
      const width = Math.max(1.75 * ratio, radius * 0.22);
      const gap = Math.max(radius * 0.3, 2 * ratio);
      ctx.strokeStyle = summary.edge.color;
      ctx.lineWidth = width;
      if (summary.edge.dash === 'double') {
        // Two solid rings with air between them: a line style the other two cannot be mistaken for.
        const line = Math.max(1.25 * ratio, width * 0.6);
        ctx.lineWidth = line;
        for (const reach of [gap, gap + line * 2]) {
          ctx.beginPath();
          ctx.arc(cx, cy, radius + reach, 0, Math.PI * 2);
          ctx.stroke();
        }
        edgeReach = gap + line * 2 + line / 2;
      } else {
        ctx.setLineDash(summary.edge.dash === 'dotted' ? [width, width * 1.5] : [width * 3.2, width * 1.8]);
        ctx.beginPath();
        ctx.arc(cx, cy, radius + gap + width / 2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        edgeReach = gap + width;
      }
      ctx.strokeStyle = summary.color;
    }
    if (summary.halo) {
      // Outside the edge, where there is one: the halo is the further ring.
      const haloWidth = Math.max(1.5, radius * 0.45);
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = haloWidth;
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(radius * 1.7, radius + edgeReach + haloWidth / 2 + ratio), 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    if (summary.shape === 'pin') {
      // A drop pointing down, its tip at the foot of the item's box: a circle of 1/√2 of the item's radius (the square a pin is
      // drawn from, turned a quarter of a half-turn, is as wide as the box across its corners) and the tip at the foot of its two tangents.
      const r = radius * Math.SQRT1_2;
      ctx.moveTo(cx, cy + r * Math.SQRT2);
      ctx.lineTo(cx + r * Math.SQRT1_2, cy + r * Math.SQRT1_2);
      ctx.arc(cx, cy, r, Math.PI / 4, (3 * Math.PI) / 4, true);
      ctx.closePath();
      ctx.fill();
    } else if (summary.shape === 'ring') {
      ctx.lineWidth = Math.max(1, radius * 0.45);
      ctx.arc(cx, cy, Math.max(0.5, radius - ctx.lineWidth / 2), 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

// A scene with moving dashes is redrawn this often (milliseconds): 20 frames a second is smooth for a dash and costs a
// fraction of a full-rate redraw of a board with a large background.
const MOTION_FRAME_MS = 50;

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// 서버 렌더링에서는 layout effect가 돌지 않고 React 18이 경고한다 — 브라우저에서만 layout effect.
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function readPixelRatio(): number {
  return typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
}

// 창이 다른 배율의 모니터로 옮겨지거나 브라우저 줌이 바뀌면 devicePixelRatio가 달라진다 —
// 현재 값에 대한 resolution 미디어 쿼리가 깨지는 순간을 듣고 다시 구독한다.
function useDevicePixelRatio(): number {
  const [ratio, setRatio] = useState(readPixelRatio);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(`(resolution: ${ratio}dppx)`);
    const update = () => setRatio(readPixelRatio());
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, [ratio]);
  return ratio;
}

// width/height 중 생략된 축은 컨테이너 크기를 따른다.
function useViewportSize(
  containerRef: React.RefObject<HTMLDivElement | null>,
  width: number | undefined,
  height: number | undefined
): { width: number; height: number } {
  const followsContainer = width === undefined || height === undefined;
  const [measured, setMeasured] = useState({ width: 0, height: 0 });

  useIsomorphicLayoutEffect(() => {
    const element = containerRef.current;
    if (!followsContainer || !element) return;
    setMeasured({ width: element.clientWidth, height: element.clientHeight });
    // A page being printed is laid out at the paper's size in the middle of printing, and the page is taken before a ResizeObserver
    // callback or a render scheduled from it has run — a viewer sized by its container would print at the size of the screen it was
    // on. The print media starting and ending is the moment the container has the new size; measure it and draw in the same turn.
    const print = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('print') : null;
    const measureNow = () => flushSync(() => setMeasured({ width: element.clientWidth, height: element.clientHeight }));
    print?.addEventListener?.('change', measureNow);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      const box = entries[entries.length - 1]?.contentRect;
      if (box) setMeasured({ width: box.width, height: box.height });
    });
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      print?.removeEventListener?.('change', measureNow);
    };
  }, [containerRef, followsContainer]);

  return { width: width ?? measured.width, height: height ?? measured.height };
}

interface PointerState {
  pointerId: number;
  startX: number;
  startY: number;
  startTransform: Transform;
  panning: boolean;
  startedOnOverlay: boolean;
}

interface PinchState {
  startDistance: number;
  /** The midpoint between the two pointers when the pinch began, in client coordinates. */
  startMid: Point;
  startTransform: Transform;
}

/** Follows a pointer outside the element, where the browser can. It throws for a pointer that is no longer down (or one a
 *  script made up), and following it is a help, not a condition: the gesture goes on without it. */
function capturePointer(element: Element, pointerId: number): void {
  try {
    element.setPointerCapture?.(pointerId);
  } catch (error) {
    if ((error as { name?: string }).name !== 'NotFoundError') throw error;
  }
}

function midAndDistance(points: Iterable<Point>): { mid: Point; distance: number } {
  const [a, b] = [...points];
  return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) };
}

export const Viewer = forwardRef<ViewerHandle, ViewerProps>(function Viewer(
  {
    width: widthProp,
    height: heightProp,
    scene,
    transform: controlledTransform,
    onTransformChange,
    onViewportResize,
    minScale = DEFAULT_MIN_SCALE,
    maxScale = DEFAULT_MAX_SCALE,
    overlays = NO_OVERLAYS,
    cullOverlays = false,
    summarizeOverlays = false,
    summaryLabel = defaultSummaryLabel,
    onTap,
    tapThreshold = DEFAULT_TAP_THRESHOLD,
    className,
    style,
    ariaLabel = 'Canvas',
    wheel = 'zoom',
    wheelHint,
  },
  ref
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isControlled = controlledTransform !== undefined;
  const [internalTransform, setInternalTransform] = useState<Transform>(
    controlledTransform ?? IDENTITY_TRANSFORM
  );
  const transform = isControlled ? controlledTransform! : internalTransform;
  const { width, height } = useViewportSize(containerRef, widthProp, heightProp);
  // The latest callback, kept current after each commit — written in an effect, never during
  // render, so a render React throws away cannot leave a callback behind.
  const onViewportResizeRef = useRef(onViewportResize);
  useLayoutEffect(() => {
    onViewportResizeRef.current = onViewportResize;
  });
  useEffect(() => {
    if (width > 0 && height > 0) onViewportResizeRef.current?.({ width, height });
  }, [width, height]);
  const pixelRatio = useDevicePixelRatio();
  // The item that holds the focus is kept even when its place is outside the view — culling must not take the focus away.
  const [focusedItem, setFocusedItem] = useState<string | null>(null);
  const culling = cullOverlays !== false;
  const cullMargin = typeof cullOverlays === 'object' ? (cullOverlays.margin ?? DEFAULT_CULL_MARGIN) : DEFAULT_CULL_MARGIN;
  const nearView = culling
    ? itemsNearView(overlays, transform, { width, height }, cullMargin, focusedItem)
    : overlays;

  // Too many summarizable items in the view -> they are drawn as points and leave the page. The count is of the ones in
  // (and a margin around) the view even when culling is off; the switch has a lower way back than in (see SUMMARY_RELEASE).
  const summaryOn = summarizeOverlays !== false;
  const summaryAbove = typeof summarizeOverlays === 'object' ? (summarizeOverlays.above ?? DEFAULT_SUMMARY_ABOVE) : DEFAULT_SUMMARY_ABOVE;
  const [summarized, setSummarized] = useState(false);
  let rendered = nearView;
  let summaryItems = NO_OVERLAYS;
  if (summaryOn && width > 0 && height > 0) {
    const candidates = nearView.filter(o => o.summary !== undefined && o.cull !== false && o.id !== focusedItem);
    const inView = culling ? candidates.length : itemsNearView(candidates, transform, { width, height }, cullMargin, null).length;
    // On above `above`; once on, off only below 0.8 × `above`.
    const summarizing = summarized ? inView >= summaryAbove * SUMMARY_RELEASE : inView > summaryAbove;
    if (summarizing !== summarized) setSummarized(summarizing);
    if (summarizing) {
      summaryItems = candidates;
      const gone = new Set(candidates);
      rendered = nearView.filter(o => !gone.has(o));
    }
  }

  // 누른 시점의 포인터 위치·transform과 팬 진입 여부 (렌더를 유발하지 않아야 함)
  const pointerStateRef = useRef<PointerState | null>(null);
  // Touch and pen pointers that are down (a mouse is one pointer by nature, and one that leaves the window can miss its
  // release — it never joins a pinch). A second one down starts a pinch: two fingers zoom around the point between them
  // and pan with it, and the press that was a pan or a tap is neither.
  const touchPointsRef = useRef<Map<number, Point>>(new Map());
  const pinchRef = useRef<PinchState | null>(null);

  useEffect(() => {
    if (canvasRef.current && scene) {
      // 캔버스 백킹 스토어는 장치 픽셀 단위 — 뷰 transform(CSS px)을 같은 비율로 키워 그린다.
      const renderTransform =
        pixelRatio === 1
          ? transform
          : { x: transform.x * pixelRatio, y: transform.y * pixelRatio, scale: transform.scale * pixelRatio };
      // 이미지가 아직 로딩 중이면 이번 프레임엔 그려지지 않는다 — 로딩이 끝나면 같은 renderer
      // 인스턴스로 다시 한번 그려서 반영한다(별도 React 상태 없이, canvas만 갱신).
      let clock = 0;
      const canvas = canvasRef.current;
      const renderer: CanvasKitRenderer = new CanvasKitRenderer(canvas, {
        // A scene still — or not yet moving — is drawn with no time; one in motion keeps its place in it.
        onImageLoad: () => (clock > 0 ? renderer.render(scene, renderTransform, clock) : renderer.render(scene, renderTransform)),
      });
      renderer.render(scene, renderTransform);
      // Dashes that flow (`Shape.dashFlow`) move: the scene is redrawn on a clock, a frame every MOTION_FRAME_MS — only
      // while it is on screen, and never for a reader who asks for less motion (the dashes then stand still).
      if (!sceneHasMotion(scene) || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') return;
      let frame = 0;
      let last = -Infinity;
      let visible = true;
      const tick = (now: number) => {
        frame = requestAnimationFrame(tick);
        if (!visible || now - last < MOTION_FRAME_MS) return;
        last = now;
        clock = now;
        renderer.render(scene, renderTransform, now);
      };
      frame = requestAnimationFrame(tick);
      const observer =
        typeof IntersectionObserver === 'function'
          ? new IntersectionObserver(entries => {
              visible = entries[entries.length - 1]?.isIntersecting !== false;
            })
          : undefined;
      observer?.observe(canvas);
      return () => {
        cancelAnimationFrame(frame);
        observer?.disconnect();
      };
    }
  }, [scene, width, height, pixelRatio, transform]);

  const summaryCanvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (summaryCanvasRef.current) drawSummaries(summaryCanvasRef.current, summaryItems, transform, pixelRatio);
  }, [summaryItems, width, height, pixelRatio, transform]);

  const applyTransform = useCallback(
    (next: Transform) => {
      if (!isControlled) {
        setInternalTransform(next);
      }
      onTransformChange?.(next);
    },
    [isControlled, onTransformChange]
  );

  // A fit asked for before the container has been measured (0 on either axis — e.g. from a parent's
  // mount effect, which runs before the measured size has rendered) has nothing to fit into yet; it
  // waits here and is applied once, as soon as the viewport has a size.
  const pendingFitRef = useRef<{ rect: Rect; options: FitToRectOptions } | null>(null);

  const fit = useCallback(
    (rect: Rect, options: FitToRectOptions) => {
      const fitMaxScale = Math.max(minScale, Math.min(options.maxScale ?? maxScale, maxScale));
      applyTransform(fitTransform({ width, height }, rect, { padding: options.padding, minScale, maxScale: fitMaxScale }));
    },
    [width, height, minScale, maxScale, applyTransform]
  );

  useIsomorphicLayoutEffect(() => {
    const pending = pendingFitRef.current;
    if (!pending || width <= 0 || height <= 0) return;
    pendingFitRef.current = null;
    fit(pending.rect, pending.options);
  }, [width, height, fit]);

  useImperativeHandle(
    ref,
    () => ({
      fitToRect(rect, options = {}) {
        if (width <= 0 || height <= 0) {
          pendingFitRef.current = { rect, options };
          return;
        }
        pendingFitRef.current = null;
        fit(rect, options);
      },
    }),
    [width, height, fit]
  );

  // The wheel is listened to natively, not through React: React's wheel listener is passive, so it could not keep the
  // page from scrolling while the wheel zooms the viewer, nor the browser from zooming the page on Ctrl + wheel.
  const [hinting, setHinting] = useState(false);
  const handleWheel = (e: WheelEvent) => {
    if (wheel === 'modified' && !e.ctrlKey && !e.metaKey) {
      setHinting(true);
      return;
    }
    e.preventDefault();
    setHinting(false);
    const rect = containerRef.current?.getBoundingClientRect();
    const px = e.clientX - (rect?.left ?? 0);
    const py = e.clientY - (rect?.top ?? 0);

    // 포인터 아래의 씬 좌표가 줌 전후로 화면상 같은 위치에 남는다
    const factor = Math.exp(-e.deltaY * ZOOM_SENSITIVITY);
    applyTransform(zoomAt(transform, { x: px, y: py }, factor, { minScale, maxScale }));
  };
  // The latest handler, kept current after each commit (as `onViewportResizeRef`), so the listener is added once.
  const handleWheelRef = useRef(handleWheel);
  useLayoutEffect(() => {
    handleWheelRef.current = handleWheel;
  });
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const listener = (e: WheelEvent) => handleWheelRef.current(e);
    element.addEventListener('wheel', listener, { passive: false });
    return () => element.removeEventListener('wheel', listener);
  }, []);
  useEffect(() => {
    if (!hinting) return;
    const timer = setTimeout(() => setHinting(false), WHEEL_HINT_MS);
    return () => clearTimeout(timer);
  }, [hinting]);

  // Whether the aim mark is drawn: the keyboard is the way the viewer is being used. It starts when the viewer is
  // focused by keyboard or a key it handles is pressed, and ends when the pointer is used or focus leaves.
  const [aiming, setAiming] = useState(false);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      // Only keys pressed with the viewer itself focused — not ones typed into an overlay item.
      if (e.target !== e.currentTarget || e.altKey) return;
      // Enter taps the middle of the viewport, as a click on it would; Ctrl/⌘ ride along for a multi-select. Space takes
      // Shift only — Ctrl/⌘+Space belongs to the system. Without an `onTap` the keys are not ours and the page keeps them.
      const isEnter = e.key === 'Enter';
      if (onTap && (isEnter || (e.key === ' ' && !e.ctrlKey && !e.metaKey))) {
        e.preventDefault();
        setAiming(true);
        if (e.repeat) return; // a held key taps once, as one press does
        const rect = containerRef.current?.getBoundingClientRect();
        const view = { x: width / 2, y: height / 2 };
        onTap({
          scene: viewToScene(transform, view),
          client: { x: (rect?.left ?? 0) + view.x, y: (rect?.top ?? 0) + view.y },
          button: 0,
          pointerType: 'keyboard',
          altKey: false,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          shiftKey: e.shiftKey,
        });
        return;
      }
      if (e.ctrlKey || e.metaKey) return;
      const pan = KEY_PAN[e.key];
      if (pan) {
        const step = KEY_PAN_STEP * (e.shiftKey ? KEY_PAN_FAST : 1);
        applyTransform({ x: transform.x + pan[0] * step, y: transform.y + pan[1] * step, scale: transform.scale });
      } else if (e.key === '+' || e.key === '=' || e.key === '-') {
        const factor = e.key === '-' ? 1 / KEY_ZOOM_STEP : KEY_ZOOM_STEP;
        applyTransform(zoomAt(transform, { x: width / 2, y: height / 2 }, factor, { minScale, maxScale }));
      } else {
        return;
      }
      setAiming(true);
      e.preventDefault();
    },
    [transform, width, height, minScale, maxScale, applyTransform, onTap]
  );

  const handleFocus = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    let byKeyboard = false;
    try {
      byKeyboard = e.currentTarget.matches(':focus-visible');
    } catch {
      // an engine without :focus-visible — the first key pressed starts the aim mark instead
    }
    setAiming(byKeyboard);
  }, []);

  const handleBlur = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) setAiming(false);
  }, []);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      setAiming(false);
      if (e.pointerType !== 'mouse' && !pinchRef.current) {
        const points = touchPointsRef.current;
        points.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (points.size === 2) {
          // The second pointer: whatever the first was doing (a pan, a tap in the making) ends, and the two zoom together.
          const { mid, distance } = midAndDistance(points.values());
          pinchRef.current = { startDistance: Math.max(distance, 1), startMid: mid, startTransform: transform };
          pointerStateRef.current = null;
          globalThis.getSelection?.()?.removeAllRanges();
          // Both are followed outside the container too, and neither goes on to click an overlay item.
          for (const id of points.keys()) capturePointer(e.currentTarget, id);
          return;
        }
      } else if (pinchRef.current) {
        return; // a third pointer is not part of the pinch and does not start a pan of its own
      }
      const target = e.target as Element | null;
      pointerStateRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startTransform: transform,
        panning: false,
        startedOnOverlay: !!target?.closest?.(`[${OVERLAY_ATTRIBUTE}]`),
      };
    },
    [transform]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const points = touchPointsRef.current;
      if (points.has(e.pointerId)) points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const pinch = pinchRef.current;
      if (pinch) {
        if (points.size < 2) return;
        const { mid, distance } = midAndDistance(points.values());
        const rect = containerRef.current?.getBoundingClientRect();
        const around = { x: pinch.startMid.x - (rect?.left ?? 0), y: pinch.startMid.y - (rect?.top ?? 0) };
        // Zoom by the change in the gap between the fingers, around where they began, then follow the midpoint as it moves.
        const zoomed = zoomAt(pinch.startTransform, around, distance / pinch.startDistance, { minScale, maxScale });
        applyTransform({ x: zoomed.x + (mid.x - pinch.startMid.x), y: zoomed.y + (mid.y - pinch.startMid.y), scale: zoomed.scale });
        return;
      }
      const state = pointerStateRef.current;
      if (!state || state.pointerId !== e.pointerId) return;

      const dx = e.clientX - state.startX;
      const dy = e.clientY - state.startY;
      if (!state.panning) {
        if (Math.hypot(dx, dy) <= tapThreshold) return;
        state.panning = true;
        // 문턱 전에 오버레이 글에서 시작된 선택은 지운다 — 남겨 두면 팬하는 동안 계속 늘어난다.
        globalThis.getSelection?.()?.removeAllRanges();
        // 캡처는 팬이 시작된 뒤에만 — 누르는 순간 캡처하면 브라우저가 click 대상을 컨테이너로
        // 바꿔 오버레이 아이템(버튼 등)의 click이 발화하지 않는다. 팬 중엔 캡처 덕에 포인터가
        // 컨테이너 밖으로 나가도 계속 따라가고, 끝난 드래그는 아이템 click으로 이어지지 않는다.
        capturePointer(e.currentTarget, e.pointerId);
      }

      // 문턱을 넘은 뒤에는 누른 지점부터의 전체 이동량을 따른다 — 문턱만큼 뒤처지지 않게.
      applyTransform({
        x: state.startTransform.x + dx,
        y: state.startTransform.y + dy,
        scale: state.startTransform.scale,
      });
    },
    [applyTransform, tapThreshold, minScale, maxScale]
  );

  // A pointer left: the pinch ends when fewer than two remain, and the pointer still down does not turn into a pan or a tap.
  const releasePinch = useCallback((pointerId: number): boolean => {
    const points = touchPointsRef.current;
    points.delete(pointerId);
    if (!pinchRef.current) return false;
    if (points.size < 2) pinchRef.current = null;
    pointerStateRef.current = null;
    return true;
  }, []);

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (releasePinch(e.pointerId)) return;
      const state = pointerStateRef.current;
      if (state?.pointerId !== e.pointerId) return;
      pointerStateRef.current = null;
      if (state.panning || state.startedOnOverlay || !onTap) return;

      const rect = containerRef.current?.getBoundingClientRect();
      const view = { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
      onTap({
        scene: viewToScene(state.startTransform, view),
        client: { x: e.clientX, y: e.clientY },
        button: e.button,
        pointerType: e.pointerType,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        shiftKey: e.shiftKey,
      });
    },
    [onTap, releasePinch]
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (releasePinch(e.pointerId)) return;
      if (pointerStateRef.current?.pointerId === e.pointerId) {
        pointerStateRef.current = null;
      }
    },
    [releasePinch]
  );

  // A pannable region, focusable so the keyboard can pan and zoom it as the pointer does (WCAG
  // 2.1.1 — the same reason a scrollable region takes `tabIndex`). It stays a `region` rather than
  // an `application`: what sits on it (overlays) is content a screen reader reads in browse mode.
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={containerRef}
      data-testid="viewer-container"
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      role="region"
      aria-label={ariaLabel}
      aria-keyshortcuts={onTap ? `${KEY_SHORTCUTS} Enter Space` : KEY_SHORTCUTS}
      className={className}
      style={{
        position: 'relative',
        width: widthProp ?? '100%',
        height: heightProp ?? '100%',
        overflow: 'hidden',
        touchAction: 'none',
        // 끌면 팬이 되는 면이라 글이 선택되지 않게 한다(지도 · 캔버스 라이브러리의 관례). 글을 고르게 할
        // 아이템은 자기 요소에 `user-select: text`를, 뷰어 전체는 `style`로 되돌린다.
        userSelect: 'none',
        background: 'var(--ck-viewer-background, transparent)',
        ...style,
        // `-webkit-user-select` is the same property as `user-select`, so it is set last, from what the host said: a fixed
        // `none` here would be applied after the host's `userSelect: 'text'` and take the selection back.
        WebkitUserSelect: (style?.WebkitUserSelect ?? style?.userSelect ?? 'none') as React.CSSProperties['WebkitUserSelect'],
      }}
      onKeyDown={handleKeyDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
    >
      <canvas
        ref={canvasRef}
        width={Math.round(width * pixelRatio)}
        height={Math.round(height * pixelRatio)}
        data-testid="canvas"
        style={{ position: 'absolute', top: 0, left: 0, width, height }}
      />
      {summaryOn && (
        <>
          <canvas
            ref={summaryCanvasRef}
            width={Math.round(width * pixelRatio)}
            height={Math.round(height * pixelRatio)}
            data-testid="summary-canvas"
            aria-hidden="true"
            style={{ position: 'absolute', top: 0, left: 0, width, height, pointerEvents: 'none' }}
          />
          <div role="status" aria-live="polite" data-testid="summary-status" style={VISUALLY_HIDDEN}>
            {summaryItems.length > 0 ? summaryLabel(summaryItems.length) : ''}
          </div>
        </>
      )}
      <div
        data-testid="overlay-layer"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width,
          height,
          // 캔버스 렌더러(ctx.translate + ctx.scale)와 동일한 순서로 합성되도록
          // transform-origin을 원점(0,0)에 고정 — canvas와 DOM 오버레이가 항상 같은
          // 화면 좌표에 그려지도록 하는 핵심 불변식.
          transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          transformOrigin: '0 0',
          pointerEvents: 'none',
        }}
      >
        <OverlayList overlays={rendered} onFocusItem={culling || summaryOn ? setFocusedItem : undefined} />
      </div>
      {/* 크롬(테두리)은 레이아웃에 끼지 않는 맨 위 레이어 — 캔버스 크기를 바꾸지 않고 포인터도 통과시킨다. */}
      <div
        data-testid="viewer-chrome"
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          boxSizing: 'border-box',
          border: 'var(--ck-viewer-border, 1px solid #ccc)',
          pointerEvents: 'none',
        }}
      />
      {/* Where Enter or Space taps — the point the arrow keys and +/- bring the scene under. Light halo under a dark ink so it
          reads on any scene; shown only while the keyboard is the way the viewer is used. */}
      {onTap && aiming && (
        <div
          data-testid="viewer-aim"
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: width / 2,
            top: height / 2,
            width: AIM_SIZE,
            height: AIM_SIZE,
            transform: 'translate(-50%, -50%)',
            pointerEvents: 'none',
          }}
        >
          <svg width={AIM_SIZE} height={AIM_SIZE} viewBox="0 0 28 28" fill="none" style={{ display: 'block' }}>
            <path d={AIM_PATH} stroke="var(--ck-viewer-aim-halo, #fff)" strokeWidth="5" strokeLinecap="round" />
            <path d={AIM_PATH} stroke="var(--ck-viewer-aim, #111)" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </div>
      )}
      {/* Pointer users only — drag and the keys need no modifier, so a screen reader is not told. */}
      {hinting && (
        <div
          data-testid="viewer-wheel-hint"
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            background: 'rgb(0 0 0 / 35%)',
            color: '#fff',
            font: '600 14px/1.4 system-ui, sans-serif',
            pointerEvents: 'none',
          }}
        >
          {wheelHint ?? defaultWheelHint()}
        </div>
      )}
    </div>
  );
});

/** "Ctrl + scroll to zoom", with ⌘ on a Mac. */
function defaultWheelHint(): string {
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '');
  return `${mac ? '⌘' : 'Ctrl'} + scroll to zoom`;
}
