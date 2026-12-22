"use client";

import { useSyncExternalStore } from "react";
import { Button } from "@appica/ui-react/button";
import { Input } from "@appica/ui-react/input";
import { CircleDashed, Plus, Trash } from "@appica/icons-react";
import { nextPropertyKey, parsePropertyInput, propertyText } from "../lib/screenplay-helpers";
import type { Properties } from "../types/screenplay";
import type { AgentTarget } from "../types/api";
import { DirectEdit, useDirection } from "./direct-edit";

interface PropertiesEditorProps {
  properties: Properties;
  onChange: (next: Properties) => void;
  title?: string;
  owner: AgentTarget;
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

  function renameKey(oldKey: string, newKey: string) {
    const trimmed = newKey.trim();
    if (!trimmed || trimmed === oldKey || Object.prototype.hasOwnProperty.call(properties, trimmed)) {
      return;
    }
    const next: Properties = {};
    for (const [key, value] of entries) {
      next[key === oldKey ? trimmed : key] = value;
    }
    onChange(next);
  }

  function updateValue(key: string, raw: string) {
    onChange({ ...properties, [key]: parsePropertyInput(raw) });
  }

  function removeKey(key: string) {
    const next = { ...properties };
    delete next[key];
    onChange(next);
  }

  function addProperty() {
    onChange({ ...properties, [nextPropertyKey(properties)]: "" });
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-foreground-muted">{title}</h3>
        <Button onClick={addProperty} size="sm" type="button" variant="ghost">
          <Plus data-icon="start" />
          添加
        </Button>
      </div>

      {entries.length === 0 ? (
        <button
          className="flex w-full items-center justify-center rounded-lg border border-dashed border-border py-3 text-xs text-foreground-muted transition-colors hover:border-border-strong hover:text-foreground"
          onClick={addProperty}
          type="button"
        >
          + 添加自定义属性
        </button>
      ) : (
        <div className="space-y-1.5">
          {entries.map(([key, value]) => (
            <div data-working={running && target?.id === owner.id && target?.property === key || undefined}
              className="group grid grid-cols-[minmax(0,0.42fr)_minmax(0,0.58fr)_auto_auto_auto] items-center gap-1 rounded-lg" key={key}>
              <Input
                aria-label="属性名"
                className="font-mono text-xs"
                defaultValue={key}
                inputSize="sm"
                onBlur={(event) => renameKey(key, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.currentTarget.blur();
                  }
                }}
              />
              <Input
                aria-label="属性值"
                inputSize="sm"
                onChange={(event) => updateValue(key, event.target.value)}
                placeholder={value === null ? "未知" : "属性值"}
                readOnly={running}
                data-live-edit={preview?.property === key || undefined}
                value={preview?.property === key ? preview.text : value === null ? "" : propertyText(value)}
              />
              <DirectEdit compact label={`让助手修改${key}`} target={{ ...owner, property: key, label: `${owner.label} · ${key}`, excerpt: value === null ? "未知" : propertyText(value) }} />
              <Button aria-label={`将${key}标为未知`} title="标为未知" size="icon-sm" variant="ghost" type="button"
                aria-pressed={value === null} onClick={() => onChange({ ...properties, [key]: null })}>
                <CircleDashed />
              </Button>
              <Button
                aria-label={`删除属性 ${key}`}
                className="text-foreground-muted opacity-60 transition-opacity group-hover:opacity-100 hover:bg-error-soft hover:text-error-emphasis"
                onClick={() => removeKey(key)}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <Trash />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
