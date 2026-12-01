"use client";
// 設定 → 記帳寫法：採購帳頁和 LINE 機器人看得懂哪些符號、說法（存了馬上生效）
import { useState } from "react";
import { Button, inputCls, useRun } from "@/components/client";
import { setLedgerRulesAction } from "@/actions/ledger";

type Key = "koca" | "myship" | "sold" | "paid" | "ship" | "cut" | "refund";
const FIELDS: { k: Key; label: string; hint: string }[] = [
  { k: "koca", label: "KOCA 上架", hint: "寫在角色前後，例：❌小甲蟲" },
  { k: "myship", label: "賣貨便上架", hint: "例：⭕護士兔兔" },
  { k: "sold", label: "已賣掉", hint: "例：✅醫生兔兔" },
  { k: "paid", label: "已轉給代購", hint: "後面接金額，例：已轉1900" },
  { k: "ship", label: "運費", hint: "前後接金額，例：20賣貨便" },
  { k: "cut", label: "沒買到（LINE）", hint: "例：QQ 醫生師傅沒買到" },
  { k: "refund", label: "代購退錢（LINE）", hint: "後面接金額，例：QQ 已退款500" },
];
const split = (s: string) => s.split(/[\s、,，]+/).map((x) => x.trim()).filter(Boolean);

export function LedgerRulesForm({ rules, defaults }: { rules: Record<Key, string[]>; defaults: Record<Key, string[]> }) {
  const { run, pending } = useRun();
  const [v, setV] = useState<Record<Key, string>>(() => Object.fromEntries(FIELDS.map((f) => [f.k, rules[f.k].join("、")])) as Record<Key, string>);
  const changed = FIELDS.some((f) => split(v[f.k]).join("、") !== rules[f.k].join("、"));
  const isDefault = FIELDS.every((f) => rules[f.k].join("、") === defaults[f.k].join("、"));
  return (
    <div className="space-y-2 text-[14px]">
      <p className="text-ink-2">好幾個說法用「、」或空白隔開；長的會先比對。存了以後，採購帳頁和 LINE 機器人馬上照新的看。</p>
      {FIELDS.map((f) => (
        <label key={f.k} className="block">
          <span className="flex items-baseline justify-between gap-2">
            <span className="font-medium">{f.label}</span>
            <span className="text-[12.5px] text-mute">{f.hint}</span>
          </span>
          <input className={`${inputCls} mt-1`} value={v[f.k]} onChange={(e) => setV({ ...v, [f.k]: e.target.value })} aria-label={f.label} />
        </label>
      ))}
      <div className="flex flex-wrap gap-2 pt-1">
        <Button variant="primary" disabled={!changed} loading={pending} onClick={() => run(() => setLedgerRulesAction(Object.fromEntries(FIELDS.map((f) => [f.k, split(v[f.k])]))), { success: "記帳寫法存好了" })}>儲存</Button>
        {!isDefault && (
          <Button loading={pending} onClick={() => run(() => setLedgerRulesAction(null), { success: "回到預設了", onOk: () => setV(Object.fromEntries(FIELDS.map((f) => [f.k, defaults[f.k].join("、")])) as Record<Key, string>) })}>回到預設</Button>
        )}
      </div>
    </div>
  );
}
