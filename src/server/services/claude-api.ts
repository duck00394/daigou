// 給 Claude 用的入口：在 Claude 對話裡直接記帳／查詢（跟 LINE 機器人同一套理解方式）
// 鑰匙只存雜湊；每個經營者一把，用這把鑰匙記的都算那個人的
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type Tx } from "@/server/db";
import { audit, type Actor } from "@/server/services/common";
import type { BotMessage } from "@/server/services/linebot";

const KEY = "claude:tokens";
type Row = { hash: string; operatorId: string; at: number; last?: number };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function rows(t: Tx): Promise<Row[]> {
  const r = await t.appSetting.findUnique({ where: { key: KEY } });
  try {
    return r ? (JSON.parse(r.value) as Row[]) : [];
  } catch {
    return [];
  }
}
const save = (t: Tx, v: Row[]) => t.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify(v) }, update: { value: JSON.stringify(v) } });

/** Claude 用的「LINE 使用者」：綁到這個經營者，走同一套機器人流程 */
export const claudeUserId = (operatorId: string) => `claude-${operatorId}`;

/** 產生新鑰匙（舊的同時失效）；鑰匙只回傳這一次 */
export async function createClaudeToken(t: Tx, a: Actor, operator: { id: string; name: string }) {
  const token = `dg_${randomBytes(24).toString("base64url")}`;
  const list = (await rows(t)).filter((r) => r.operatorId !== operator.id);
  list.push({ hash: sha(token), operatorId: operator.id, at: Date.now() });
  await save(t, list);
  const k = `linebot:bind:${claudeUserId(operator.id)}`;
  const v = JSON.stringify({ operatorId: operator.id, name: "Claude", at: Date.now() });
  await t.appSetting.upsert({ where: { key: k }, create: { key: k, value: v }, update: { value: v } });
  await audit(t, a, "claude.token.create", "AppSetting", KEY, { operatorId: operator.id });
  return token;
}

export async function revokeClaudeToken(t: Tx, a: Actor, operatorId: string) {
  await save(t, (await rows(t)).filter((r) => r.operatorId !== operatorId));
  await t.appSetting.deleteMany({ where: { key: `linebot:bind:${claudeUserId(operatorId)}` } });
  await audit(t, a, "claude.token.revoke", "AppSetting", KEY, { operatorId });
}

export async function claudeTokenInfo(t: Tx, operatorId: string) {
  const r = (await rows(t)).find((x) => x.operatorId === operatorId);
  return r ? { at: r.at, last: r.last ?? null } : null;
}

/** 鑰匙對不對：回傳經營者 id */
export async function verifyClaudeToken(t: Tx, token: string): Promise<string | null> {
  if (!/^dg_[\w-]{20,}$/.test(token)) return null;
  const h = Buffer.from(sha(token));
  const list = await rows(t);
  const hit = list.find((r) => r.hash.length === h.length && timingSafeEqual(Buffer.from(r.hash), h));
  if (!hit) return null;
  hit.last = Date.now();
  await save(t, list);
  return hit.operatorId;
}

/** 機器人的回覆 → Claude 看得懂的：文字＋可以按的選項（data 原封不動送回來就是按了那個鈕） */
export function toClaude(msgs: BotMessage[]) {
  return msgs.map((m) => {
    const buttons: { label: string; tap?: string; text?: string }[] = [];
    for (const q of m.quick ?? []) {
      const x = q as { label: string; data?: string; text?: string };
      buttons.push(x.data ? { label: x.label, tap: x.data } : { label: x.label, text: x.text ?? x.label });
    }
    const walk = (n: unknown) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(walk);
      const o = n as Record<string, unknown>;
      const act = o.action as { type?: string; label?: string; data?: string; uri?: string } | undefined;
      if (act?.type === "postback" && act.data) buttons.push({ label: act.label ?? "", tap: act.data });
      for (const v of Object.values(o)) if (v && typeof v === "object" && v !== act) walk(v);
    };
    walk(m.flex);
    const seen = new Set<string>();
    return { text: m.text, buttons: buttons.filter((b) => (seen.has(`${b.label}|${b.tap ?? b.text}`) ? false : (seen.add(`${b.label}|${b.tap ?? b.text}`), true))) };
  });
}

export const CLAUDE_HELP = `代購 APP 給 Claude 用的入口（跟 LINE 記帳機器人同一套寫法）

送訊息：POST 這個網址
  標頭：Authorization: Bearer 鑰匙
  內容（JSON）：{"text": "要傳給機器人的話"}
按按鈕：{"tap": "回覆裡 buttons 的 tap 值"}

回覆：{"messages":[{"text":"機器人說的話","buttons":[{"label":"按鈕文字","tap":"..."}]}]}
- 有「記好了」才是真的記了；有「記下來／是／對」這種按鈕時，要按了才會記
- 每張「記好了」卡片都有「復原」按鈕可以撤回
- 問句（是哪個系列、是不是新的代購、是哪個角色）照使用者的意思按對應的按鈕
- 一次傳一筆比較好確認；可以傳「說明」看所有寫法，「還欠多少」「庫存」查詢

常用寫法：
  系列名稱
  代購 角色 角色*2 已轉1630 20賣貨便   （沒寫單價就用已轉平均）
  代購 角色沒買到／代購 全部沒買到
  代購 已轉3433 留20賣貨便`;
