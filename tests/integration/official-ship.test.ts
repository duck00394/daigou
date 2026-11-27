// 吉伊卡哇官網（日本官網）買的：日幣商品未滿 ¥11,000 自動加運費 ¥990，滿了變 0；刪掉就不再自動加
import { beforeEach, describe, expect, it } from "vitest";
import { prisma, tx } from "@/server/db";
import { actor, resetDb, seedBasics } from "../helpers";
import { addBatchItem, createBatch, updateBatchItem, OFFICIAL_SHIP_NOTE } from "@/server/services/purchase";

let s: Awaited<ReturnType<typeof seedBasics>>;
beforeEach(async () => {
  await resetDb();
  s = await seedBasics();
});

const fee = async (batchId: string) => (await prisma.batchCost.findFirst({ where: { batchId, note: OFFICIAL_SHIP_NOTE } }))?.amount ?? null;

describe("官網運費", () => {
  it("未滿 ¥11,000 加 ¥990，加到滿了變 0，降回去又變 ¥990", async () => {
    const sup = await prisma.supplier.create({ data: { name: "吉伊卡哇官網", kind: "OFFICIAL_ONLINE", defaultCurrency: "JPY" } });
    const b = await tx((t) => createBatch(t, actor, { name: "官網", supplierId: sup.id, rate: "0.21", items: [] }));
    expect(await fee(b.id)).toBe(990);
    const item = await tx((t) => addBatchItem(t, actor, b.id, { productId: s.p1.id, qty: 2, unitCost: 5000, currency: "JPY" }));
    expect(await fee(b.id)).toBe(990);
    await tx((t) => addBatchItem(t, actor, b.id, { productId: s.p2.id, qty: 1, unitCost: 1000, currency: "JPY" }));
    expect(await fee(b.id)).toBe(0);
    await tx((t) => updateBatchItem(t, actor, item.id, { qty: 1 }));
    expect(await fee(b.id)).toBe(990);
  });

  it("不是官網的不加", async () => {
    const sup = await prisma.supplier.create({ data: { name: "代購甲", kind: "AGENT", defaultCurrency: "JPY" } });
    const b = await tx((t) => createBatch(t, actor, { name: "代購", supplierId: sup.id, rate: "0.21", items: [] }));
    expect(await fee(b.id)).toBeNull();
  });
});
