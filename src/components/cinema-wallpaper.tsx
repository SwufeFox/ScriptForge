"use client";

import { memo, useEffect, useRef, useState } from "react";

interface CinemaWallpaperProps {
  paused?: boolean;
}

interface HarborLight {
  x: number;
  y: number;
  size: number;
  delay: number;
  duration: number;
}

const HARBOR_LIGHTS: HarborLight[] = [
  { x: 81.9, y: 46.2, size: 0.42, delay: 0.0, duration: 4.8 },
  { x: 83.8, y: 47.7, size: 0.48, delay: 1.4, duration: 5.6 },
  { x: 85.4, y: 48.2, size: 0.36, delay: 2.3, duration: 4.2 },
  { x: 88.6, y: 49.4, size: 0.56, delay: 0.7, duration: 6.1 },
  { x: 90.4, y: 49.6, size: 0.44, delay: 3.1, duration: 5.2 },
  { x: 92.6, y: 54.0, size: 0.52, delay: 1.9, duration: 4.6 },
  { x: 87.1, y: 52.7, size: 0.40, delay: 2.8, duration: 5.9 },
];

interface MistMote {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  alpha: number;
  phase: number;
}

export const CinemaWallpaper = memo(function CinemaWallpaper({ paused = false }: CinemaWallpaperProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);

  useEffect(() => {
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncMotion = () => setPrefersReducedMotion(motionQuery.matches);
    syncMotion();
    motionQuery.addEventListener("change", syncMotion);
    return () => motionQuery.removeEventListener("change", syncMotion);
  }, []);

  const effectivePaused = paused || prefersReducedMotion;

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d") ?? null;

    const resetVisualState = () => {
      root.style.setProperty("--px", "0");
      root.style.setProperty("--py", "0");
      if (canvas && ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    };

    if (effectivePaused) {
      resetVisualState();
      return;
    }

    let targetX = 0;
    let targetY = 0;
    let currentX = 0;
    let currentY = 0;
    let rafId = 0;

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const nx = (event.clientX / window.innerWidth) * 2 - 1;
      const ny = (event.clientY / window.innerHeight) * 2 - 1;
      targetX = Math.max(-1, Math.min(1, nx));
      targetY = Math.max(-1, Math.min(1, ny));
    };

    const onPointerLeave = () => {
      targetX = 0;
      targetY = 0;
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("mouseleave", onPointerLeave, { passive: true });

    // Subtle windblown sea-spray motes on a lightweight DPR-capped canvas
    let width = 0;
    let height = 0;
    const motes: MistMote[] = [];

    const initMotes = (w: number, h: number) => {
      motes.length = 0;
      const count = Math.min(34, Math.max(16, Math.round((w * h) / 48000)));
      for (let i = 0; i < count; i++) {
        motes.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: 0.28 + Math.random() * 0.55,
          vy: -0.06 - Math.random() * 0.14,
          r: 0.7 + Math.random() * 1.5,
          alpha: 0.08 + Math.random() * 0.18,
          phase: Math.random() * Math.PI * 2,
        });
      }
    };

    const resizeCanvas = () => {
      if (!canvas || !ctx) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      width = root.clientWidth || window.innerWidth;
      height = root.clientHeight || window.innerHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      initMotes(width, height);
    };

    resizeCanvas();
    window.addEventListener("resize", resizeCanvas, { passive: true });

    let lastTime = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(32, now - lastTime) / 16.667;
      lastTime = now;

      // Smooth damped pointer parallax
      currentX += (targetX - currentX) * 0.055 * dt;
      currentY += (targetY - currentY) * 0.055 * dt;
      root.style.setProperty("--px", currentX.toFixed(4));
      root.style.setProperty("--py", currentY.toFixed(4));

      // Draw gentle sea-mist spray drifting across the wind
      if (ctx && width > 0 && height > 0) {
        ctx.clearRect(0, 0, width, height);
        const t = now * 0.001;
        for (const m of motes) {
          m.x += m.vx * dt;
          m.y += (m.vy + Math.sin(t * 0.9 + m.phase) * 0.09) * dt;
          if (m.x > width + 10) {
            m.x = -10;
            m.y = Math.random() * height;
          }
          if (m.y < -10) {
            m.y = height + 10;
          }
          const shimmer = 0.65 + 0.35 * Math.sin(t * 1.4 + m.phase);
          ctx.fillStyle = `rgba(205, 224, 236, ${(m.alpha * shimmer).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("mouseleave", onPointerLeave);
      window.removeEventListener("resize", resizeCanvas);
      resetVisualState();
    };
  }, [effectivePaused]);

  return (
    <div ref={rootRef} className="cinema-art" data-motion-paused={effectivePaused ? "true" : undefined} aria-hidden="true">
      <div className="cinema-stage">
        {/* Layer 1: Clean inpainted twilight ocean, cliffs, harbor & sky */}
        <div className="cinema-layer cinema-bg-layer">
          <div className="cinema-bg-drift">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/coast/bg.webp" alt="" className="cinema-bg-img" fetchPriority="high" decoding="async" />
            <div className="cinema-sky-glow" />

            {/* Exact lighthouse beacon & sweeping coastal beam */}
            <div className="cinema-lighthouse">
              <span className="cinema-lighthouse-beam" />
              <span className="cinema-lighthouse-halo" />
              <span className="cinema-lighthouse-core" />
            </div>

            {/* Distant harbor town lights twinkling softly through sea mist */}
            <div className="cinema-harbor">
              {HARBOR_LIGHTS.map((light, index) => (
                <span
                  key={index}
                  className="cinema-harbor-light"
                  style={{
                    left: `${light.x}%`,
                    top: `${light.y}%`,
                    width: `${light.size}%`,
                    animationDelay: `${light.delay}s`,
                    animationDuration: `${light.duration}s`,
                  }}
                />
              ))}
            </div>
          </div>
        </div>

        {/* Layer 2: Far sea mist drifting seamlessly BEHIND the woman */}
        <div className="cinema-layer cinema-mist-far">
          <div className="cinema-mist-track cinema-mist-track-slow">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/coast/mist.webp" alt="" decoding="async" />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/coast/mist.webp" alt="" decoding="async" />
          </div>
        </div>

        {/* Layer 3: Isolated woman in the red coat with subtle wind sway & 2.5D parallax */}
        <div className="cinema-layer cinema-woman-layer">
          <div className="cinema-woman-anchor">
            <span className="cinema-woman-shadow" />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/coast/woman.webp" alt="" className="cinema-woman-img" fetchPriority="high" decoding="async" />
          </div>
        </div>

        {/* Layer 4: Near drifting mist wisps */}
        <div className="cinema-layer cinema-mist-near">
          <div className="cinema-mist-track cinema-mist-track-fast">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/coast/mist.webp" alt="" decoding="async" />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/coast/mist.webp" alt="" decoding="async" />
          </div>
        </div>

        {/* Layer 5: Foreground windswept coastal grass & pampas reeds */}
        <div className="cinema-layer cinema-grass-layer">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/coast/grass.webp" alt="" className="cinema-grass-img" decoding="async" />
        </div>
      </div>

      {/* Subtle windblown sea-spray motes */}
      <canvas ref={canvasRef} className="cinema-spray" />
    </div>
  );
});
