"use server";
// 採購帳：預覽、記下來、復原、改狀態、改單價
import { z } from "zod";
import { run } from "@/server/action";
import { tx } from "@/server/db";
import * as L from "@/server/services/ledger";

const id = z.string().min(1).max(64);
const item = z.object({ productId: id.nullable(), newName: z.string().max(120).nullable().optional(), qty: z.number().int().positive().max(9999), price: z.number().int().min(0).max(10_000_000).nullable(), mark: z.enum(["koca", "myship", "sold"]).nullable() });
const line = z.object({ agent: z.string().min(1).max(80), raw: z.string().max(2000), paid: z.number().int().min(0), ship: z.number().int().min(0), extra2: z.number().int().min(0), need2: z.boolean(), items: z.array(item).max(200) });

export async function previewLedgerAction(categoryId: string, text: string) {
  return run(() => tx((t) => L.previewLedger(t, { categoryId: id.parse(categoryId), text: z.string().max(20_000).parse(text) })), "read");
}

export async function commitLedgerAction(input: { categoryId: string; owner: string | null; lines: L.CommitLine[]; idemKey: string }) {
  const v = z.object({ categoryId: id, owner: id.nullable(), lines: z.array(line).min(1).max(100), idemKey: z.string().min(8).max(80) }).parse(input);
  return run((a) => tx((t) => L.commitLedger(t, a, v), { timeout: 60_000 }));
}

export async function undoLedgerAction(input: { batchIds: string[]; orderIds: string[] }) {
  const v = z.object({ batchIds: z.array(id).max(100), orderIds: z.array(id).max(200) }).parse(input);
  return run((a) => tx((t) => L.undoLedger(t, a, v), { timeout: 60_000 }));
}

export async function setLedgerStatusAction(input: { owner: string | null; categoryId: string; to: L.Status; price: number | null; channel?: L.Channel | null; items: { batchItemId: string; productId: string; qty: number }[] }) {
  const v = z.object({ owner: id.nullable(), categoryId: id, to: z.enum(["hand", "koca", "myship", "sold"]), price: z.number().int().min(0).nullable(), channel: z.enum(["KOCA", "賣貨便"]).nullable().optional(), items: z.array(z.object({ batchItemId: id, productId: id, qty: z.number().int().positive() })).min(1).max(100) }).parse(input);
  return run((a) =>
    tx(async (t) => {
      for (const i of v.items) await L.setStatus(t, a, { owner: v.owner, batchItemId: i.batchItemId, productId: i.productId, qty: i.qty, to: v.to, price: v.price, categoryId: v.categoryId, channel: v.channel ?? null });
      return { n: v.items.length };
    }),
  );
}

/** 這系列的單價（跟代購買的價格）：存在商品的「預估成本」 */
export async function setLedgerPricesAction(prices: { productId: string; price: number | null }[]) {
  const v = z.array(z.object({ productId: id, price: z.number().int().min(0).max(10_000_000).nullable() })).max(300).parse(prices);
  return run((a) =>
    tx(async (t) => {
      for (const p of v) await t.product.update({ where: { id: p.productId }, data: { estCostTwd: p.price } });
      const { audit } = await import("@/server/services/common");
      await audit(t, a, "ledger.prices", "Product", v[0]?.productId ?? "", { n: v.length });
      return { n: v.length };
    }),
  );
}

/** 沒買到（砍單）：勾的那幾項全部砍掉 */
export async function cutLedgerAction(input: { owner: string | null; items: { batchItemId: string; qty: number }[] }) {
  const v = z.object({ owner: id.nullable(), items: z.array(z.object({ batchItemId: id, qty: z.number().int().positive() })).min(1).max(100) }).parse(input);
  return run((a) =>
    tx(async (t) => {
      for (const i of v.items) await L.cutItem(t, a, v.owner, i.batchItemId, i.qty);
      return { n: v.items.length };
    }),
  );
}

/** 恢復砍掉的（砍錯了） */
export async function uncutLedgerAction(items: { batchItemId: string; qty: number }[]) {
  const v = z.array(z.object({ batchItemId: id, qty: z.number().int().positive() })).min(1).max(100).parse(items);
  return run((a) => tx((t) => L.uncutLedger(t, a, v)));
}

/** 代購退錢 */
export async function ledgerRefundAction(input: { batchId: string; amount: number }) {
  const v = z.object({ batchId: id, amount: z.number().int().positive().max(10_000_000) }).parse(input);
  return run(async (a) => {
    const { recordRefund } = await import("@/server/services/batch-ops");
    return tx((t) => recordRefund(t, a, v.batchId, v.amount));
  });
}

/** 記帳寫法：存（null＝回到預設） */
export async function setLedgerRulesAction(rules: Record<string, string[]> | null) {
  const list = z.array(z.string().max(10)).max(20);
  const v = rules ? z.object({ koca: list, myship: list, sold: list, paid: list, ship: list, cut: list, refund: list }).parse(rules) : null;
  return run((a) => tx((t) => L.setLedgerRules(t, a, v)));
}
