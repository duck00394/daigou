"use server";
// LINE 記帳機器人：產生綁定碼、解除綁定（只能綁「我」＝這支手機設定的經營者）
import { z } from "zod";
import { run } from "@/server/action";
import { tx } from "@/server/db";
import { getMe } from "@/server/me";
import { BizError } from "@/server/db";
import * as B from "@/server/services/linebot";

export async function createBindCodeAction() {
  return run(async (a) => {
    const me = await getMe();
    if (!me) throw new BizError("請先在上面「這支手機是誰在用」選你自己");
    return tx((t) => B.createBindCode(t, a, me));
  });
}

export async function unbindLineAction(lineUserId: string) {
  const v = z.string().min(1).max(64).parse(lineUserId);
  return run(async (a) => {
    const me = await getMe();
    if (!me) throw new BizError("請先選你自己");
    await tx((t) => B.unbind(t, a, me, v));
    return { ok: true };
  });
}

/** 聊天室下方固定選單：用伺服器上的機器人金鑰建立（金鑰不經過瀏覽器） */
export async function setupRichMenuAction() {
  return run(async (a) => {
    const token = (process.env.LINE_BOT_ACCESS_TOKEN || "").trim();
    if (!token) throw new BizError("伺服器還沒設定機器人的金鑰");
    const { appUrl } = await import("@/server/line");
    const r = await B.setupRichMenu(token, `${appUrl()}/line-richmenu.jpg`);
    const { audit } = await import("@/server/services/common");
    await tx((t) => audit(t, a, "linebot.richmenu", "AppSetting", "richmenu", { id: r.id }));
    return { ok: true };
  });
}

/** 看不懂的訊息：全部清掉（整理完以後） */
export async function clearUnknownAction() {
  return run(async (a) => {
    await tx((t) => B.clearUnknown(t, a));
    return { ok: true };
  });
}

/** 記住的說法：忘掉一個（之後再打這種寫法，會重新交給 AI） */
export async function forgetLearnedAction(key: string) {
  const v = z.string().min(1).max(2000).parse(key);
  return run(async (a) => {
    await tx((t) => B.forgetLearned(t, a, v));
    return { ok: true };
  });
}

/** 給 Claude 用的鑰匙：產生（舊的失效）、停用；用這把鑰匙在 Claude 對話裡記的都算「我」的 */
export async function createClaudeTokenAction() {
  return run(async (a) => {
    const me = await getMe();
    if (!me) throw new BizError("請先在上面「這支手機是誰在用」選你自己");
    const { createClaudeToken } = await import("@/server/services/claude-api");
    const { appUrl } = await import("@/server/line");
    return tx(async (t) => {
      const op = await t.operator.findUniqueOrThrow({ where: { id: me }, select: { id: true, name: true } });
      return { token: await createClaudeToken(t, a, op), url: `${appUrl()}/api/claude` };
    });
  });
}

export async function revokeClaudeTokenAction() {
  return run(async (a) => {
    const me = await getMe();
    if (!me) throw new BizError("請先選你自己");
    const { revokeClaudeToken } = await import("@/server/services/claude-api");
    await tx((t) => revokeClaudeToken(t, a, me));
    return { ok: true };
  });
}
