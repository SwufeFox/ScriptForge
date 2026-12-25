"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@appica/ui-react/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@appica/ui-react/dialog";
import { Field, FieldError, FieldLabel } from "@appica/ui-react/field";
import { Input } from "@appica/ui-react/input";
import { getErrorMessage } from "../lib/format";
import { signInWithToken, signOutSession } from "../lib/http";
import { ScrollableDialogBody } from "./a11y-primitives";

interface AuthDialogProps {
  authenticated: boolean;
  configured: boolean;
  reason?: string;
  onClose: () => void;
  onAuthenticated: () => void;
  onSignedOut: () => void;
}

export function AuthDialog({
  authenticated,
  configured,
  reason,
  onClose,
  onAuthenticated,
  onSignedOut,
}: AuthDialogProps) {
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await signInWithToken(trimmed);
      setToken("");
      onAuthenticated();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignOut() {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await signOutSession();
      onSignedOut();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !submitting) onClose(); }}>
      <DialogContent className="w-full max-w-md" closeLabel="关闭">
        <DialogHeader>
          <DialogTitle>{authenticated ? "访问凭证状态" : "验证访问口令"}</DialogTitle>
          <DialogDescription>
            {!configured
              ? "服务端尚未配置访问密钥（SCRIPTFORGE_AUTH_SECRET），请联系管理员完成配置。"
              : authenticated
                ? "当前浏览器已通过安全会话认证，可直接调用 AI 改编与问答服务。"
                : "请输入服务端配置的访问口令，验证通过后将自动建立仅限服务端读取的安全会话。"}
          </DialogDescription>
        </DialogHeader>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { void handleSubmit(event); }}>
          <ScrollableDialogBody className="space-y-4" label="访问口令表单">
            {reason && !authenticated && (
              <p className="rounded-md bg-background-subtle px-3 py-2 text-sm text-foreground-muted" role="status">
                {reason}
              </p>
            )}
            {!authenticated && configured && (
              <Field invalid={Boolean(error)}>
                <FieldLabel>访问口令</FieldLabel>
                <Input
                  autoComplete="current-password"
                  autoFocus
                  disabled={submitting}
                  name="token"
                  placeholder="输入 SCRIPTFORGE_AUTH_SECRET"
                  type="password"
                  value={token}
                  onChange={e => {
                    setToken(e.currentTarget.value);
                    if (error) setError("");
                  }}
                />
                <FieldError match={Boolean(error)}>{error}</FieldError>
              </Field>
            )}
            {error && (authenticated || !configured) && (
              <p className="text-sm text-error-emphasis" role="alert">
                {error}
              </p>
            )}
          </ScrollableDialogBody>
          <DialogFooter className="shrink-0">
            <Button disabled={submitting} onClick={onClose} type="button" variant="ghost">
              {authenticated ? "关闭" : "取消"}
            </Button>
            {authenticated ? (
              <Button disabled={submitting} onClick={() => { void handleSignOut(); }} type="button" variant="outline">
                {submitting ? "正在退出…" : "退出登录"}
              </Button>
            ) : (
              <Button disabled={!configured || !token.trim() || submitting} type="submit">
                {submitting ? "正在验证…" : "验证并登录"}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
