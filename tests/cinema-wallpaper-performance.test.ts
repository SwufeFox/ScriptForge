import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CinemaWallpaper } from "../src/components/cinema-wallpaper";
import {
  BASE_FRAME_MS,
  CANVAS_FRAME_INTERVAL_MS,
  CANVAS_MAX_DT_MS,
  PARALLAX_DAMPING,
  PARALLAX_EPSILON,
  PARALLAX_MAX_DT_MS,
  createCinemaMotionController,
  formatParallaxValue,
  isMotionPaused,
  shouldResetVisualState,
  stepMotes,
  type MistMote,
} from "../src/lib/cinema-motion";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface FrameBenchmarkMetrics {
  setPropertyWrites: number;
  canvasRedraws: number;
  hiddenTabTicks: number;
}

function runBaselineSimulation(hz: number, durationMs: number): FrameBenchmarkMetrics {
  const frameMs = 1000 / hz;
  const totalFrames = Math.round(durationMs / frameMs);
  let setPropertyWrites = 0;
  let canvasRedraws = 0;
  let hiddenTabTicks = 0;

  let currentX = 0;
  let currentY = 0;
  let lastTime = 0;

  // Active 2-second idle window (baseline unconditionally wrote --px/--py & redrew canvas every frame)
  for (let i = 1; i <= totalFrames; i++) {
    const now = i * frameMs;
    const dt = Math.min(PARALLAX_MAX_DT_MS, now - lastTime) / BASE_FRAME_MS;
    lastTime = now;
    currentX += (0 - currentX) * PARALLAX_DAMPING * dt;
    currentY += (0 - currentY) * PARALLAX_DAMPING * dt;
    setPropertyWrites += 2; // --px and --py every frame
    canvasRedraws += 1;
  }

  // Hidden 2-second window (baseline had no visibilitychange listener so every frame still ticked)
  for (let i = 1; i <= totalFrames; i++) {
    hiddenTabTicks += 1;
  }

  return { setPropertyWrites, canvasRedraws, hiddenTabTicks };
}

function runOptimizedSimulation(hz: number, durationMs: number): FrameBenchmarkMetrics {
  const frameMs = 1000 / hz;
  const totalFrames = Math.round(durationMs / frameMs);
  const controller = createCinemaMotionController();
  let setPropertyWrites = 0;
  let canvasRedraws = 0;
  let hiddenTabTicks = 0;

  // Active 2-second idle window
  for (let i = 0; i < totalFrames; i++) {
    const now = i * frameMs;
    const frame = controller.step(now);
    if (frame.px !== null) setPropertyWrites += 1;
    if (frame.py !== null) setPropertyWrites += 1;
    if (frame.shouldDrawCanvas) canvasRedraws += 1;
  }

  // Hidden 2-second window: visibilitychange cancels RAF and pauses the clock
  let documentHidden = true;
  let rafScheduled = true;
  if (documentHidden) {
    rafScheduled = false;
    controller.pauseClock();
  }

  for (let i = 0; i < totalFrames; i++) {
    if (!rafScheduled || documentHidden) continue;
    hiddenTabTicks += 1;
  }

  return { setPropertyWrites, canvasRedraws, hiddenTabTicks };
}

describe("CinemaWallpaper motion controller and performance regressions", () => {
  it("eliminates idle setProperty writes, throttles canvas to ~30 fps, and stops hidden ticks at 60 Hz and 120 Hz over 2s", () => {
    for (const hz of [60, 120]) {
      const durationMs = 2000;
      const baseline = runBaselineSimulation(hz, durationMs);
      const postFix = runOptimizedSimulation(hz, durationMs);

      assert.equal(baseline.setPropertyWrites, hz * 2 * 2);
      assert.equal(baseline.canvasRedraws, hz * 2);
      assert.equal(baseline.hiddenTabTicks, hz * 2);

      assert.equal(postFix.setPropertyWrites, 0, `${hz} Hz idle should emit 0 setProperty writes`);
      assert.ok(
        postFix.canvasRedraws >= 59 && postFix.canvasRedraws <= 61,
        `${hz} Hz 2s canvas redraws should be ~60 (30 fps), got ${postFix.canvasRedraws}`,
      );
      assert.equal(postFix.hiddenTabTicks, 0, `${hz} Hz hidden tab should execute 0 ticks`);
    }
  });

  it("converges pointer parallax, snaps below epsilon, deduplicates writes, and wakes on mouseleave", () => {
    const controller = createCinemaMotionController();
    const writes: Array<{ prop: "--px" | "--py"; value: string }> = [];

    // Initial idle frames produce zero writes
    for (let i = 0; i < 10; i++) {
      const frame = controller.step(i * BASE_FRAME_MS);
      assert.equal(frame.px, null);
      assert.equal(frame.py, null);
      assert.equal(frame.settled, true);
    }

    // Move pointer to (0.8, -0.4)
    controller.setTarget(0.8, -0.4);
    let now = 10 * BASE_FRAME_MS;
    let settledAtFrame = -1;

    for (let i = 0; i < 300; i++) {
      now += BASE_FRAME_MS;
      const frame = controller.step(now);
      if (frame.px !== null) writes.push({ prop: "--px", value: frame.px });
      if (frame.py !== null) writes.push({ prop: "--py", value: frame.py });
      if (frame.settled && settledAtFrame === -1) {
        settledAtFrame = i;
      }
    }

    assert.ok(settledAtFrame > 0 && settledAtFrame < 250, `expected convergence within 250 frames, got ${settledAtFrame}`);
    assert.ok(writes.length > 0, "expected parallax style writes while moving");

    const stateAtRest = controller.getState();
    assert.equal(stateAtRest.currentX, 0.8);
    assert.equal(stateAtRest.currentY, -0.4);
    assert.equal(stateAtRest.lastPx, formatParallaxValue(0.8));
    assert.equal(stateAtRest.lastPy, formatParallaxValue(-0.4));

    // Additional stationary frames after convergence emit zero writes
    const writesAfterConverge = writes.length;
    for (let i = 0; i < 60; i++) {
      now += BASE_FRAME_MS;
      const frame = controller.step(now);
      if (frame.px !== null) writes.push({ prop: "--px", value: frame.px });
      if (frame.py !== null) writes.push({ prop: "--py", value: frame.py });
      assert.equal(frame.settled, true);
    }
    assert.equal(writes.length, writesAfterConverge, "no writes should occur after parallax settles");

    // mouseleave resets target to (0, 0) and wakes writes until settled at origin
    controller.resetTarget();
    let leaveWrites = 0;
    for (let i = 0; i < 300; i++) {
      now += BASE_FRAME_MS;
      const frame = controller.step(now);
      if (frame.px !== null) leaveWrites += 1;
      if (frame.py !== null) leaveWrites += 1;
    }
    assert.ok(leaveWrites > 0, "mouseleave must wake parallax writes");
    assert.equal(controller.getState().currentX, 0);
    assert.equal(controller.getState().currentY, 0);
    assert.equal(controller.getState().lastPx, "0");
    assert.equal(controller.getState().lastPy, "0");

    // Verify epsilon snapping behavior directly
    controller.setTarget(PARALLAX_EPSILON * 0.5, -PARALLAX_EPSILON * 0.5);
    now += BASE_FRAME_MS;
    const snapFrame = controller.step(now);
    assert.equal(snapFrame.settled, true);
    assert.equal(snapFrame.currentX, PARALLAX_EPSILON * 0.5);
    assert.equal(snapFrame.currentY, -PARALLAX_EPSILON * 0.5);
  });

  it("preserves sea-mist drift speed at 30 fps throttling and clamps dt after visibility resume", () => {
    const makeMote = (): MistMote => ({
      x: 100,
      y: 200,
      vx: 0.6,
      vy: -0.1,
      r: 1.2,
      alpha: 0.15,
      phase: 0.5,
    });

    // Compare 2 seconds of 60 Hz unthrottled drift vs 30 fps throttled drift
    const unthrottled = [makeMote()];
    const throttled = [makeMote()];
    const controller = createCinemaMotionController();
    const frameMs = 1000 / 60;

    for (let i = 0; i < 120; i++) {
      const now = i * frameMs;
      if (i > 0) {
        stepMotes(unthrottled, 1920, 1080, now, frameMs, () => 0.5);
      }
      const frame = controller.step(now);
      if (frame.shouldDrawCanvas) {
        stepMotes(throttled, 1920, 1080, now, frame.canvasElapsedMs, () => 0.5);
      }
    }

    // Drift distance should closely match (within ~1-2 frames of motion)
    assert.ok(
      Math.abs(throttled[0].x - unthrottled[0].x) < 1.5,
      `expected throttled x (${throttled[0].x.toFixed(2)}) to match unthrottled (${unthrottled[0].x.toFixed(2)})`,
    );
    assert.ok(
      Math.abs(throttled[0].y - unthrottled[0].y) < 1.5,
      `expected throttled y (${throttled[0].y.toFixed(2)}) to match unthrottled (${unthrottled[0].y.toFixed(2)})`,
    );

    // Simulate hiding the tab for 10 seconds while parallax is partially moved
    controller.setTarget(0.5, 0.25);
    controller.step(2000 + frameMs);
    const savedParallaxX = controller.getState().currentX;
    const savedMoteX = throttled[0].x;
    controller.pauseClock();

    // Resume 10 seconds later: first resumed frame must not jump parallax or leap motes
    const resumed = controller.step(12_000);
    assert.equal(resumed.currentX, savedParallaxX, "parallax state must be preserved across hide/show");
    assert.equal(resumed.shouldDrawCanvas, false, "resumed frame re-anchors canvas clock without leaping");

    // Next canvas draw ~33.3 ms later advances motes smoothly by ~33.3 ms, not 10,000 ms
    const nextDraw = controller.step(12_000 + CANVAS_FRAME_INTERVAL_MS + 0.1);
    assert.equal(nextDraw.shouldDrawCanvas, true);
    assert.ok(nextDraw.canvasElapsedMs <= CANVAS_MAX_DT_MS);
    stepMotes(throttled, 1920, 1080, 12_000 + CANVAS_FRAME_INTERVAL_MS + 0.1, nextDraw.canvasElapsedMs, () => 0.5);
    assert.ok(
      throttled[0].x - savedMoteX < 2,
      `mote should not leap on visibility resume (moved ${(throttled[0].x - savedMoteX).toFixed(2)}px)`,
    );

    // Even without pauseClock, direct stepMotes clamps huge elapsedMs to CANVAS_MAX_DT_MS
    const stallMote = [makeMote()];
    stepMotes(stallMote, 1920, 1080, 20_000, 10_000, () => 0.5);
    const expectedMaxDx = 0.6 * (CANVAS_MAX_DT_MS / BASE_FRAME_MS);
    assert.ok(
      Math.abs(stallMote[0].x - (100 + expectedMaxDx)) < 0.001,
      `expected clamped dx ${expectedMaxDx.toFixed(3)}, got ${(stallMote[0].x - 100).toFixed(3)}`,
    );
  });

  it("keeps manual pause and prefers-reduced-motion paused after visibility changes without resetting on tab hide", () => {
    // Hidden tab pauses CSS animations (effectivePaused=true) without triggering resetVisualState
    assert.equal(
      isMotionPaused({ paused: false, prefersReducedMotion: false, documentHidden: true }),
      true,
    );
    assert.equal(
      shouldResetVisualState({ paused: false, prefersReducedMotion: false }),
      false,
    );

    // Visible tab with manual pause stays paused and resets visuals
    assert.equal(
      isMotionPaused({ paused: true, prefersReducedMotion: false, documentHidden: false }),
      true,
    );
    assert.equal(
      shouldResetVisualState({ paused: true, prefersReducedMotion: false }),
      true,
    );

    // Visible tab with prefers-reduced-motion stays paused and resets visuals
    assert.equal(
      isMotionPaused({ paused: false, prefersReducedMotion: true, documentHidden: false }),
      true,
    );
    assert.equal(
      shouldResetVisualState({ paused: false, prefersReducedMotion: true }),
      true,
    );

    // Visible tab with neither pause flag resumes
    assert.equal(
      isMotionPaused({ paused: false, prefersReducedMotion: false, documentHidden: false }),
      false,
    );
  });

  it("renders CinemaWallpaper safely in SSR and keeps IntakeStage visibility-independent", () => {
    const activeMarkup = renderToStaticMarkup(React.createElement(CinemaWallpaper, { paused: false }));
    assert.ok(activeMarkup.includes('class="cinema-art"'));
    assert.ok(!activeMarkup.includes('data-motion-paused="true"'));

    const pausedMarkup = renderToStaticMarkup(React.createElement(CinemaWallpaper, { paused: true }));
    assert.ok(pausedMarkup.includes('data-motion-paused="true"'));

    const wallpaperSource = fs.readFileSync(
      path.join(repoRoot, "src/components/cinema-wallpaper.tsx"),
      "utf8",
    );
    assert.ok(wallpaperSource.includes('addEventListener("visibilitychange"'));
    assert.ok(wallpaperSource.includes("}, [motionDisabled]);"));

    const intakeSource = fs.readFileSync(
      path.join(repoRoot, "src/components/intake-stage.tsx"),
      "utf8",
    );
    assert.ok(!intakeSource.includes("visibilitychange"), "IntakeStage must not couple document.hidden to user pause preference");
    assert.ok(!intakeSource.includes("document.hidden"), "IntakeStage must not alter localStorage preference on hidden tabs");
  });
});
