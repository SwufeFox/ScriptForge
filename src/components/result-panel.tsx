"use client";

import "@fontsource-variable/noto-serif-sc";
import dynamic from "next/dynamic";
import { memo, useCallback, useEffect, useState } from "react";
import { CopyButton } from "@appica/ui-react/copy-button";
import { Field, FieldError, FieldLabel } from "@appica/ui-react/field";
import { Textarea } from "@appica/ui-react/textarea";
import { TooltipProvider } from "@appica/ui-react/tooltip";
import type { ScreenplayDocument } from "../types/screenplay";
import type { AgentTarget, TouchedTarget } from "../types/api";
import { getEntityLabel } from "../lib/screenplay-helpers";
import { DRAFT_DEBOUNCE_MS, useDebouncedDraft, type DraftController } from "../lib/use-debounced-draft";
import { ScriptStudio } from "./script-studio";

const StoryGraph = dynamic(() => import("./story-graph").then(m => m.StoryGraph));
export type StudioTab = "source" | "script" | "graph" | "text";

interface TextTabEditorProps {
  text: string;
  textError: string;
  writing: boolean;
  onCommit: (text: string) => void;
  onBlur?: () => void;
  draftController?: DraftController;
}

const TextTabEditor = memo(function TextTabEditor({
  text,
  textError,
  writing,
  onCommit,
  onBlur,
  draftController,
}: TextTabEditorProps) {
  const draft = useDebouncedDraft(text, onCommit, {
    delayMs: DRAFT_DEBOUNCE_MS,
    controller: draftController,
  });

  return <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col gap-3 px-4 py-5">
    <div className="flex items-center justify-between">
      <h1 className="book-type text-xl font-semibold text-foreground-intense">剧本文本</h1>
      <CopyButton copiedLabel="已复制" disabled={writing && !draft.value} label="复制" size="sm" value={draft.value} variant="ghost">复制</CopyButton>
    </div>
    <Field className="flex min-h-0 flex-1 flex-col" invalid={Boolean(textError)}>
      <FieldLabel className="sr-only">整份剧本文本</FieldLabel>
      <Textarea
        className="min-h-0 flex-1 resize-none bg-background px-5 py-4 font-mono text-sm leading-7"
        readOnly={writing}
        spellCheck={false}
        value={draft.value}
        onChange={event => draft.onChange(event.target.value)}
        onBlur={() => {
          draft.flush();
          onBlur?.();
        }}
      />
      <FieldError match={Boolean(textError)}>{textError}</FieldError>
    </Field>
  </div>;
});

interface ResultPanelProps {
  screenplay: ScreenplayDocument;
  active: StudioTab;
  onTab: (tab: StudioTab) => void;
  onReadChapter?: (index: number, quote?: string) => void;
  text: string;
  textError: string;
  onText: (text: string) => void;
  onTextBlur?: () => void;
  selected: string | null;
  onSelect: (id: string | null) => void;
  chapter: number;
  writing: boolean;
  touched?: TouchedTarget;
  onChange: (doc: ScreenplayDocument) => void;
  onGraph: (target?: AgentTarget) => void;
  draftController?: DraftController;
  resetKey?: number;
}

export const ResultPanel = memo(function ResultPanel({ screenplay, active, onTab, onReadChapter, text, textError, onText, onTextBlur, selected, onSelect, chapter, writing, touched, onChange, onGraph, draftController, resetKey }: ResultPanelProps) {
  const [entity, setEntity] = useState<string | null>(null);
  const [relation, setRelation] = useState<string | null>(null);

  useEffect(() => {
    setEntity(null);
    setRelation(null);
  }, [resetKey]);

  useEffect(() => {
    if (active !== "graph") {
      setEntity(null);
      setRelation(null);
      return;
    }
    if (entity) {
      const found = screenplay.entities.find(item => item.id === entity);
      if (found) {
        onGraph({ kind: "entity", id: found.id, label: found.name || found.id });
      } else {
        setEntity(null);
        onGraph(undefined);
      }
      return;
    }
    if (relation) {
      const rel = screenplay.relations.find(item => item.id === relation);
      if (rel) {
        onGraph({
          kind: "relation",
          id: rel.id,
          label: `${getEntityLabel(screenplay.entities, rel.from)} · ${rel.type} · ${getEntityLabel(screenplay.entities, rel.to)}`,
        });
      } else {
        setRelation(null);
        onGraph(undefined);
      }
      return;
    }
    onGraph(undefined);
  }, [active, entity, relation, screenplay.entities, screenplay.relations, onGraph]);

  const chooseEntity = useCallback((id: string | null) => {
    setEntity(id);
    if (id) setRelation(null);
  }, []);

  const chooseRelation = useCallback((id: string | null) => {
    setRelation(id);
    if (id) setEntity(null);
  }, []);

  const handleInspectEntity = useCallback((id: string) => {
    setEntity(id);
    setRelation(null);
    onTab("graph");
  }, [onTab]);

  const handleJumpToScene = useCallback((id: string) => {
    onSelect(id);
    onTab("script");
  }, [onSelect, onTab]);

  return <TooltipProvider delay={300}><div className="result-room">
    {active === "script" ? <ScriptStudio screenplay={screenplay} selectedSceneId={selected} onSelectScene={onSelect} onChange={onChange} touched={touched}
      chapter={chapter} onReadChapter={onReadChapter} onInspectEntity={handleInspectEntity} draftController={draftController} />
    : active === "graph" ? <StoryGraph screenplay={screenplay} selectedEntityId={entity} selectedRelationId={relation}
      onSelectEntity={chooseEntity} onSelectRelation={chooseRelation} onChange={onChange} touched={touched}
      onJumpToScene={handleJumpToScene} />
    : <TextTabEditor text={text} textError={textError} writing={writing} onCommit={onText} onBlur={onTextBlur} draftController={draftController} />}
  </div></TooltipProvider>;
});
