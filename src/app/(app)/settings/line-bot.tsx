"use client";
// 設定 → LINE 記帳機器人：產生綁定碼，在機器人聊天室傳「綁定 123456」
import { useState } from "react";
import { Button, notify, useRun } from "@/components/client";
import { clearUnknownAction, createBindCodeAction, forgetLearnedAction, setupRichMenuAction, unbindLineAction } from "@/actions/linebot";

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
      {configured && (
        <div className="flex flex-wrap items-center gap-2 border-t border-line-2 pt-2">
          <Button loading={pending} onClick={() => run(() => setupRichMenuAction(), { success: "聊天室下方選單設定好了，重新打開機器人聊天室就看得到" })}>設定聊天室下方選單</Button>
          <span className="text-[12.5px] text-mute">六個按鈕：庫存、總結、還欠多少、已付未到、待出貨、說明（按一次就好，再按會換成新的）</span>
        </div>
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

type Unknown = { at: number; text: string; reason: string; ai: string | null };

/** 機器人看不懂、或 AI 猜錯的訊息：累積幾則後「全部複製」貼給 Claude，整理成固定寫法 */
export function LineBotUnknown({ items }: { items: Unknown[] }) {
  const { run, pending } = useRun();
  const when = (n: number) => new Date(n).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  const copy = async () => {
    const all = items.map((u) => `【${when(u.at)}・${u.reason}】\n${u.text}${u.ai ? `\n（AI 猜的：${u.ai}）` : ""}`).join("\n\n");
    try {
      await navigator.clipboard.writeText(all);
      notify("複製好了，貼給 Claude 就可以", "ok");
    } catch {
      notify("這台裝置不能直接複製，請長按文字自己選");
    }
  };
  return (
    <details className="group border-t border-line-2 pt-2 text-[14px]">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2">
        <span>
          看不懂的訊息
          <span className={items.length ? "ml-1.5 font-semibold text-warn" : "ml-1.5 text-mute"}>{items.length} 則</span>
        </span>
        <span className="text-[12.5px] text-mute group-open:hidden">點開看</span>
      </summary>
      {items.length === 0 ? (
        <p className="pb-2 text-mute">目前沒有。機器人看不懂、或你按了 AI 的「不是」，訊息會存在這裡。</p>
      ) : (
        <div className="space-y-2 pb-2">
          <p className="text-[12.5px] text-mute">帳號、電話、地址那幾行不會存。累積幾則後按「全部複製」貼給 Claude，就能改成固定寫法。</p>
          <div className="flex gap-2">
            <Button onClick={copy}>全部複製</Button>
            <Button loading={pending} onClick={() => run(() => clearUnknownAction(), { success: "清掉了" })}>整理完了，清掉</Button>
          </div>
          <ul className="divide-y divide-line-2 rounded-lg border border-line">
            {items.map((u) => (
              <li key={u.at} className="space-y-1 px-3 py-2">
                <div className="flex justify-between gap-2 text-[12.5px] text-mute">
                  <span>{u.reason}</span>
                  <span className="num">{when(u.at)}</span>
                </div>
                <p className="line-clamp-4 whitespace-pre-wrap break-words text-ink-2">{u.text}</p>
                {u.ai && <p className="whitespace-pre-wrap text-[12.5px] text-mute">AI 猜的：{u.ai}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </details>
  );
}

type Learned = { key: string; text: string; cmd: string; at: number; uses: number };

/** 記住的說法：AI 整理過、按了「對」的寫法；下次一樣的寫法直接照記。記錯的可以忘掉 */
export function LineBotLearned({ items }: { items: Learned[] }) {
  const { run, pending } = useRun();
  const show = (cmd: string) => cmd.replace(/\{(\d+)\}/g, "（數字）");
  return (
    <details className="group border-t border-line-2 pt-2 text-[14px]">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2">
        <span>
          記住的說法
          <span className="ml-1.5 text-mute">{items.length} 種</span>
        </span>
        <span className="text-[12.5px] text-mute group-open:hidden">點開看</span>
      </summary>
      {items.length === 0 ? (
        <p className="pb-2 text-mute">目前沒有。AI 幫你整理、你按了「對，照這樣記」的說法會記在這裡，下次一樣的寫法（金額不同也可以）就直接照記，不用再等 AI。</p>
      ) : (
        <div className="space-y-2 pb-2">
          <p className="text-[12.5px] text-mute">下次打一樣的寫法、只有數字不同，就會直接照右邊的意思記。記錯的按「忘掉」。</p>
          <ul className="divide-y divide-line-2 rounded-lg border border-line">
            {items.map((u) => (
              <li key={u.key} className="flex items-start justify-between gap-3 px-3 py-2">
                <div className="min-w-0 space-y-1">
                  <p className="line-clamp-4 whitespace-pre-wrap break-words text-ink-2">{u.text}</p>
                  <p className="whitespace-pre-wrap break-words text-[12.5px] text-mute">記成：{show(u.cmd)}{u.uses ? `・用過 ${u.uses} 次` : ""}</p>
                </div>
                <Button small loading={pending} onClick={() => run(() => forgetLearnedAction(u.key), { success: "忘掉了" })}>忘掉</Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </details>
  );
}
