"use client";

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { RefObject } from "react";
import { Button } from "@appica/ui-react/button";
import { Chip } from "./chip";
import { Field, FieldDescription, FieldError, FieldLabel } from "@appica/ui-react/field";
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
import { Textarea } from "@appica/ui-react/textarea";
import {
  ArrowDown,
  ArrowUp,
  Eye,
  Pencil,
  Plus,
  Script,
  Trash,
} from "@appica/icons-react";
import {
  BEAT_TYPE_LABEL,
  BEAT_TYPES,
  INT_EXT_OPTIONS,
  createEntityPreviewIndex,
  getIndexedEntityLabel,
  nextId,
  validateChapterList,
  type EntityPreviewIndex,
} from "../lib/screenplay-helpers";
import type { LiveOutput } from "../features/workspace/live-output";
import type { TouchedTarget } from "../types/api";
import type {
  BeatType,
  InteriorExterior,
  ScreenplayBeat,
  ScreenplayDocument,
  ScreenplayEntity,
  ScreenplayScene,
} from "../types/screenplay";
import { EntityPreview } from "./entity-preview";
import { DirectEdit, useDirection } from "./direct-edit";
import { StatusBadge } from "./a11y-primitives";
import { ToggleGroup } from "@appica/ui-react/toggle-group";
import { Toggle } from "@appica/ui-react/toggle";
import { Toolbar, ToolbarButton } from "@appica/ui-react/toolbar";
import {
  getSurvivingFocusCandidates,
  useFocusRestoration,
} from "../lib/use-focus-restoration";
import { useRovingFocus } from "../lib/use-roving-focus";
import {
  createDraftController,
  selectLiveBeatEdit,
  selectLiveTitleEdit,
  useDebouncedDraft,
  type DraftController,
} from "../lib/use-debounced-draft";

const BEAT_ACTION_IDS = ["direct-edit", "edit", "move-up", "move-down", "remove"] as const;

interface BeatActionsToolbarProps {
  sceneId: string;
  sceneTitle: string;
  beat: ScreenplayBeat;
  index: number;
  totalBeats: number;
  isEditing: boolean;
  running: boolean;
  onRegisterEditButton: (index: number, node: HTMLButtonElement | null) => void;
  onToggleEdit: (index: number) => void;
  onMoveBeat: (index: number, direction: -1 | 1) => void;
  onRemoveBeat: (index: number) => void;
}

const BeatActionsToolbar = memo(function BeatActionsToolbar({
  sceneId,
  sceneTitle,
  beat,
  index,
  totalBeats,
  isEditing,
  running,
  onRegisterEditButton,
  onToggleEdit,
  onMoveBeat,
  onRemoveBeat,
}: BeatActionsToolbarProps) {
  const moveUpDisabled = index === 0 || running;
  const moveDownDisabled = index === totalBeats - 1 || running;
  const disabledIds = useMemo<readonly string[]>(() => {
    if (running) return BEAT_ACTION_IDS;
    const ids: string[] = [];
    if (moveUpDisabled) ids.push("move-up");
    if (moveDownDisabled) ids.push("move-down");
    return ids;
  }, [running, moveUpDisabled, moveDownDisabled]);

  const roving = useRovingFocus<HTMLButtonElement>({
    items: BEAT_ACTION_IDS,
    preferredId: "edit",
    orientation: "horizontal",
    disabledIds,
  });

  const rovingEditRef = roving.registerItem("edit");
  const editRef = useCallback(
    (node: HTMLButtonElement | null) => {
      rovingEditRef(node);
      onRegisterEditButton(index, node);
    },
    [rovingEditRef, onRegisterEditButton, index],
  );

  const handleToggleEdit = useCallback(() => onToggleEdit(index), [onToggleEdit, index]);
  const handleMoveUp = useCallback(() => onMoveBeat(index, -1), [onMoveBeat, index]);
  const handleMoveDown = useCallback(() => onMoveBeat(index, 1), [onMoveBeat, index]);
  const handleRemove = useCallback(() => onRemoveBeat(index), [onRemoveBeat, index]);

  return (
    <Toolbar
      aria-label="片段操作"
      className={`beat-actions ${isEditing ? "is-editing" : ""}`}
      onClick={(event) => event.stopPropagation()}
    >
      <DirectEdit
        buttonRef={roving.registerItem("direct-edit")}
        compact
        label={`让助手修改第 ${index + 1} 个片段`}
        onFocus={() => roving.setActiveId("direct-edit")}
        onKeyDown={(event) => roving.handleKeyDown("direct-edit", event)}
        tabIndex={roving.getTabIndex("direct-edit")}
        target={{
          kind: "beat",
          id: sceneId,
          beat: index,
          label: `${BEAT_TYPE_LABEL[beat.type]} ${index + 1} · ${sceneTitle}`,
          excerpt: beat.content,
        }}
      />
      <ToolbarButton
        aria-label="编辑片段"
        aria-pressed={isEditing}
        className="beat-edit-action"
        disabled={running}
        onClick={handleToggleEdit}
        onFocus={() => roving.setActiveId("edit")}
        onKeyDown={(event) => roving.handleKeyDown("edit", event)}
        ref={editRef}
        render={
          <Button size="icon-sm" type="button" variant="ghost">
            <Pencil />
          </Button>
        }
        tabIndex={roving.getTabIndex("edit")}
      />
      <ToolbarButton
        aria-label="上移"
        disabled={index === 0 || running}
        onClick={handleMoveUp}
        onFocus={() => roving.setActiveId("move-up")}
        onKeyDown={(event) => roving.handleKeyDown("move-up", event)}
        ref={roving.registerItem("move-up")}
        render={
          <Button size="icon-sm" type="button" variant="ghost">
            <ArrowUp />
          </Button>
        }
        tabIndex={roving.getTabIndex("move-up")}
      />
      <ToolbarButton
        aria-label="下移"
        disabled={index === totalBeats - 1 || running}
        onClick={handleMoveDown}
        onFocus={() => roving.setActiveId("move-down")}
        onKeyDown={(event) => roving.handleKeyDown("move-down", event)}
        ref={roving.registerItem("move-down")}
        render={
          <Button size="icon-sm" type="button" variant="ghost">
            <ArrowDown />
          </Button>
        }
        tabIndex={roving.getTabIndex("move-down")}
      />
      <ToolbarButton
        aria-label="移除片段"
        disabled={running}
        onClick={handleRemove}
        onFocus={() => roving.setActiveId("remove")}
        onKeyDown={(event) => roving.handleKeyDown("remove", event)}
        ref={roving.registerItem("remove")}
        render={
          <Button size="icon-sm" type="button" variant="ghost">
            <Trash />
          </Button>
        }
        tabIndex={roving.getTabIndex("remove")}
      />
    </Toolbar>
  );
});

interface SceneRailProps {
  headingId: string;
  scenes: ScreenplayScene[];
  selectedSceneId: string | null;
  touchedSceneId: string | null;
  running: boolean;
  entitiesById: ReadonlyMap<string, ScreenplayEntity>;
  activeButtonRef: RefObject<HTMLButtonElement | null>;
  createSceneButtonRef: RefObject<HTMLButtonElement | null>;
  registerSceneTarget: (id: string) => (node: HTMLButtonElement | null) => void;
  onSelectScene: (sceneId: string) => void;
  onMoveScene: (index: number, direction: -1 | 1) => void;
  onAddScene: () => void;
}

const SceneRail = memo(function SceneRail({
  headingId,
  scenes,
  selectedSceneId,
  touchedSceneId,
  running,
  entitiesById,
  activeButtonRef,
  createSceneButtonRef,
  registerSceneTarget,
  onSelectScene,
  onMoveScene,
  onAddScene,
}: SceneRailProps) {
  return (
    <aside className="scene-rail flex min-h-0 min-w-0 shrink-0 flex-col gap-2" aria-labelledby={headingId}>
      <div className="flex items-center justify-between gap-2 px-2">
        <h2 id={headingId} className="text-xs font-medium tracking-wide text-foreground-muted">
          场次 · {scenes.length}
        </h2>
        <Button disabled={running} onClick={onAddScene} ref={createSceneButtonRef} size="sm" type="button" variant="ghost">
          <Plus data-icon="start" />
          新建
        </Button>
      </div>

      <ScrollArea className="min-h-0 max-lg:h-19 lg:flex-1" scrollShadow scrollbarVisibility="auto" viewportProps={{ "aria-label": "场次列表" }}>
        <div className="flex gap-1.5 overflow-x-auto px-1 pt-1 pb-2 lg:flex-col lg:gap-0.5 lg:overflow-x-visible lg:pb-5">
          {scenes.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-foreground-muted">
              暂无场景
            </div>
          ) : (
            scenes.map((scene, index) => {
              const active = selectedSceneId === scene.id;
              const isLive = touchedSceneId === scene.id;
              return (
                <div
                  className={`group relative flex shrink-0 items-start gap-2 rounded-lg px-2.5 py-2.5 transition-colors max-lg:max-w-56 lg:shrink ${
                    active
                      ? "bg-background shadow-xs ring-1 ring-border"
                      : "hover:bg-background-soft"
                  }`}
                  key={scene.id}
                >
                  <button
                    aria-current={active ? "page" : undefined}
                    ref={(node) => {
                      registerSceneTarget(`scene:${scene.id}`)(node);
                      if (active) activeButtonRef.current = node;
                    }}
                    className="flex min-w-0 flex-1 items-start gap-2 text-left"
                    onClick={() => onSelectScene(scene.id)}
                    type="button"
                  >
                    <span className="mt-0.5 flex items-center gap-1 font-mono text-xs text-foreground-muted">
                      {isLive ? <StatusBadge label="已更新" shortLabel="新" /> : null}
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground-intense">
                        {scene.title || scene.id}
                      </span>
                      <span className="mt-0.5 block truncate font-mono text-xs text-foreground-muted">
                        {scene.slugline.interior_exterior ? `${scene.slugline.interior_exterior} · ` : ""}
                        {getIndexedEntityLabel(entitiesById, scene.slugline.location_id) || "未定地点"}
                      </span>
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center self-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
                    <Button
                      aria-label="上移场次"
                      className="text-foreground-muted hover:text-foreground"
                      disabled={index === 0 || running}
                      onClick={() => onMoveScene(index, -1)}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      aria-label="下移场次"
                      className="text-foreground-muted hover:text-foreground"
                      disabled={index === scenes.length - 1 || running}
                      onClick={() => onMoveScene(index, 1)}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <ArrowDown />
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>
    </aside>
  );
});

interface SceneTitleInputProps {
  sceneId: string;
  title: string;
  running: boolean;
  live: LiveOutput;
  draftController: DraftController;
  onCommitTitle: (sceneId: string, title: string) => void;
}

const SceneTitleInput = memo(function SceneTitleInput({
  sceneId,
  title,
  running,
  live,
  draftController,
  onCommitTitle,
}: SceneTitleInputProps) {
  const getLiveTitle = useCallback(
    () => selectLiveTitleEdit(live, sceneId),
    [live, sceneId],
  );
  const liveTitle = useSyncExternalStore(live.subscribe, getLiveTitle, getLiveTitle);

  const commitTitle = useCallback(
    (nextTitle: string) => {
      onCommitTitle(sceneId, nextTitle);
    },
    [onCommitTitle, sceneId],
  );

  const titleDraft = useDebouncedDraft(title, commitTitle, {
    controller: draftController,
  });

  return (
    <input
      aria-label="场景标题"
      className="book-type w-full bg-transparent py-1 text-2xl font-semibold text-foreground-intense outline-none placeholder:text-foreground-subtle focus-visible:ring-2 focus-visible:ring-ring-input sm:text-3xl"
      onChange={(event) => titleDraft.onChange(event.target.value)}
      onBlur={titleDraft.flush}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          titleDraft.flush();
        }
      }}
      placeholder="无标题场次"
      value={liveTitle ?? titleDraft.value}
      readOnly={running}
      data-live-edit={liveTitle !== undefined || undefined}
    />
  );
});

interface BeatRowProps {
  sceneId: string;
  sceneTitle: string;
  savedBeat: ScreenplayBeat;
  index: number;
  totalBeats: number;
  isEditing: boolean;
  focused: boolean;
  running: boolean;
  live: LiveOutput;
  entityOptions: ScreenplayEntity[];
  entityIndex: EntityPreviewIndex;
  getScreenplay: () => ScreenplayDocument;
  draftController: DraftController;
  onInspectEntity: (entityId: string) => void;
  onStartEdit: (index: number) => void;
  onToggleEdit: (index: number) => void;
  onCloseEdit: (index: number, restoreFocus: boolean) => void;
  onUpdateBeat: (index: number, patch: Partial<ScreenplayBeat>) => void;
  onMoveBeat: (index: number, direction: -1 | 1) => void;
  onRemoveBeat: (index: number) => void;
  onRegisterEditButton: (index: number, node: HTMLButtonElement | null) => void;
}

const BeatRow = memo(function BeatRow({
  sceneId,
  sceneTitle,
  savedBeat,
  index,
  totalBeats,
  isEditing,
  focused,
  running,
  live,
  entityOptions,
  entityIndex,
  getScreenplay,
  draftController,
  onInspectEntity,
  onStartEdit,
  onToggleEdit,
  onCloseEdit,
  onUpdateBeat,
  onMoveBeat,
  onRemoveBeat,
  onRegisterEditButton,
}: BeatRowProps) {
  const getLiveBeat = useCallback(
    () => selectLiveBeatEdit(live, sceneId, index),
    [live, sceneId, index],
  );
  const liveBeatText = useSyncExternalStore(live.subscribe, getLiveBeat, getLiveBeat);
  const preview = liveBeatText !== undefined;
  const beat = preview ? { ...savedBeat, content: liveBeatText } : savedBeat;

  const commitEmotion = useCallback(
    (nextEmotion: string) => {
      onUpdateBeat(index, { emotion: nextEmotion || null });
    },
    [onUpdateBeat, index],
  );
  const commitContent = useCallback(
    (nextContent: string) => {
      onUpdateBeat(index, { content: nextContent });
    },
    [onUpdateBeat, index],
  );

  const emotionDraft = useDebouncedDraft(savedBeat.emotion ?? "", commitEmotion, {
    controller: draftController,
  });
  const contentDraft = useDebouncedDraft(savedBeat.content, commitContent, {
    controller: draftController,
  });

  const handleEscape = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        emotionDraft.flush();
        contentDraft.flush();
        onCloseEdit(index, true);
      }
    },
    [emotionDraft, contentDraft, onCloseEdit, index],
  );

  return (
    <div
      data-beat={index}
      data-targeted={focused || undefined}
      data-working={(running && focused) || undefined}
      data-live-edit={preview || undefined}
      className={`group relative rounded-lg px-2 py-2 transition-colors ${
        isEditing
          ? "bg-background-subtle ring-1 ring-border-strong"
          : "hover:bg-background-subtle"
      }`}
      onClick={() => {
        if (!isEditing && !window.getSelection()?.toString() && !running) {
          onStartEdit(index);
        }
      }}
    >
      <BeatActionsToolbar
        beat={savedBeat}
        index={index}
        isEditing={isEditing}
        onMoveBeat={onMoveBeat}
        onRegisterEditButton={onRegisterEditButton}
        onRemoveBeat={onRemoveBeat}
        onToggleEdit={onToggleEdit}
        running={running}
        sceneId={sceneId}
        sceneTitle={sceneTitle}
        totalBeats={totalBeats}
      />

      {isEditing ? (
        <div className="space-y-2.5 pt-1" onClick={(event) => event.stopPropagation()}>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              onValueChange={(value) => {
                if (typeof value === "string") {
                  onUpdateBeat(index, {
                    type: value as BeatType,
                    entity_id: value === "dialogue" ? beat.entity_id : undefined,
                  });
                }
              }}
              size="sm"
              value={beat.type}
            >
              <SelectTrigger aria-label="片段类型" className="w-28">
                <SelectValue>{BEAT_TYPE_LABEL[beat.type]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {BEAT_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {BEAT_TYPE_LABEL[type]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {beat.type === "dialogue" ? (
              <Select
                onValueChange={(value) =>
                  onUpdateBeat(index, {
                    entity_id: typeof value === "string" ? value : null,
                  })
                }
                size="sm"
                value={beat.entity_id || null}
              >
                <SelectTrigger aria-label="说话实体" className="w-40" clearable>
                  <SelectValue placeholder="说话实体">
                    {getIndexedEntityLabel(entityIndex.entitiesById, beat.entity_id) || undefined}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {entityOptions.map((entity) => (
                    <SelectItem key={entity.id} value={entity.id}>
                      {entity.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}

            <Input
              aria-label="情绪或提示"
              className="w-32"
              inputSize="sm"
              onBlur={emotionDraft.flush}
              onChange={(event) => emotionDraft.onChange(event.target.value)}
              onKeyDown={handleEscape}
              placeholder="情绪 / 语气"
              value={emotionDraft.value}
            />
          </div>

          <Textarea
            autoFocus
            className="text-sm leading-7"
            inputSize="sm"
            onChange={(event) => contentDraft.onChange(event.target.value)}
            onKeyDown={handleEscape}
            aria-label="剧本片段"
            onBlur={(event) => {
              contentDraft.flush();
              if (!event.currentTarget.parentElement?.parentElement?.contains(event.relatedTarget)) {
                onCloseEdit(index, false);
              }
            }}
            placeholder="写下动作、对白或镜头调度…"
            rows={3}
            value={contentDraft.value}
          />
        </div>
      ) : beat.type === "dialogue" ? (
        <div className="mx-auto max-w-md space-y-1.5 text-center">
          <div className="flex items-center justify-center gap-1.5">
            {beat.entity_id ? (
              <EntityPreview
                className="text-sm font-semibold tracking-wide text-foreground-intense"
                entityId={beat.entity_id}
                entityIndex={entityIndex}
                getScreenplay={getScreenplay}
                onInspectEntity={onInspectEntity}
              />
            ) : (
              <span className="text-sm font-semibold text-foreground-muted">
                未指定角色
              </span>
            )}
            {beat.emotion ? (
              <span className="text-xs text-foreground-muted">
                （{beat.emotion}）
              </span>
            ) : null}
          </div>
          <p className="script-copy book-type text-foreground-intense">
            {beat.content || "点击输入对白…"}
          </p>
        </div>
      ) : beat.type === "transition" ? (
        <p className="text-right font-mono text-xs font-semibold tracking-wider text-foreground-muted uppercase">
          {beat.content || "CUT TO:"}
        </p>
      ) : beat.type === "note" ? (
        <div className="border-l-2 border-primary-muted pl-3 text-xs leading-6 text-foreground-muted italic">
          {beat.content || "点击输入备注…"}
        </div>
      ) : (
        <p className="text-sm leading-7 text-foreground">
          {beat.content || "点击输入动作描写…"}
          {beat.emotion ? (
            <span className="ms-2 font-mono text-xs text-foreground-subtle">
              [{beat.emotion}]
            </span>
          ) : null}
        </p>
      )}
    </div>
  );
});

interface SceneFormViewProps {
  scene: ScreenplayScene;
  running: boolean;
  entityOptions: ScreenplayEntity[];
  entityIndex: EntityPreviewIndex;
  draftController: DraftController;
  onUpdateScene: (sceneId: string, updater: (scene: ScreenplayScene) => ScreenplayScene) => void;
}

const SceneFormView = memo(function SceneFormView({
  scene,
  running,
  entityOptions,
  entityIndex,
  draftController,
  onUpdateScene,
}: SceneFormViewProps) {
  const sceneId = scene.id;

  const commitTitle = useCallback(
    (nextTitle: string) => {
      onUpdateScene(sceneId, (current) => ({ ...current, title: nextTitle }));
    },
    [onUpdateScene, sceneId],
  );
  const commitTime = useCallback(
    (nextTime: string) => {
      onUpdateScene(sceneId, (current) => ({
        ...current,
        slugline: { ...current.slugline, time: nextTime || null },
      }));
    },
    [onUpdateScene, sceneId],
  );
  const commitSummary = useCallback(
    (nextSummary: string) => {
      onUpdateScene(sceneId, (current) => ({
        ...current,
        summary: nextSummary || null,
      }));
    },
    [onUpdateScene, sceneId],
  );
  const commitObjective = useCallback(
    (nextObjective: string) => {
      onUpdateScene(sceneId, (current) => ({
        ...current,
        objective: nextObjective || null,
      }));
    },
    [onUpdateScene, sceneId],
  );
  const commitAdaptationReason = useCallback(
    (nextReason: string) => {
      onUpdateScene(sceneId, (current) => ({
        ...current,
        notes: { ...current.notes, adaptation_reason: nextReason || null },
      }));
    },
    [onUpdateScene, sceneId],
  );
  const commitOpenQuestions = useCallback(
    (nextQuestions: string) => {
      onUpdateScene(sceneId, (current) => ({
        ...current,
        notes: {
          ...current.notes,
          open_questions: nextQuestions
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean),
        },
      }));
    },
    [onUpdateScene, sceneId],
  );

  const savedChaptersText = scene.source_chapters.join(", ");
  const [chapterDraft, setChapterDraft] = useState(savedChaptersText);
  const [chapterError, setChapterError] = useState("");
  const chapterDraftRef = useRef(chapterDraft);
  const savedChaptersTextRef = useRef(savedChaptersText);

  useLayoutEffect(() => {
    chapterDraftRef.current = chapterDraft;
  }, [chapterDraft]);

  useLayoutEffect(() => {
    savedChaptersTextRef.current = savedChaptersText;
  }, [savedChaptersText]);

  useEffect(() => {
    chapterDraftRef.current = savedChaptersText;
    setChapterDraft(savedChaptersText);
    setChapterError("");
  }, [scene.id, savedChaptersText]);

  const commitChapters = useCallback(
    (raw: string) => {
      if (running) return;
      const result = validateChapterList(raw);
      if (!result.ok) {
        setChapterError(result.error);
        return;
      }
      const formatted = result.chapters.join(", ");
      setChapterError("");
      chapterDraftRef.current = formatted;
      setChapterDraft(formatted);
      if (result.chapters.join(",") === scene.source_chapters.join(",")) return;
      onUpdateScene(sceneId, (current) => ({
        ...current,
        source_chapters: result.chapters,
        evidence:
          current.evidence && !result.chapters.includes(current.evidence.chapter_index)
            ? null
            : current.evidence,
      }));
    },
    [onUpdateScene, running, scene.source_chapters, sceneId],
  );

  const commitChaptersRef = useRef(commitChapters);
  useLayoutEffect(() => {
    commitChaptersRef.current = commitChapters;
  }, [commitChapters]);

  useEffect(() => {
    return draftController.register({
      flush() {
        if (chapterDraftRef.current !== savedChaptersTextRef.current) {
          commitChaptersRef.current(chapterDraftRef.current);
        }
      },
      cancel() {
        chapterDraftRef.current = savedChaptersTextRef.current;
        setChapterDraft(savedChaptersTextRef.current);
        setChapterError("");
      },
    });
  }, [draftController]);

  const titleDraft = useDebouncedDraft(scene.title, commitTitle, { controller: draftController });
  const timeDraft = useDebouncedDraft(scene.slugline.time ?? "", commitTime, { controller: draftController });
  const summaryDraft = useDebouncedDraft(scene.summary ?? "", commitSummary, { controller: draftController });
  const objectiveDraft = useDebouncedDraft(scene.objective ?? "", commitObjective, { controller: draftController });
  const reasonDraft = useDebouncedDraft(scene.notes?.adaptation_reason ?? "", commitAdaptationReason, { controller: draftController });
  const openQuestionsValue = useMemo(
    () => (scene.notes?.open_questions ?? []).join("\n"),
    [scene.notes?.open_questions],
  );
  const openQuestionsDraft = useDebouncedDraft(openQuestionsValue, commitOpenQuestions, {
    controller: draftController,
  });

  return (
    <ScrollArea className="min-h-0 flex-1" scrollShadow viewportProps={{ "aria-label": "场景结构" }}>
      <div className="space-y-5 p-6 pb-10">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_180px]">
          <Field>
            <FieldLabel>场景标题</FieldLabel>
            <Input
              inputSize="sm"
              readOnly={running}
              onBlur={titleDraft.flush}
              onChange={(event) => {
                if (!running) titleDraft.onChange(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") titleDraft.flush();
              }}
              value={titleDraft.value}
            />
          </Field>
          <Field invalid={Boolean(chapterError)}>
            <FieldLabel>来源章节</FieldLabel>
            <Input
              inputSize="sm"
              readOnly={running}
              onBlur={(event) => commitChapters(event.target.value)}
              onChange={(event) => {
                if (running) return;
                const nextValue = event.target.value;
                chapterDraftRef.current = nextValue;
                setChapterDraft(nextValue);
                if (chapterError) setChapterError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitChapters(event.currentTarget.value);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  chapterDraftRef.current = savedChaptersText;
                  setChapterDraft(savedChaptersText);
                  setChapterError("");
                }
              }}
              placeholder="1, 2"
              value={chapterDraft}
            />
            <FieldDescription className="text-xs">逗号分隔正整数，如 1, 2</FieldDescription>
            <FieldError match={Boolean(chapterError)}>{chapterError}</FieldError>
          </Field>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field>
            <FieldLabel>内外景</FieldLabel>
            <Select
              disabled={running}
              onValueChange={(value) => {
                if (running) return;
                onUpdateScene(sceneId, (current) => ({
                  ...current,
                  slugline: { ...current.slugline, interior_exterior: value as InteriorExterior | null },
                }));
              }}
              size="sm"
              value={scene.slugline.interior_exterior}
            >
              <SelectTrigger className="w-full" clearable>
                <SelectValue placeholder="未指定" />
              </SelectTrigger>
              <SelectContent>
                {INT_EXT_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field>
            <FieldLabel>地点实体</FieldLabel>
            <Select
              disabled={running}
              onValueChange={(value) => {
                if (running) return;
                onUpdateScene(sceneId, (current) => ({
                  ...current,
                  slugline: {
                    ...current.slugline,
                    location_id: typeof value === "string" ? value : null,
                  },
                }));
              }}
              size="sm"
              value={scene.slugline.location_id || null}
            >
              <SelectTrigger className="w-full" clearable>
                <SelectValue placeholder="选择地点实体">
                  {getIndexedEntityLabel(entityIndex.entitiesById, scene.slugline.location_id) || undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {entityOptions.map((entity) => (
                  <SelectItem key={entity.id} value={entity.id}>
                    {entity.name} ({entity.type})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field>
            <FieldLabel>时间</FieldLabel>
            <Input
              inputSize="sm"
              readOnly={running}
              onBlur={timeDraft.flush}
              onChange={(event) => {
                if (!running) timeDraft.onChange(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") timeDraft.flush();
              }}
              placeholder="NIGHT / DAY"
              value={timeDraft.value}
            />
          </Field>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel>场景摘要</FieldLabel>
            <Textarea
              inputSize="sm"
              readOnly={running}
              onBlur={summaryDraft.flush}
              onChange={(event) => {
                if (!running) summaryDraft.onChange(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") summaryDraft.flush();
              }}
              rows={3}
              value={summaryDraft.value}
            />
          </Field>
          <Field>
            <FieldLabel>戏剧目标</FieldLabel>
            <Textarea
              inputSize="sm"
              readOnly={running}
              onBlur={objectiveDraft.flush}
              onChange={(event) => {
                if (!running) objectiveDraft.onChange(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") objectiveDraft.flush();
              }}
              rows={3}
              value={objectiveDraft.value}
            />
          </Field>
        </div>

        <Separator />

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel>改编意图</FieldLabel>
            <Textarea
              inputSize="sm"
              readOnly={running}
              onBlur={reasonDraft.flush}
              onChange={(event) => {
                if (!running) reasonDraft.onChange(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") reasonDraft.flush();
              }}
              rows={3}
              value={reasonDraft.value}
            />
          </Field>
          <Field>
            <FieldLabel>待定线索（每行一条）</FieldLabel>
            <Textarea
              inputSize="sm"
              readOnly={running}
              onBlur={openQuestionsDraft.flush}
              onChange={(event) => {
                if (!running) openQuestionsDraft.onChange(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") openQuestionsDraft.flush();
              }}
              rows={3}
              value={openQuestionsDraft.value}
            />
          </Field>
        </div>
      </div>
    </ScrollArea>
  );
});

interface ScriptStudioProps {
  screenplay: ScreenplayDocument;
  onChange: (next: ScreenplayDocument) => void;
  selectedSceneId: string | null;
  onSelectScene: (id: string | null) => void;
  onInspectEntity: (entityId: string) => void;
  chapter: number;
  onReadChapter?: (index: number, quote?: string) => void;
  touched?: TouchedTarget | null;
  draftController?: DraftController;
}

export function ScriptStudio({
  screenplay,
  onChange,
  selectedSceneId,
  onSelectScene,
  onInspectEntity,
  onReadChapter,
  chapter,
  touched,
  draftController,
}: ScriptStudioProps) {
  const { target, running, live } = useDirection();
  const sceneRailHeadingId = useId();
  const [mode, setMode] = useState<"sheet" | "form">("sheet");
  const [editingBeatIndex, setEditingBeatIndex] = useState<number | null>(null);
  const [localDraftController] = useState(() => createDraftController());
  const activeDraftController = draftController ?? localDraftController;

  const currentScene =
    screenplay.scenes.find((scene) => scene.id === selectedSceneId) ??
    screenplay.scenes[0] ??
    null;

  const entityOptions = screenplay.entities;
  const entityIndex = useMemo(
    () => createEntityPreviewIndex(screenplay.entities),
    [screenplay.entities],
  );
  const activeButton = useRef<HTMLButtonElement>(null);
  const createSceneButtonRef = useRef<HTMLButtonElement>(null);
  const emptyCreateSceneButtonRef = useRef<HTMLButtonElement>(null);
  const addBeatButtonRef = useRef<HTMLButtonElement>(null);
  const pendingEditBeatRef = useRef<{ sceneId: string; beatIndex: number } | null>(null);
  const { registerTarget, queueRestore } = useFocusRestoration();

  const screenplayRef = useRef(screenplay);
  const runningRef = useRef(running);
  const currentSceneIdRef = useRef<string | null>(currentScene?.id ?? null);
  const editingBeatIndexRef = useRef<number | null>(editingBeatIndex);
  const chapterRef = useRef(chapter);

  useLayoutEffect(() => {
    screenplayRef.current = screenplay;
  }, [screenplay]);

  const getScreenplay = useCallback(() => screenplayRef.current, []);

  useLayoutEffect(() => {
    runningRef.current = running;
  }, [running]);

  useLayoutEffect(() => {
    currentSceneIdRef.current = currentScene?.id ?? null;
  }, [currentScene?.id]);

  useLayoutEffect(() => {
    editingBeatIndexRef.current = editingBeatIndex;
  }, [editingBeatIndex]);

  useLayoutEffect(() => {
    chapterRef.current = chapter;
  }, [chapter]);

  useEffect(() => {
    const orientation = window.matchMedia("(min-width: 64rem)");
    const reveal = () => activeButton.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    orientation.addEventListener("change", reveal);
    if (pendingEditBeatRef.current && pendingEditBeatRef.current.sceneId === currentScene?.id) {
      setEditingBeatIndex(pendingEditBeatRef.current.beatIndex);
      pendingEditBeatRef.current = null;
    } else {
      pendingEditBeatRef.current = null;
      setEditingBeatIndex(null);
    }
    return () => orientation.removeEventListener("change", reveal);
  }, [currentScene?.id]);

  const commitChange = useCallback(
    (next: ScreenplayDocument) => {
      if (runningRef.current) return;
      screenplayRef.current = next;
      onChange(next);
    },
    [onChange],
  );

  const updateScene = useCallback(
    (sceneId: string, updater: (scene: ScreenplayScene) => ScreenplayScene) => {
      if (runningRef.current) return;
      const current = screenplayRef.current;
      commitChange({
        ...current,
        scenes: current.scenes.map((scene) => (scene.id === sceneId ? updater(scene) : scene)),
      });
    },
    [commitChange],
  );

  const handleCommitTitle = useCallback(
    (sceneId: string, title: string) => {
      updateScene(sceneId, (scene) => ({
        ...scene,
        title,
      }));
    },
    [updateScene],
  );

  const addScene = useCallback(() => {
    if (runningRef.current) return;
    activeDraftController.flushAll();
    const current = screenplayRef.current;
    const id = nextId("scene", current.scenes.map((scene) => scene.id), 3);
    const nextScene: ScreenplayScene = {
      id,
      title: `新场景 ${current.scenes.length + 1}`,
      source_chapters: [chapterRef.current],
      slugline: {
        interior_exterior: null,
        location_id: null,
        time: null,
      },
      summary: null,
      objective: null,
      beats: [{ type: "action", content: "" }],
    };
    pendingEditBeatRef.current = { sceneId: id, beatIndex: 0 };
    commitChange({ ...current, scenes: [...current.scenes, nextScene] });
    onSelectScene(id);
    setEditingBeatIndex(0);
  }, [activeDraftController, commitChange, onSelectScene]);

  const moveScene = useCallback(
    (index: number, direction: -1 | 1) => {
      if (runningRef.current) return;
      activeDraftController.flushAll();
      const current = screenplayRef.current;
      const targetIndex = index + direction;
      if (targetIndex < 0 || targetIndex >= current.scenes.length) return;
      const scenes = [...current.scenes];
      [scenes[index], scenes[targetIndex]] = [scenes[targetIndex], scenes[index]];
      commitChange({ ...current, scenes });
    },
    [activeDraftController, commitChange],
  );

  const removeScene = useCallback(
    (sceneId: string) => {
      if (runningRef.current) return;
      activeDraftController.flushAll();
      const current = screenplayRef.current;
      const sceneIds = current.scenes.map((scene) => `scene:${scene.id}`);
      const removedIndex = current.scenes.findIndex((scene) => scene.id === sceneId);
      const remaining = current.scenes.filter((scene) => scene.id !== sceneId);
      const survivingCandidates = getSurvivingFocusCandidates(sceneIds, [`scene:${sceneId}`]);

      queueRestore([
        ...survivingCandidates,
        emptyCreateSceneButtonRef,
        createSceneButtonRef,
      ]);

      commitChange({ ...current, scenes: remaining });
      if (currentSceneIdRef.current === sceneId) {
        const nextScene =
          removedIndex >= 0
            ? remaining[Math.min(removedIndex, remaining.length - 1)]
            : remaining[0];
        onSelectScene(nextScene?.id ?? null);
      }
    },
    [activeDraftController, commitChange, onSelectScene, queueRestore],
  );

  const handleSelectScene = useCallback(
    (sceneId: string) => {
      activeDraftController.flushAll();
      onSelectScene(sceneId);
      setEditingBeatIndex(null);
    },
    [activeDraftController, onSelectScene],
  );

  const handleInspectEntity = useCallback(
    (entityId: string) => {
      activeDraftController.flushAll();
      onInspectEntity(entityId);
    },
    [activeDraftController, onInspectEntity],
  );

  const handleReadChapter = useCallback(
    (index: number, quote?: string) => {
      activeDraftController.flushAll();
      onReadChapter?.(index, quote);
    },
    [activeDraftController, onReadChapter],
  );

  const addBeat = useCallback(
    (type: BeatType) => {
      if (runningRef.current) return;
      activeDraftController.flushAll();
      const sceneId = currentSceneIdRef.current;
      if (!sceneId) return;
      const current = screenplayRef.current.scenes.find((scene) => scene.id === sceneId);
      if (!current) return;
      const beat: ScreenplayBeat = {
        type,
        content: "",
        ...(type === "dialogue" ? { entity_id: null } : {}),
      };
      const nextIndex = current.beats.length;
      updateScene(sceneId, (scene) => ({
        ...scene,
        beats: [...scene.beats, beat],
      }));
      setEditingBeatIndex(nextIndex);
    },
    [activeDraftController, updateScene],
  );

  const updateBeat = useCallback(
    (beatIndex: number, patch: Partial<ScreenplayBeat>) => {
      if (runningRef.current) return;
      const sceneId = currentSceneIdRef.current;
      if (!sceneId) return;
      updateScene(sceneId, (scene) => ({
        ...scene,
        beats: scene.beats.map((beat, idx) => (idx === beatIndex ? { ...beat, ...patch } : beat)),
      }));
    },
    [updateScene],
  );

  const moveBeat = useCallback(
    (beatIndex: number, direction: -1 | 1) => {
      if (runningRef.current) return;
      activeDraftController.flushAll();
      const sceneId = currentSceneIdRef.current;
      if (!sceneId) return;
      const current = screenplayRef.current.scenes.find((scene) => scene.id === sceneId);
      if (!current) return;
      const targetIndex = beatIndex + direction;
      if (targetIndex < 0 || targetIndex >= current.beats.length) return;
      updateScene(sceneId, (scene) => {
        const beats = [...scene.beats];
        [beats[beatIndex], beats[targetIndex]] = [beats[targetIndex], beats[beatIndex]];
        return { ...scene, beats };
      });
      if (editingBeatIndexRef.current === beatIndex) {
        setEditingBeatIndex(targetIndex);
      } else if (editingBeatIndexRef.current === targetIndex) {
        setEditingBeatIndex(beatIndex);
      }
    },
    [activeDraftController, updateScene],
  );

  const removeBeat = useCallback(
    (beatIndex: number) => {
      if (runningRef.current) return;
      activeDraftController.flushAll();
      const sceneId = currentSceneIdRef.current;
      if (!sceneId) return;
      const current = screenplayRef.current.scenes.find((scene) => scene.id === sceneId);
      if (!current) return;
      const nextBeatIndex =
        current.beats.length > 1
          ? Math.min(beatIndex, current.beats.length - 2)
          : -1;

      queueRestore(
        nextBeatIndex >= 0 ? [`beat:${nextBeatIndex}`, addBeatButtonRef] : [addBeatButtonRef],
      );

      updateScene(sceneId, (scene) => ({
        ...scene,
        beats: scene.beats.filter((_, idx) => idx !== beatIndex),
      }));
      setEditingBeatIndex(null);
    },
    [activeDraftController, queueRestore, updateScene],
  );

  const handleRegisterBeatEditButton = useCallback(
    (index: number, node: HTMLButtonElement | null) => {
      registerTarget(`beat:${index}`)(node);
    },
    [registerTarget],
  );

  const handleStartBeatEdit = useCallback(
    (index: number) => {
      if (runningRef.current) return;
      activeDraftController.flushAll();
      setEditingBeatIndex(index);
    },
    [activeDraftController],
  );

  const handleToggleBeatEdit = useCallback(
    (index: number) => {
      if (runningRef.current) return;
      activeDraftController.flushAll();
      if (editingBeatIndexRef.current === index) {
        queueRestore([`beat:${index}`, addBeatButtonRef]);
        setEditingBeatIndex(null);
      } else {
        setEditingBeatIndex(index);
      }
    },
    [activeDraftController, queueRestore],
  );

  const handleCloseBeatEdit = useCallback(
    (index: number, restoreFocus: boolean) => {
      if (restoreFocus) {
        queueRestore([`beat:${index}`, addBeatButtonRef]);
      }
      setEditingBeatIndex(null);
    },
    [queueRestore],
  );

  const touchedSceneId = touched?.kind === "scene" ? (touched.id ?? null) : null;

  return (
    <div className="script-stage mx-auto flex min-h-0 w-full max-w-screen-2xl flex-1 flex-col gap-3 px-3 pt-3 lg:flex-row lg:gap-6 lg:px-6 lg:pt-5">
      <h1 className="sr-only">{currentScene ? `剧本编辑：${currentScene.title || currentScene.id}` : "剧本编辑"}</h1>
      <SceneRail
        activeButtonRef={activeButton}
        createSceneButtonRef={createSceneButtonRef}
        entitiesById={entityIndex.entitiesById}
        headingId={sceneRailHeadingId}
        onAddScene={addScene}
        onMoveScene={moveScene}
        onSelectScene={handleSelectScene}
        registerSceneTarget={registerTarget}
        running={running}
        scenes={screenplay.scenes}
        selectedSceneId={currentScene?.id ?? null}
        touchedSceneId={touchedSceneId}
      />

      <div className="flex min-h-0 min-w-0 flex-1">
      {currentScene ? (
        <div className="script-paper flex min-h-0 w-full flex-col overflow-hidden" data-working={running && target?.kind === "scene" && target.id === currentScene.id || undefined}>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-muted px-6 py-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ToggleGroup
                aria-label="场景视图"
                value={[mode]}
                onValueChange={(value) => {
                  if (value[0] === "sheet" || value[0] === "form") {
                    activeDraftController.flushAll();
                    setMode(value[0]);
                  }
                }}
              >
                <Toggle value="sheet" render={<Button type="button" variant="ghost" size="sm"><Eye />成稿</Button>} />
                <Toggle value="form" render={<Button type="button" variant="ghost" size="sm"><Pencil />结构</Button>} />
              </ToggleGroup>

              {currentScene.source_chapters.length > 0 ? (
                <div className="flex max-w-full items-center gap-1 overflow-x-auto">
                  {currentScene.source_chapters.map(index => {
                    const chapter = screenplay.source.chapters.find(c => c.index === index);
                    const label = chapter?.title.split(/\s+/)[0] || `第 ${index} 章`;
                    return onReadChapter ? (
                      <Chip key={index} size="sm" variant="soft" title={chapter?.title} onClick={() => handleReadChapter(index)}>{label}</Chip>
                    ) : <span className="text-xs text-foreground-muted" key={index}>{label}</span>;
                  })}
                </div>
              ) : null}
            </div>

            <div className="flex items-center gap-1">
              <DirectEdit label="修改本场" target={{ kind: "scene", id: currentScene.id, label: `场景 · ${currentScene.title}` }} />
              <Button aria-label="删除场次" title="删除场次" disabled={running} className="text-foreground-muted hover:bg-error-soft hover:text-error-emphasis"
                onClick={() => removeScene(currentScene.id)} size="icon-sm" type="button" variant="ghost"><Trash /></Button>
            </div>
          </div>

          {mode === "sheet" ? (
            <ScrollArea className="min-h-0 flex-1" key={currentScene.id} scrollShadow viewportProps={{ "aria-label": "剧本成稿" }}>
              <div className="sf-animate-in mx-auto max-w-3xl space-y-7 px-5 py-8 sm:px-12 lg:py-12">
                {/* Slugline */}
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs tracking-wide text-foreground-muted">
                    {currentScene.slugline.interior_exterior && <span className="font-semibold text-foreground">
                      {currentScene.slugline.interior_exterior}.
                    </span>}
                    {currentScene.slugline.location_id ? (
                      <EntityPreview
                        className="font-mono text-xs font-semibold text-foreground-intense"
                        entityId={currentScene.slugline.location_id}
                        entityIndex={entityIndex}
                        getScreenplay={getScreenplay}
                        onInspectEntity={handleInspectEntity}
                      />
                    ) : (
                      <span>未指定地点</span>
                    )}
                    {currentScene.slugline.time && <span>— {currentScene.slugline.time}</span>}
                  </div>

                  {/* Seamless Title */}
                  <SceneTitleInput
                    draftController={activeDraftController}
                    live={live}
                    onCommitTitle={handleCommitTitle}
                    running={running}
                    sceneId={currentScene.id}
                    title={currentScene.title}
                  />

                  {/* Objective & Summary */}
                  {currentScene.summary || currentScene.objective ? (
                    <div className="space-y-2 text-sm leading-7 text-foreground">
                      {currentScene.summary ? <p>{currentScene.summary}</p> : null}
                      {currentScene.objective ? (
                        <p className="text-xs text-foreground-subtle">
                          戏剧目标：{currentScene.objective}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <Separator />

                {/* Screenplay Beats Flow */}
                <div className="space-y-3">
                  {currentScene.beats.map((savedBeat, index) => {
                    const isEditing = editingBeatIndex === index && !running;
                    const focused = target?.kind === "beat" && target.id === currentScene.id && target.beat === index;
                    return (
                      <BeatRow
                        draftController={activeDraftController}
                        entityIndex={entityIndex}
                        entityOptions={entityOptions}
                        focused={focused}
                        getScreenplay={getScreenplay}
                        index={index}
                        isEditing={isEditing}
                        key={index}
                        live={live}
                        onCloseEdit={handleCloseBeatEdit}
                        onInspectEntity={handleInspectEntity}
                        onMoveBeat={moveBeat}
                        onRegisterEditButton={handleRegisterBeatEditButton}
                        onRemoveBeat={removeBeat}
                        onStartEdit={handleStartBeatEdit}
                        onToggleEdit={handleToggleBeatEdit}
                        onUpdateBeat={updateBeat}
                        running={running}
                        savedBeat={savedBeat}
                        sceneId={currentScene.id}
                        sceneTitle={currentScene.title}
                        totalBeats={currentScene.beats.length}
                      />
                    );
                  })}
                </div>

                {/* Quick-add Beat Strip */}
                <div className="flex flex-wrap items-center gap-1.5 pt-2">
                  {BEAT_TYPES.map((type, idx) => (
                    <Button
                      disabled={running}
                      key={type}
                      onClick={() => addBeat(type)}
                      ref={idx === 0 ? addBeatButtonRef : undefined}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <Plus data-icon="start" />
                      {BEAT_TYPE_LABEL[type]}
                    </Button>
                  ))}
                </div>

                {currentScene.evidence && <blockquote className="border-s-2 border-border-strong ps-4 text-sm leading-7 text-foreground-muted">
                  <p className="book-type">「{currentScene.evidence.quote}」</p>
                  {onReadChapter && <Button size="sm" variant="ghost" onClick={() => handleReadChapter(currentScene.evidence!.chapter_index, currentScene.evidence!.quote)}>查看出处</Button>}
                </blockquote>}
                {/* Adaptation Notes Footer */}
                {(currentScene.notes?.adaptation_reason ||
                  (currentScene.notes?.open_questions?.length ?? 0) > 0) ? (
                  <>
                    <Separator />
                    <div className="grid grid-cols-1 gap-4 text-xs text-foreground-muted sm:grid-cols-2">
                      {currentScene.notes?.adaptation_reason ? (
                        <div className="space-y-1">
                          <h3 className="font-medium text-foreground">改编意图</h3>
                          <p className="leading-6">{currentScene.notes.adaptation_reason}</p>
                        </div>
                      ) : null}
                      {(currentScene.notes?.open_questions?.length ?? 0) > 0 ? (
                        <div className="space-y-1">
                          <h3 className="font-medium text-foreground">待定线索</h3>
                          <ul className="list-disc space-y-0.5 ps-4 leading-6">
                            {currentScene.notes?.open_questions?.map((q, idx) => (
                              <li key={idx}>{q}</li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </div>
            </ScrollArea>
          ) : (
            <SceneFormView
              draftController={activeDraftController}
              entityIndex={entityIndex}
              entityOptions={entityOptions}
              key={currentScene.id}
              onUpdateScene={updateScene}
              running={running}
              scene={currentScene}
            />
          )}
        </div>
      ) : (
        <div className="script-paper flex w-full flex-col items-center justify-center gap-3 p-8 text-center">
          <Script className="size-6 text-foreground-muted" />
          <p className="text-sm text-foreground-muted">{screenplay.source.chapters.some(c => c.adaptation === null) ? "尚无场景，可在原文中核对标记的章节。" : "暂无场景"}</p>
          <Button disabled={running} onClick={addScene} ref={emptyCreateSceneButtonRef} size="sm" type="button" variant="outline">
            <Plus data-icon="start" />
            新建第一场
          </Button>
        </div>
      )}
      </div>
    </div>
  );
}
