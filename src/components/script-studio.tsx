"use client";

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@appica/ui-react/button";
import { Chip } from "@appica/ui-react/chip";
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
  getEntityLabel,
  nextId,
  validateChapterList,
} from "../lib/screenplay-helpers";
import type { TouchedTarget } from "../types/api";
import type {
  BeatType,
  InteriorExterior,
  ScreenplayBeat,
  ScreenplayDocument,
  ScreenplayScene,
} from "../types/screenplay";
import { EntityPreview } from "./entity-preview";
import { DirectEdit, useDirection } from "./direct-edit";
import { ToggleGroup } from "@appica/ui-react/toggle-group";
import { Toggle } from "@appica/ui-react/toggle";
import { Toolbar, ToolbarButton } from "@appica/ui-react/toolbar";
import {
  getSurvivingFocusCandidates,
  useFocusRestoration,
} from "../lib/use-focus-restoration";
import { useRovingFocus } from "../lib/use-roving-focus";

const BEAT_ACTION_IDS = ["direct-edit", "edit", "move-up", "move-down", "remove"] as const;

interface BeatActionsToolbarProps {
  sceneId: string;
  sceneTitle: string;
  beat: ScreenplayBeat;
  index: number;
  totalBeats: number;
  isEditing: boolean;
  running: boolean;
  editButtonRef: (node: HTMLButtonElement | null) => void;
  onToggleEdit: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
}

function BeatActionsToolbar({
  sceneId,
  sceneTitle,
  beat,
  index,
  totalBeats,
  isEditing,
  running,
  editButtonRef,
  onToggleEdit,
  onMoveUp,
  onMoveDown,
  onRemove,
}: BeatActionsToolbarProps) {
  const roving = useRovingFocus<HTMLButtonElement>({
    items: BEAT_ACTION_IDS,
    preferredId: "edit",
    orientation: "horizontal",
  });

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
        onClick={onToggleEdit}
        onFocus={() => roving.setActiveId("edit")}
        onKeyDown={(event) => roving.handleKeyDown("edit", event)}
        ref={(node) => {
          roving.registerItem("edit")(node);
          editButtonRef(node);
        }}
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
        onClick={onMoveUp}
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
        onClick={onMoveDown}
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
        onClick={onRemove}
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
}

interface ScriptStudioProps {
  screenplay: ScreenplayDocument;
  onChange: (next: ScreenplayDocument) => void;
  selectedSceneId: string | null;
  onSelectScene: (id: string | null) => void;
  onInspectEntity: (entityId: string) => void;
  chapter: number;
  onReadChapter?: (index: number, quote?: string) => void;
  touched?: TouchedTarget | null;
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
}: ScriptStudioProps) {
  const { target, running, live } = useDirection();
  const edit = useSyncExternalStore(live.subscribe, live.getEdit, live.getEdit);
  const sceneRailHeadingId = useId();
  const [mode, setMode] = useState<"sheet" | "form">("sheet");
  const [editingBeatIndex, setEditingBeatIndex] = useState<number | null>(null);

  const currentScene =
    screenplay.scenes.find((scene) => scene.id === selectedSceneId) ??
    screenplay.scenes[0] ??
    null;

  const savedChaptersText = currentScene ? currentScene.source_chapters.join(", ") : "";
  const [chapterDraft, setChapterDraft] = useState(savedChaptersText);
  const [chapterError, setChapterError] = useState("");

  useEffect(() => {
    setChapterDraft(savedChaptersText);
    setChapterError("");
  }, [currentScene?.id, savedChaptersText]);

  const entityOptions = screenplay.entities;
  const entityIndex = useMemo(
    () => createEntityPreviewIndex(screenplay.entities),
    [screenplay.entities],
  );
  const activeButton = useRef<HTMLButtonElement>(null);
  const createSceneButtonRef = useRef<HTMLButtonElement>(null);
  const emptyCreateSceneButtonRef = useRef<HTMLButtonElement>(null);
  const addBeatButtonRef = useRef<HTMLButtonElement>(null);
  const focusRestore = useFocusRestoration();
  useEffect(() => {
    const orientation = window.matchMedia("(min-width: 64rem)");
    const reveal = () => activeButton.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    orientation.addEventListener("change", reveal);
    setEditingBeatIndex(null);
    return () => orientation.removeEventListener("change", reveal);
  }, [currentScene?.id]);

  function updateScene(sceneId: string, updater: (scene: ScreenplayScene) => ScreenplayScene) {
    onChange({
      ...screenplay,
      scenes: screenplay.scenes.map((scene) => (scene.id === sceneId ? updater(scene) : scene)),
    });
  }

  function commitChapters(raw: string) {
    if (!currentScene) return;
    const result = validateChapterList(raw);
    if (!result.ok) {
      setChapterError(result.error);
      return;
    }
    setChapterError("");
    setChapterDraft(result.chapters.join(", "));
    if (result.chapters.join(",") === currentScene.source_chapters.join(",")) return;
    updateScene(currentScene.id, (scene) => ({
      ...scene,
      source_chapters: result.chapters,
      evidence:
        scene.evidence && !result.chapters.includes(scene.evidence.chapter_index)
          ? null
          : scene.evidence,
    }));
  }

  function addScene() {
    const id = nextId("scene", screenplay.scenes.map((scene) => scene.id), 3);
    const nextScene: ScreenplayScene = {
      id,
      title: `新场景 ${screenplay.scenes.length + 1}`,
      source_chapters: [chapter],
      slugline: {
        interior_exterior: null,
        location_id: null,
        time: null,
      },
      summary: null,
      objective: null,
      beats: [{ type: "action", content: "" }],
    };
    onChange({ ...screenplay, scenes: [...screenplay.scenes, nextScene] });
    onSelectScene(id);
    setEditingBeatIndex(0);
  }

  function moveScene(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= screenplay.scenes.length) return;
    const scenes = [...screenplay.scenes];
    [scenes[index], scenes[target]] = [scenes[target], scenes[index]];
    onChange({ ...screenplay, scenes });
  }

  function removeScene(sceneId: string) {
    const sceneIds = screenplay.scenes.map((scene) => `scene:${scene.id}`);
    const removedIndex = screenplay.scenes.findIndex((scene) => scene.id === sceneId);
    const remaining = screenplay.scenes.filter((scene) => scene.id !== sceneId);
    const survivingCandidates = getSurvivingFocusCandidates(sceneIds, [`scene:${sceneId}`]);

    focusRestore.queueRestore([
      ...survivingCandidates,
      emptyCreateSceneButtonRef,
      createSceneButtonRef,
    ]);

    onChange({ ...screenplay, scenes: remaining });
    if (currentScene?.id === sceneId) {
      const nextScene =
        removedIndex >= 0
          ? remaining[Math.min(removedIndex, remaining.length - 1)]
          : remaining[0];
      onSelectScene(nextScene?.id ?? null);
    }
  }

  function addBeat(type: BeatType) {
    if (!currentScene) return;
    const beat: ScreenplayBeat = {
      type,
      content: "",
      ...(type === "dialogue" ? { entity_id: null } : {}),
    };
    const nextIndex = currentScene.beats.length;
    updateScene(currentScene.id, (scene) => ({
      ...scene,
      beats: [...scene.beats, beat],
    }));
    setEditingBeatIndex(nextIndex);
  }

  function updateBeat(beatIndex: number, patch: Partial<ScreenplayBeat>) {
    if (!currentScene) return;
    updateScene(currentScene.id, (scene) => ({
      ...scene,
      beats: scene.beats.map((beat, idx) => (idx === beatIndex ? { ...beat, ...patch } : beat)),
    }));
  }

  function moveBeat(beatIndex: number, direction: -1 | 1) {
    if (!currentScene) return;
    const target = beatIndex + direction;
    if (target < 0 || target >= currentScene.beats.length) return;
    updateScene(currentScene.id, (scene) => {
      const beats = [...scene.beats];
      [beats[beatIndex], beats[target]] = [beats[target], beats[beatIndex]];
      return { ...scene, beats };
    });
    if (editingBeatIndex === beatIndex) {
      setEditingBeatIndex(target);
    }
  }

  function removeBeat(beatIndex: number) {
    if (!currentScene) return;
    const nextBeatIndex =
      currentScene.beats.length > 1
        ? Math.min(beatIndex, currentScene.beats.length - 2)
        : -1;

    focusRestore.queueRestore(
      nextBeatIndex >= 0 ? [`beat:${nextBeatIndex}`, addBeatButtonRef] : [addBeatButtonRef],
    );

    updateScene(currentScene.id, (scene) => ({
      ...scene,
      beats: scene.beats.filter((_, idx) => idx !== beatIndex),
    }));
    setEditingBeatIndex(null);
  }

  return (
    <div className="script-stage mx-auto flex min-h-0 w-full max-w-screen-2xl flex-1 flex-col gap-3 px-3 pt-3 lg:flex-row lg:gap-6 lg:px-6 lg:pt-5">
      <h1 className="sr-only">{currentScene ? `剧本编辑：${currentScene.title || currentScene.id}` : "剧本编辑"}</h1>
      <aside className="scene-rail flex min-h-0 min-w-0 shrink-0 flex-col gap-2" aria-labelledby={sceneRailHeadingId}>
        <div className="flex items-center justify-between gap-2 px-2">
          <h2 id={sceneRailHeadingId} className="text-xs font-medium tracking-wide text-foreground-muted">
            场次 · {screenplay.scenes.length}
          </h2>
          <Button onClick={addScene} ref={createSceneButtonRef} size="sm" type="button" variant="ghost">
            <Plus data-icon="start" />
            新建
          </Button>
        </div>

        <ScrollArea className="min-h-0 max-lg:h-19 lg:flex-1" scrollShadow scrollbarVisibility="auto" viewportProps={{ "aria-label": "场次列表" }}>
          <div className="flex gap-1.5 overflow-x-auto px-1 pt-1 pb-2 lg:flex-col lg:gap-0.5 lg:overflow-x-visible lg:pb-5">
            {screenplay.scenes.length === 0 ? (
              <div className="px-3 py-8 text-center text-xs text-foreground-muted">
                暂无场景
              </div>
            ) : (
              screenplay.scenes.map((scene, index) => {
                const active = currentScene?.id === scene.id;
                const isLive = touched?.kind === "scene" && touched.id === scene.id;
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
                        focusRestore.registerTarget(`scene:${scene.id}`)(node);
                        if (active) activeButton.current = node;
                      }}
                      className="flex min-w-0 flex-1 items-start gap-2 text-left"
                      onClick={() => {
                        onSelectScene(scene.id);
                        setEditingBeatIndex(null);
                      }}
                      type="button"
                    >
                      <span className="mt-0.5 flex items-center gap-1 font-mono text-xs text-foreground-muted">
                        {isLive ? (
                          <span className="size-1.5 rounded-full bg-primary" />
                        ) : null}
                        {String(index + 1).padStart(2, "0")}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-foreground-intense">
                          {scene.title || scene.id}
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-xs text-foreground-muted">
                          {scene.slugline.interior_exterior ? `${scene.slugline.interior_exterior} · ` : ""}
                          {getEntityLabel(entityOptions, scene.slugline.location_id) || "未定地点"}
                        </span>
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center self-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
                      <Button
                        aria-label="上移场次"
                        className="text-foreground-muted hover:text-foreground"
                        disabled={index === 0}
                        onClick={() => moveScene(index, -1)}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <ArrowUp />
                      </Button>
                      <Button
                        aria-label="下移场次"
                        className="text-foreground-muted hover:text-foreground"
                        disabled={index === screenplay.scenes.length - 1}
                        onClick={() => moveScene(index, 1)}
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

      <div className="flex min-h-0 min-w-0 flex-1">
      {currentScene ? (
        <div className="script-paper flex min-h-0 w-full flex-col overflow-hidden" data-working={running && target?.kind === "scene" && target.id === currentScene.id || undefined}>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-muted px-6 py-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ToggleGroup aria-label="场景视图" value={[mode]} onValueChange={value => { if (value[0] === "sheet" || value[0] === "form") setMode(value[0]); }}>
                <Toggle value="sheet" render={<Button type="button" variant="ghost" size="sm"><Eye />成稿</Button>} />
                <Toggle value="form" render={<Button type="button" variant="ghost" size="sm"><Pencil />结构</Button>} />
              </ToggleGroup>

              {currentScene.source_chapters.length > 0 ? (
                <div className="flex max-w-full items-center gap-1 overflow-x-auto">
                  {currentScene.source_chapters.map(index => {
                    const chapter = screenplay.source.chapters.find(c => c.index === index);
                    const label = chapter?.title.split(/\s+/)[0] || `第 ${index} 章`;
                    return onReadChapter ? (
                      <Chip key={index} size="sm" variant="soft" title={chapter?.title} onClick={() => onReadChapter(index)}>{label}</Chip>
                    ) : <span className="text-xs text-foreground-muted" key={index}>{label}</span>;
                  })}
                </div>
              ) : null}
            </div>

            <div className="flex items-center gap-1">
              <DirectEdit label="修改本场" target={{ kind: "scene", id: currentScene.id, label: `场景 · ${currentScene.title}` }} />
              <Button aria-label="删除场次" title="删除场次" className="text-foreground-muted hover:bg-error-soft hover:text-error-emphasis"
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
                        onInspectEntity={onInspectEntity}
                        screenplay={screenplay}
                      />
                    ) : (
                      <span>未指定地点</span>
                    )}
                    {currentScene.slugline.time && <span>— {currentScene.slugline.time}</span>}
                  </div>

                  {/* Seamless Title */}
                  <input
                    aria-label="场景标题"
                    className="book-type w-full bg-transparent py-1 text-2xl font-semibold text-foreground-intense outline-none placeholder:text-foreground-subtle focus-visible:ring-2 focus-visible:ring-ring-input sm:text-3xl"
                    onChange={(event) =>
                      updateScene(currentScene.id, (scene) => ({
                        ...scene,
                        title: event.target.value,
                      }))
                    }
                    placeholder="无标题场次"
                    value={edit?.field === "title" && edit.id === currentScene.id ? edit.text : currentScene.title}
                    readOnly={running}
                    data-live-edit={edit?.field === "title" && edit.id === currentScene.id || undefined}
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
                    const preview = edit?.field === "beat" && edit.id === currentScene.id && edit.beat === index;
                    const beat = preview ? { ...savedBeat, content: edit.text } : savedBeat;
                    const isEditing = editingBeatIndex === index && !running;
                    const focused = target?.kind === "beat" && target.id === currentScene.id && target.beat === index;
                    return (
                      <div
                        data-beat={index} data-targeted={focused || undefined} data-working={running && focused || undefined}
                        data-live-edit={preview || undefined}
                        className={`group relative rounded-lg px-2 py-2 transition-colors ${
                          isEditing
                            ? "bg-background-subtle ring-1 ring-border-strong"
                            : "hover:bg-background-subtle"
                        }`}
                        key={index}
                        onClick={() => {
                          if (!isEditing && !window.getSelection()?.toString() && !running) setEditingBeatIndex(index);
                        }}
                      >
                        <BeatActionsToolbar
                          beat={beat}
                          editButtonRef={focusRestore.registerTarget(`beat:${index}`)}
                          index={index}
                          isEditing={isEditing}
                          onMoveDown={() => moveBeat(index, 1)}
                          onMoveUp={() => moveBeat(index, -1)}
                          onRemove={() => removeBeat(index)}
                          onToggleEdit={() => {
                            if (isEditing) {
                              focusRestore.queueRestore([`beat:${index}`, addBeatButtonRef]);
                              setEditingBeatIndex(null);
                            } else {
                              setEditingBeatIndex(index);
                            }
                          }}
                          running={running}
                          sceneId={currentScene.id}
                          sceneTitle={currentScene.title}
                          totalBeats={currentScene.beats.length}
                        />

                        {isEditing ? (
                          <div className="space-y-2.5 pt-1" onClick={(event) => event.stopPropagation()}>
                            <div className="flex flex-wrap items-center gap-2">
                              <Select
                                onValueChange={(value) => {
                                  if (typeof value === "string") {
                                    updateBeat(index, {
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
                                    updateBeat(index, {
                                      entity_id: typeof value === "string" ? value : null,
                                    })
                                  }
                                  size="sm"
                                  value={beat.entity_id || null}
                                >
                                  <SelectTrigger aria-label="说话实体" className="w-40" clearable>
                                    <SelectValue placeholder="说话实体">{getEntityLabel(entityOptions, beat.entity_id) || undefined}</SelectValue>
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
                                onChange={(event) => updateBeat(index, { emotion: event.target.value || null })}
                                onKeyDown={(event) => {
                                  if (event.key === "Escape") {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    focusRestore.queueRestore([`beat:${index}`, addBeatButtonRef]);
                                    setEditingBeatIndex(null);
                                  }
                                }}
                                placeholder="情绪 / 语气"
                                value={beat.emotion ?? ""}
                              />
                            </div>

                            <Textarea
                              autoFocus
                              className="text-sm leading-7"
                              inputSize="sm"
                              onChange={(event) => updateBeat(index, { content: event.target.value })}
                              onKeyDown={(event) => {
                                if (event.key === "Escape") {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  focusRestore.queueRestore([`beat:${index}`, addBeatButtonRef]);
                                  setEditingBeatIndex(null);
                                }
                              }}
                              aria-label="剧本片段"
                              onBlur={event => {
                                if (!event.currentTarget.parentElement?.parentElement?.contains(event.relatedTarget)) setEditingBeatIndex(null);
                              }}
                              placeholder="写下动作、对白或镜头调度…"
                              rows={3}
                              value={beat.content}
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
                                  onInspectEntity={onInspectEntity}
                                  screenplay={screenplay}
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
                  })}
                </div>

                {/* Quick-add Beat Strip */}
                <div className="flex flex-wrap items-center gap-1.5 pt-2">
                  {BEAT_TYPES.map((type, idx) => (
                    <Button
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
                  {onReadChapter && <Button size="sm" variant="ghost" onClick={() => onReadChapter(currentScene.evidence!.chapter_index, currentScene.evidence!.quote)}>查看出处</Button>}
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
            <ScrollArea className="min-h-0 flex-1" scrollShadow viewportProps={{ "aria-label": "场景结构" }}>
              <div className="space-y-5 p-6 pb-10">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_180px]">
                  <Field>
                    <FieldLabel>场景标题</FieldLabel>
                    <Input
                      inputSize="sm"
                      onChange={(event) =>
                        updateScene(currentScene.id, (scene) => ({
                          ...scene,
                          title: event.target.value,
                        }))
                      }
                      value={currentScene.title}
                    />
                  </Field>
                  <Field invalid={Boolean(chapterError)}>
                    <FieldLabel>来源章节</FieldLabel>
                    <Input
                      inputSize="sm"
                      onBlur={(event) => commitChapters(event.target.value)}
                      onChange={(event) => {
                        setChapterDraft(event.target.value);
                        if (chapterError) setChapterError("");
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitChapters(event.currentTarget.value);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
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
                      onValueChange={(value) => {
                        updateScene(currentScene.id, (scene) => ({
                          ...scene,
                          slugline: { ...scene.slugline, interior_exterior: value as InteriorExterior | null },
                        }));
                      }}
                      size="sm"
                      value={currentScene.slugline.interior_exterior}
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
                      onValueChange={(value) =>
                        updateScene(currentScene.id, (scene) => ({
                          ...scene,
                          slugline: {
                            ...scene.slugline,
                            location_id: typeof value === "string" ? value : null,
                          },
                        }))
                      }
                      size="sm"
                      value={currentScene.slugline.location_id || null}
                    >
                      <SelectTrigger className="w-full" clearable>
                        <SelectValue placeholder="选择地点实体">{getEntityLabel(entityOptions, currentScene.slugline.location_id) || undefined}</SelectValue>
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
                      onChange={(event) =>
                        updateScene(currentScene.id, (scene) => ({
                          ...scene,
                          slugline: { ...scene.slugline, time: event.target.value || null },
                        }))
                      }
                      placeholder="NIGHT / DAY"
                      value={currentScene.slugline.time ?? ""}
                    />
                  </Field>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>场景摘要</FieldLabel>
                    <Textarea
                      inputSize="sm"
                      onChange={(event) =>
                        updateScene(currentScene.id, (scene) => ({
                          ...scene,
                          summary: event.target.value || null,
                        }))
                      }
                      rows={3}
                      value={currentScene.summary ?? ""}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>戏剧目标</FieldLabel>
                    <Textarea
                      inputSize="sm"
                      onChange={(event) =>
                        updateScene(currentScene.id, (scene) => ({
                          ...scene,
                          objective: event.target.value || null,
                        }))
                      }
                      rows={3}
                      value={currentScene.objective ?? ""}
                    />
                  </Field>
                </div>

                <Separator />

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel>改编意图</FieldLabel>
                    <Textarea
                      inputSize="sm"
                      onChange={(event) =>
                        updateScene(currentScene.id, (scene) => ({
                          ...scene,
                          notes: { ...scene.notes, adaptation_reason: event.target.value || null },
                        }))
                      }
                      rows={3}
                      value={currentScene.notes?.adaptation_reason ?? ""}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>待定线索（每行一条）</FieldLabel>
                    <Textarea
                      inputSize="sm"
                      onChange={(event) =>
                        updateScene(currentScene.id, (scene) => ({
                          ...scene,
                          notes: {
                            ...scene.notes,
                            open_questions: event.target.value
                              .split(/\r?\n/)
                              .map((line) => line.trim())
                              .filter(Boolean),
                          },
                        }))
                      }
                      rows={3}
                      value={(currentScene.notes?.open_questions ?? []).join("\n")}
                    />
                  </Field>
                </div>
              </div>
            </ScrollArea>
          )}
        </div>
      ) : (
        <div className="script-paper flex w-full flex-col items-center justify-center gap-3 p-8 text-center">
          <Script className="size-6 text-foreground-muted" />
          <p className="text-sm text-foreground-muted">{screenplay.source.chapters.some(c => c.adaptation === null) ? "尚无场景，可在原文中核对标记的章节。" : "暂无场景"}</p>
          <Button onClick={addScene} ref={emptyCreateSceneButtonRef} size="sm" type="button" variant="outline">
            <Plus data-icon="start" />
            新建第一场
          </Button>
        </div>
      )}
      </div>
    </div>
  );
}
