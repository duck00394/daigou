import { beforeEach, describe, expect, it } from "vitest";
import { tx, prisma } from "@/server/db";
import { actor, resetDb } from "../helpers";
import { ensureDefaultOperators } from "@/server/services/operators";
import { saveCategory, createProduct } from "@/server/services/catalog";
import { createClaudeToken, revokeClaudeToken } from "@/server/services/claude-api";
import { GET, POST } from "@/app/api/claude/route";

let op = "";
beforeEach(async () => {
  await resetDb();
  await tx(async (t) => {
    await ensureDefaultOperators(t);
    op = (await t.operator.findMany({ orderBy: { sortOrder: "asc" } }))[0].id;
    const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
    for (const nm of ["醫生兔兔", "醫生師傅"]) await createProduct(t, actor, { name: nm, categoryIds: [c] });
  });
});
const call = (token: string, body: unknown) => POST(new Request("http://x/api/claude", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }));

describe("給 Claude 用的入口", () => {
  it("鑰匙對才理；傳文字記帳、按按鈕；記成鑰匙主人的；停用後不能用", async () => {
    expect((await call("dg_wrongwrongwrongwrongwrong", { text: "庫存" })).status).toBe(401);
    expect(await (await GET()).text()).toContain("Authorization");
    const token = await tx(async (t) => createClaudeToken(t, actor, (await t.operator.findUniqueOrThrow({ where: { id: op }, select: { id: true, name: true } }))));
    const r = await call(token, { text: "診所\n栗子 醫生兔兔 醫生師傅 已轉1090" });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { messages: { text: string; buttons: { label: string; tap?: string }[] }[] };
    expect(j.messages[0].text).toContain("是新的代購嗎");
    const yes = j.messages[0].buttons.find((b) => b.tap === "afix|new")!;
    const r2 = (await (await call(token, { tap: yes.tap })).json()) as { messages: { text: string; buttons: { label: string; tap?: string }[] }[] };
    expect(r2.messages[0].text).toContain("記好了");
    expect(r2.messages[0].buttons.some((b) => b.label === "復原")).toBe(true);
    const b = await prisma.purchaseBatch.findFirstOrThrow({ select: { orderedById: true } });
    expect(b.orderedById).toBe(op);
    await tx((t) => revokeClaudeToken(t, actor, op));
    expect((await call(token, { text: "庫存" })).status).toBe(401);
  });
});
