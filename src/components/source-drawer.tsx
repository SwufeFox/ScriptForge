"use client";

import { useRef, useState } from "react";
import { Button } from "@appica/ui-react/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@appica/ui-react/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@appica/ui-react/field";
import { Input } from "@appica/ui-react/input";
import { Textarea } from "@appica/ui-react/textarea";
import type { WorkspaceFormValues } from "../features/workspace/form";
import { ScrollableDialogBody } from "./a11y-primitives";

interface SourceDrawerProps {
  draft: WorkspaceFormValues;
  mode: "source" | "settings";
  onClose: () => void;
  onSave: (draft: WorkspaceFormValues) => void;
}

export function SourceDrawer({ draft, mode, onClose, onSave }: SourceDrawerProps) {
  const [values, setValues] = useState(draft);
  const [sourceError, setSourceError] = useState("");
  const sourceRef = useRef<HTMLTextAreaElement>(null);
  const source = mode === "source";

  function handleSave() {
    if (source && !values.rawText.trim()) {
      setSourceError("请输入小说原文");
      sourceRef.current?.focus();
      return;
    }
    onSave(values);
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent closeLabel="关闭" className={source ? "w-full max-w-3xl" : "w-full max-w-md"}>
        <DialogHeader><DialogTitle>{source ? "小说原文" : "改编设定"}</DialogTitle></DialogHeader>
        <ScrollableDialogBody className="space-y-4" label={source ? "小说原文内容" : "改编设定表单"}>
          {source ? (
            <Field invalid={Boolean(sourceError)}>
              <FieldLabel>
                原文全文
                <span aria-hidden="true" className="ms-1 text-error-emphasis">*</span>
              </FieldLabel>
              <FieldDescription className="mt-0 mb-2">必填。请输入或粘贴小说原文后再保存。</FieldDescription>
              <Textarea
                ref={sourceRef}
                required
                aria-required="true"
                className="min-h-32 h-[50dvh] resize-none text-sm leading-7"
                placeholder="粘贴小说原文…"
                onChange={e => {
                  const nextRawText = e.currentTarget.value;
                  setValues({ ...values, rawText: nextRawText });
                  if (sourceError && nextRawText.trim()) {
                    setSourceError("");
                  }
                }}
                value={values.rawText}
              />
              <FieldError match={Boolean(sourceError)}>{sourceError}</FieldError>
            </Field>
          ) : <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {([['title','作品标题','未命名作品'],['author','作者','可选'],['style','改编风格','标准剧本'],['audience','目标受众','可选']] as const).map(([name, label, placeholder]) => (
                <Field key={name}>
                  <FieldLabel>{label}</FieldLabel>
                  <Input autoComplete="off" name={name} placeholder={placeholder} value={values[name]} onChange={e => setValues({ ...values, [name]: e.currentTarget.value })} />
                </Field>
              ))}
            </div>
            <Field>
              <FieldLabel>补充要求</FieldLabel>
              <Textarea name="notes" rows={3} placeholder="例如，保留原著对白，减少旁白…" value={values.notesText} onChange={e => setValues({ ...values, notesText: e.currentTarget.value })} />
            </Field>
          </>}
        </ScrollableDialogBody>
        <DialogFooter className="shrink-0">
          <Button onClick={onClose} variant="ghost">取消</Button>
          <Button onClick={handleSave}>完成</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
