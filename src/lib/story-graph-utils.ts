import type { ScreenplayEntity, ScreenplayRelation } from "../types/screenplay";

export interface NodePos {
  x: number;
  y: number;
}

export interface EdgeCurve {
  rel: ScreenplayRelation;
  offset: number;
}

export const CANVAS_W = 860;
export const CANVAS_H = 560;
export const PAN_STEP = 48;
export const NODE_NUDGE_STEP = 24;
export const SEARCH_DEBOUNCE_MS = 180;

const FULL_RELAX_ENTITY_THRESHOLD = 60;
const FULL_RELAX_STEPS = 36;
const MAX_PAIR_STEP_BUDGET = FULL_RELAX_ENTITY_THRESHOLD * FULL_RELAX_ENTITY_THRESHOLD * FULL_RELAX_STEPS;

export function getRelaxationSteps(entityCount: number): number {
  if (entityCount <= FULL_RELAX_ENTITY_THRESHOLD) {
    return FULL_RELAX_STEPS;
  }
  return Math.max(2, Math.min(FULL_RELAX_STEPS, Math.floor(MAX_PAIR_STEP_BUDGET / (entityCount * entityCount))));
}

export function computeInitialLayout(
  entities: readonly ScreenplayEntity[],
  relations: readonly ScreenplayRelation[],
  existingPositions?: Readonly<Record<string, NodePos>>,
): Record<string, NodePos> {
  const positions: Record<string, NodePos> = {};
  if (entities.length === 0) return positions;

  // Reuse existing coordinates when every visible entity already has a layout position
  if (existingPositions) {
    let allPresent = true;
    for (const entity of entities) {
      const pos = existingPositions[entity.id];
      if (!pos) {
        allPresent = false;
        break;
      }
      positions[entity.id] = pos;
    }
    if (allPresent) {
      return positions;
    }
    for (const key of Object.keys(positions)) {
      delete positions[key];
    }
  }

  const groups = new Map<string, ScreenplayEntity[]>();
  for (const entity of entities) {
    const key = entity.type.trim() || "entity";
    const list = groups.get(key) ?? [];
    list.push(entity);
    groups.set(key, list);
  }

  const groupKeys = Array.from(groups.keys());
  const cx = CANVAS_W / 2;
  const cy = CANVAS_H / 2;

  if (entities.length === 1) {
    positions[entities[0].id] = existingPositions?.[entities[0].id]
      ? { ...existingPositions[entities[0].id] }
      : { x: cx, y: cy };
    return positions;
  }

  const outerRx = groupKeys.length > 1 ? 255 : 0;
  const outerRy = groupKeys.length > 1 ? 165 : 0;

  groupKeys.forEach((key, gIdx) => {
    const members = groups.get(key) ?? [];
    const groupAngle = (gIdx / groupKeys.length) * Math.PI * 2 - Math.PI / 2;
    const gx = cx + Math.cos(groupAngle) * outerRx;
    const gy = cy + Math.sin(groupAngle) * outerRy;

    if (members.length === 1) {
      const existing = existingPositions?.[members[0].id];
      positions[members[0].id] = existing ? { ...existing } : { x: gx, y: gy };
      return;
    }

    const innerR = Math.min(130, 52 + members.length * 14);
    members.forEach((entity, mIdx) => {
      const existing = existingPositions?.[entity.id];
      if (existing) {
        positions[entity.id] = { ...existing };
        return;
      }
      const a = groupAngle + (mIdx / members.length) * Math.PI * 2;
      positions[entity.id] = {
        x: gx + Math.cos(a) * innerR,
        y: gy + Math.sin(a) * (innerR * 0.78),
      };
    });
  });

  // Light deterministic relaxation so connected dots pull cleanly without overlap
  const ids = entities.map((e) => e.id);
  const steps = getRelaxationSteps(ids.length);
  for (let step = 0; step < steps; step++) {
    const forces: Record<string, NodePos> = {};
    for (const id of ids) forces[id] = { x: 0, y: 0 };

    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = positions[ids[i]];
        const b = positions[ids[j]];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        const minDist = 148;
        if (dist < minDist) {
          const push = ((minDist - dist) / dist) * 0.32;
          forces[ids[i]].x -= dx * push;
          forces[ids[i]].y -= dy * push;
          forces[ids[j]].x += dx * push;
          forces[ids[j]].y += dy * push;
        }
      }
    }

    for (const rel of relations) {
      const a = positions[rel.from];
      const b = positions[rel.to];
      if (!a || !b || rel.from === rel.to) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const target = 195;
      const pull = ((dist - target) / dist) * 0.04;
      forces[rel.from].x += dx * pull;
      forces[rel.from].y += dy * pull;
      forces[rel.to].x -= dx * pull;
      forces[rel.to].y -= dy * pull;
    }

    for (const id of ids) {
      const p = positions[id];
      const nextX = Math.max(95, Math.min(CANVAS_W - 95, p.x + forces[id].x + (cx - p.x) * 0.01));
      const maxY = nextX < 380 ? CANVAS_H - 110 : CANVAS_H - 84;
      p.x = nextX;
      p.y = Math.max(70, Math.min(maxY, p.y + forces[id].y + (cy - p.y) * 0.01));
    }
  }

  return positions;
}

export function createGraphMembershipKey(
  entities: readonly ScreenplayEntity[],
  relations: readonly ScreenplayRelation[],
): string {
  const entityIds = entities.map((entity) => entity.id).join(",");
  const relationSpecs = relations.map((rel) => `${rel.id}:${rel.from}->${rel.to}`).join(",");
  return `${entityIds}|${relationSpecs}`;
}

export function buildGraphItemIds(
  entities: readonly ScreenplayEntity[],
  edgeCurves: readonly EdgeCurve[],
  positionedIds: ReadonlySet<string>,
): string[] {
  const nodeIds = entities
    .filter((entity) => positionedIds.has(entity.id))
    .map((entity) => `node:${entity.id}`);
  const edgeIds = edgeCurves
    .filter(({ rel }) => positionedIds.has(rel.from) && positionedIds.has(rel.to))
    .map(({ rel }) => `edge:${rel.id}`);
  return [...nodeIds, ...edgeIds];
}

export interface NodePositionStore {
  getPositions: () => Readonly<Record<string, NodePos>>;
  getPosition: (id: string) => NodePos | undefined;
  getPositionedIds: () => ReadonlySet<string>;
  getCachedPositions: () => Readonly<Record<string, NodePos>>;
  setPositions: (next: Record<string, NodePos>, options?: { resetCache?: boolean }) => void;
  updatePosition: (id: string, pos: NodePos) => void;
  nudgePosition: (id: string, dx: number, dy: number) => void;
  deletePosition: (id: string) => void;
  subscribe: (listener: () => void) => () => void;
  subscribePositionedIds: (listener: () => void) => () => void;
  subscribeEntity: (id: string, listener: () => void) => () => void;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

export function createNodePositionStore(
  initial: Record<string, NodePos> = {},
): NodePositionStore {
  let positions: Record<string, NodePos> = { ...initial };
  let cachedPositions: Record<string, NodePos> = { ...initial };
  let positionedIds: ReadonlySet<string> = new Set(Object.keys(initial));
  const listeners = new Set<() => void>();
  const positionedIdsListeners = new Set<() => void>();
  const entityListeners = new Map<string, Set<() => void>>();

  function notifyAll() {
    for (const listener of listeners) {
      listener();
    }
  }

  function notifyPositionedIds() {
    for (const listener of positionedIdsListeners) {
      listener();
    }
  }

  function notifyEntity(id: string) {
    const subs = entityListeners.get(id);
    if (!subs) return;
    for (const listener of subs) {
      listener();
    }
  }

  function notifyAllEntities() {
    for (const subs of entityListeners.values()) {
      for (const listener of subs) {
        listener();
      }
    }
  }

  return {
    getPositions: () => positions,
    getPosition: (id: string) => positions[id],
    getPositionedIds: () => positionedIds,
    getCachedPositions: () => cachedPositions,

    setPositions(next: Record<string, NodePos>, options?: { resetCache?: boolean }) {
      positions = { ...next };
      if (options?.resetCache) {
        cachedPositions = { ...next };
      } else {
        cachedPositions = { ...cachedPositions, ...next };
      }
      const nextIds = new Set(Object.keys(next));
      const idsChanged = !setsEqual(positionedIds, nextIds);
      if (idsChanged) {
        positionedIds = nextIds;
        notifyPositionedIds();
      }
      notifyAll();
      notifyAllEntities();
    },

    updatePosition(id: string, pos: NodePos) {
      const nextPos = { x: pos.x, y: pos.y };
      const hadId = positionedIds.has(id);
      positions[id] = nextPos;
      cachedPositions[id] = nextPos;
      if (!hadId) {
        const nextIds = new Set(positionedIds);
        nextIds.add(id);
        positionedIds = nextIds;
        notifyPositionedIds();
      }
      notifyAll();
      notifyEntity(id);
    },

    nudgePosition(id: string, dx: number, dy: number) {
      const current = positions[id];
      if (!current) return;
      const nextPos = { x: current.x + dx, y: current.y + dy };
      positions[id] = nextPos;
      cachedPositions[id] = nextPos;
      notifyAll();
      notifyEntity(id);
    },

    deletePosition(id: string) {
      const hadPos = Object.prototype.hasOwnProperty.call(positions, id);
      const hadCached = Object.prototype.hasOwnProperty.call(cachedPositions, id);
      if (!hadPos && !hadCached) return;
      if (hadPos) {
        const { [id]: _removed, ...rest } = positions;
        positions = rest;
      }
      if (hadCached) {
        const { [id]: _removedCached, ...restCached } = cachedPositions;
        cachedPositions = restCached;
      }
      if (positionedIds.has(id)) {
        const nextIds = new Set(positionedIds);
        nextIds.delete(id);
        positionedIds = nextIds;
        notifyPositionedIds();
      }
      notifyAll();
      notifyEntity(id);
    },

    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    subscribePositionedIds(listener: () => void) {
      positionedIdsListeners.add(listener);
      return () => {
        positionedIdsListeners.delete(listener);
      };
    },

    subscribeEntity(id: string, listener: () => void) {
      let subs = entityListeners.get(id);
      if (!subs) {
        subs = new Set();
        entityListeners.set(id, subs);
      }
      subs.add(listener);
      return () => {
        subs?.delete(listener);
        if (subs && subs.size === 0) {
          entityListeners.delete(id);
        }
      };
    },
  };
}
