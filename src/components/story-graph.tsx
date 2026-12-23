"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@appica/ui-react/alert-dialog";
import { Button } from "@appica/ui-react/button";
import { Chip } from "@appica/ui-react/chip";
import { Field, FieldLabel } from "@appica/ui-react/field";
import { Input } from "@appica/ui-react/input";
import { ScrollArea } from "@appica/ui-react/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@appica/ui-react/select";
import { Separator } from "@appica/ui-react/separator";
import {
  Toolbar,
  ToolbarButton,
  ToolbarGroup,
  ToolbarSeparator,
} from "@appica/ui-react/toolbar";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Focus2,
  LayoutGrid,
  Link,
  List,
  Minus,
  Network,
  Plus,
  Search,
  Trash,
  X,
} from "@appica/icons-react";
import {
  getEntityAppearingScenes,
  getEntityLabel,
  getEntityRelations,
  getEntityTypeStyle,
  nextId,
  propertyText,
  withoutEntity,
} from "../lib/screenplay-helpers";
import {
  getSurvivingFocusCandidates,
  useFocusRestoration,
} from "../lib/use-focus-restoration";
import { useRovingFocus } from "../lib/use-roving-focus";
import type { TouchedTarget } from "../types/api";
import type {
  ScreenplayDocument,
  ScreenplayEntity,
  ScreenplayRelation,
} from "../types/screenplay";
import { PropertiesEditor } from "./properties-editor";
import { DirectEdit, useDirection } from "./direct-edit";
import { SelectableRowButton, StatusRegion, ToggleChip } from "./a11y-primitives";
import { Toggle } from "@appica/ui-react/toggle";
import { ToggleGroup } from "@appica/ui-react/toggle-group";

interface StoryGraphProps {
  screenplay: ScreenplayDocument;
  onChange: (next: ScreenplayDocument) => void;
  selectedEntityId: string | null;
  selectedRelationId: string | null;
  onSelectEntity: (id: string | null) => void;
  onSelectRelation: (id: string | null) => void;
  onJumpToScene: (sceneId: string) => void;
  touched?: TouchedTarget | null;
}

interface NodePos {
  x: number;
  y: number;
}

const CANVAS_W = 860;
const CANVAS_H = 560;
const PAN_STEP = 48;
const NODE_NUDGE_STEP = 24;

function computeInitialLayout(
  entities: ScreenplayEntity[],
  relations: ScreenplayRelation[],
): Record<string, NodePos> {
  const positions: Record<string, NodePos> = {};
  if (entities.length === 0) return positions;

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
    positions[entities[0].id] = { x: cx, y: cy };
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
      positions[members[0].id] = { x: gx, y: gy };
      return;
    }

    const innerR = Math.min(130, 52 + members.length * 14);
    members.forEach((entity, mIdx) => {
      const a = groupAngle + (mIdx / members.length) * Math.PI * 2;
      positions[entity.id] = {
        x: gx + Math.cos(a) * innerR,
        y: gy + Math.sin(a) * (innerR * 0.78),
      };
    });
  });

  // Light deterministic relaxation so connected dots pull cleanly without overlap
  const ids = entities.map((e) => e.id);
  for (let step = 0; step < 36; step++) {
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

export function StoryGraph({
  screenplay,
  onChange,
  selectedEntityId,
  selectedRelationId,
  onSelectEntity,
  onSelectRelation,
  onJumpToScene,
  touched,
}: StoryGraphProps) {
  const { running, target } = useDirection();
  const inspectorHeadingId = useId();
  const [viewMode, setViewMode] = useState<"graph" | "list">(() => {
    const compact = window.matchMedia("(max-width: 48rem)").matches;
    return screenplay.entities.length > (compact ? 9 : 32) ? "list" : "graph";
  });
  const [typeFilters, setTypeFilters] = useState<string[]>([]);
  const knownEntityTypesRef = useRef<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [hoveredEntityId, setHoveredEntityId] = useState<string | null>(null);
  const [focusedGraphItemId, setFocusedGraphItemId] = useState<string | null>(null);
  const [connectFromId, setConnectFromId] = useState<string | null>(null);
  const [positions, setPositions] = useState<Record<string, NodePos>>({});
  const [pan, setPan] = useState<NodePos>({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: "entity"; id: string; label: string }
    | { kind: "relation"; id: string; label: string }
    | null
  >(null);

  const graphHelpId = useId();
  const svgRef = useRef<SVGSVGElement>(null);
  const canvasToolbarRef = useRef<HTMLDivElement>(null);
  const addEntityButtonRef = useRef<HTMLButtonElement>(null);
  const emptyAddEntityButtonRef = useRef<HTMLButtonElement>(null);
  const suppressDialogFinalFocusRef = useRef(false);
  const dragRef = useRef<
    | { kind: "node"; id: string; moved: boolean }
    | { kind: "pan"; startX: number; startY: number; originX: number; originY: number }
    | null
  >(null);

  const entityTypes = useMemo(
    () => Array.from(new Set(screenplay.entities.map((e) => e.type.trim()).filter(Boolean))),
    [screenplay.entities],
  );

  const relationTypes = useMemo(
    () => Array.from(new Set(screenplay.relations.map((r) => r.type.trim()).filter(Boolean))),
    [screenplay.relations],
  );

  // Auto-reselect newly appearing types when a type filter is active
  useEffect(() => {
    const previous = knownEntityTypesRef.current;
    const added = entityTypes.filter((type) => !previous.has(type));
    knownEntityTypesRef.current = new Set(entityTypes);
    setTypeFilters((current) => {
      const valid = current.filter((type) => entityTypes.includes(type));
      if (valid.length === 0) return valid;
      const withAdded = added.length > 0 ? Array.from(new Set([...valid, ...added])) : valid;
      return withAdded;
    });
  }, [entityTypes]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return screenplay.entities.filter((entity) => {
      const entityType = entity.type.trim();
      if (typeFilters.length > 0 && !typeFilters.includes(entityType)) return false;
      if (!q) return true;
      const inName = entity.name.toLowerCase().includes(q);
      const inType = entity.type.toLowerCase().includes(q);
      const inProps = Object.entries(entity.properties ?? {}).some(
        ([k, v]) => k.toLowerCase().includes(q) || propertyText(v).toLowerCase().includes(q),
      );
      return inName || inType || inProps;
    });
  }, [screenplay.entities, typeFilters, query]);

  const filteredEntities = useMemo(() => {
    if (!query.trim() || typeFilters.length) return matches;
    const matched = new Set(matches.map(e => e.id));
    const related = new Set<string>();
    for (const r of screenplay.relations) {
      if (matched.has(r.from)) related.add(r.to);
      if (matched.has(r.to)) related.add(r.from);
    }
    return [...matches, ...screenplay.entities.filter(e => !matched.has(e.id) && related.has(e.id))];
  }, [matches, query, screenplay.entities, screenplay.relations, typeFilters]);

  const visibleEntityIds = useMemo(
    () => new Set(filteredEntities.map((entity) => entity.id)),
    [filteredEntities],
  );

  const visibleRelations = useMemo(
    () =>
      screenplay.relations.filter(
        (rel) => visibleEntityIds.has(rel.from) && visibleEntityIds.has(rel.to),
      ),
    [screenplay.relations, visibleEntityIds],
  );

  useEffect(() => {
    if (viewMode !== "graph") return;
    setPositions(computeInitialLayout(filteredEntities, visibleRelations));
    setPan({x: 0, y: 0});
    setZoom(1);
  }, [viewMode, query, typeFilters, filteredEntities.length]);

  const degreeMap = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rel of screenplay.relations) {
      counts.set(rel.from, (counts.get(rel.from) ?? 0) + 1);
      counts.set(rel.to, (counts.get(rel.to) ?? 0) + 1);
    }
    return counts;
  }, [screenplay.relations]);

  const focusId = hoveredEntityId ?? selectedEntityId;
  const connectedIds = useMemo(() => {
    if (!focusId) return null;
    const set = new Set<string>([focusId]);
    for (const rel of visibleRelations) {
      if (rel.from === focusId) set.add(rel.to);
      if (rel.to === focusId) set.add(rel.from);
    }
    return set;
  }, [focusId, visibleRelations]);

  const selectedEntity = screenplay.entities.find((e) => e.id === selectedEntityId) ?? null;
  const selectedRelation = screenplay.relations.find((r) => r.id === selectedRelationId) ?? null;

  // Group parallel edges between same unordered pair so curves fan smoothly
  const edgeCurves = useMemo(() => {
    const pairTotals = new Map<string, number>();
    const pairSeen = new Map<string, number>();
    for (const rel of visibleRelations) {
      const pairKey = [rel.from, rel.to].sort().join("::");
      pairTotals.set(pairKey, (pairTotals.get(pairKey) ?? 0) + 1);
    }
    return visibleRelations.map((rel) => {
      const pairKey = [rel.from, rel.to].sort().join("::");
      const total = pairTotals.get(pairKey) ?? 1;
      const idx = pairSeen.get(pairKey) ?? 0;
      pairSeen.set(pairKey, idx + 1);
      const offset = total === 1 ? 0 : (idx - (total - 1) / 2) * 34;
      return { rel, offset };
    });
  }, [visibleRelations]);

  const graphItemIds = useMemo(() => {
    const nodeIds = filteredEntities
      .filter((entity) => Boolean(positions[entity.id]))
      .map((entity) => `node:${entity.id}`);
    const edgeIds = edgeCurves
      .filter(({ rel }) => Boolean(positions[rel.from] && positions[rel.to]))
      .map(({ rel }) => `edge:${rel.id}`);
    return [...nodeIds, ...edgeIds];
  }, [filteredEntities, edgeCurves, positions]);

  const listItemIds = useMemo(
    () => [
      ...matches.map((entity) => `node:${entity.id}`),
      ...visibleRelations.map((rel) => `edge:${rel.id}`),
    ],
    [matches, visibleRelations],
  );

  const preferredGraphItemId = selectedEntityId
    ? `node:${selectedEntityId}`
    : selectedRelationId
      ? `edge:${selectedRelationId}`
      : null;

  const graphRoving = useRovingFocus<SVGGElement>({
    items: graphItemIds,
    preferredId: preferredGraphItemId,
    orientation: "both",
  });

  const listRoving = useRovingFocus<HTMLButtonElement>({
    items: listItemIds,
    preferredId: preferredGraphItemId,
    orientation: "vertical",
  });

  const focusRestore = useFocusRestoration({
    resolveId: (id) =>
      viewMode === "graph" ? graphRoving.focusItem(id) : listRoving.focusItem(id),
  });

  const ensureFocusedItemVisible = useCallback((element: SVGGElement | null) => {
    const svg = svgRef.current;
    if (!element || !svg) return;
    const svgRect = svg.getBoundingClientRect();
    if (svgRect.width <= 0 || svgRect.height <= 0) return;

    const itemRect = element.getBoundingClientRect();
    const toolbarRect = canvasToolbarRef.current?.getBoundingClientRect() ?? null;
    const margin = 12;

    let shiftClientX = 0;
    let shiftClientY = 0;

    if (
      toolbarRect &&
      itemRect.right > toolbarRect.left - margin &&
      itemRect.left < toolbarRect.right + margin &&
      itemRect.bottom > toolbarRect.top - margin &&
      itemRect.top < toolbarRect.bottom + margin
    ) {
      shiftClientY = toolbarRect.top - margin - itemRect.bottom;
    }

    const projectedLeft = itemRect.left + shiftClientX;
    const projectedRight = itemRect.right + shiftClientX;
    const projectedTop = itemRect.top + shiftClientY;
    const projectedBottom = itemRect.bottom + shiftClientY;

    if (projectedLeft < svgRect.left + margin) {
      shiftClientX += svgRect.left + margin - projectedLeft;
    } else if (projectedRight > svgRect.right - margin) {
      shiftClientX -= projectedRight - (svgRect.right - margin);
    }

    if (projectedTop < svgRect.top + margin) {
      shiftClientY += svgRect.top + margin - projectedTop;
    } else if (projectedBottom > svgRect.bottom - margin) {
      shiftClientY -= projectedBottom - (svgRect.bottom - margin);
    }

    if (Math.abs(shiftClientX) < 1 && Math.abs(shiftClientY) < 1) return;

    const dx = (shiftClientX / svgRect.width) * CANVAS_W;
    const dy = (shiftClientY / svgRect.height) * CANVAS_H;
    setPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
  }, []);

  const closeInspector = useCallback(() => {
    const restoreId = selectedEntityId
      ? `node:${selectedEntityId}`
      : selectedRelationId
        ? `edge:${selectedRelationId}`
        : null;
    if (!restoreId) return;
    focusRestore.queueRestore([restoreId, addEntityButtonRef]);
    onSelectEntity(null);
    onSelectRelation(null);
  }, [focusRestore, onSelectEntity, onSelectRelation, selectedEntityId, selectedRelationId]);

  function toSvgPoint(clientX: number, clientY: number): NodePos {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    const scaleX = CANVAS_W / rect.width;
    const scaleY = CANVAS_H / rect.height;
    return {
      x: ((clientX - rect.left) * scaleX - pan.x) / zoom,
      y: ((clientY - rect.top) * scaleY - pan.y) / zoom,
    };
  }

  function handlePointerMove(event: React.PointerEvent<SVGSVGElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.kind === "node") {
      const pt = toSvgPoint(event.clientX, event.clientY);
      drag.moved = true;
      setPositions((prev) => ({
        ...prev,
        [drag.id]: { x: pt.x, y: pt.y },
      }));
    } else {
      const svg = svgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      const dx = ((event.clientX - drag.startX) / rect.width) * CANVAS_W;
      const dy = ((event.clientY - drag.startY) / rect.height) * CANVAS_H;
      setPan({ x: drag.originX + dx, y: drag.originY + dy });
    }
  }

  function handlePointerUp() {
    dragRef.current = null;
  }

  function resetLayout() {
    setPositions(computeInitialLayout(filteredEntities, visibleRelations));
    setPan({ x: 0, y: 0 });
    setZoom(1);
  }

  function panCanvas(dx: number, dy: number) {
    setPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
  }

  function nudgeNode(id: string, dx: number, dy: number) {
    setPositions((prev) => {
      const current = prev[id];
      if (!current) return prev;
      return {
        ...prev,
        [id]: {
          x: current.x + dx,
          y: current.y + dy,
        },
      };
    });
  }

  function requestDeleteEntity(id: string) {
    const entity = screenplay.entities.find((item) => item.id === id);
    if (!entity) return;
    setPendingDelete({
      kind: "entity",
      id,
      label: entity.name || entity.id,
    });
  }

  function requestDeleteRelation(id: string) {
    const relation = screenplay.relations.find((item) => item.id === id);
    if (!relation) return;
    const fromLabel = getEntityLabel(screenplay.entities, relation.from);
    const toLabel = getEntityLabel(screenplay.entities, relation.to);
    setPendingDelete({
      kind: "relation",
      id,
      label: `${fromLabel} ${relation.type || "关联"} ${toLabel}`,
    });
  }

  function confirmDelete() {
    if (!pendingDelete) return;
    const activeItems = viewMode === "graph" ? graphItemIds : listItemIds;
    const removedIds =
      pendingDelete.kind === "entity"
        ? [
            `node:${pendingDelete.id}`,
            ...visibleRelations
              .filter((rel) => rel.from === pendingDelete.id || rel.to === pendingDelete.id)
              .map((rel) => `edge:${rel.id}`),
          ]
        : [`edge:${pendingDelete.id}`];

    const survivingCandidates = getSurvivingFocusCandidates(activeItems, removedIds);
    suppressDialogFinalFocusRef.current = true;
    focusRestore.queueRestore(
      [...survivingCandidates, emptyAddEntityButtonRef, addEntityButtonRef],
      { deferFrames: 2 },
    );

    if (pendingDelete.kind === "entity") {
      removeEntity(pendingDelete.id);
    } else {
      removeRelation(pendingDelete.id);
    }
    setPendingDelete(null);
  }

  function addEntity() {
    const id = nextId("ent", screenplay.entities.map((item) => item.id));
    const entity: ScreenplayEntity = {
      id,
      type: typeFilters[0] ?? entityTypes[0] ?? "character",
      name: "新实体",
      properties: {},
    };
    onChange({ ...screenplay, entities: [...screenplay.entities, entity] });
    onSelectRelation(null);
    onSelectEntity(id);
  }

  function updateEntity(id: string, patch: Partial<ScreenplayEntity>) {
    onChange({
      ...screenplay,
      entities: screenplay.entities.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    });
  }

  function removeEntity(id: string) {
    onChange({ ...screenplay, ...withoutEntity(screenplay, id) });
    if (selectedEntityId === id) onSelectEntity(null);
  }

  function addRelation(fromId?: string, toId?: string) {
    const from = fromId ?? selectedEntityId ?? screenplay.entities[0]?.id ?? "";
    const to =
      toId ??
      screenplay.entities.find((item) => item.id !== from)?.id ??
      from;
    if (!from || !to) return;
    const id = nextId("rel", screenplay.relations.map((item) => item.id));
    const relation: ScreenplayRelation = {
      id,
      from,
      type: "关联",
      to,
      properties: {},
    };
    onChange({ ...screenplay, relations: [...screenplay.relations, relation] });
    setConnectFromId(null);
    onSelectEntity(null);
    onSelectRelation(id);
  }

  function updateRelation(id: string, patch: Partial<ScreenplayRelation>) {
    onChange({
      ...screenplay,
      relations: screenplay.relations.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    });
  }

  function removeRelation(id: string) {
    onChange({
      ...screenplay,
      relations: screenplay.relations.filter((item) => item.id !== id),
    });
    if (selectedRelationId === id) onSelectRelation(null);
  }

  function handleNodeClick(id: string) {
    if (connectFromId) {
      if (connectFromId !== id) {
        addRelation(connectFromId, id);
      } else {
        setConnectFromId(null);
      }
      return;
    }
    onSelectRelation(null);
    onSelectEntity(selectedEntityId === id ? null : id);
  }

  // Scoped Delete/Backspace inside SVG opens confirmation dialog; Escape cancels connect or clears selection
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (pendingDelete) return;
      const eventTarget = event.target as HTMLElement | null;
      if (eventTarget?.closest('[role="dialog"], [role="alertdialog"]')) return;

      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        if (connectFromId) {
          setConnectFromId(null);
          return;
        }
        if (selectedEntityId || selectedRelationId) {
          closeInspector();
        }
        return;
      }
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;

      if (!(event.target instanceof Node) || !svgRef.current?.contains(event.target)) {
        return;
      }

      if (selectedEntityId) {
        event.preventDefault();
        requestDeleteEntity(selectedEntityId);
        return;
      }
      if (selectedRelationId) {
        event.preventDefault();
        requestDeleteRelation(selectedRelationId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    pendingDelete,
    connectFromId,
    selectedEntityId,
    selectedRelationId,
    screenplay,
    closeInspector,
  ]);

  const hasSelection = Boolean(selectedEntity || selectedRelation);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col gap-3 px-3 pt-3 md:px-6 md:pt-5">
      <h1 className="sr-only">关系图谱</h1>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-1 items-center gap-2 max-lg:basis-full">
          <ToggleGroup aria-label="图谱视图" className="shrink-0" value={[viewMode]} onValueChange={value => { if (value[0] === "graph" || value[0] === "list") setViewMode(value[0]); }}>
            <Toggle value="graph" render={<Button variant="ghost" size="sm"><Network />图谱</Button>} />
            <Toggle value="list" render={<Button variant="ghost" size="sm"><List />清单</Button>} />
          </ToggleGroup>
          {entityTypes.length > 0 ? (
            <div className="flex min-w-0 items-center gap-1 overflow-x-auto py-1 *:shrink-0">
              <ToggleChip
                onClick={() => setTypeFilters([])}
                pressed={typeFilters.length === 0}
                size="sm"
              >
                全部
              </ToggleChip>
              {entityTypes.map((type) => {
                const style = getEntityTypeStyle(type, entityTypes);
                const active = typeFilters.includes(type);
                return (
                  <ToggleChip
                    key={type}
                    onClick={() =>
                      setTypeFilters((cur) =>
                        cur.includes(type)
                          ? cur.filter((item) => item !== type)
                          : [...cur, type],
                      )
                    }
                    pressed={active}
                    size="sm"
                  >
                    <span aria-hidden="true" className={`size-1.5 rounded-full ${style.dotClass}`} />
                    {type}
                  </ToggleChip>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="flex min-w-0 items-center gap-1.5 max-lg:w-full">
          <div className="relative min-w-0 flex-1 lg:w-44">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-foreground-muted" />
            <Input
              aria-label="筛选实体"
              className="ps-8"
              inputSize="sm"
              onChange={(event) => setQuery(event.target.value)}
              placeholder="筛选实体或属性"
              value={query}
            />
          </div>
          <Button onClick={addEntity} ref={addEntityButtonRef} size="sm" type="button" variant="outline">
            <Plus data-icon="start" />
            实体
          </Button>
          <Button
            disabled={screenplay.entities.length < 2}
            onClick={() => addRelation()}
            size="sm"
            type="button"
            variant="outline"
          >
            <Link data-icon="start" />
            关系
          </Button>
          {viewMode === "graph" ? (
            <Button
              aria-label="重置视图"
              onClick={resetLayout}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <Focus2 />
            </Button>
          ) : null}
        </div>
      </div>

      <StatusRegion className="flex items-center justify-between gap-2 rounded-lg border border-primary-muted bg-primary-subtle px-3 py-2 text-xs text-foreground">
        {connectFromId ? (
          <>
            <span>
              正在从 <strong>{getEntityLabel(screenplay.entities, connectFromId)}</strong> 连线 — 点击任意目标节点完成连接
            </span>
            <Button onClick={() => setConnectFromId(null)} size="sm" type="button" variant="ghost">
              取消
            </Button>
          </>
        ) : null}
      </StatusRegion>

      {/* Main split: Graph/List + Docked Inspector */}
      <div
        className={`relative grid min-h-0 flex-1 grid-cols-1 gap-3 ${
          hasSelection
            ? "max-lg:grid-rows-[minmax(16rem,1fr)_minmax(12rem,42%)] lg:grid-cols-[minmax(0,1fr)_20rem] lg:grid-rows-1"
            : ""
        }`}
      >
        {viewMode === "graph" ? (
          <div className="relative min-h-0 overflow-hidden rounded-xl border border-border bg-background">
            {filteredEntities.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                <LayoutGrid className="size-6 text-foreground-muted" />
                <p className="text-sm text-foreground-muted">
                  {screenplay.entities.length === 0 ? "还没有实体节点" : "没有匹配的实体"}
                </p>
                <Button onClick={addEntity} ref={emptyAddEntityButtonRef} size="sm" type="button" variant="outline">
                  <Plus data-icon="start" />
                  新建实体
                </Button>
              </div>
            ) : (
              <>
                <p className="sr-only" id={graphHelpId}>
                  使用方向键在故事图谱的节点和关系之间切换焦点，按 Enter 或空格选中节点或完成连线，按 Shift 加方向键微调已选节点位置，按 Delete 或 Backspace 删除已选项。
                </p>
                <svg
                  aria-describedby={graphHelpId}
                  aria-label="故事图谱"
                  className="h-full w-full cursor-grab touch-none select-none active:cursor-grabbing"
                  onPointerDown={(event) => {
                    if (event.target === event.currentTarget) {
                      dragRef.current = {
                        kind: "pan",
                        startX: event.clientX,
                        startY: event.clientY,
                        originX: pan.x,
                        originY: pan.y,
                      };
                    }
                  }}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onWheel={(event) => {
                    event.preventDefault();
                    setZoom((z) => Math.max(0.55, Math.min(1.85, z - event.deltaY * 0.0008)));
                  }}
                  ref={svgRef}
                  role="region"
                  viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
                >
                  <defs>
                    <marker
                      id="sf-arrow"
                      markerHeight="7"
                      markerWidth="7"
                      orient="auto"
                      refX="14"
                      refY="3.5"
                    >
                      <path
                        d="M 0 0.7 L 6.2 3.5 L 0 6.3 z"
                        fill="var(--color-border-emphasis)"
                      />
                    </marker>
                    <marker
                      id="sf-arrow-muted"
                      markerHeight="7"
                      markerWidth="7"
                      orient="auto"
                      refX="14"
                      refY="3.5"
                    >
                      <path
                        d="M 0 0.7 L 6.2 3.5 L 0 6.3 z"
                        fill="var(--color-border-strong)"
                        fillOpacity={0.7}
                      />
                    </marker>
                    <marker
                      id="sf-arrow-active"
                      markerHeight="7"
                      markerWidth="7"
                      orient="auto"
                      refX="14"
                      refY="3.5"
                    >
                      <path
                        d="M 0 0.7 L 6.2 3.5 L 0 6.3 z"
                        fill="var(--color-primary)"
                      />
                    </marker>
                  </defs>

                  <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
                    {/* Edges */}
                    {edgeCurves.map(({ rel, offset }) => {
                      const a = positions[rel.from];
                      const b = positions[rel.to];
                      if (!a || !b) return null;
                      const isSelected = selectedRelationId === rel.id;
                      const isConnected =
                        !focusId || rel.from === focusId || rel.to === focusId;
                      const isLive =
                        (touched?.kind === "relation" && touched.id === rel.id) || (running && target?.kind === "relation" && target.id === rel.id);

                      const mx = (a.x + b.x) / 2;
                      const my = (a.y + b.y) / 2;
                      const dx = b.x - a.x;
                      const dy = b.y - a.y;
                      const len = Math.hypot(dx, dy) || 1;
                      const nx = -dy / len;
                      const ny = dx / len;
                      const cx = mx + nx * (offset || 18);
                      const cy = my + ny * (offset || 18);
                      const labelX = 0.25 * a.x + 0.5 * cx + 0.25 * b.x;
                      const labelY = 0.25 * a.y + 0.5 * cy + 0.25 * b.y;
                      const d = `M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}`;
                      const emphasized = isSelected || isLive || (Boolean(focusId) && isConnected);
                      const edgeItemId = `edge:${rel.id}`;
                      const isItemFocused = focusedGraphItemId === edgeItemId;
                      const isDimmed = !isConnected && !isSelected && !isLive && !isItemFocused;
                      const fromLabel = getEntityLabel(screenplay.entities, rel.from);
                      const toLabel = getEntityLabel(screenplay.entities, rel.to);
                      const relType = rel.type || "关联";
                      const labelWidth = Math.max(44, relType.length * 11 + 14);
                      const labelHitWidth = Math.max(labelWidth, Math.ceil(24 / zoom));
                      const labelHitHeight = Math.max(20, Math.ceil(24 / zoom));

                      return (
                        <g
                          aria-label={`关系：${fromLabel} ${relType} ${toLabel}`}
                          aria-pressed={isSelected}
                          className="sf-graph-item cursor-pointer"
                          key={rel.id}
                          onBlur={() =>
                            setFocusedGraphItemId((cur) => (cur === edgeItemId ? null : cur))
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            onSelectEntity(null);
                            onSelectRelation(selectedRelationId === rel.id ? null : rel.id);
                          }}
                          onFocus={(event) => {
                            graphRoving.setActiveId(edgeItemId);
                            setFocusedGraphItemId(edgeItemId);
                            ensureFocusedItemVisible(event.currentTarget);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              event.stopPropagation();
                              onSelectEntity(null);
                              onSelectRelation(selectedRelationId === rel.id ? null : rel.id);
                              return;
                            }
                            graphRoving.handleKeyDown(edgeItemId, event);
                          }}
                          onPointerDown={(event) => event.stopPropagation()}
                          ref={graphRoving.registerItem(edgeItemId)}
                          role="button"
                          tabIndex={graphRoving.getTabIndex(edgeItemId)}
                        >
                          <path
                            d={d}
                            fill="none"
                            stroke="transparent"
                            strokeWidth={24}
                            vectorEffect="non-scaling-stroke"
                          />
                          <path
                            className="sf-graph-focus-outer"
                            d={d}
                            fill="none"
                            stroke="var(--color-background)"
                            strokeWidth={6}
                          />
                          <path
                            className="sf-graph-focus-inner"
                            d={d}
                            fill="none"
                            stroke="var(--focus-ring)"
                            strokeWidth={3}
                          />
                          <path
                            d={d}
                            fill="none"
                            markerEnd={
                              emphasized
                                ? "url(#sf-arrow-active)"
                                : isDimmed
                                  ? "url(#sf-arrow-muted)"
                                  : "url(#sf-arrow)"
                            }
                            stroke={
                              emphasized
                                ? "var(--color-primary)"
                                : isDimmed
                                  ? "var(--color-border)"
                                  : "var(--color-border-strong)"
                            }
                            strokeDasharray={isLive ? "5 4" : undefined}
                            strokeOpacity={isDimmed ? 0.65 : 1}
                            className={isLive ? "live-link" : undefined}
                            strokeWidth={emphasized ? 2 : isDimmed ? 1.25 : 1.35}
                          />
                          <g transform={`translate(${labelX} ${labelY})`}>
                            <rect
                              fill="transparent"
                              height={labelHitHeight}
                              width={labelHitWidth}
                              x={-labelHitWidth / 2}
                              y={-labelHitHeight / 2}
                            />
                            <rect
                              className="sf-graph-focus-outer"
                              fill="none"
                              height={26}
                              rx={9}
                              stroke="var(--color-background)"
                              strokeWidth={5.5}
                              width={labelWidth + 6}
                              x={-labelWidth / 2 - 3}
                              y={-13}
                            />
                            <rect
                              className="sf-graph-focus-inner"
                              fill="none"
                              height={26}
                              rx={9}
                              stroke="var(--focus-ring)"
                              strokeWidth={2.5}
                              width={labelWidth + 6}
                              x={-labelWidth / 2 - 3}
                              y={-13}
                            />
                            <rect
                              fill="var(--color-background)"
                              height={20}
                              rx={6}
                              stroke={
                                emphasized
                                  ? "var(--color-primary)"
                                  : isDimmed
                                    ? "var(--color-border-muted)"
                                    : "var(--color-border)"
                              }
                              strokeWidth={1}
                              width={labelWidth}
                              x={-labelWidth / 2}
                              y={-10}
                            />
                            <text
                              dominantBaseline="central"
                              fill={
                                emphasized || isItemFocused
                                  ? "var(--color-foreground-intense)"
                                  : "var(--color-foreground-muted)"
                              }
                              fontSize={10.5}
                              textAnchor="middle"
                            >
                              {relType}
                            </text>
                          </g>
                        </g>
                      );
                    })}

                    {/* Nodes */}
                    {filteredEntities.map((entity) => {
                      const pos = positions[entity.id];
                      if (!pos) return null;
                      const style = getEntityTypeStyle(entity.type, entityTypes);
                      const degree = degreeMap.get(entity.id) ?? 0;
                      const radius = Math.min(28, 17 + degree * 2);
                      const isSelected = selectedEntityId === entity.id;
                      const isConnectSource = connectFromId === entity.id;
                      const isLive = (touched?.kind === "entity" && touched.id === entity.id) || (running && target?.kind === "entity" && target.id === entity.id);
                      const nodeItemId = `node:${entity.id}`;
                      const isItemFocused = focusedGraphItemId === nodeItemId;
                      const dimmed =
                        connectedIds !== null && !connectedIds.has(entity.id) && !isItemFocused;
                      const nodeName = entity.name || entity.id;
                      const nodeType = entity.type || "实体";
                      const connectHint = isConnectSource
                        ? "，当前连线起点"
                        : connectFromId
                          ? "，按 Enter 或空格完成连线"
                          : "";

                      return (
                        <g
                          aria-label={`${nodeName}，类型：${nodeType}，${degree} 条关系${connectHint}`}
                          aria-pressed={isSelected}
                          className="sf-graph-item cursor-pointer"
                          key={entity.id}
                          onBlur={() =>
                            setFocusedGraphItemId((cur) => (cur === nodeItemId ? null : cur))
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            handleNodeClick(entity.id);
                          }}
                          onFocus={(event) => {
                            graphRoving.setActiveId(nodeItemId);
                            setFocusedGraphItemId(nodeItemId);
                            ensureFocusedItemVisible(event.currentTarget);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              event.stopPropagation();
                              handleNodeClick(entity.id);
                              return;
                            }
                            if (event.shiftKey && isSelected) {
                              if (event.key === "ArrowUp") {
                                event.preventDefault();
                                event.stopPropagation();
                                nudgeNode(entity.id, 0, -NODE_NUDGE_STEP);
                                return;
                              }
                              if (event.key === "ArrowDown") {
                                event.preventDefault();
                                event.stopPropagation();
                                nudgeNode(entity.id, 0, NODE_NUDGE_STEP);
                                return;
                              }
                              if (event.key === "ArrowLeft") {
                                event.preventDefault();
                                event.stopPropagation();
                                nudgeNode(entity.id, -NODE_NUDGE_STEP, 0);
                                return;
                              }
                              if (event.key === "ArrowRight") {
                                event.preventDefault();
                                event.stopPropagation();
                                nudgeNode(entity.id, NODE_NUDGE_STEP, 0);
                                return;
                              }
                            }
                            graphRoving.handleKeyDown(nodeItemId, event);
                          }}
                          onPointerDown={(event) => {
                            event.stopPropagation();
                            dragRef.current = { kind: "node", id: entity.id, moved: false };
                          }}
                          onPointerEnter={() => setHoveredEntityId(entity.id)}
                          onPointerLeave={() => setHoveredEntityId((cur) => (cur === entity.id ? null : cur))}
                          ref={graphRoving.registerItem(nodeItemId)}
                          role="button"
                          tabIndex={graphRoving.getTabIndex(nodeItemId)}
                          transform={`translate(${pos.x} ${pos.y})`}
                        >
                          <circle
                            className="sf-graph-focus-outer"
                            fill="none"
                            r={radius + 5}
                            stroke="var(--color-background)"
                            strokeWidth={5.5}
                          />
                          <circle
                            className="sf-graph-focus-inner"
                            fill="none"
                            r={radius + 5}
                            stroke="var(--focus-ring)"
                            strokeWidth={2.5}
                          />

                          {isLive ? (
                            <circle
                              className="sf-live-ring"
                              fill="none"
                              r={radius + 5}
                              stroke={style.cssColor}
                              strokeWidth={2}
                            />
                          ) : null}

                          {isSelected ? (
                            <circle
                              fill="none"
                              r={radius + 6}
                              stroke="var(--color-primary)"
                              strokeOpacity={0.35}
                              strokeWidth={3}
                            />
                          ) : null}

                          <circle
                            fill="var(--color-background)"
                            r={radius}
                            stroke={isSelected ? "var(--color-primary)" : style.cssColor}
                            strokeOpacity={dimmed ? 0.4 : 1}
                            strokeWidth={isSelected ? 2.5 : 2}
                          />
                          <circle fill={style.cssColor} fillOpacity={dimmed ? 0.5 : 1} r={5} />

                          <text
                            dominantBaseline="hanging"
                            fill={
                              dimmed
                                ? "var(--color-foreground-muted)"
                                : "var(--color-foreground-intense)"
                            }
                            fontSize={12}
                            fontWeight={600}
                            textAnchor="middle"
                            y={radius + 7}
                          >
                            {nodeName}
                          </text>
                          <text
                            dominantBaseline="hanging"
                            fill="var(--color-foreground-muted)"
                            fontFamily="var(--font-mono)"
                            fontSize={9.5}
                            textAnchor="middle"
                            y={radius + 23}
                          >
                            {entity.type}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                </svg>

                {/* Canvas pan and zoom controls overlay */}
                <Toolbar
                  aria-label="画布控制"
                  className="absolute bottom-3 left-3 flex items-center gap-1 rounded-lg border border-border bg-background-soft p-1 backdrop-blur-md"
                  ref={canvasToolbarRef}
                >
                  <ToolbarGroup aria-label="平移画布" className="gap-0.5">
                    <ToolbarButton
                      aria-label="向左平移画布"
                      onClick={() => panCanvas(PAN_STEP, 0)}
                      render={
                        <Button size="icon-sm" title="向左平移画布" type="button" variant="ghost">
                          <ArrowLeft />
                        </Button>
                      }
                    />
                    <ToolbarButton
                      aria-label="向上平移画布"
                      onClick={() => panCanvas(0, PAN_STEP)}
                      render={
                        <Button size="icon-sm" title="向上平移画布" type="button" variant="ghost">
                          <ArrowUp />
                        </Button>
                      }
                    />
                    <ToolbarButton
                      aria-label="向下平移画布"
                      onClick={() => panCanvas(0, -PAN_STEP)}
                      render={
                        <Button size="icon-sm" title="向下平移画布" type="button" variant="ghost">
                          <ArrowDown />
                        </Button>
                      }
                    />
                    <ToolbarButton
                      aria-label="向右平移画布"
                      onClick={() => panCanvas(-PAN_STEP, 0)}
                      render={
                        <Button size="icon-sm" title="向右平移画布" type="button" variant="ghost">
                          <ArrowRight />
                        </Button>
                      }
                    />
                    <ToolbarButton
                      aria-label="重置画布视图"
                      onClick={resetLayout}
                      render={
                        <Button size="icon-sm" title="重置视图" type="button" variant="ghost">
                          <Focus2 />
                        </Button>
                      }
                    />
                  </ToolbarGroup>
                  <ToolbarSeparator orientation="vertical" />
                  <ToolbarGroup aria-label="缩放画布" className="items-center gap-0.5">
                    <ToolbarButton
                      aria-label="缩小"
                      onClick={() => setZoom((z) => Math.max(0.55, +(z - 0.15).toFixed(2)))}
                      render={
                        <Button size="icon-sm" title="缩小" type="button" variant="ghost">
                          <Minus />
                        </Button>
                      }
                    />
                    <span className="w-10 text-center font-mono text-xs text-foreground-muted">
                      {Math.round(zoom * 100)}%
                    </span>
                    <ToolbarButton
                      aria-label="放大"
                      onClick={() => setZoom((z) => Math.min(1.85, +(z + 0.15).toFixed(2)))}
                      render={
                        <Button size="icon-sm" title="放大" type="button" variant="ghost">
                          <Plus />
                        </Button>
                      }
                    />
                  </ToolbarGroup>
                </Toolbar>
              </>
            )}
          </div>
        ) : (
          <div className="grid min-h-0 grid-cols-1 gap-3 max-md:grid-rows-2 md:grid-cols-2">
            <ScrollArea className="min-h-0 rounded-xl border border-border bg-background p-2">
              <div className="space-y-1.5">
                <h2 className="px-3 pt-1 pb-0.5 text-xs font-medium text-foreground-muted">实体列表</h2>
                {matches.length === 0 && <p className="py-8 text-center text-sm text-foreground-muted">没有匹配的实体</p>}
                {matches.map((entity) => {
                  const style = getEntityTypeStyle(entity.type, entityTypes);
                  const active = selectedEntityId === entity.id;
                  const propCount = Object.keys(entity.properties ?? {}).length;
                  const rowId = `node:${entity.id}`;
                  return (
                    <SelectableRowButton
                      key={entity.id}
                      onClick={() => {
                        onSelectRelation(null);
                        onSelectEntity(entity.id);
                      }}
                      onFocus={() => listRoving.setActiveId(rowId)}
                      onKeyDown={(event) => listRoving.handleKeyDown(rowId, event)}
                      ref={listRoving.registerItem(rowId)}
                      selected={active}
                      tabIndex={listRoving.getTabIndex(rowId)}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${style.dotClass}`} />
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-foreground-intense">
                            {entity.name || entity.id}
                          </span>
                          <span className="block font-mono text-xs text-foreground-muted">
                            {entity.type}
                          </span>
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-xs text-foreground-muted">
                        {propCount} 属性
                      </span>
                    </SelectableRowButton>
                  );
                })}
              </div>
            </ScrollArea>

            <ScrollArea className="min-h-0 rounded-xl border border-border bg-background p-2">
              <div className="space-y-1.5">
                <h2 className="px-3 pt-1 pb-0.5 text-xs font-medium text-foreground-muted">关系列表</h2>
                {visibleRelations.length === 0 ? (
                  <p className="py-10 text-center text-xs text-foreground-muted">暂无关系</p>
                ) : (
                  visibleRelations.map((rel) => {
                    const active = selectedRelationId === rel.id;
                    const rowId = `edge:${rel.id}`;
                    return (
                      <SelectableRowButton
                        className="text-xs"
                        key={rel.id}
                        onClick={() => {
                          onSelectEntity(null);
                          onSelectRelation(rel.id);
                        }}
                        onFocus={() => listRoving.setActiveId(rowId)}
                        onKeyDown={(event) => listRoving.handleKeyDown(rowId, event)}
                        ref={listRoving.registerItem(rowId)}
                        selected={active}
                        tabIndex={listRoving.getTabIndex(rowId)}
                      >
                        <span className="truncate font-medium text-foreground">
                          {getEntityLabel(screenplay.entities, rel.from)}
                        </span>
                        <span className="shrink-0 rounded-md bg-background-muted px-2 py-0.5 font-mono text-foreground-muted">
                          {rel.type}
                        </span>
                        <span className="truncate font-medium text-foreground">
                          {getEntityLabel(screenplay.entities, rel.to)}
                        </span>
                      </SelectableRowButton>
                    );
                  })
                )}
              </div>
            </ScrollArea>
          </div>
        )}

        {/* Docked On-Demand Inspector Panel (Only visible when a node or edge is selected) */}
        {hasSelection ? (
        <aside aria-labelledby={inspectorHeadingId} data-working={running && target?.id === (selectedEntity?.id ?? selectedRelation?.id) || undefined} className="sf-inspector sf-animate-in flex min-h-0 w-full flex-col overflow-hidden rounded-xl border border-border bg-background lg:w-80">
          {selectedEntity ? (
            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-4 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`size-2.5 rounded-full ${
                        getEntityTypeStyle(selectedEntity.type, entityTypes).dotClass
                      }`}
                    />
                    <h2 id={inspectorHeadingId} className="text-xs font-medium text-foreground-muted">实体详情</h2>
                    <DirectEdit label="修改实体" target={{ kind: "entity", id: selectedEntity.id, label: selectedEntity.name }} />
                  </div>
                  <Button
                    aria-label="关闭检查器"
                    onClick={closeInspector}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                  >
                    <X />
                  </Button>
                </div>

                <div className="grid grid-cols-1 gap-3">
                  <Field>
                    <FieldLabel>名称</FieldLabel>
                    <Input
                      inputSize="sm"
                      onChange={(event) =>
                        updateEntity(selectedEntity.id, { name: event.target.value })
                      }
                      value={selectedEntity.name}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>类型</FieldLabel>
                    <Input
                      inputSize="sm"
                      list="sf-entity-types"
                      onChange={(event) =>
                        updateEntity(selectedEntity.id, { type: event.target.value })
                      }
                      placeholder="任意类型"
                      value={selectedEntity.type}
                    />
                    <datalist id="sf-entity-types">
                      {entityTypes.map((type) => (
                        <option key={type} value={type} />
                      ))}
                    </datalist>
                  </Field>
                </div>

                <Separator />

                <PropertiesEditor
                  onChange={(properties) => updateEntity(selectedEntity.id, { properties })}
                  properties={selectedEntity.properties ?? {}}
                  owner={{ kind: "entity", id: selectedEntity.id, label: selectedEntity.name }}
                />

                <Separator />

                {/* Connected Relations */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-medium text-foreground-muted">关系连接</h3>
                    <Button
                      disabled={screenplay.entities.length < 2}
                      onClick={() =>
                        viewMode === "graph"
                          ? setConnectFromId(selectedEntity.id)
                          : addRelation(selectedEntity.id)
                      }
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      <Link data-icon="start" />
                      连线
                    </Button>
                  </div>

                  {(() => {
                    const rels = getEntityRelations(screenplay, selectedEntity.id);
                    if (rels.length === 0) {
                      return <p className="text-xs text-foreground-muted">暂无连接</p>;
                    }
                    return (
                      <div className="space-y-1">
                        {rels.map((rel) => {
                          const outgoing = rel.from === selectedEntity.id;
                          const targetId = outgoing ? rel.to : rel.from;
                          return (
                            <div
                              className="flex items-center justify-between gap-1.5 rounded-lg bg-background-muted px-2.5 py-1.5 text-xs"
                              key={rel.id}
                            >
                              <button
                                className="min-w-0 flex-1 truncate text-left hover:text-foreground-intense"
                                onClick={() => {
                                  onSelectEntity(null);
                                  onSelectRelation(rel.id);
                                }}
                                type="button"
                              >
                                <span className="font-mono text-foreground-muted">
                                  {outgoing ? `${rel.type} → ` : `← ${rel.type} `}
                                </span>
                                <span className="font-medium text-foreground">
                                  {getEntityLabel(screenplay.entities, targetId)}
                                </span>
                              </button>
                              <Button
                                aria-label="跳转到关联节点"
                                onClick={() => onSelectEntity(targetId)}
                                size="icon-sm"
                                type="button"
                                variant="ghost"
                              >
                                <ArrowRight />
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}
                </div>

                {/* Appearing scenes */}
                {(() => {
                  const scenes = getEntityAppearingScenes(screenplay, selectedEntity.id);
                  if (scenes.length === 0) return null;
                  return (
                    <>
                      <Separator />
                      <div className="space-y-2">
                        <h3 className="text-xs font-medium text-foreground-muted">关联场景</h3>
                        <div className="flex flex-wrap gap-1.5">
                          {scenes.map((scene) => (
                            <Chip
                              key={scene.id}
                              onClick={() => onJumpToScene(scene.id)}
                              size="sm"
                              variant="outline"
                            >
                              {scene.title}
                            </Chip>
                          ))}
                        </div>
                      </div>
                    </>
                  );
                })()}

                {viewMode === "graph" && positions[selectedEntity.id] ? (
                  <>
                    <Separator />
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-foreground-muted">节点位置</span>
                        <span className="font-mono text-xs text-foreground-muted">
                          X {Math.round(positions[selectedEntity.id].x)} · Y {Math.round(positions[selectedEntity.id].y)}
                        </span>
                      </div>
                      <Toolbar
                        aria-label="微调节点位置"
                        className="w-full justify-between border-border bg-background-muted"
                      >
                        <ToolbarButton
                          aria-label="向左微调节点"
                          onClick={() => nudgeNode(selectedEntity.id, -NODE_NUDGE_STEP, 0)}
                          render={
                            <Button size="icon-sm" title="向左微调" type="button" variant="ghost">
                              <ArrowLeft />
                            </Button>
                          }
                        />
                        <ToolbarButton
                          aria-label="向上微调节点"
                          onClick={() => nudgeNode(selectedEntity.id, 0, -NODE_NUDGE_STEP)}
                          render={
                            <Button size="icon-sm" title="向上微调" type="button" variant="ghost">
                              <ArrowUp />
                            </Button>
                          }
                        />
                        <ToolbarButton
                          aria-label="向下微调节点"
                          onClick={() => nudgeNode(selectedEntity.id, 0, NODE_NUDGE_STEP)}
                          render={
                            <Button size="icon-sm" title="向下微调" type="button" variant="ghost">
                              <ArrowDown />
                            </Button>
                          }
                        />
                        <ToolbarButton
                          aria-label="向右微调节点"
                          onClick={() => nudgeNode(selectedEntity.id, NODE_NUDGE_STEP, 0)}
                          render={
                            <Button size="icon-sm" title="向右微调" type="button" variant="ghost">
                              <ArrowRight />
                            </Button>
                          }
                        />
                      </Toolbar>
                    </div>
                  </>
                ) : null}

                <Separator />

                <Button
                  className="w-full text-error-emphasis hover:bg-error-soft"
                  onClick={() => requestDeleteEntity(selectedEntity.id)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <Trash data-icon="start" />
                  删除实体
                </Button>
              </div>
            </ScrollArea>
          ) : selectedRelation ? (
            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-4 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 id={inspectorHeadingId} className="text-xs font-medium text-foreground-muted">关系详情</h2>
                    <DirectEdit label="修改关系" target={{ kind: "relation", id: selectedRelation.id, label: `${getEntityLabel(screenplay.entities, selectedRelation.from)} · ${selectedRelation.type} · ${getEntityLabel(screenplay.entities, selectedRelation.to)}` }} />
                  </div>
                  <Button
                    aria-label="关闭检查器"
                    onClick={closeInspector}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                  >
                    <X />
                  </Button>
                </div>

                <div className="space-y-3">
                  <Field>
                    <FieldLabel>起点实体</FieldLabel>
                    <Select
                      onValueChange={(value) => {
                        if (typeof value === "string") {
                          updateRelation(selectedRelation.id, { from: value });
                        }
                      }}
                      size="sm"
                      value={selectedRelation.from || null}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="选择起点">{getEntityLabel(screenplay.entities, selectedRelation.from) || undefined}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {screenplay.entities.map((entity) => (
                          <SelectItem key={entity.id} value={entity.id}>
                            {entity.name} ({entity.type})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>

                  <Field>
                    <FieldLabel>关系类型</FieldLabel>
                    <Input
                      inputSize="sm"
                      list="sf-relation-types"
                      onChange={(event) =>
                        updateRelation(selectedRelation.id, { type: event.target.value })
                      }
                      placeholder="例如：怀疑、隐藏、位于"
                      value={selectedRelation.type}
                    />
                    <datalist id="sf-relation-types">
                      {relationTypes.map((type) => (
                        <option key={type} value={type} />
                      ))}
                    </datalist>
                  </Field>

                  <Field>
                    <FieldLabel>终点实体</FieldLabel>
                    <Select
                      onValueChange={(value) => {
                        if (typeof value === "string") {
                          updateRelation(selectedRelation.id, { to: value });
                        }
                      }}
                      size="sm"
                      value={selectedRelation.to || null}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="选择终点">{getEntityLabel(screenplay.entities, selectedRelation.to) || undefined}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {screenplay.entities.map((entity) => (
                          <SelectItem key={entity.id} value={entity.id}>
                            {entity.name} ({entity.type})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>

                <Separator />

                <PropertiesEditor
                  onChange={(properties) => updateRelation(selectedRelation.id, { properties })}
                  properties={selectedRelation.properties ?? {}}
                  owner={{ kind: "relation", id: selectedRelation.id, label: selectedRelation.type }}
                  title="关系属性"
                />

                <Separator />

                <Button
                  className="w-full text-error-emphasis hover:bg-error-soft"
                  onClick={() => requestDeleteRelation(selectedRelation.id)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <Trash data-icon="start" />
                  删除关系
                </Button>
              </div>
            </ScrollArea>
          ) : null}
        </aside>
        ) : null}
      </div>

      <AlertDialog
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        open={Boolean(pendingDelete)}
      >
        <AlertDialogContent
          finalFocus={() => {
            if (suppressDialogFinalFocusRef.current) {
              suppressDialogFinalFocusRef.current = false;
              return false;
            }
            return true;
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingDelete?.kind === "entity" ? "确认删除实体？" : "确认删除关系？"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete?.kind === "entity"
                ? `将删除实体「${pendingDelete.label}」及其关联关系，此操作可通过撤销恢复。`
                : pendingDelete
                  ? `将删除关系「${pendingDelete.label}」，此操作可通过撤销恢复。`
                  : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button type="button" variant="outline">
                  取消
                </Button>
              }
            />
            <Button onClick={confirmDelete} type="button" variant="destructive">
              确认删除
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
