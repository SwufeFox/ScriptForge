"use client";

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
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
import { Chip } from "./chip";
import { Field, FieldLabel } from "@appica/ui-react/field";
import { Input } from "@appica/ui-react/input";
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
  type EntityPreviewIndex,
  type TypeVisualStyle,
  createEntityPreviewIndex,
  getEntityAppearingScenes,
  getEntityRelations,
  getIndexedEntityLabel,
  getIndexedEntityTypeStyle,
  nextId,
  propertyText,
  withoutEntity,
} from "../lib/screenplay-helpers";
import {
  CANVAS_H,
  CANVAS_W,
  type EdgeCurve,
  NODE_NUDGE_STEP,
  type NodePos,
  type NodePositionStore,
  PAN_STEP,
  SEARCH_DEBOUNCE_MS,
  buildGraphItemIds,
  computeInitialLayout,
  createGraphMembershipKey,
  createNodePositionStore,
} from "../lib/story-graph-utils";
import {
  getSurvivingFocusCandidates,
  useFocusRestoration,
} from "../lib/use-focus-restoration";
import { useRovingFocus } from "../lib/use-roving-focus";
import type { AgentTarget, TouchedTarget } from "../types/api";
import type {
  ScreenplayDocument,
  ScreenplayEntity,
  ScreenplayRelation,
} from "../types/screenplay";
import { PropertiesEditor } from "./properties-editor";
import { DirectEdit, useDirection } from "./direct-edit";
import { AccessibleScrollArea, buildAccessibleLabel, SelectableRowButton, StatusRegion } from "./a11y-primitives";
import { ToggleChip } from "./toggle-chip";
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

interface CanvasActionsHandle {
  resetView: () => void;
  focusItem: (id: string) => boolean;
  getItemIds: () => readonly string[];
}

interface ListActionsHandle {
  focusItem: (id: string) => boolean;
  getItemIds: () => readonly string[];
}

interface GraphEdgeProps {
  rel: ScreenplayRelation;
  offset: number;
  positionStore: NodePositionStore;
  fromLabel: string;
  toLabel: string;
  isSelected: boolean;
  isDimmed: boolean;
  isItemFocused: boolean;
  emphasized: boolean;
  isLive: boolean;
  minHitSize: number;
  tabIndex: 0 | -1;
  itemRef: (node: SVGGElement | null) => void;
  onEdgeBlur: (itemId: string) => void;
  onEdgeClick: (relId: string) => void;
  onEdgeFocus: (itemId: string, element: SVGGElement) => void;
  onEdgeKeyDown: (relId: string, itemId: string, event: ReactKeyboardEvent<SVGGElement>) => void;
}

export const GraphEdge = memo(function GraphEdge({
  rel,
  offset,
  positionStore,
  fromLabel,
  toLabel,
  isSelected,
  isDimmed,
  isItemFocused,
  emphasized,
  isLive,
  minHitSize,
  tabIndex,
  itemRef,
  onEdgeBlur,
  onEdgeClick,
  onEdgeFocus,
  onEdgeKeyDown,
}: GraphEdgeProps) {
  const subscribeFrom = useCallback(
    (listener: () => void) => positionStore.subscribeEntity(rel.from, listener),
    [positionStore, rel.from],
  );
  const getFromSnapshot = useCallback(
    () => positionStore.getPosition(rel.from),
    [positionStore, rel.from],
  );
  const subscribeTo = useCallback(
    (listener: () => void) => positionStore.subscribeEntity(rel.to, listener),
    [positionStore, rel.to],
  );
  const getToSnapshot = useCallback(
    () => positionStore.getPosition(rel.to),
    [positionStore, rel.to],
  );
  const fromPos = useSyncExternalStore(subscribeFrom, getFromSnapshot, getFromSnapshot);
  const toPos = useSyncExternalStore(subscribeTo, getToSnapshot, getToSnapshot);

  if (!fromPos || !toPos) return null;

  const mx = (fromPos.x + toPos.x) / 2;
  const my = (fromPos.y + toPos.y) / 2;
  const dx = toPos.x - fromPos.x;
  const dy = toPos.y - fromPos.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const cx = mx + nx * (offset || 18);
  const cy = my + ny * (offset || 18);
  const labelX = 0.25 * fromPos.x + 0.5 * cx + 0.25 * toPos.x;
  const labelY = 0.25 * fromPos.y + 0.5 * cy + 0.25 * toPos.y;
  const d = `M ${fromPos.x} ${fromPos.y} Q ${cx} ${cy} ${toPos.x} ${toPos.y}`;
  const edgeItemId = `edge:${rel.id}`;
  const relType = rel.type || "关联";
  const labelWidth = Math.max(44, relType.length * 11 + 14);
  const labelHitWidth = Math.max(labelWidth, minHitSize);
  const labelHitHeight = Math.max(20, minHitSize);

  return (
    <g
      aria-label={`关系：${fromLabel} ${relType} ${toLabel}`}
      aria-pressed={isSelected}
      className="sf-graph-item cursor-pointer"
      onBlur={() => onEdgeBlur(edgeItemId)}
      onClick={(event) => {
        event.stopPropagation();
        onEdgeClick(rel.id);
      }}
      onFocus={(event) => onEdgeFocus(edgeItemId, event.currentTarget)}
      onKeyDown={(event) => onEdgeKeyDown(rel.id, edgeItemId, event)}
      onPointerDown={(event) => event.stopPropagation()}
      ref={itemRef}
      role="button"
      tabIndex={tabIndex}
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
              ? "var(--graph-edge-dimmed)"
              : "var(--graph-edge)"
        }
        strokeDasharray={isLive ? "5 4" : isDimmed ? "4 3" : undefined}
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
                ? "var(--graph-edge-dimmed)"
                : "var(--graph-edge)"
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
});

interface GraphNodeProps {
  entity: ScreenplayEntity;
  positionStore: NodePositionStore;
  style: TypeVisualStyle;
  degree: number;
  descId: string;
  minNodeHitRadius: number;
  isSelected: boolean;
  isLive: boolean;
  dimmed: boolean;
  tabIndex: 0 | -1;
  itemRef: (node: SVGGElement | null) => void;
  onNodeBlur: (itemId: string) => void;
  onNodeClick: (id: string) => void;
  onNodeFocus: (itemId: string, element: SVGGElement) => void;
  onNodeKeyDown: (
    id: string,
    itemId: string,
    isSelected: boolean,
    event: ReactKeyboardEvent<SVGGElement>,
  ) => void;
  onNodePointerDown: (id: string, event: ReactPointerEvent<SVGGElement>) => void;
  onNodePointerEnter: (id: string) => void;
  onNodePointerLeave: (id: string) => void;
}

export const GraphNode = memo(function GraphNode({
  entity,
  positionStore,
  style,
  degree,
  descId,
  minNodeHitRadius,
  isSelected,
  isLive,
  dimmed,
  tabIndex,
  itemRef,
  onNodeBlur,
  onNodeClick,
  onNodeFocus,
  onNodeKeyDown,
  onNodePointerDown,
  onNodePointerEnter,
  onNodePointerLeave,
}: GraphNodeProps) {
  const subscribe = useCallback(
    (listener: () => void) => positionStore.subscribeEntity(entity.id, listener),
    [entity.id, positionStore],
  );
  const getSnapshot = useCallback(
    () => positionStore.getPosition(entity.id),
    [entity.id, positionStore],
  );
  const pos = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  if (!pos) return null;

  const radius = Math.min(28, 17 + degree * 2);
  const hitRadius = Math.max(radius, minNodeHitRadius);
  const nodeItemId = `node:${entity.id}`;
  const nodeName = entity.name || entity.id;

  return (
    <g
      aria-describedby={descId}
      aria-label={buildAccessibleLabel([nodeName, entity.type])}
      aria-pressed={isSelected}
      className="sf-graph-item cursor-pointer"
      onBlur={() => onNodeBlur(nodeItemId)}
      onClick={(event) => {
        event.stopPropagation();
        onNodeClick(entity.id);
      }}
      onFocus={(event) => onNodeFocus(nodeItemId, event.currentTarget)}
      onKeyDown={(event) => onNodeKeyDown(entity.id, nodeItemId, isSelected, event)}
      onPointerDown={(event) => onNodePointerDown(entity.id, event)}
      onPointerEnter={() => onNodePointerEnter(entity.id)}
      onPointerLeave={() => onNodePointerLeave(entity.id)}
      ref={itemRef}
      role="button"
      tabIndex={tabIndex}
      transform={`translate(${pos.x} ${pos.y})`}
    >
      <circle fill="transparent" r={hitRadius} />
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
        stroke={
          isSelected
            ? "var(--color-primary)"
            : dimmed
              ? "var(--graph-edge-dimmed)"
              : style.cssColor
        }
        strokeDasharray={dimmed && !isSelected ? "3 2" : undefined}
        strokeWidth={isSelected ? 2.5 : 2}
      />
      <circle fill={style.cssColor} r={5} />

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
});

interface StoryGraphCanvasProps {
  totalEntityCount: number;
  filteredEntities: ScreenplayEntity[];
  visibleRelations: ScreenplayRelation[];
  edgeCurves: EdgeCurve[];
  entityIndex: EntityPreviewIndex;
  degreeMap: Map<string, number>;
  filterKey: string;
  selectedEntityId: string | null;
  selectedRelationId: string | null;
  connectFromId: string | null;
  touched?: TouchedTarget | null;
  running: boolean;
  target?: AgentTarget;
  positionStore: NodePositionStore;
  svgRef: RefObject<SVGSVGElement | null>;
  canvasActionsRef: RefObject<CanvasActionsHandle | null>;
  emptyAddEntityButtonRef: RefObject<HTMLButtonElement | null>;
  onAddEntity: () => void;
  onNodeClick: (id: string) => void;
  onEdgeClick: (relId: string) => void;
}

const NODE_DRAG_THRESHOLD_PX = 3;

function getSvgMeetMetrics(rect: DOMRect) {
  const scale = Math.min(rect.width / CANVAS_W, rect.height / CANVAS_H) || 1;
  const offsetX = (rect.width - CANVAS_W * scale) / 2;
  const offsetY = (rect.height - CANVAS_H * scale) / 2;
  return { scale, offsetX, offsetY };
}

export const StoryGraphCanvas = memo(function StoryGraphCanvas({
  totalEntityCount,
  filteredEntities,
  visibleRelations,
  edgeCurves,
  entityIndex,
  degreeMap,
  filterKey,
  selectedEntityId,
  selectedRelationId,
  connectFromId,
  touched,
  running,
  target,
  positionStore,
  svgRef,
  canvasActionsRef,
  emptyAddEntityButtonRef,
  onAddEntity,
  onNodeClick,
  onEdgeClick,
}: StoryGraphCanvasProps) {
  const graphHelpId = useId();
  const nodeDescPrefix = useId();
  const [hoveredEntityId, setHoveredEntityId] = useState<string | null>(null);
  const [focusedGraphItemId, setFocusedGraphItemId] = useState<string | null>(null);
  const [pan, setPan] = useState<NodePos>({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [svgScale, setSvgScale] = useState(1);

  const canvasToolbarRef = useRef<HTMLDivElement>(null);
  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const dragRef = useRef<
    | { kind: "node"; id: string; startX: number; startY: number; moved: boolean; pointerId: number }
    | { kind: "pan"; startX: number; startY: number; originX: number; originY: number; pointerId: number }
    | null
  >(null);
  const suppressNextClickIdRef = useRef<string | null>(null);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const svgRectRef = useRef<DOMRect | null>(null);
  const pendingPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const moveRafRef = useRef<number | null>(null);

  const positionedIds = useSyncExternalStore(
    positionStore.subscribePositionedIds,
    positionStore.getPositionedIds,
    positionStore.getPositionedIds,
  );

  const membershipKey = useMemo(
    () => createGraphMembershipKey(filteredEntities, visibleRelations),
    [filteredEntities, visibleRelations],
  );

  const lastLayoutMembershipKeyRef = useRef<string | null>(
    filteredEntities.every((entity) => Boolean(positionStore.getPosition(entity.id)))
      ? membershipKey
      : null,
  );
  const lastFilterKeyRef = useRef<string>(filterKey);

  useEffect(() => {
    if (lastLayoutMembershipKeyRef.current === membershipKey) return;
    lastLayoutMembershipKeyRef.current = membershipKey;
    const cached = positionStore.getCachedPositions();
    const nextPositions = computeInitialLayout(filteredEntities, visibleRelations, cached);
    positionStore.setPositions(nextPositions);
  }, [membershipKey, filteredEntities, visibleRelations, positionStore]);

  useEffect(() => {
    if (lastFilterKeyRef.current === filterKey) return;
    lastFilterKeyRef.current = filterKey;
    setPan({ x: 0, y: 0 });
    setZoom(1);
  }, [filterKey]);

  useEffect(() => () => {
    if (suppressClickTimerRef.current !== null) {
      globalThis.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    if (moveRafRef.current !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(moveRafRef.current);
      }
      moveRafRef.current = null;
    }
    pendingPointerRef.current = null;
    dragRef.current = null;
  }, []);

  const resetView = useCallback(() => {
    lastLayoutMembershipKeyRef.current = membershipKey;
    const nextPositions = computeInitialLayout(filteredEntities, visibleRelations);
    positionStore.setPositions(nextPositions, { resetCache: true });
    setPan({ x: 0, y: 0 });
    setZoom(1);
  }, [membershipKey, filteredEntities, visibleRelations, positionStore]);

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

  const graphItemIds = useMemo(
    () => buildGraphItemIds(filteredEntities, edgeCurves, positionedIds),
    [filteredEntities, edgeCurves, positionedIds],
  );
  const graphItemIdsRef = useRef(graphItemIds);
  graphItemIdsRef.current = graphItemIds;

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

  useEffect(() => {
    const handle: CanvasActionsHandle = {
      resetView,
      focusItem: graphRoving.focusItem,
      getItemIds: () => graphItemIdsRef.current,
    };
    canvasActionsRef.current = handle;
    return () => {
      if (canvasActionsRef.current === handle) {
        canvasActionsRef.current = null;
      }
    };
  }, [canvasActionsRef, graphRoving.focusItem, resetView]);

  const ensureFocusedItemVisible = useCallback(
    (element: SVGGElement | null) => {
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

      const { scale } = getSvgMeetMetrics(svgRect);
      const dx = shiftClientX / scale;
      const dy = shiftClientY / scale;
      setPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
    },
    [svgRef],
  );

  const handleItemFocus = useCallback(
    (itemId: string, element: SVGGElement) => {
      graphRoving.setActiveId(itemId);
      setFocusedGraphItemId(itemId);
      ensureFocusedItemVisible(element);
    },
    [ensureFocusedItemVisible, graphRoving.setActiveId],
  );

  const handleItemBlur = useCallback((itemId: string) => {
    setFocusedGraphItemId((cur) => (cur === itemId ? null : cur));
  }, []);

  const handleKeyDownRef = useRef(graphRoving.handleKeyDown);
  handleKeyDownRef.current = graphRoving.handleKeyDown;

  const refreshSvgRect = useCallback((): DOMRect | null => {
    const svg = svgRef.current;
    if (!svg) {
      svgRectRef.current = null;
      return null;
    }
    const rect = svg.getBoundingClientRect();
    svgRectRef.current = rect.width > 0 && rect.height > 0 ? rect : null;
    return rect;
  }, [svgRef]);

  const getCachedSvgRect = useCallback((): DOMRect | null => {
    const cached = svgRectRef.current;
    if (cached && cached.width > 0 && cached.height > 0) {
      return cached;
    }
    return refreshSvgRect();
  }, [refreshSvgRect]);

  const toSvgPoint = useCallback(
    (clientX: number, clientY: number): NodePos => {
      const rect = getCachedSvgRect();
      if (!rect) return { x: 0, y: 0 };
      const { scale, offsetX, offsetY } = getSvgMeetMetrics(rect);
      const viewX = (clientX - rect.left - offsetX) / scale;
      const viewY = (clientY - rect.top - offsetY) / scale;
      return {
        x: (viewX - panRef.current.x) / zoomRef.current,
        y: (viewY - panRef.current.y) / zoomRef.current,
      };
    },
    [getCachedSvgRect],
  );

  const cancelPendingMoveFrame = useCallback(() => {
    if (moveRafRef.current !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(moveRafRef.current);
      }
      moveRafRef.current = null;
    }
  }, []);

  const flushPendingPointerMove = useCallback(() => {
    moveRafRef.current = null;
    const pending = pendingPointerRef.current;
    pendingPointerRef.current = null;
    const drag = dragRef.current;
    if (!pending || !drag) return;
    if (drag.kind === "node") {
      if (!drag.moved) return;
      const pt = toSvgPoint(pending.clientX, pending.clientY);
      positionStore.updatePosition(drag.id, pt);
    } else {
      const rect = getCachedSvgRect();
      if (!rect) return;
      const { scale } = getSvgMeetMetrics(rect);
      const dx = (pending.clientX - drag.startX) / scale;
      const dy = (pending.clientY - drag.startY) / scale;
      setPan({ x: drag.originX + dx, y: drag.originY + dy });
    }
  }, [getCachedSvgRect, positionStore, toSvgPoint]);

  const schedulePointerMoveFlush = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      flushPendingPointerMove();
      return;
    }
    if (moveRafRef.current !== null) return;
    moveRafRef.current = requestAnimationFrame(() => {
      flushPendingPointerMove();
    });
  }, [flushPendingPointerMove]);

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (drag.kind === "node") {
        if (!drag.moved) {
          const dist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
          if (dist < NODE_DRAG_THRESHOLD_PX) return;
          drag.moved = true;
          try {
            svgRef.current?.setPointerCapture?.(drag.pointerId);
          } catch {
            // ignore capture failures on synthetic/detached pointers
          }
        }
      }
      pendingPointerRef.current = { clientX: event.clientX, clientY: event.clientY };
      schedulePointerMoveFlush();
    },
    [schedulePointerMoveFlush, svgRef],
  );

  const handlePointerUp = useCallback(
    (event?: ReactPointerEvent<SVGSVGElement>) => {
      cancelPendingMoveFrame();
      flushPendingPointerMove();
      const drag = dragRef.current;
      dragRef.current = null;
      if (!drag) return;
      if (drag.kind === "node" && drag.moved) {
        suppressNextClickIdRef.current = drag.id;
        if (suppressClickTimerRef.current !== null) {
          globalThis.clearTimeout(suppressClickTimerRef.current);
        }
        suppressClickTimerRef.current = globalThis.setTimeout(() => {
          suppressClickTimerRef.current = null;
          suppressNextClickIdRef.current = null;
        }, 0);
      }
      const pointerId = event?.pointerId ?? drag.pointerId;
      try {
        if (svgRef.current?.hasPointerCapture?.(pointerId)) {
          svgRef.current.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore pointer capture release errors
      }
    },
    [cancelPendingMoveFrame, flushPendingPointerMove, svgRef],
  );

  const handleCanvasNodeClick = useCallback(
    (id: string) => {
      if (suppressNextClickIdRef.current === id) {
        suppressNextClickIdRef.current = null;
        return;
      }
      onNodeClick(id);
    },
    [onNodeClick],
  );

  const panCanvas = useCallback((dx: number, dy: number) => {
    setPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
  }, []);

  const handleNodePointerDown = useCallback(
    (id: string, event: ReactPointerEvent<SVGGElement>) => {
      event.stopPropagation();
      suppressNextClickIdRef.current = null;
      cancelPendingMoveFrame();
      pendingPointerRef.current = null;
      refreshSvgRect();
      dragRef.current = {
        kind: "node",
        id,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        pointerId: event.pointerId,
      };
    },
    [cancelPendingMoveFrame, refreshSvgRect],
  );

  const handleNodePointerEnter = useCallback((id: string) => {
    setHoveredEntityId(id);
  }, []);

  const handleNodePointerLeave = useCallback((id: string) => {
    setHoveredEntityId((cur) => (cur === id ? null : cur));
  }, []);

  const handleNodeKeyDown = useCallback(
    (
      id: string,
      itemId: string,
      isSelected: boolean,
      event: ReactKeyboardEvent<SVGGElement>,
    ) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        onNodeClick(id);
        return;
      }
      if (event.shiftKey && isSelected) {
        if (event.key === "ArrowUp") {
          event.preventDefault();
          event.stopPropagation();
          positionStore.nudgePosition(id, 0, -NODE_NUDGE_STEP);
          return;
        }
        if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          positionStore.nudgePosition(id, 0, NODE_NUDGE_STEP);
          return;
        }
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          event.stopPropagation();
          positionStore.nudgePosition(id, -NODE_NUDGE_STEP, 0);
          return;
        }
        if (event.key === "ArrowRight") {
          event.preventDefault();
          event.stopPropagation();
          positionStore.nudgePosition(id, NODE_NUDGE_STEP, 0);
          return;
        }
      }
      handleKeyDownRef.current(itemId, event);
    },
    [onNodeClick, positionStore],
  );

  const handleEdgeKeyDown = useCallback(
    (relId: string, itemId: string, event: ReactKeyboardEvent<SVGGElement>) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        onEdgeClick(relId);
        return;
      }
      handleKeyDownRef.current(itemId, event);
    },
    [onEdgeClick],
  );

  const hasGraphCanvas = filteredEntities.length > 0;

  useEffect(() => {
    if (!hasGraphCanvas) {
      svgRectRef.current = null;
      return;
    }
    const svg = svgRef.current;
    if (!svg) {
      svgRectRef.current = null;
      return;
    }
    const updateScale = () => {
      const rect = svg.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        svgRectRef.current = rect;
        const next = Math.min(rect.width / CANVAS_W, rect.height / CANVAS_H);
        setSvgScale((prev) => (Math.abs(prev - next) > 0.001 ? next : prev));
      } else {
        svgRectRef.current = null;
      }
    };
    updateScale();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        svgRectRef.current = null;
      };
    }
    const observer = new ResizeObserver(updateScale);
    observer.observe(svg);
    return () => {
      observer.disconnect();
      svgRectRef.current = null;
    };
  }, [hasGraphCanvas, svgRef]);

  const effectiveScale = Math.max(0.05, svgScale * zoom);
  const minHitSize = Math.min(144, Math.ceil(24 / effectiveScale));
  const minNodeHitRadius = Math.min(72, Math.ceil(12 / effectiveScale));

  return (
    <div className="relative min-h-0 overflow-hidden rounded-xl border border-border bg-background">
      {filteredEntities.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
          <LayoutGrid className="size-6 text-foreground-muted" />
          <p className="text-sm text-foreground-muted">
            {totalEntityCount === 0 ? "还没有实体节点" : "没有匹配的实体"}
          </p>
          <Button onClick={onAddEntity} ref={emptyAddEntityButtonRef} size="sm" type="button" variant="outline">
            <Plus data-icon="start" />
            新建实体
          </Button>
        </div>
      ) : (
        <>
          <p className="sr-only" id={graphHelpId}>
            使用方向键在故事图谱的节点和关系之间切换焦点，按 Enter 或空格选中节点或完成连线，按 Shift 加方向键微调已选节点位置，按 Delete 或 Backspace 删除已选项。
          </p>
          <div className="sr-only">
            {filteredEntities.map((entity, index) => {
              if (!positionedIds.has(entity.id)) return null;
              const degree = degreeMap.get(entity.id) ?? 0;
              const isConnectSource = connectFromId === entity.id;
              const nodeType = entity.type || "实体";
              const connectHint = isConnectSource
                ? "，当前连线起点"
                : connectFromId
                  ? "，按 Enter 或空格完成连线"
                  : "";
              return (
                <span id={`${nodeDescPrefix}-${index}`} key={entity.id}>
                  {`类型：${nodeType}，${degree} 条关系${connectHint}`}
                </span>
              );
            })}
          </div>
          <svg
            aria-describedby={graphHelpId}
            aria-label="故事图谱"
            className="h-full w-full cursor-grab touch-none select-none active:cursor-grabbing"
            onPointerDown={(event) => {
              if (event.target === event.currentTarget) {
                cancelPendingMoveFrame();
                pendingPointerRef.current = null;
                refreshSvgRect();
                dragRef.current = {
                  kind: "pan",
                  startX: event.clientX,
                  startY: event.clientY,
                  originX: panRef.current.x,
                  originY: panRef.current.y,
                  pointerId: event.pointerId,
                };
                try {
                  event.currentTarget.setPointerCapture?.(event.pointerId);
                } catch {
                  // ignore capture failures
                }
              }
            }}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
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
                  fill="var(--graph-arrow)"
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
                  fill="var(--graph-edge-dimmed)"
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
                if (!positionedIds.has(rel.from) || !positionedIds.has(rel.to)) return null;
                const isSelected = selectedRelationId === rel.id;
                const isConnected =
                  !focusId || rel.from === focusId || rel.to === focusId;
                const isLive =
                  (touched?.kind === "relation" && touched.id === rel.id) ||
                  (running && target?.kind === "relation" && target.id === rel.id);
                const emphasized = isSelected || isLive || (Boolean(focusId) && isConnected);
                const edgeItemId = `edge:${rel.id}`;
                const isItemFocused = focusedGraphItemId === edgeItemId;
                const isDimmed = !isConnected && !isSelected && !isLive && !isItemFocused;
                const fromLabel = getIndexedEntityLabel(entityIndex, rel.from);
                const toLabel = getIndexedEntityLabel(entityIndex, rel.to);

                return (
                  <GraphEdge
                    emphasized={emphasized}
                    fromLabel={fromLabel}
                    isDimmed={isDimmed}
                    isItemFocused={isItemFocused}
                    isLive={isLive}
                    isSelected={isSelected}
                    itemRef={graphRoving.registerItem(edgeItemId)}
                    key={rel.id}
                    minHitSize={minHitSize}
                    offset={offset}
                    onEdgeBlur={handleItemBlur}
                    onEdgeClick={onEdgeClick}
                    onEdgeFocus={handleItemFocus}
                    onEdgeKeyDown={handleEdgeKeyDown}
                    positionStore={positionStore}
                    rel={rel}
                    tabIndex={graphRoving.getTabIndex(edgeItemId)}
                    toLabel={toLabel}
                  />
                );
              })}

              {/* Nodes */}
              {filteredEntities.map((entity, index) => {
                if (!positionedIds.has(entity.id)) return null;
                const style = getIndexedEntityTypeStyle(entity.type, entityIndex);
                const degree = degreeMap.get(entity.id) ?? 0;
                const isSelected = selectedEntityId === entity.id;
                const isLive =
                  (touched?.kind === "entity" && touched.id === entity.id) ||
                  (running && target?.kind === "entity" && target.id === entity.id);
                const nodeItemId = `node:${entity.id}`;
                const isItemFocused = focusedGraphItemId === nodeItemId;
                const dimmed =
                  connectedIds !== null && !connectedIds.has(entity.id) && !isItemFocused;
                const nodeDescId = `${nodeDescPrefix}-${index}`;

                return (
                  <GraphNode
                    degree={degree}
                    descId={nodeDescId}
                    dimmed={dimmed}
                    entity={entity}
                    isLive={isLive}
                    isSelected={isSelected}
                    itemRef={graphRoving.registerItem(nodeItemId)}
                    key={entity.id}
                    minNodeHitRadius={minNodeHitRadius}
                    onNodeBlur={handleItemBlur}
                    onNodeClick={handleCanvasNodeClick}
                    onNodeFocus={handleItemFocus}
                    onNodeKeyDown={handleNodeKeyDown}
                    onNodePointerDown={handleNodePointerDown}
                    onNodePointerEnter={handleNodePointerEnter}
                    onNodePointerLeave={handleNodePointerLeave}
                    positionStore={positionStore}
                    style={style}
                    tabIndex={graphRoving.getTabIndex(nodeItemId)}
                  />
                );
              })}
            </g>
          </svg>

          {/* Canvas pan and zoom controls overlay */}
          <Toolbar
            aria-label="画布控制"
            className="absolute right-3 bottom-3 left-3 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center justify-center gap-1 rounded-lg border border-border bg-background-soft p-1 backdrop-blur-md sm:right-auto"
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
                onClick={resetView}
                render={
                  <Button size="icon-sm" title="重置视图" type="button" variant="ghost">
                    <Focus2 />
                  </Button>
                }
              />
            </ToolbarGroup>
            <ToolbarSeparator className="max-sm:hidden" orientation="vertical" />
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
              <StatusRegion
                as="span"
                srPrefix="画布缩放 "
                debounceMs={150}
                className="w-10 text-center font-mono text-xs text-foreground-muted"
              >
                {`${Math.round(zoom * 100)}%`}
              </StatusRegion>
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
  );
});

interface StoryGraphListViewProps {
  matches: ScreenplayEntity[];
  visibleRelations: ScreenplayRelation[];
  entityIndex: EntityPreviewIndex;
  selectedEntityId: string | null;
  selectedRelationId: string | null;
  listActionsRef: RefObject<ListActionsHandle | null>;
  onSelectEntity: (id: string | null) => void;
  onSelectRelation: (id: string | null) => void;
}

const StoryGraphListView = memo(function StoryGraphListView({
  matches,
  visibleRelations,
  entityIndex,
  selectedEntityId,
  selectedRelationId,
  listActionsRef,
  onSelectEntity,
  onSelectRelation,
}: StoryGraphListViewProps) {
  const listItemIds = useMemo(
    () => [
      ...matches.map((entity) => `node:${entity.id}`),
      ...visibleRelations.map((rel) => `edge:${rel.id}`),
    ],
    [matches, visibleRelations],
  );
  const listItemIdsRef = useRef(listItemIds);
  listItemIdsRef.current = listItemIds;

  const preferredListItemId = selectedEntityId
    ? `node:${selectedEntityId}`
    : selectedRelationId
      ? `edge:${selectedRelationId}`
      : null;

  const listRoving = useRovingFocus<HTMLButtonElement>({
    items: listItemIds,
    preferredId: preferredListItemId,
    orientation: "vertical",
  });

  useEffect(() => {
    const handle: ListActionsHandle = {
      focusItem: listRoving.focusItem,
      getItemIds: () => listItemIdsRef.current,
    };
    listActionsRef.current = handle;
    return () => {
      if (listActionsRef.current === handle) {
        listActionsRef.current = null;
      }
    };
  }, [listActionsRef, listRoving.focusItem]);

  return (
    <div className="grid min-h-0 grid-cols-1 gap-3 max-md:grid-rows-2 md:grid-cols-2">
      <AccessibleScrollArea className="min-h-0 rounded-xl border border-border bg-background p-2" label="实体列表">
        <div className="space-y-1.5">
          <h2 className="px-3 pt-1 pb-0.5 text-xs font-medium text-foreground-muted">实体列表</h2>
          {matches.length === 0 && (
            <p className="py-8 text-center text-sm text-foreground-muted">没有匹配的实体</p>
          )}
          {matches.map((entity) => {
            const style = getIndexedEntityTypeStyle(entity.type, entityIndex);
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
      </AccessibleScrollArea>

      <AccessibleScrollArea className="min-h-0 rounded-xl border border-border bg-background p-2" label="关系列表">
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
                    {getIndexedEntityLabel(entityIndex, rel.from)}
                  </span>
                  <span className="shrink-0 rounded-md bg-background-muted px-2 py-0.5 font-mono text-foreground-muted">
                    {rel.type}
                  </span>
                  <span className="truncate font-medium text-foreground">
                    {getIndexedEntityLabel(entityIndex, rel.to)}
                  </span>
                </SelectableRowButton>
              );
            })
          )}
        </div>
      </AccessibleScrollArea>
    </div>
  );
});

interface SelectedNodePositionControlsProps {
  entityId: string;
  positionStore: NodePositionStore;
}

const SelectedNodePositionControls = memo(function SelectedNodePositionControls({
  entityId,
  positionStore,
}: SelectedNodePositionControlsProps) {
  const subscribe = useCallback(
    (listener: () => void) => positionStore.subscribeEntity(entityId, listener),
    [entityId, positionStore],
  );
  const getSnapshot = useCallback(
    () => positionStore.getPosition(entityId),
    [entityId, positionStore],
  );
  const pos = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  if (!pos) return null;

  return (
    <>
      <Separator />
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground-muted">节点位置</span>
          <StatusRegion
            as="span"
            srPrefix="节点位置 "
            debounceMs={150}
            className="font-mono text-xs text-foreground-muted"
          >
            {`X ${Math.round(pos.x)} · Y ${Math.round(pos.y)}`}
          </StatusRegion>
        </div>
        <Toolbar
          aria-label="微调节点位置"
          className="w-full justify-between border-border bg-background-muted"
        >
          <ToolbarButton
            aria-label="向左微调节点"
            onClick={() => positionStore.nudgePosition(entityId, -NODE_NUDGE_STEP, 0)}
            render={
              <Button size="icon-sm" title="向左微调" type="button" variant="ghost">
                <ArrowLeft />
              </Button>
            }
          />
          <ToolbarButton
            aria-label="向上微调节点"
            onClick={() => positionStore.nudgePosition(entityId, 0, -NODE_NUDGE_STEP)}
            render={
              <Button size="icon-sm" title="向上微调" type="button" variant="ghost">
                <ArrowUp />
              </Button>
            }
          />
          <ToolbarButton
            aria-label="向下微调节点"
            onClick={() => positionStore.nudgePosition(entityId, 0, NODE_NUDGE_STEP)}
            render={
              <Button size="icon-sm" title="向下微调" type="button" variant="ghost">
                <ArrowDown />
              </Button>
            }
          />
          <ToolbarButton
            aria-label="向右微调节点"
            onClick={() => positionStore.nudgePosition(entityId, NODE_NUDGE_STEP, 0)}
            render={
              <Button size="icon-sm" title="向右微调" type="button" variant="ghost">
                <ArrowRight />
              </Button>
            }
          />
        </Toolbar>
      </div>
    </>
  );
});

interface StoryGraphInspectorProps {
  screenplay: ScreenplayDocument;
  entityIndex: EntityPreviewIndex;
  entityTypes: string[];
  relationTypes: string[];
  selectedEntity: ScreenplayEntity | null;
  selectedRelation: ScreenplayRelation | null;
  viewMode: "graph" | "list";
  running: boolean;
  target?: AgentTarget;
  positionStore: NodePositionStore;
  onSelectEntity: (id: string | null) => void;
  onSelectRelation: (id: string | null) => void;
  onClose: () => void;
  onJumpToScene: (sceneId: string) => void;
  onStartConnect: (entityId: string) => void;
  onAddRelationFrom: (entityId: string) => void;
  onUpdateEntity: (id: string, patch: Partial<ScreenplayEntity>) => void;
  onUpdateRelation: (id: string, patch: Partial<ScreenplayRelation>) => void;
  onRequestDeleteEntity: (id: string) => void;
  onRequestDeleteRelation: (id: string) => void;
}

const StoryGraphInspector = memo(function StoryGraphInspector({
  screenplay,
  entityIndex,
  entityTypes,
  relationTypes,
  selectedEntity,
  selectedRelation,
  viewMode,
  running,
  target,
  positionStore,
  onSelectEntity,
  onSelectRelation,
  onClose,
  onJumpToScene,
  onStartConnect,
  onAddRelationFrom,
  onUpdateEntity,
  onUpdateRelation,
  onRequestDeleteEntity,
  onRequestDeleteRelation,
}: StoryGraphInspectorProps) {
  const inspectorHeadingId = useId();
  const selectedEntityId = selectedEntity?.id ?? null;

  const connectedRelations = useMemo(() => {
    if (!selectedEntityId) return [];
    return getEntityRelations(screenplay, selectedEntityId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEntityId, screenplay.relations]);

  const appearingScenes = useMemo(() => {
    if (!selectedEntityId) return [];
    return getEntityAppearingScenes(screenplay, selectedEntityId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEntityId, screenplay.scenes]);

  return (
    <aside
      aria-labelledby={inspectorHeadingId}
      data-working={
        (running && target?.id === (selectedEntity?.id ?? selectedRelation?.id)) || undefined
      }
      className="sf-inspector sf-animate-in flex min-h-0 w-full flex-col overflow-hidden rounded-xl border border-border bg-background lg:w-80"
    >
      {selectedEntity ? (
        <AccessibleScrollArea className="min-h-0 flex-1" label="实体详情">
          <div className="space-y-4 p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`size-2.5 rounded-full ${
                    getIndexedEntityTypeStyle(selectedEntity.type, entityIndex).dotClass
                  }`}
                />
                <h2 id={inspectorHeadingId} className="text-xs font-medium text-foreground-muted">
                  实体详情
                </h2>
                <DirectEdit
                  label="修改实体"
                  target={{ kind: "entity", id: selectedEntity.id, label: selectedEntity.name }}
                />
              </div>
              <Button
                aria-label="关闭检查器"
                onClick={onClose}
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
                    onUpdateEntity(selectedEntity.id, { name: event.target.value })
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
                    onUpdateEntity(selectedEntity.id, { type: event.target.value })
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
              onChange={(properties) => onUpdateEntity(selectedEntity.id, { properties })}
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
                      ? onStartConnect(selectedEntity.id)
                      : onAddRelationFrom(selectedEntity.id)
                  }
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <Link data-icon="start" />
                  连线
                </Button>
              </div>

              {connectedRelations.length === 0 ? (
                <p className="text-xs text-foreground-muted">暂无连接</p>
              ) : (
                <div className="space-y-1">
                  {connectedRelations.map((rel) => {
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
                            {getIndexedEntityLabel(entityIndex, targetId)}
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
              )}
            </div>

            {/* Appearing scenes */}
            {appearingScenes.length > 0 ? (
              <>
                <Separator />
                <div className="space-y-2">
                  <h3 className="text-xs font-medium text-foreground-muted">关联场景</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {appearingScenes.map((scene) => (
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
            ) : null}

            {viewMode === "graph" ? (
              <SelectedNodePositionControls
                entityId={selectedEntity.id}
                key={selectedEntity.id}
                positionStore={positionStore}
              />
            ) : null}

            <Separator />

            <Button
              className="w-full text-error-emphasis hover:bg-error-soft"
              onClick={() => onRequestDeleteEntity(selectedEntity.id)}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash data-icon="start" />
              删除实体
            </Button>
          </div>
        </AccessibleScrollArea>
      ) : selectedRelation ? (
        <AccessibleScrollArea className="min-h-0 flex-1" label="关系详情">
          <div className="space-y-4 p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 id={inspectorHeadingId} className="text-xs font-medium text-foreground-muted">
                  关系详情
                </h2>
                <DirectEdit
                  label="修改关系"
                  target={{
                    kind: "relation",
                    id: selectedRelation.id,
                    label: `${getIndexedEntityLabel(entityIndex, selectedRelation.from)} · ${selectedRelation.type} · ${getIndexedEntityLabel(entityIndex, selectedRelation.to)}`,
                  }}
                />
              </div>
              <Button
                aria-label="关闭检查器"
                onClick={onClose}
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
                      onUpdateRelation(selectedRelation.id, { from: value });
                    }
                  }}
                  size="sm"
                  value={selectedRelation.from || null}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="选择起点">
                      {getIndexedEntityLabel(entityIndex, selectedRelation.from) || undefined}
                    </SelectValue>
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
                    onUpdateRelation(selectedRelation.id, { type: event.target.value })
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
                      onUpdateRelation(selectedRelation.id, { to: value });
                    }
                  }}
                  size="sm"
                  value={selectedRelation.to || null}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="选择终点">
                      {getIndexedEntityLabel(entityIndex, selectedRelation.to) || undefined}
                    </SelectValue>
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
              onChange={(properties) => onUpdateRelation(selectedRelation.id, { properties })}
              properties={selectedRelation.properties ?? {}}
              owner={{ kind: "relation", id: selectedRelation.id, label: selectedRelation.type }}
              title="关系属性"
            />

            <Separator />

            <Button
              className="w-full text-error-emphasis hover:bg-error-soft"
              onClick={() => onRequestDeleteRelation(selectedRelation.id)}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash data-icon="start" />
              删除关系
            </Button>
          </div>
        </AccessibleScrollArea>
      ) : null}
    </aside>
  );
});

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
  const [viewMode, setViewMode] = useState<"graph" | "list">(() => {
    const compact = typeof window !== "undefined" && window.matchMedia("(max-width: 48rem)").matches;
    return screenplay.entities.length > (compact ? 9 : 32) ? "list" : "graph";
  });
  const [typeFilters, setTypeFilters] = useState<string[]>([]);
  const knownEntityTypesRef = useRef<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [connectFromId, setConnectFromId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: "entity"; id: string; label: string }
    | { kind: "relation"; id: string; label: string }
    | null
  >(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const canvasActionsRef = useRef<CanvasActionsHandle | null>(null);
  const listActionsRef = useRef<ListActionsHandle | null>(null);
  const addEntityButtonRef = useRef<HTMLButtonElement>(null);
  const emptyAddEntityButtonRef = useRef<HTMLButtonElement>(null);
  const suppressDialogFinalFocusRef = useRef(false);
  const positionStoreRef = useRef<NodePositionStore | null>(null);
  if (!positionStoreRef.current) {
    positionStoreRef.current = createNodePositionStore(
      viewMode === "graph"
        ? computeInitialLayout(screenplay.entities, screenplay.relations)
        : {},
    );
  }
  const positionStore = positionStoreRef.current;

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const entityIndex = useMemo(
    () => createEntityPreviewIndex(screenplay.entities),
    [screenplay.entities],
  );

  const entityTypes = useMemo(
    () => Array.from(entityIndex.typeStylesByType.keys()),
    [entityIndex],
  );

  const relationTypes = useMemo(
    () => Array.from(new Set(screenplay.relations.map((r) => r.type.trim()).filter(Boolean))),
    [screenplay.relations],
  );

  const activeConnectFromId =
    connectFromId && entityIndex.entitiesById.has(connectFromId) ? connectFromId : null;

  useEffect(() => {
    if (connectFromId && !entityIndex.entitiesById.has(connectFromId)) {
      setConnectFromId(null);
    }
  }, [connectFromId, entityIndex]);

  // Auto-reselect newly appearing types when a type filter is active
  useEffect(() => {
    const previous = knownEntityTypesRef.current;
    const added = entityTypes.filter((type) => !previous.has(type));
    knownEntityTypesRef.current = new Set(entityTypes);
    setTypeFilters((current) => {
      if (current.length === 0) return current;
      const valid = current.filter((type) => entityTypes.includes(type));
      if (valid.length === 0) return valid;
      const withAdded = added.length > 0 ? Array.from(new Set([...valid, ...added])) : valid;
      if (
        withAdded.length === current.length &&
        withAdded.every((item, index) => item === current[index])
      ) {
        return current;
      }
      return withAdded;
    });
  }, [entityTypes]);

  const filterKey = useMemo(
    () => `${debouncedQuery.trim().toLowerCase()}|${typeFilters.join(",")}`,
    [debouncedQuery, typeFilters],
  );

  const matches = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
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
  }, [screenplay.entities, typeFilters, debouncedQuery]);

  const filteredEntities = useMemo(() => {
    if (!debouncedQuery.trim() || typeFilters.length) return matches;
    const matched = new Set(matches.map((e) => e.id));
    const related = new Set<string>();
    for (const r of screenplay.relations) {
      if (matched.has(r.from)) related.add(r.to);
      if (matched.has(r.to)) related.add(r.from);
    }
    return [...matches, ...screenplay.entities.filter((e) => !matched.has(e.id) && related.has(e.id))];
  }, [matches, debouncedQuery, screenplay.entities, screenplay.relations, typeFilters]);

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

  const degreeMap = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rel of screenplay.relations) {
      counts.set(rel.from, (counts.get(rel.from) ?? 0) + 1);
      counts.set(rel.to, (counts.get(rel.to) ?? 0) + 1);
    }
    return counts;
  }, [screenplay.relations]);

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

  const selectedEntity = selectedEntityId
    ? (entityIndex.entitiesById.get(selectedEntityId) ?? null)
    : null;
  const selectedRelation = useMemo(
    () =>
      selectedRelationId
        ? (screenplay.relations.find((r) => r.id === selectedRelationId) ?? null)
        : null,
    [screenplay.relations, selectedRelationId],
  );

  // Refs to keep callbacks passed to memoized subtrees referentially stable
  const latestRef = useRef({
    screenplay,
    entityIndex,
    typeFilters,
    entityTypes,
    viewMode,
    visibleRelations,
    selectedEntityId,
    selectedRelationId,
    connectFromId: activeConnectFromId,
    pendingDelete,
    onChange,
    onSelectEntity,
    onSelectRelation,
  });
  latestRef.current = {
    screenplay,
    entityIndex,
    typeFilters,
    entityTypes,
    viewMode,
    visibleRelations,
    selectedEntityId,
    selectedRelationId,
    connectFromId: activeConnectFromId,
    pendingDelete,
    onChange,
    onSelectEntity,
    onSelectRelation,
  };

  const { queueRestore } = useFocusRestoration({
    resolveId: (id) =>
      latestRef.current.viewMode === "graph"
        ? (canvasActionsRef.current?.focusItem(id) ?? false)
        : (listActionsRef.current?.focusItem(id) ?? false),
  });

  const closeInspector = useCallback(() => {
    const {
      selectedEntityId: selId,
      selectedRelationId: selRelId,
      onSelectEntity: selEnt,
      onSelectRelation: selRel,
    } = latestRef.current;
    const restoreId = selId ? `node:${selId}` : selRelId ? `edge:${selRelId}` : null;
    if (!restoreId) return;
    queueRestore([restoreId, addEntityButtonRef]);
    selEnt(null);
    selRel(null);
  }, [queueRestore]);

  const resetLayout = useCallback(() => {
    canvasActionsRef.current?.resetView();
  }, []);

  const requestDeleteEntity = useCallback((id: string) => {
    const { entityIndex: idx } = latestRef.current;
    const entity = idx.entitiesById.get(id);
    if (!entity) return;
    setPendingDelete({
      kind: "entity",
      id,
      label: entity.name || entity.id,
    });
  }, []);

  const requestDeleteRelation = useCallback((id: string) => {
    const { screenplay: doc, entityIndex: idx } = latestRef.current;
    const relation = doc.relations.find((item) => item.id === id);
    if (!relation) return;
    const fromLabel = getIndexedEntityLabel(idx, relation.from);
    const toLabel = getIndexedEntityLabel(idx, relation.to);
    setPendingDelete({
      kind: "relation",
      id,
      label: `${fromLabel} ${relation.type || "关联"} ${toLabel}`,
    });
  }, []);

  const removeEntity = useCallback((id: string) => {
    const { screenplay: doc, selectedEntityId: selId, onChange: emit, onSelectEntity: selEnt } =
      latestRef.current;
    setConnectFromId((cur) => (cur === id ? null : cur));
    positionStore.deletePosition(id);
    emit({ ...doc, ...withoutEntity(doc, id) });
    if (selId === id) selEnt(null);
  }, [positionStore]);

  const removeRelation = useCallback((id: string) => {
    const {
      screenplay: doc,
      selectedRelationId: selRelId,
      onChange: emit,
      onSelectRelation: selRel,
    } = latestRef.current;
    emit({
      ...doc,
      relations: doc.relations.filter((item) => item.id !== id),
    });
    if (selRelId === id) selRel(null);
  }, []);

  const confirmDelete = useCallback(() => {
    const {
      pendingDelete: current,
      viewMode: activeMode,
      visibleRelations: activeRelations,
    } = latestRef.current;
    if (!current) return;
    latestRef.current.pendingDelete = null;
    setPendingDelete(null);

    const activeItems =
      activeMode === "graph"
        ? (canvasActionsRef.current?.getItemIds() ?? [])
        : (listActionsRef.current?.getItemIds() ?? []);
    const removedIds =
      current.kind === "entity"
        ? [
            `node:${current.id}`,
            ...activeRelations
              .filter((rel) => rel.from === current.id || rel.to === current.id)
              .map((rel) => `edge:${rel.id}`),
          ]
        : [`edge:${current.id}`];

    const survivingCandidates = getSurvivingFocusCandidates(activeItems, removedIds);
    suppressDialogFinalFocusRef.current = true;
    queueRestore(
      [...survivingCandidates, emptyAddEntityButtonRef, addEntityButtonRef],
      { deferFrames: 2 },
    );

    if (current.kind === "entity") {
      removeEntity(current.id);
    } else {
      removeRelation(current.id);
    }
  }, [queueRestore, removeEntity, removeRelation]);

  const addEntity = useCallback(() => {
    const {
      screenplay: doc,
      typeFilters: filters,
      entityTypes: types,
      onChange: emit,
      onSelectRelation: selRel,
      onSelectEntity: selEnt,
    } = latestRef.current;
    const id = nextId("ent", doc.entities.map((item) => item.id));
    const entity: ScreenplayEntity = {
      id,
      type: filters[0] ?? types[0] ?? "character",
      name: "新实体",
      properties: {},
    };
    emit({ ...doc, entities: [...doc.entities, entity] });
    selRel(null);
    selEnt(id);
  }, []);

  const updateEntity = useCallback((id: string, patch: Partial<ScreenplayEntity>) => {
    const { screenplay: doc, onChange: emit } = latestRef.current;
    emit({
      ...doc,
      entities: doc.entities.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    });
  }, []);

  const addRelation = useCallback((fromId?: string, toId?: string) => {
    const {
      screenplay: doc,
      entityIndex: idx,
      selectedEntityId: selId,
      onChange: emit,
      onSelectEntity: selEnt,
      onSelectRelation: selRel,
    } = latestRef.current;
    const from = fromId ?? selId ?? doc.entities[0]?.id ?? "";
    const to =
      toId ??
      doc.entities.find((item) => item.id !== from)?.id ??
      from;
    if (!from || !to || !idx.entitiesById.has(from) || !idx.entitiesById.has(to)) {
      setConnectFromId(null);
      return;
    }
    const id = nextId("rel", doc.relations.map((item) => item.id));
    const relation: ScreenplayRelation = {
      id,
      from,
      type: "关联",
      to,
      properties: {},
    };
    emit({ ...doc, relations: [...doc.relations, relation] });
    setConnectFromId(null);
    selEnt(null);
    selRel(id);
  }, []);

  const updateRelation = useCallback((id: string, patch: Partial<ScreenplayRelation>) => {
    const { screenplay: doc, onChange: emit } = latestRef.current;
    emit({
      ...doc,
      relations: doc.relations.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    });
  }, []);

  const handleNodeClick = useCallback(
    (id: string) => {
      const {
        connectFromId: connectId,
        selectedEntityId: selId,
        onSelectRelation: selRel,
        onSelectEntity: selEnt,
      } = latestRef.current;
      if (connectId) {
        if (connectId !== id) {
          addRelation(connectId, id);
        } else {
          setConnectFromId(null);
        }
        return;
      }
      selRel(null);
      selEnt(selId === id ? null : id);
    },
    [addRelation],
  );

  const handleEdgeClick = useCallback((relId: string) => {
    const {
      selectedRelationId: selRelId,
      onSelectEntity: selEnt,
      onSelectRelation: selRel,
    } = latestRef.current;
    selEnt(null);
    selRel(selRelId === relId ? null : relId);
  }, []);

  const handleStartConnect = useCallback((entityId: string) => {
    setConnectFromId(entityId);
  }, []);

  const handleAddRelationFrom = useCallback(
    (entityId: string) => {
      addRelation(entityId);
    },
    [addRelation],
  );

  // Scoped Delete/Backspace inside SVG opens confirmation dialog; Escape cancels connect or closes inspector
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (pendingDelete) return;
      const eventTarget = event.target as HTMLElement | null;
      if (eventTarget?.closest('[role="dialog"], [role="alertdialog"]')) return;

      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        const targetNode = event.target;
        const isWithinGraph =
          targetNode === document.body ||
          targetNode === document.documentElement ||
          (targetNode instanceof Node && Boolean(rootRef.current?.contains(targetNode)));
        if (!isWithinGraph) return;
        if (activeConnectFromId) {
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
    activeConnectFromId,
    selectedEntityId,
    selectedRelationId,
    closeInspector,
    requestDeleteEntity,
    requestDeleteRelation,
  ]);

  const hasSelection = Boolean(selectedEntity || selectedRelation);

  return (
    <div ref={rootRef} className="relative flex min-h-0 flex-1 flex-col gap-3 px-3 pt-3 md:px-6 md:pt-5">
      <h1 className="sr-only">关系图谱</h1>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-1 flex-wrap items-center gap-2 max-lg:basis-full">
          <ToggleGroup
            aria-label="图谱视图"
            className="shrink-0"
            value={[viewMode]}
            onValueChange={(value) => {
              if (value[0] === "graph" || value[0] === "list") setViewMode(value[0]);
            }}
          >
            <Toggle
              value="graph"
              render={
                <Button variant="ghost" size="sm">
                  <Network />
                  图谱
                </Button>
              }
            />
            <Toggle
              value="list"
              render={
                <Button variant="ghost" size="sm">
                  <List />
                  清单
                </Button>
              }
            />
          </ToggleGroup>
          {entityTypes.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1 py-1 max-sm:basis-full *:shrink-0">
              <ToggleChip
                onClick={() => setTypeFilters([])}
                pressed={typeFilters.length === 0}
                size="sm"
              >
                全部
              </ToggleChip>
              {entityTypes.map((type) => {
                const style = getIndexedEntityTypeStyle(type, entityIndex);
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

        <div className="flex min-w-0 flex-wrap items-center gap-1.5 max-lg:w-full">
          <div className="relative min-w-[6.5rem] flex-1 lg:w-44">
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
        {activeConnectFromId ? (
          <>
            <span>
              正在从 <strong>{getIndexedEntityLabel(entityIndex, activeConnectFromId)}</strong> 连线 — 点击任意目标节点完成连接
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
          <StoryGraphCanvas
            canvasActionsRef={canvasActionsRef}
            connectFromId={activeConnectFromId}
            degreeMap={degreeMap}
            edgeCurves={edgeCurves}
            emptyAddEntityButtonRef={emptyAddEntityButtonRef}
            entityIndex={entityIndex}
            filterKey={filterKey}
            filteredEntities={filteredEntities}
            onAddEntity={addEntity}
            onEdgeClick={handleEdgeClick}
            onNodeClick={handleNodeClick}
            positionStore={positionStore}
            running={running}
            selectedEntityId={selectedEntityId}
            selectedRelationId={selectedRelationId}
            svgRef={svgRef}
            target={target}
            totalEntityCount={screenplay.entities.length}
            touched={touched}
            visibleRelations={visibleRelations}
          />
        ) : (
          <StoryGraphListView
            entityIndex={entityIndex}
            listActionsRef={listActionsRef}
            matches={matches}
            onSelectEntity={onSelectEntity}
            onSelectRelation={onSelectRelation}
            selectedEntityId={selectedEntityId}
            selectedRelationId={selectedRelationId}
            visibleRelations={visibleRelations}
          />
        )}

        {/* Docked On-Demand Inspector Panel (Only visible when a node or edge is selected) */}
        {hasSelection ? (
          <StoryGraphInspector
            entityIndex={entityIndex}
            entityTypes={entityTypes}
            onAddRelationFrom={handleAddRelationFrom}
            onClose={closeInspector}
            onJumpToScene={onJumpToScene}
            onRequestDeleteEntity={requestDeleteEntity}
            onRequestDeleteRelation={requestDeleteRelation}
            onSelectEntity={onSelectEntity}
            onSelectRelation={onSelectRelation}
            onStartConnect={handleStartConnect}
            onUpdateEntity={updateEntity}
            onUpdateRelation={updateRelation}
            positionStore={positionStore}
            relationTypes={relationTypes}
            running={running}
            screenplay={screenplay}
            selectedEntity={selectedEntity}
            selectedRelation={selectedRelation}
            target={target}
            viewMode={viewMode}
          />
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
