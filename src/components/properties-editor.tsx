"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@appica/ui-react/button";
import { Field, FieldError, FieldLabel } from "@appica/ui-react/field";
import { Input } from "@appica/ui-react/input";
import { CircleDashed, Plus, Trash } from "@appica/icons-react";
import { nextPropertyKey, parsePropertyInput, propertyText } from "../lib/screenplay-helpers";
import {
  getSurvivingFocusCandidates,
  useFocusRestoration,
} from "../lib/use-focus-restoration";
import type { JsonValue, Properties } from "../types/screenplay";
import type { AgentTarget } from "../types/api";
import { ToggleButton } from "./a11y-primitives";
import { DirectEdit, useDirection } from "./direct-edit";

interface PropertiesEditorProps {
  properties: Properties;
  onChange: (next: Properties) => void;
  title?: string;
  owner: AgentTarget;
}

function hasOwn<T extends object>(record: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function PropertiesEditor({
  properties,
  onChange,
  title = "属性",
  owner,
}: PropertiesEditorProps) {
  const { target, running, live } = useDirection();
  const edit = useSyncExternalStore(live.subscribe, live.getEdit, live.getEdit);
  const preview = edit?.field === "property" && edit.id === owner.id ? edit : undefined;
  const entries = Object.entries(properties);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const emptyAddButtonRef = useRef<HTMLButtonElement>(null);
  const { registerTarget, queueRestore } = useFocusRestoration();

  const [prevOwnerId, setPrevOwnerId] = useState(owner.id);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [rowKeys, setRowKeys] = useState<Record<string, string>>({});
  const [lastValues, setLastValues] = useState<Record<string, Exclude<JsonValue, null>>>({});
  const [nextRowId, setNextRowId] = useState(1);

  if (prevOwnerId !== owner.id) {
    setPrevOwnerId(owner.id);
    setDrafts({});
    setErrors({});
    setRowKeys({});
    setLastValues({});
  }

  function clearRowState(key: string) {
    setDrafts((prev) => {
      if (!hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setErrors((prev) => {
      if (!hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function renameKey(oldKey: string, newKey: string): boolean {
    if (running) return false;
    const trimmed = newKey.trim();
    if (!trimmed) {
      setErrors((prev) => ({ ...prev, [oldKey]: "属性名不能为空" }));
      return false;
    }
    if (trimmed === oldKey) {
      clearRowState(oldKey);
      return true;
    }
    if (hasOwn(properties, trimmed)) {
      setErrors((prev) => ({ ...prev, [oldKey]: "属性名已存在" }));
      return false;
    }
    setRowKeys((prev) => {
      const stableKey = hasOwn(prev, oldKey) ? prev[oldKey] : oldKey;
      const next = { ...prev };
      delete next[oldKey];
      next[trimmed] = stableKey;
      return next;
    });
    setLastValues((prev) => {
      if (!hasOwn(prev, oldKey)) return prev;
      const next = { ...prev };
      next[trimmed] = prev[oldKey];
      delete next[oldKey];
      return next;
    });
    clearRowState(oldKey);
    const next: Properties = {};
    for (const [key, value] of entries) {
      next[key === oldKey ? trimmed : key] = value;
    }
    onChange(next);
    return true;
  }

  function updateValue(key: string, raw: string) {
    if (running) return;
    onChange({ ...properties, [key]: parsePropertyInput(raw) });
  }

  function toggleUnknown(key: string, currentValue: JsonValue) {
    if (running) return;
    if (currentValue !== null) {
      setLastValues((prev) => ({ ...prev, [key]: currentValue }));
      onChange({ ...properties, [key]: null });
      return;
    }
    const restored = hasOwn(lastValues, key) ? lastValues[key] : "";
    onChange({ ...properties, [key]: restored });
  }

  function removeKey(key: string) {
    if (running) return;
    const keys = entries.map(([entryKey]) => entryKey);
    const survivingCandidates = getSurvivingFocusCandidates(keys, [key]);
    queueRestore([
      ...survivingCandidates,
      emptyAddButtonRef,
      addButtonRef,
    ]);
    clearRowState(key);
    setRowKeys((prev) => {
      if (!hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setLastValues((prev) => {
      if (!hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    const next = { ...properties };
    delete next[key];
    onChange(next);
  }

  function addProperty() {
    if (running) return;
    const newKey = nextPropertyKey(properties);
    if (Object.values(rowKeys).includes(newKey)) {
      setRowKeys((prev) => ({ ...prev, [newKey]: `${newKey}#${nextRowId}` }));
      setNextRowId((id) => id + 1);
    }
    onChange({ ...properties, [newKey]: "" });
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-foreground-muted">{title}</h3>
        <Button disabled={running} onClick={addProperty} ref={addButtonRef} size="sm" type="button" variant="ghost">
          <Plus data-icon="start" />
          添加
        </Button>
      </div>

      {entries.length === 0 ? (
        <button
          className="flex w-full items-center justify-center rounded-lg border border-dashed border-border py-3 text-xs text-foreground-muted transition-colors hover:border-border-strong hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
          disabled={running}
          onClick={addProperty}
          ref={emptyAddButtonRef}
          type="button"
        >
          + 添加自定义属性
        </button>
      ) : (
        <div className="@container space-y-2">
          {entries.map(([key, value], index) => {
            const draftValue = hasOwn(drafts, key) ? drafts[key] : key;
            const keyError = hasOwn(errors, key) ? errors[key] : "";
            const rowKey = hasOwn(rowKeys, key) ? rowKeys[key] : key;
            const rowNumber = index + 1;
            return (
              <div
                data-working={running && target?.id === owner.id && target?.property === key || undefined}
                className="group grid grid-cols-1 items-start gap-1.5 rounded-lg border border-border bg-background-subtle p-2 @[24rem]:grid-cols-[minmax(0,0.42fr)_minmax(0,0.58fr)_auto_auto_auto] @[24rem]:gap-1 @[24rem]:border-0 @[24rem]:bg-transparent @[24rem]:p-0"
                key={rowKey}
              >
                <div className="grid min-w-0 grid-cols-1 gap-1.5 @[16rem]:grid-cols-[minmax(0,0.42fr)_minmax(0,0.58fr)] @[24rem]:contents">
                  <Field className="min-w-0" invalid={Boolean(keyError)}>
                    <FieldLabel className="sr-only">第 {rowNumber} 项属性名（{key}）</FieldLabel>
                    <Input
                      className="font-mono text-xs"
                      inputSize="sm"
                      readOnly={running}
                      value={draftValue}
                      onChange={(event) => {
                        if (running) return;
                        const nextValue = event.target.value;
                        setDrafts((prev) => ({ ...prev, [key]: nextValue }));
                        if (hasOwn(errors, key)) {
                          setErrors((prev) => {
                            const next = { ...prev };
                            delete next[key];
                            return next;
                          });
                        }
                      }}
                      onBlur={(event) => renameKey(key, event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          renameKey(key, event.currentTarget.value);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          clearRowState(key);
                        }
                      }}
                    />
                    <FieldError match={Boolean(keyError)}>{keyError}</FieldError>
                  </Field>
                  <Field className="min-w-0">
                    <FieldLabel className="sr-only">第 {rowNumber} 项属性值（{key}）</FieldLabel>
                    <Input
                      inputSize="sm"
                      onChange={(event) => updateValue(key, event.target.value)}
                      placeholder={value === null ? "未知" : "属性值"}
                      readOnly={running}
                      data-live-edit={preview?.property === key || undefined}
                      value={preview?.property === key ? preview.text : value === null ? "" : propertyText(value)}
                    />
                  </Field>
                </div>
                <div className="flex items-center justify-end gap-1 @[24rem]:contents">
                  <DirectEdit className="sf-target-min" compact label={`让助手修改${key}`} target={{ ...owner, property: key, label: `${owner.label} · ${key}`, excerpt: value === null ? "未知" : propertyText(value) }} />
                  <ToggleButton
                    aria-label={`将${key}标为未知`}
                    className="sf-target-min"
                    disabled={running}
                    title={value === null ? "取消未知标记" : "标为未知"}
                    size="icon-sm"
                    pressed={value === null}
                    onClick={() => toggleUnknown(key, value)}
                  >
                    <CircleDashed />
                  </ToggleButton>
                  <Button
                    aria-label={`删除属性 ${key}`}
                    className="sf-target-min text-foreground-muted hover:bg-error-soft hover:text-error-emphasis"
                    disabled={running}
                    onClick={() => removeKey(key)}
                    ref={registerTarget(key)}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                  >
                    <Trash />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
