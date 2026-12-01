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
