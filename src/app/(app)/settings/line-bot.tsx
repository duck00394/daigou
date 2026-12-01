"use client";
// 設定 → LINE 記帳機器人：產生綁定碼，在機器人聊天室傳「綁定 123456」
import { useState } from "react";
import { Button, useRun } from "@/components/client";
import { createBindCodeAction, unbindLineAction } from "@/actions/linebot";

export function LineBotBind({ meName, bindings, configured }: { meName: string | null; bindings: { lineUserId: string; name: string }[]; configured: boolean }) {
  const { run, pending } = useRun();
  const [code, setCode] = useState<{ code: string; exp: number } | null>(null);
  if (!meName) return <p className="text-[14px] text-mute">先在「經營者管理」下面選「這支手機是誰在用」，才知道要綁給誰。</p>;
  return (
    <div className="space-y-2 text-[14px]">
      {!configured && <p className="text-warn">伺服器還沒設定機器人的金鑰，綁了也不會回應。</p>}
      <p className="text-ink-2">綁定後在機器人傳採購帳會自動記成「{meName}」的，也能查自己的庫存。</p>
      {bindings.length > 0 && (
        <ul className="divide-y divide-line-2 rounded-lg border border-line">
          {bindings.map((b) => (
            <li key={b.lineUserId} className="flex min-h-11 items-center justify-between gap-2 px-3">
              <span>已綁定：{b.name}</span>
              <Button small loading={pending} onClick={() => run(() => unbindLineAction(b.lineUserId), { success: "已解除綁定" })}>解除</Button>
            </li>
          ))}
        </ul>
      )}
      {code ? (
        <div className="rounded-lg bg-ai-soft px-3 py-2">
          在機器人聊天室傳：<b className="num select-all text-[18px] tracking-wider">綁定 {code.code}</b>
          <div className="text-[12.5px] text-mute">10 分鐘內有效，用過就失效</div>
        </div>
      ) : (
        <Button loading={pending} onClick={() => run(() => createBindCodeAction(), { onOk: (d) => setCode(d) })} data-testid="linebot-code">產生綁定碼</Button>
      )}
    </div>
  );
}
