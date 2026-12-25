"use client";

import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "@appica/ui-react/preview-card";
import { Button } from "@appica/ui-react/button";
import { Separator } from "@appica/ui-react/separator";
import { ArrowRight, Network } from "@appica/icons-react";
import {
  type EntityPreviewIndex,
  type TypeVisualStyle,
  getEntityAppearingScenes,
  getEntityLabel,
  getEntityRelations,
  getEntityTypeStyle,
  getIndexedEntityTypeStyle,
  propertyText,
} from "../lib/screenplay-helpers";
import type { ScreenplayDocument, ScreenplayEntity } from "../types/screenplay";

interface EntityPreviewProps {
  screenplay?: ScreenplayDocument;
  getScreenplay?: () => ScreenplayDocument;
  entityId: string;
  entityIndex?: EntityPreviewIndex;
  onInspectEntity?: (entityId: string) => void;
  className?: string;
}

interface EntityPreviewBodyProps {
  screenplay?: ScreenplayDocument;
  getScreenplay?: () => ScreenplayDocument;
  entity: ScreenplayEntity;
  style: TypeVisualStyle;
  entityIndex?: EntityPreviewIndex;
  onInspectEntity?: (entityId: string) => void;
}

function getIndexedEntityLabel(
  entities: ScreenplayEntity[],
  entityId: string,
  entityIndex?: EntityPreviewIndex,
): string {
  if (!entityId) return "";
  if (entityIndex) {
    const found = entityIndex.entitiesById.get(entityId);
    return found ? found.name || found.id : entityId;
  }
  return getEntityLabel(entities, entityId);
}

export function EntityPreviewBody({
  screenplay,
  getScreenplay,
  entity,
  style,
  entityIndex,
  onInspectEntity,
}: EntityPreviewBodyProps) {
  const resolvedScreenplay = getScreenplay ? getScreenplay() : screenplay;
  const props = Object.entries(entity.properties ?? {}).slice(0, 4);
  const relations = resolvedScreenplay ? getEntityRelations(resolvedScreenplay, entity.id).slice(0, 3) : [];
  const scenes = resolvedScreenplay ? getEntityAppearingScenes(resolvedScreenplay, entity.id) : [];

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={`size-2 shrink-0 rounded-full ${style.dotClass}`} />
            <p className="truncate text-sm font-semibold text-foreground-intense">
              {entity.name || entity.id}
            </p>
          </div>
          <p className="mt-0.5 font-mono text-xs text-foreground-muted">
            {entity.type || "entity"}
          </p>
        </div>
        {scenes.length > 0 ? (
          <span className="shrink-0 rounded-md bg-background-muted px-1.5 py-0.5 text-xs text-foreground-muted">
            {scenes.length} 场
          </span>
        ) : null}
      </div>

      {props.length > 0 ? (
        <div className="space-y-1 rounded-lg bg-background-muted p-2.5 text-xs">
          {props.map(([key, value]) => (
            <div className="flex items-baseline justify-between gap-3" key={key}>
              <span className="shrink-0 font-mono text-foreground-muted">{key}</span>
              <span className="truncate text-right text-foreground">{value === null ? "未知" : propertyText(value)}</span>
            </div>
          ))}
        </div>
      ) : null}

      {relations.length > 0 ? (
        <div className="space-y-1 text-xs">
          {relations.map((rel) => {
            const outgoing = rel.from === entity.id;
            const other = getIndexedEntityLabel(
              resolvedScreenplay?.entities ?? [],
              outgoing ? rel.to : rel.from,
              entityIndex,
            );
            return (
              <div className="flex items-center gap-1.5 text-foreground-muted" key={rel.id}>
                <Network className="size-3 shrink-0" />
                <span className="truncate">
                  {outgoing ? `${rel.type} → ${other}` : `${other} → ${rel.type}`}
                </span>
              </div>
            );
          })}
        </div>
      ) : null}

      {onInspectEntity ? (
        <>
          <Separator />
          <Button
            className="w-full justify-between"
            onClick={() => onInspectEntity(entity.id)}
            size="sm"
            type="button"
            variant="ghost"
          >
            <span>在图谱中查看</span>
            <ArrowRight data-icon="end" />
          </Button>
        </>
      ) : null}
    </div>
  );
}

export function EntityPreview({
  screenplay,
  getScreenplay,
  entityId,
  entityIndex,
  onInspectEntity,
  className = "",
}: EntityPreviewProps) {
  const fallbackScreenplay = entityIndex ? undefined : (screenplay ?? getScreenplay?.());
  const entity = entityIndex
    ? entityIndex.entitiesById.get(entityId)
    : fallbackScreenplay?.entities.find((item) => item.id === entityId);
  if (!entity) {
    return (
      <span className={`font-mono text-xs text-foreground-muted ${className}`}>
        {entityId}
      </span>
    );
  }

  const style = entityIndex
    ? getIndexedEntityTypeStyle(entity.type, entityIndex)
    : getEntityTypeStyle(
        entity.type,
        fallbackScreenplay ? fallbackScreenplay.entities.map((item) => item.type) : [],
      );

  return (
    <PreviewCard>
      <PreviewCardTrigger
        className={`inline-flex min-h-6 min-w-6 items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-background-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${className}`}
        render={
          <button
            onClick={(event) => {
              event.stopPropagation();
              onInspectEntity?.(entity.id);
            }}
            type="button"
          />
        }
      >
        <span className={`size-1.5 shrink-0 rounded-full ${style.dotClass}`} />
        <span>{entity.name || entity.id}</span>
      </PreviewCardTrigger>

      <PreviewCardContent className="w-72 p-3.5" sideOffset={8}>
        <EntityPreviewBody
          entity={entity}
          entityIndex={entityIndex}
          getScreenplay={getScreenplay}
          onInspectEntity={onInspectEntity}
          screenplay={screenplay}
          style={style}
        />
      </PreviewCardContent>
    </PreviewCard>
  );
}
