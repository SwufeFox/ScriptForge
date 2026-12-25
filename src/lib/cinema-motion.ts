export const PARALLAX_DAMPING = 0.055;
export const PARALLAX_EPSILON = 0.0005;
export const PARALLAX_MAX_DT_MS = 32;
export const BASE_FRAME_MS = 16.667;
export const CANVAS_FRAME_INTERVAL_MS = 33.3;
export const CANVAS_MAX_DT_MS = 64;

export interface MistMote {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  alpha: number;
  phase: number;
}

export interface ParallaxState {
  targetX: number;
  targetY: number;
  currentX: number;
  currentY: number;
  lastPx: string;
  lastPy: string;
}

export interface ParallaxStepResult {
  px: string | null;
  py: string | null;
  settled: boolean;
}

export interface CinemaStepResult extends ParallaxStepResult {
  shouldDrawCanvas: boolean;
  canvasElapsedMs: number;
  currentX: number;
  currentY: number;
}

export interface CinemaPauseInput {
  paused: boolean;
  prefersReducedMotion: boolean;
  documentHidden: boolean;
}

export interface CinemaMotionController {
  setTarget: (x: number, y: number) => void;
  resetTarget: () => void;
  pauseClock: () => void;
  invalidateCanvas: () => void;
  resetVisuals: () => void;
  step: (now: number) => CinemaStepResult;
  getState: () => {
    targetX: number;
    targetY: number;
    currentX: number;
    currentY: number;
    lastPx: string;
    lastPy: string;
    hasDrawnCanvas: boolean;
  };
}

export function isMotionPaused({
  paused,
  prefersReducedMotion,
  documentHidden,
}: CinemaPauseInput): boolean {
  return paused || prefersReducedMotion || documentHidden;
}

export function shouldResetVisualState({
  paused,
  prefersReducedMotion,
}: Pick<CinemaPauseInput, "paused" | "prefersReducedMotion">): boolean {
  return paused || prefersReducedMotion;
}

export function clampParallaxCoord(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

export function formatParallaxValue(value: number): string {
  if (Math.abs(value) < 0.00005) {
    return "0";
  }
  return value.toFixed(4);
}

export function createParallaxState(): ParallaxState {
  return {
    targetX: 0,
    targetY: 0,
    currentX: 0,
    currentY: 0,
    lastPx: "0",
    lastPy: "0",
  };
}

export function stepParallax(state: ParallaxState, elapsedMs: number): ParallaxStepResult {
  const clampedMs = Math.min(PARALLAX_MAX_DT_MS, Math.max(0, elapsedMs));
  const dt = clampedMs / BASE_FRAME_MS;

  if (dt > 0) {
    state.currentX += (state.targetX - state.currentX) * PARALLAX_DAMPING * dt;
    state.currentY += (state.targetY - state.currentY) * PARALLAX_DAMPING * dt;
  }

  const dx = Math.abs(state.targetX - state.currentX);
  const dy = Math.abs(state.targetY - state.currentY);

  if (dx < PARALLAX_EPSILON && dy < PARALLAX_EPSILON) {
    state.currentX = state.targetX;
    state.currentY = state.targetY;
  }

  const nextPx = formatParallaxValue(state.currentX);
  const nextPy = formatParallaxValue(state.currentY);

  let px: string | null = null;
  let py: string | null = null;

  if (nextPx !== state.lastPx) {
    state.lastPx = nextPx;
    px = nextPx;
  }

  if (nextPy !== state.lastPy) {
    state.lastPy = nextPy;
    py = nextPy;
  }

  return {
    px,
    py,
    settled: state.currentX === state.targetX && state.currentY === state.targetY,
  };
}

export function stepMotes(
  motes: MistMote[],
  width: number,
  height: number,
  nowMs: number,
  elapsedMs: number,
  random: () => number = Math.random,
): void {
  const clampedMs = Math.min(CANVAS_MAX_DT_MS, Math.max(0, elapsedMs));
  const dt = clampedMs / BASE_FRAME_MS;
  const t = nowMs * 0.001;

  for (const m of motes) {
    m.x += m.vx * dt;
    m.y += (m.vy + Math.sin(t * 0.9 + m.phase) * 0.09) * dt;
    if (m.x > width + 10) {
      m.x = -10;
      m.y = random() * height;
    }
    if (m.y < -10) {
      m.y = height + 10;
    }
  }
}

export function createCinemaMotionController(options?: {
  canvasIntervalMs?: number;
}): CinemaMotionController {
  const canvasIntervalMs = options?.canvasIntervalMs ?? CANVAS_FRAME_INTERVAL_MS;
  const parallax = createParallaxState();
  let lastFrameTime: number | null = null;
  let lastCanvasTime: number | null = null;
  let hasDrawnCanvas = false;

  return {
    setTarget(x: number, y: number) {
      parallax.targetX = clampParallaxCoord(x);
      parallax.targetY = clampParallaxCoord(y);
    },
    resetTarget() {
      parallax.targetX = 0;
      parallax.targetY = 0;
    },
    pauseClock() {
      lastFrameTime = null;
      lastCanvasTime = null;
    },
    invalidateCanvas() {
      hasDrawnCanvas = false;
      lastCanvasTime = null;
    },
    resetVisuals() {
      parallax.targetX = 0;
      parallax.targetY = 0;
      parallax.currentX = 0;
      parallax.currentY = 0;
      parallax.lastPx = "0";
      parallax.lastPy = "0";
      lastFrameTime = null;
      lastCanvasTime = null;
      hasDrawnCanvas = false;
    },
    step(now: number): CinemaStepResult {
      const frameElapsedMs = lastFrameTime === null ? 0 : Math.max(0, now - lastFrameTime);
      lastFrameTime = now;

      const parallaxResult = stepParallax(parallax, frameElapsedMs);

      let shouldDrawCanvas = false;
      let canvasElapsedMs = 0;

      if (!hasDrawnCanvas) {
        shouldDrawCanvas = true;
        canvasElapsedMs = 0;
        hasDrawnCanvas = true;
        lastCanvasTime = now;
      } else if (lastCanvasTime === null) {
        // Resuming after visibility pause: re-anchor canvas clock without leaping motes.
        lastCanvasTime = now;
      } else {
        const rawCanvasElapsedMs = Math.max(0, now - lastCanvasTime);
        if (rawCanvasElapsedMs >= canvasIntervalMs) {
          shouldDrawCanvas = true;
          canvasElapsedMs = Math.min(CANVAS_MAX_DT_MS, rawCanvasElapsedMs);
          lastCanvasTime = now;
        }
      }

      return {
        ...parallaxResult,
        shouldDrawCanvas,
        canvasElapsedMs,
        currentX: parallax.currentX,
        currentY: parallax.currentY,
      };
    },
    getState() {
      return {
        targetX: parallax.targetX,
        targetY: parallax.targetY,
        currentX: parallax.currentX,
        currentY: parallax.currentY,
        lastPx: parallax.lastPx,
        lastPy: parallax.lastPy,
        hasDrawnCanvas,
      };
    },
  };
}
