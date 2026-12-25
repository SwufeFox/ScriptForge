"use client";

import { Button } from "@appica/ui-react/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@appica/ui-react/dialog";

interface ConfirmDialogProps {
  open: boolean;
  label: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog({ open, label, onCancel, onConfirm }: ConfirmDialogProps) {
  return (
    <Dialog open={open} onOpenChange={nextOpen => { if (!nextOpen) onCancel(); }}>
      <DialogContent className="max-w-sm" closeLabel="关闭">
        <DialogHeader>
          <DialogTitle>{label ? `${label}？` : ""}</DialogTitle>
          <DialogDescription>当前工作区的内容会被替换。需要保留时，请先导出剧本。</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>取消</Button>
          <Button onClick={onConfirm}>确定</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
