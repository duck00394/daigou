// LINE 記帳機器人：綁定、自動記、對不到先問、復原、只看自己的庫存、沒綁定不理
import { beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { prisma, tx } from "@/server/db";
import { actor, resetDb } from "../helpers";
import { ensureDefaultOperators } from "@/server/services/operators";
import { saveCategory, createProduct } from "@/server/services/catalog";
import { createBindCode, handleEvent, listBindings, verifyLineSignature, type BotMessage } from "@/server/services/linebot";
import { ledgerView, commitLedger } from "@/server/services/ledger";
import { checkIntegrity } from "@/server/services/integrity";

let cat: string;
let jing: string;
let chen: string;
let n = 0;
const sendRaw = (uid: string, text: string) => tx((t) => handleEvent(t, { lineUserId: uid, eventId: `ev${++n}`, text }, "https://x"));
const tapRaw = (uid: string, data: string) => tx((t) => handleEvent(t, { lineUserId: uid, eventId: `ev${++n}`, postback: data }, "https://x"));
// 沒看過的代購會先問「是新的代購嗎？」：其他測試不是在測這個，自動按「是」
const yesNew = async (uid: string, r: Awaited<ReturnType<typeof sendRaw>>) => {
  for (let i = 0; i < 5 && r?.length === 1 && /是新的代購嗎/.test(r[0].text ?? ""); i++) r = await tapRaw(uid, "afix|new");
  return r;
};
const send = async (uid: string, text: string) => yesNew(uid, await sendRaw(uid, text));
const tap = async (uid: string, data: string) => yesNew(uid, await tapRaw(uid, data));
const first = (m: BotMessage[] | null) => m?.[0] ?? { text: "", quick: [] };

beforeEach(async () => {
  await resetDb();
  await tx(async (t) => {
    await ensureDefaultOperators(t);
    const ops = await t.operator.findMany({ orderBy: { sortOrder: "asc" } });
    [jing, chen] = [ops[0].id, ops[1].id];
    cat = (await saveCategory(t, actor, null, { name: "診所系列" })).id;
    for (const [nm, c] of [["醫生兔兔", 540], ["醫生師傅", 540], ["護士兔兔", 530], ["小甲蟲", 420]] as const) await createProduct(t, actor, { name: nm, categoryIds: [cat], estCostTwd: c, salePriceTwd: 780 });
  });
});

async function bindAs(uid: string, op: string) {
  const { code } = await tx((t) => createBindCode(t, actor, op));
  return send(uid, `綁定 ${code}`);
}

describe("LINE 記帳機器人", () => {
  it("簽章", () => {
    const sig = createHmac("sha256", "s3cret").update("{}").digest("base64");
    expect(verifyLineSignature("s3cret", "{}", sig)).toBe(true);
    expect(verifyLineSignature("s3cret", "{ }", sig)).toBe(false);
    expect(verifyLineSignature("s3cret", "{}", null)).toBe(false);
  });

  it("沒綁定不理；綁定碼只能用一次", async () => {
    expect(await send("U1", "庫存")).toBeNull();
    const { code } = await tx((t) => createBindCode(t, actor, jing));
    expect(first(await send("U1", `綁定 ${code}`)).text).toContain("綁好了");
    expect(first(await send("U2", `綁定 ${code}`)).text).toContain("不對或過期");
    expect((await tx((t) => listBindings(t, jing))).length).toBe(1);
  });

  it("傳採購帳自動記成自己的；復原；庫存只看自己的", async () => {
    await bindAs("U1", jing);
    await bindAs("U2", chen);
    const r = first(await send("U1", "診所系列\n讀品 醫生兔兔*2 ❌小甲蟲 已付1900 20賣貨便"));
    expect(r.text).toContain("記好了：診所系列");
    expect(r.text).toContain("應付 1,520");
    expect(r.text).toContain("多轉 380");
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows.length).toBe(1);
    expect(v.chars.find((c) => c.name === "小甲蟲")?.koca).toBe(1);
    expect((await tx((t) => ledgerView(t, { categoryId: cat, owner: chen }))).rows.length).toBe(0);
    // 同系列可以不寫第一行
    expect(first(await send("U1", "飯鍋 護士兔兔 已轉530")).text).toContain("記好了");
    // 庫存
    const s = first(await send("U1", "庫存")).text;
    expect(s).toContain("【診所系列】");
    expect(s).toContain("醫生兔兔 庫存2");
    expect(first(await send("U2", "庫存")).text).toContain("還沒有記過");
    expect(first(await send("U1", "庫存 醫生")).text).toContain("醫生兔兔");
    // 復原
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(r.flex))![1];
    expect(JSON.stringify(r.flex)).toContain("打開 APP 看");
    expect(first(await tap("U2", undo)).text).toContain("找不到"); // 別人不能復原
    expect(first(await tap("U1", undo)).text).toContain("復原了");
    expect((await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }))).rows.length).toBe(1);
  });

  it("沒有的系列、沒有的角色：先問，選了才記；選現有的會記成別名", async () => {
    await bindAs("U1", jing);
    const a = first(await send("U1", "野餐系列\nQQ 吉伊 已轉500"));
    expect(a.text).toContain("沒有「野餐系列」");
    expect(await prisma.purchaseBatch.count()).toBe(0);
    const k = first(await tap("U1", "cat|new"));
    expect(k.text).toContain("是哪一種");
    const store = k.quick!.find((q) => q.label === "店舖限定")!.data!;
    const b = first(await tap("U1", store));
    expect(b.text).toContain("還沒有：吉伊");
    expect((await prisma.category.findFirst({ where: { name: "野餐系列" } }))?.type).toBe("STORE_LIMITED");
    const c = first(await tap("U1", b.quick!.find((q) => q.label === "全部新建")!.data!));
    expect(c.text).toContain("記好了：野餐系列");
    expect(await prisma.product.count({ where: { name: "吉伊" } })).toBe(1);
    // 打錯字選現有的 → 記別名
    const d = first(await send("U1", "診所系列\n飯鍋 小甲虫 已轉420"));
    const pick = d.quick!.find((q) => q.label === "小甲蟲");
    if (pick) {
      expect(first(await tap("U1", pick.data!)).text).toContain("記好了");
      expect(await prisma.productAlias.count({ where: { alias: "小甲虫" } })).toBe(1);
    } else {
      expect(d.text).toContain("記好了"); // 簡繁轉換後直接認得
    }
    // 取消
    first(await send("U1", "新系列X\nAA 某某 已轉1"));
    expect(first(await send("U1", "取消")).text).toContain("不記了");
  });
});

describe("LINE 記帳機器人：沒買到、退款", () => {
  it("QQ 醫生師傅沒買到 → 砍掉、算出代購要退；QQ 已退款 → 付清；都能復原", async () => {
    await bindAs("U1", jing);
    await send("U1", "診所系列\nQQ 醫生兔兔 醫生師傅 ❌小甲蟲 已轉1500");
    const c = first(await send("U1", "QQ 醫生師傅沒買到"));
    expect(c.text).toContain("醫生師傅×1 沒買到");
    expect(c.text).toContain("代購要退 540"); // 540+540+420=1500 → 960
    let v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].cut.map((x) => x.name)).toEqual(["醫生師傅"]);
    // 有上架的被砍：上架一起取消
    first(await send("U1", "QQ 小甲蟲 砍單"));
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.chars.find((x) => x.name === "小甲蟲")).toBeUndefined();
    expect(first(await send("U1", "QQ 已退款2000")).text).toContain("只需要退");
    const r = first(await send("U1", "QQ以退款960"));
    expect(r.text).toContain("付清");
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect([v.rows[0].total, v.rows[0].paid]).toEqual([540, 540]);
    // 復原退款
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(r.flex))![1];
    expect(first(await tap("U1", undo)).text).toContain("退款刪掉");
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].paid).toBe(1500);
    expect(first(await send("U1", "QQ 吉伊沒買到")).text).toContain("沒有「吉伊」");
    expect(await checkIntegrity(prisma)).toEqual([]);
  });
});

describe("LINE 記帳機器人：庫存寫法、改記帳寫法", () => {
  it("「診所 庫存」「診所庫存」也是查庫存；已賣算 APP 賣掉的；改寫法馬上生效", async () => {
    await bindAs("U1", jing);
    await send("U1", "診所系列\nQQ 醫生兔兔*2 ✅醫生師傅 已轉1620");
    for (const q of ["診所 庫存", "診所庫存", "庫存診所"]) {
      const r = first(await send("U1", q));
      expect(r.text).toContain("【診所系列】庫存 2・客訂 1・未確認 0");
      expect(r.text).toContain("醫生師傅 庫存0・客訂1"); // 有客訂的照樣列
      expect(JSON.stringify(r.flex)).toContain("未確認");
    }
    // 改寫法：⭐＝KOCA 上架、「匯了」＝已轉、「沒貨」＝沒買到
    const { setLedgerRules } = await import("@/server/services/ledger");
    const { DEFAULT_RULES } = await import("@/lib/ledger-parse");
    await tx((t) => setLedgerRules(t, actor, { ...DEFAULT_RULES, koca: ["⭐"], paid: ["匯了"], cut: ["沒貨"] }));
    const r = first(await send("U1", "飯鍋 ⭐小甲蟲 護士兔兔 匯了950"));
    expect(r.text).toContain("小甲蟲（KOCA 上架）");
    expect(r.text).toContain("已轉 950");
    expect(first(await send("U1", "飯鍋 護士兔兔沒貨")).text).toContain("沒買到");
    await expect(tx((t) => setLedgerRules(t, actor, { ...DEFAULT_RULES, koca: ["✅"] }))).rejects.toThrow("同時出現");
    await tx((t) => setLedgerRules(t, actor, null));
  });
});

describe("LINE 記帳機器人：一塊一塊的寫法", () => {
  it("代購／系列／品項 792/只 角色*1+角色*2", async () => {
    await bindAs("U1", jing);
    const store = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "本舖 鎌倉店" })).id;
      await createProduct(t, actor, { name: "鎌倉大佛 吉伊", categoryIds: [c] });
      await createProduct(t, actor, { name: "鎌倉大佛 兔兔", categoryIds: [c] });
      return c;
    });
    const text = "YUANS\n本舖 鎌倉店\n鎌倉大佛 792/只 吉伊*1+兔兔*1+栗子*2\n繡球花頭 726/只 吉伊*2+小八*1+兔兔*2\n已轉5000";
    const a = first(await send("U1", text));
    // 栗子、繡球花頭的都還沒有：一起問
    expect(a.text).toContain("還沒有：鎌倉大佛 栗子、繡球花頭 吉伊、繡球花頭 小八、繡球花頭 兔兔");
    const b = first(await tap("U1", "pick|all|new"));
    expect(b.text).toContain("記好了：本舖 鎌倉店");
    expect(b.text).toContain("鎌倉大佛 吉伊、鎌倉大佛 兔兔、鎌倉大佛 栗子（新）×2、繡球花頭 吉伊（新）×2");
    const v = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    expect(v.rows[0].agent).toBe("YUANS");
    expect([v.rows[0].total, v.rows[0].paid]).toEqual([792 * 4 + 726 * 5, 5000]);
  });
});

describe("LINE 記帳機器人：系列在上、代購在下", () => {
  it("本舖 鎌倉店／YUANS 順序反過來也可以；兩行都不認得就問", async () => {
    await bindAs("U1", jing);
    const store = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "本舖 鎌倉店" })).id;
      await createProduct(t, actor, { name: "鎌倉大佛 吉伊", categoryIds: [c] });
      return c;
    });
    const a = first(await send("U1", "本舖 鎌倉店\nYUANS\n鎌倉大佛 792/只 吉伊*1"));
    expect(a.text).toContain("記好了：本舖 鎌倉店");
    const v = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    expect(v.rows[0].agent).toBe("YUANS");
    // 都是新的：問哪一行是系列
    const b = first(await send("U1", "夏日祭\n小熊屋\n浴衣 650/只 吉伊*1"));
    expect(b.text).toContain("哪一個是系列");
    const c = first(await tap("U1", "head|0"));
    expect(c.text).toContain("沒有「夏日祭」");
    first(await tap("U1", "cat|new"));
    const d = first(await tap("U1", "ctype|0"));
    expect(d.text).toContain("還沒有：浴衣 吉伊");
    const e = first(await tap("U1", "pick|all|new"));
    expect(e.text).toContain("記好了：夏日祭");
    expect(e.text).toContain("小熊屋");
  });
});

describe("LINE 記帳機器人：跟代購對完", () => {
  it("YUANS 大佛兔兔+栗子全砍，其餘已匯款，留20賣貨便 → 匯款 4402、還要轉 20", async () => {
    await bindAs("U1", jing);
    const store = await tx(async (t) => (await saveCategory(t, actor, null, { name: "本舖 鎌倉店" })).id);
    first(await send("U1", "本舖 鎌倉店\nYUANS\n鎌倉大佛 792/只 吉伊*1+兔兔*1+栗子*2\n繡球花頭 726/只 吉伊*2+小八*1+兔兔*2"));
    first(await tap("U1", "pick|all|new"));
    // 「兔兔」對到兩個：不猜
    expect(first(await send("U1", "本舖 鎌倉店\nYUANS 兔兔全砍")).text).toContain("對到好幾個");
    const r = first(await send("U1", "本舖 鎌倉店\nYUANS 大佛兔兔+栗子全砍 ，其餘已匯款，留20賣貨便"));
    expect(r.text).toContain("已買到：鎌倉大佛 吉伊×1、繡球花頭 吉伊×2、繡球花頭 小八×1、繡球花頭 兔兔×2");
    expect(r.text).toContain("未買到：鎌倉大佛 兔兔×1、鎌倉大佛 栗子×2");
    expect(r.text).toContain("應付 4,422\n已轉帳 4,402\n應付賣貨便 20");
    const v = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    expect([v.rows[0].total, v.rows[0].paid]).toEqual([4422, 4402]);
    // 復原
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(r.flex))![1];
    expect(first(await tap("U1", undo)).text).toContain("復原了");
    const w = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    expect([w.rows[0].total, w.rows[0].paid]).toEqual([6798, 0]);
    // 對完了：沒買到以外的算一定到（APP 建的團原本是「不一定」）
    await prisma.purchaseBatchItem.updateMany({ data: { confirmedQty: 0 } });
    first(await send("U1", "本舖 鎌倉店\nYUANS 栗子全砍，其餘已匯款"));
    const z = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    expect(z.chars.find((c) => c.name === "繡球花頭 兔兔")).toMatchObject({ sure: 2, unsure: 0, left: 2 });
    expect(await checkIntegrity(prisma)).toEqual([]);
  });
});

describe("LINE 記帳機器人：直接說賣出／上架", () => {
  it("鎌倉\\n大佛兔兔*2+繡球花兔兔*1 koca賣出；復原", async () => {
    await bindAs("U1", jing);
    const store = await tx(async (t) => (await saveCategory(t, actor, null, { name: "本舖 鎌倉店" })).id);
    first(await send("U1", "本舖 鎌倉店\nYUANS\n鎌倉大佛 792/只 吉伊*1+兔兔*2\n繡球花頭 726/只 兔兔*2"));
    first(await tap("U1", "pick|all|new"));
    first(await send("U1", "鎌倉\n繡球花兔兔*1 koca上架"));
    let v = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    expect(v.chars.find((c) => c.name === "繡球花頭 兔兔")?.koca).toBe(1);
    const r = first(await send("U1", "鎌倉\n大佛兔兔*2+繡球花兔兔*1 koca賣出"));
    expect(r.text).toBe("鎌倉大佛 兔兔×2 KOCA 賣出；庫存0 客訂2 未確認0\n繡球花頭 兔兔×1 KOCA 賣出；庫存1 客訂1 未確認0");
    v = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    const rab = v.chars.find((c) => c.name === "繡球花頭 兔兔")!;
    expect([rab.koca, rab.sold, v.chars.find((c) => c.name === "鎌倉大佛 兔兔")!.sold]).toEqual([0, 1, 2]);
    expect(first(await send("U1", "鎌倉\n兔兔*1 koca賣出")).text).toContain("對到好幾個");
    expect(first(await send("U1", "鎌倉\n大佛兔兔*1 koca賣出")).text).toContain("只能改 0 隻");
    // 復原：賣出改回來，上架的那隻回到上架
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(r.flex))![1];
    first(await tap("U1", undo));
    v = await tx((t) => ledgerView(t, { categoryId: store, owner: jing }));
    const rab2 = v.chars.find((c) => c.name === "繡球花頭 兔兔")!;
    expect([rab2.koca, rab2.sold, v.chars.find((c) => c.name === "鎌倉大佛 兔兔")!.sold]).toEqual([1, 0, 0]);
    expect(await checkIntegrity(prisma)).toEqual([]);
  });
});

describe("LINE 記帳機器人：賣出算賺多少、系列賺多少", () => {
  it("賣 鎌倉吉伊大佛 *1 $900 koca → 成本、賺；鎌倉 賺多少", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => saveCategory(t, actor, null, { name: "本舖 鎌倉店" }));
    first(await send("U1", "診所系列\n別家 醫生兔兔 已轉540")); // 先有別的系列：沒寫系列時要找對系列
    first(await send("U1", "本舖 鎌倉店\nYUANS\n鎌倉大佛 726/只 吉伊*1+兔兔*1\n繡球花頭 600/只 吉伊*1"));
    first(await tap("U1", "pick|all|new"));
    const r = first(await send("U1", "賣 鎌倉吉伊大佛 *1 $900 koca"));
    expect(r.text).toBe("鎌倉大佛 吉伊×1 KOCA 賣出；成本726（平均一隻 726） 賺174；庫存0 客訂1 未確認0");
    const all = await send("U1", "賣 鎌倉兔兔大佛 *1 $900 koca");
    expect(all!.length).toBe(2); // 第二則：這系列全部庫存
    expect(all![1].text).toContain("【本舖 鎌倉店】庫存");
    // 兩團成本不一樣：用平均成本
    first(await send("U1", "本舖 鎌倉店\n星願\n繡球花頭 800/只 吉伊*1"));
    const r2 = first(await send("U1", "賣 鎌倉繡球花頭吉伊*1 $1000 koca"));
    expect(r2.text).toContain("成本700（平均一隻 700） 賺300");
    const p = first(await send("U1", "鎌倉 成本&賺多少"));
    expect(p.text).toContain("【本舖 鎌倉店】預估總共賺");
    expect(JSON.stringify(p.flex)).toContain("一隻賺");
  });
});

describe("LINE 記帳機器人：總結", () => {
  it("鎌倉 總結、總結", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => saveCategory(t, actor, null, { name: "本舖 鎌倉店" }));
    first(await send("U1", "本舖 鎌倉店\nYUANS\n鎌倉大佛 726/只 吉伊*2+兔兔*1\n已轉1000"));
    first(await tap("U1", "pick|all|new"));
    first(await send("U1", "賣 鎌倉吉伊大佛 *1 $900 koca"));
    const a = first(await send("U1", "鎌倉 總結"));
    expect(a.text).toContain("【本舖 鎌倉店】賣出 1 隻、賣 900、賺 174；在路上 一定到 3・未確認 0；手上 0、還能賣 2；還要轉 1,178（YUANS）");
    const b = first(await send("U1", "總結"));
    expect(b.text).toContain("總結：賣出 1 隻、賺 174");
  });
});

describe("LINE 記帳機器人：截圖裡的兩句", () => {
  it("星願 ANA 已付清3165 尾款65賣貨便；寶寶一番賞已全部到貨 付款完成", async () => {
    await bindAs("U1", jing);
    const ana = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "ANA" })).id;
      await createProduct(t, actor, { name: "ANA小桃 吊娃", categoryIds: [c], estCostTwd: 3165 });
      return c;
    });
    const baby = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "寶寶一番賞" })).id;
      await createProduct(t, actor, { name: "寶寶 吉伊", categoryIds: [c], estCostTwd: 500 });
      return c;
    });
    first(await send("U1", "ANA\n星願 ANA小桃吊娃 已轉0"));
    first(await send("U1", "寶寶一番賞\n飯鍋 寶寶吉伊*2 已轉300"));
    first(await send("U1", "本舖 鎌倉店不存在也沒關係"));
    // 1) 代購＋系列寫在同一行：付 3165，尾款 65 走賣貨便
    const a = first(await send("U1", "星願 ANA 已付清3165 尾款65賣貨便"));
    expect(a.text).toContain("應付 3,230\n已轉帳 3,165\n應付賣貨便 65");
    let v = await tx((t) => ledgerView(t, { categoryId: ana, owner: jing }));
    expect([v.rows[0].total, v.rows[0].paid]).toEqual([3230, 3165]);
    // 2) 整個系列：全部到貨、付清
    const b = await send("U1", "寶寶一番賞已全部到貨 付款完成");
    expect(b![0].text).toBe("寶寶一番賞：到貨 2 隻、付款 700；應付 1,000、已轉帳 1,000、付清");
    v = await tx((t) => ledgerView(t, { categoryId: baby, owner: jing }));
    expect(v.chars[0]).toMatchObject({ onHand: 2, left: 2 });
    // 復原
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(b![0].flex))![1];
    first(await tap("U1", undo));
    v = await tx((t) => ledgerView(t, { categoryId: baby, owner: jing }));
    expect([v.chars[0].onHand, v.rows[0].paid]).toEqual([0, 300]);
    // 3) 沒寫系列、全部對不到：不會叫你新建
    expect(first(await send("U1", "付款完成")).text).toContain("看不懂");
    expect(await checkIntegrity(prisma)).toEqual([]);
  });
});

describe("LINE 記帳機器人：看不懂時給相關的例子", () => {
  it("用自己的系列、代購名稱，依打的字猜", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => saveCategory(t, actor, null, { name: "寶寶一番賞" }));
    first(await send("U1", "寶寶一番賞\n飯鍋 寶寶吉伊*2 已轉300"));
    first(await tap("U1", "pick|all|new"));
    const r = first(await send("U1", "飯鍋 款項處理好了嗎"));
    expect(r.text).toContain("看不懂");
    expect(r.text).toContain("【付錢給代購】");
    expect(r.text).toContain("飯鍋 寶寶一番賞 已付清");
  });
});

describe("LINE 記帳機器人：代購沒打全名", () => {
  it("「星願」問是不是「星願日本代購」，選了以後記住", async () => {
    await bindAs("U1", jing);
    const ana = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "ANA" })).id;
      await createProduct(t, actor, { name: "ANA吉伊 吊娃", categoryIds: [c], estCostTwd: 605 });
      return c;
    });
    first(await send("U1", "ANA\n星願日本代購 ANA吉伊吊娃*2"));
    const a = first(await send("U1", "星願 ANA 已轉1210"));
    expect(a.text).toContain("「星願」是哪個代購");
    expect(a.quick!.map((q) => q.label)).toContain("星願日本代購");
    expect(await prisma.supplierPayment.count()).toBe(0);
    const b = first(await tap("U1", "afix|0"));
    expect(b.text).toContain("付清");
    let v = await tx((t) => ledgerView(t, { categoryId: ana, owner: jing }));
    expect(v.rows[0].paid).toBe(1210);
    // 記住了：下次直接用；新採購也會用全名
    first(await send("U1", "ANA\n星願 ANA吉伊吊娃*1"));
    v = await tx((t) => ledgerView(t, { categoryId: ana, owner: jing }));
    expect(v.rows.map((r) => r.agent)).toEqual(["星願日本代購", "星願日本代購"]);
    // 新採購：像但不是 → 可以選新的代購
    const c = first(await send("U1", "ANA\n星願代購 ANA吉伊吊娃*1"));
    expect(c.quick!.map((q) => q.label)).toContain("新的代購 星願代購");
    first(await tap("U1", "afix|new"));
    v = await tx((t) => ledgerView(t, { categoryId: ana, owner: jing }));
    expect(v.rows.map((r) => r.agent).sort()).toEqual(["星願代購", "星願日本代購", "星願日本代購"].sort());
  });
});

describe("LINE 記帳機器人：代購在好幾個系列都欠錢", () => {
  it("沒寫系列就先問哪個系列", async () => {
    await bindAs("U1", jing);
    const [ana, geisha] = await tx(async (t) => {
      const a = (await saveCategory(t, actor, null, { name: "ANA" })).id;
      const g = (await saveCategory(t, actor, null, { name: "藝妓&和服 本舖限定" })).id;
      await createProduct(t, actor, { name: "ANA吉伊 吊娃", categoryIds: [a], estCostTwd: 605 });
      await createProduct(t, actor, { name: "藝妓吉伊 吊娃", categoryIds: [g], estCostTwd: 605 });
      return [a, g];
    });
    first(await send("U1", "ANA\n星願日本代購 ANA吉伊吊娃*1"));
    first(await send("U1", "藝妓&和服 本舖限定\n星願日本代購 藝妓吉伊吊娃*1"));
    const a = first(await send("U1", "星願日本代購 已轉605 尾款65賣貨便"));
    expect(a.text).toContain("這筆是哪個系列");
    const b = first(await tap("U1", `sfix|${ana}`));
    expect(b.text).toContain("應付賣貨便 65");
    const va = await tx((t) => ledgerView(t, { categoryId: ana, owner: jing }));
    const vg = await tx((t) => ledgerView(t, { categoryId: geisha, owner: jing }));
    expect([va.rows[0].paid, vg.rows[0].paid]).toEqual([605, 0]);
  });
});

describe("LINE 記帳機器人：已付款未到貨", () => {
  it("列出錢付了、東西還沒收到的", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "ANA" })).id;
      await createProduct(t, actor, { name: "ANA吉伊 吊娃", categoryIds: [c], estCostTwd: 605 });
    });
    first(await send("U1", "ANA\n星願日本代購 ANA吉伊吊娃*2 已轉1210"));
    first(await send("U1", "ANA\n飯鍋 ANA吉伊吊娃*1"));
    for (const q of ["已付款未到貨", "已付未到", "付了還沒到", "ANA 已付款但還沒到貨的有哪些"]) {
      const r = first(await send("U1", q));
      expect(r.text).toContain("ANA｜星願日本代購：沒到 2 隻、已付 1,210、付清");
      expect(r.text).not.toContain("飯鍋");
    }
    first(await send("U1", "ANA 已全部到貨"));
    expect(first(await send("U1", "已付款未到貨")).text).toBe("沒有已付款、還沒到貨的。");
  });
});

describe("LINE 記帳機器人：系列／代購／角色 各1／總共", () => {
  it("截圖的寫法都看得懂；少打字的角色會給選", async () => {
    await bindAs("U1", jing);
    const cat = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      for (const n of ["醫生師傅", "醫生兔兔", "護士烏薩奇", "護士栗子", "護士師傅", "哥布林病毒組"]) await createProduct(t, actor, { name: n, categoryIds: [c] });
      return c;
    });
    for (const [i, txt] of [
      "診所\n小芷\n醫生師傅+醫生兔兔+護士烏薩奇+護士栗子+護士師傅+哥布林病毒組 各1\n總共$3453",
      "小芷\n診所\n醫生師傅1醫生兔兔1護士烏薩奇1護士栗子1護士師傅1哥布林病毒組1\n總共$3453",
      "診所\n小芷\n醫生師傅*1醫生兔兔*1護士烏薩奇*1護士栗子*1護士師傅*1哥布林病毒組*1\n已轉$3453",
    ].entries()) {
      const r = first(await send("U1", txt));
      expect(r.text).toContain("記好了：診所");
      expect(r.text).toContain("醫生師傅、醫生兔兔、護士烏薩奇、護士栗子、護士師傅、哥布林病毒組");
      expect(r.text).toContain(i === 2 ? "已轉 3,453" : "應付 3,453");
    }
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows.map((x) => x.agent)).toEqual(["小芷", "小芷", "小芷"]);
    // 少打字：列出來給選，不直接新建
    const a = first(await send("U1", "診所\n小芷\n師傅兔兔*1"));
    expect(a.quick!.map((q) => q.label).join()).not.toContain("全部新建");
  });
});

describe("LINE 記帳機器人：常用問法", () => {
  it("還欠多少、待出貨、未確認、在路上、剩多少；每則最後都附常用按鈕", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "ANA" })).id;
      await createProduct(t, actor, { name: "ANA吉伊 吊娃", categoryIds: [c], estCostTwd: 600, salePriceTwd: 800 });
    });
    first(await send("U1", "ANA\n星願日本代購 ANA吉伊吊娃*3 已轉1000"));
    first(await send("U1", "賣 ANA吉伊吊娃 *1 $800 koca"));
    const due = first(await send("U1", "還欠多少"));
    expect(due.text).toContain("星願日本代購 800\n　ANA 800");
    expect(first(await send("U1", "欠誰錢？")).text).toContain("星願日本代購 800");
    expect(first(await send("U1", "ANA 還沒付")).text).toContain("星願日本代購 800");
    expect(first(await send("U1", "星願 還欠多少")).text).toContain("星願日本代購 800");
    expect(first(await send("U1", "待出貨")).text).toContain("ANA｜吉伊 吊娃：1 隻");
    expect(first(await send("U1", "誰還沒寄")).text).toContain("待出貨");
    expect(first(await send("U1", "在路上")).text).toContain("沒到 3 隻");
    expect(first(await send("U1", "未確認有哪些")).text).toContain("沒有未確認");
    expect(first(await send("U1", "ANA 剩多少")).text).toContain("【ANA】庫存 2");
    expect(first(await send("U1", "要退多少")).text).toBe("沒有代購要退錢。");
    expect(due.quick!.map((q) => q.label)).toContain("已付款未到貨");
  });
});

describe("LINE 記帳機器人：商品名稱前面都一樣（醫生&護士…）", () => {
  it("醫生師傅、護士兔兔 對得到；護士師傅不會黏到下一個", async () => {
    await bindAs("U1", jing);
    const cat = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      for (const ch of ["師傅", "兔兔", "吉伊", "栗子"]) for (const ty of ["醫生吊娃", "護士吊娃"]) await createProduct(t, actor, { name: `醫生&護士${ch} ${ty}`, categoryIds: [c] });
      await createProduct(t, actor, { name: "醫生&護士哥布林(兩件套) 迷你吊飾", categoryIds: [c] });
      return c;
    });
    const r = first(await send("U1", "診所\n小芷\n醫生師傅＋醫生烏薩奇＋護士栗子＋護士師傅 各1\n總共$2000"));
    expect(r.text).toContain("記好了：診所");
    expect(r.text).toContain("醫生&護士師傅 醫生吊娃、醫生&護士兔兔 醫生吊娃、醫生&護士栗子 護士吊娃、醫生&護士師傅 護士吊娃");
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].items.length).toBe(4);
  });
});

describe("LINE 記帳機器人：已付款未到貨 合併、點進去看", () => {
  it("同代購同系列合成一行；點了列出哪些角色", async () => {
    await bindAs("U1", jing);
    const c = await tx(async (t) => {
      const id = (await saveCategory(t, actor, null, { name: "診所" })).id;
      await createProduct(t, actor, { name: "診所 師傅", categoryIds: [id], estCostTwd: 500 });
      await createProduct(t, actor, { name: "診所 兔兔", categoryIds: [id], estCostTwd: 500 });
      return id;
    });
    first(await send("U1", "診所\n吉伊卡哇官網 師傅*2 已轉1000"));
    first(await send("U1", "診所\n吉伊卡哇官網 兔兔*1 已轉500"));
    const r = first(await send("U1", "已付款未到貨"));
    expect(r.text).toBe("已付款、還沒到貨：\n診所｜吉伊卡哇官網：沒到 3 隻、已付 1,500、付清");
    const d = first(await tap("U1", `pna|${c}|吉伊卡哇官網`));
    expect(d.text).toContain("診所 師傅 ×2");
    expect(d.text).toContain("診所 兔兔 ×1");
  });
});

describe("LINE 記帳機器人：已付款的說法", () => {
  it("沒寫代購用剛剛那個；系列代購黏在一起也可以", async () => {
    await bindAs("U1", jing);
    const cat = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      for (const n of ["醫生師傅", "醫生兔兔"]) await createProduct(t, actor, { name: n, categoryIds: [c] });
      return c;
    });
    first(await send("U1", "診所\n小芷\n醫生師傅+醫生兔兔 各1\n總共$3453"));
    const a = first(await send("U1", "已轉3433 留20賣貨便"));
    expect(a.text).toContain("小芷");
    expect(a.text).toContain("應付 3,453\n已轉帳 3,433\n應付賣貨便 20");
    let v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].paid).toBe(3433);
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(a.flex))![1];
    first(await tap("U1", undo));
    const b = first(await send("U1", "診所小芷 已付3433 留20賣貨便"));
    expect(b.text).toContain("應付賣貨便 20");
    v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].paid).toBe(3433);
  });
});

describe("LINE 記帳機器人：說明", () => {
  it("說明是選單；點了給可以複製的範本（用最近的系列、代購）", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      await createProduct(t, actor, { name: "醫生師傅", categoryIds: [c] });
    });
    first(await send("U1", "診所\n小芷\n醫生師傅*1\n總共500"));
    const m = first(await send("U1", "說明"));
    expect(JSON.stringify(m.flex)).toContain("help|pay");
    const p = await tap("U1", "help|pay");
    expect(p![1].text).toBe("小芷 已轉0 留20賣貨便");
    expect(p![2].text).toBe("診所 小芷 已轉0");
    const b = await send("U1", "說明 記新的採購");
    expect(b![1].text).toBe("診所\n小芷\n角色*1+角色*2\n總共0");
  });
});

describe("LINE 記帳機器人：規則看不懂交給 AI", () => {
  it("AI 整理成標準寫法，按對才記；沒金鑰就照舊", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      await createProduct(t, actor, { name: "醫生師傅", categoryIds: [c] });
    });
    first(await send("U1", "診所\n小芷\n醫生師傅*1\n總共500"));
    const { vi } = await import("vitest");
    process.env.GEMINI_API_KEY = "test-key";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ command: "小芷 已轉500", meaning: "付給小芷 500 元" }) }] } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const a = first(await send("U1", "我剛剛把小芷的錢都匯過去了，五百塊"));
      expect(a.text).toContain("AI 判斷你是要：\n小芷 已轉500");
      expect(await prisma.supplierPayment.count()).toBe(0);
      const b = first(await tap("U1", "ai|yes"));
      expect(b.text).toContain("付清");
      expect(await prisma.supplierPayment.count()).toBe(1);
      // 按過「對」：一樣的說法直接照記，不再問 AI
      const calls = fetchMock.mock.calls.length;
      expect(first(await send("U1", "我剛剛把小芷的錢都匯過去了，五百塊")).text).not.toContain("AI 判斷");
      expect(fetchMock.mock.calls.length).toBe(calls);
      expect(await prisma.supplierPayment.count()).toBe(2);
      // 忘掉以後又會問 AI；「不是」：回到範例
      const { forgetLearned, listLearned } = await import("@/server/services/linebot");
      const l = await tx((t) => listLearned(t));
      expect(l[0].uses).toBe(1);
      await tx((t) => forgetLearned(t, actor, l[0].key));
      first(await send("U1", "我剛剛把小芷的錢都匯過去了，五百塊"));
      expect(first(await tap("U1", "ai|no")).text).toContain("看不懂");
    } finally {
      vi.unstubAllGlobals();
      delete process.env.GEMINI_API_KEY;
    }
    expect(first(await send("U1", "我剛剛把小芷的錢都匯過去了，五百塊")).text).toContain("看不懂");
  });
});

describe("LINE 記帳機器人：官網訂單複製貼上", () => {
  it("・護士吊飾娃-兔兔 x1$515 這種格式", async () => {
    await bindAs("U1", jing);
    const cat = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      for (const ch of ["師傅", "兔兔", "小甲蟲", "栗子", "獅薩"]) for (const ty of ["醫生吊娃", "護士吊娃"]) await createProduct(t, actor, { name: `醫生&護士${ch} ${ty}`, categoryIds: [c] });
      return c;
    });
    const r0 = first(await send("U1", "診所\n星願\n・護士吊飾娃-兔兔 x1$515\n・護士吊飾娃-栗子饅頭 x1$515\n・護士吊飾娃-獅薩 x1    $515\n・護士吊飾娃-師傅 x1$515\n・護士吊飾娃-小甲蟲 x1$430\n・醫生吊飾娃-兔兔 x1$515\n・醫生吊飾娃-師傅 x1$515\n已付4330"));
    expect(r0.text).toContain("收款通知：診所｜星願");
    const r = first(await tap("U1", "notice|yes"));
    expect(r.text).toContain("記好了：診所");
    expect(r.text).toContain("應付 3,520");
    expect(r.text).toContain("已轉 4,330");
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].items.map((i) => i.name)).toEqual(["醫生&護士兔兔 護士吊娃", "醫生&護士栗子 護士吊娃", "醫生&護士獅薩 護士吊娃", "醫生&護士師傅 護士吊娃", "醫生&護士小甲蟲 護士吊娃", "醫生&護士兔兔 醫生吊娃", "醫生&護士師傅 醫生吊娃"]);
    // 總共$ 還是看得懂
    expect(first(await send("U1", "診所\n小芷\n醫生師傅+醫生兔兔 各1\n總共$1000")).text).toContain("應付 1,000");
  });
});

const NOTICE = `您好～「1127吉伊卡哇診所系列 第1彈」線上購得的收款通知 ✨
以下是您線上購得的商品和匯款金額

✅ 線上購得
・護士吊飾娃-兔兔 x1（受注版）　$515
・護士吊飾娃-栗子饅頭 x1（受注版）　$515
・護士吊飾娃-獅薩 x1　$515
・醫生吊飾娃-師傅 x1（受注版）　$515
・近況報告磁鐵-休息中 x1　$145
・翻翻便利貼-護士們 x1　$145
・這種時候！！雷射貼紙組 x1　$175
・手機貼紙-這樣就會治好吧 x1　$90
📦 標示（受注版）的商品出貨比較晚

❌ 未購得的商品（不收費）
・手機貼紙-吃東西開心嗎 x1
・迷你藥盒（全8種隨機）-單抽 2 抽

💴 商品金額：$2,615
🚚 日本境內運費平攤：$20
💰 本次應付金額：$2,635
🏦 銀行代碼：000（測試銀行）
💳 帳號：0000000000000
（不含二補，商品抵台秤重後會再另外通知）
・轉帳前請再核對一次銀行代碼＋帳號；不小心轉錯帳戶的話，星願無法協助追回`;

describe("LINE 記帳機器人：代購收款通知整段貼上", () => {
  it("除了貼紙不要記；受注版是同一個商品；沒買到的不記", async () => {
    await bindAs("U1", jing);
    // 系列名稱在團名「1127吉伊卡哇診所系列 第1彈」裡：用 beforeEach 建的「診所系列」
    await tx(async (t) => {
      for (const ch of ["師傅", "兔兔", "栗子", "獅薩"]) for (const ty of ["醫生吊娃", "護士吊娃"]) await createProduct(t, actor, { name: `醫生&護士${ch} ${ty}`, categoryIds: [cat] });
    });
    await tx(async (t) => {
      await t.supplier.create({ data: { name: "星願日本代購" } });
      await (await import("@/server/services/ledger")).saveAgentAlias(t, actor, "星願", "星願日本代購");
    });
    const a = first(await send("U1", `除了貼紙不要記\n${NOTICE}`));
    expect(a.text).toContain("收款通知：診所系列｜星願日本代購");
    expect(a.text).toContain("不記：這種時候！！雷射貼紙組、手機貼紙-這樣就會治好吧");
    expect(a.text).toContain("記下來的應付 2,370");
    const b = first(await tap("U1", "notice|yes"));
    expect(b.text).toContain("還沒有：近況報告磁鐵休息中、翻翻便利貼護士們");
    const c = first(await tap("U1", "pick|all|new"));
    expect(c.text).toContain("記好了：診所系列");
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    const row = v.rows.find((r) => r.items.length > 2)!;
    expect(row.total).toBe(2370);
    expect(row.items.map((i) => i.name).slice(0, 4)).toEqual(["醫生&護士兔兔 護士吊娃", "醫生&護士栗子 護士吊娃", "醫生&護士獅薩 護士吊娃", "醫生&護士師傅 醫生吊娃"]);
    // 通知寫「不含二補」→ 需二補；之後「星願 二補150」加上去
    expect(row.need2).toBe(true);
    const d = first(await send("U1", "星願 診所系列 二補150"));
    expect(d.text).toContain("應付 2,520");
    const v2 = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    const row2 = v2.rows.find((r) => r.items.length > 2)!;
    expect([row2.total, row2.need2]).toEqual([2520, false]);
    // 復原：二補拿掉
    const undo = /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(d.flex))![1];
    first(await tap("U1", undo));
    const v3 = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v3.rows.find((r) => r.items.length > 2)!.total).toBe(2370);
    expect(v3.rows.find((r) => r.items.length > 2)!.need2).toBe(true);
  });
});

describe("LINE 記帳機器人：代購自己打的匯款明細（沒有數量、受注）", () => {
  it("yy 診所明細：受注是同一個；9090景品分開記；不記付款只提示", async () => {
    await bindAs("U1", jing);
    const [clinic, nn] = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      const n = (await saveCategory(t, actor, null, { name: "9090" })).id;
      for (const ch of ["兔兔", "栗子", "小甲蟲"]) for (const ty of ["醫生吊娃", "護士吊娃"]) await createProduct(t, actor, { name: `醫生&護士${ch} ${ty}`, categoryIds: [c] });
      await createProduct(t, actor, { name: "9090 景品", categoryIds: [n] });
      await t.supplier.create({ data: { name: "YY Select" } });
      return [c, n];
    });
    const msg = "yy\n診所\n匯款明細\n11/27新品\n醫生兔兔受注$570\n護士栗子$570\n小甲蟲$465\n\n9090景品$2500\n\n總金額：4105\n\n以上明細&金額確認無誤後\n幫我匯款❗️4065❗️剩下40賣貨便\n會分兩次出貨";
    // yy 不是全名：先問是不是 YY Select
    const q = first(await send("U1", msg));
    expect(JSON.stringify(q)).toContain("YY Select");
    const a = first(await tap("U1", /"data":"(afix\|[^"]+)"/.exec(JSON.stringify(q))![1]));
    expect(a.text).toContain("收款通知：診所｜YY Select");
    expect(a.text).toContain("醫生兔兔×1");
    expect(a.text).toContain("9090（接著記）：景品×1");
    expect(JSON.stringify(a.flex)).toContain("對得上");
    expect(JSON.stringify(a.flex)).toContain("→ 醫生&護士兔兔 醫生吊娃");
    expect(JSON.stringify(a.flex)).toContain("匯完傳：YYSelect 已轉4065 留40賣貨便");
    const r = (await tap("U1", "notice|yes"))!;
    // 「小甲蟲」沒寫醫生／護士：照平常一樣讓你選
    expect(r[0].text).toContain("「小甲蟲」是哪一個");
    expect(r[1].text).toContain("接著記");
    expect(first(await tap("U1", r[0].quick!.find((x) => x.label.includes("醫生吊娃"))!.data as string)).text).toContain("記好了：診所");
    const r2 = (await tap("U1", "notice|yes"))!;
    expect(r2.map((m) => m.text).join("\n")).toContain("匯完傳");
    const v = await tx((t) => ledgerView(t, { categoryId: clinic, owner: jing }));
    expect(v.rows[0].total).toBe(1605);
    expect(v.rows[0].items.map((i) => i.name)).toEqual(["醫生&護士兔兔 醫生吊娃", "醫生&護士栗子 護士吊娃", "醫生&護士小甲蟲 醫生吊娃"]);
    const v2 = await tx((t) => ledgerView(t, { categoryId: nn, owner: jing }));
    expect(v2.rows[0].total).toBe(2500);
    expect(await prisma.supplierPayment.count()).toBe(0);
    // 匯完：兩個系列都有錢沒轉 → 可以選「全部系列一起」
    const s = first(await send("U1", "YYSelect 已轉4065 留40賣貨便"));
    expect(JSON.stringify(s)).toContain("全部系列一起");
    const s2 = first(await tap("U1", "sfix|all"));
    expect(s2.text).toContain("4,065");
  });
});

describe("LINE 記帳機器人：收款通知沒寫系列全名", () => {
  const KIMONO = `您好～「1113吉伊卡哇本舖新品」的購買結果出來囉
✅ 購得的商品
・和服吊飾娃-吉伊 x1　$605
・和服吊飾娃-小八 x1　$605
・和服吊飾娃-栗子饅頭 x1　$605
・和服吊飾娃-獅薩 x1　$605
❌ 未購得的商品（不收費）
・和服吊飾娃-兔兔 x1
・伏見店限定 舞妓吊飾娃-吉伊 x1

💴 商品金額：$2,420
🚚 日本境內運費平攤：$50
💰 本次應付金額：$2,470
🏦 銀行代碼：000（測試銀行）
💳 帳號：0000000000000
⚠️ 小提醒
・轉帳時如果跳出「戶名暫時無法顯示」是正常的
・轉帳前請再核對一次銀行代碼＋帳號；不小心轉錯帳戶的話，星願無法協助追回`;
  it("看商品對到「藝妓&和服 本舖限定」；寫一部分名稱也可以", async () => {
    await bindAs("U1", jing);
    const [kim] = await tx(async (t) => {
      const k = (await saveCategory(t, actor, null, { name: "藝妓&和服 本舖限定" })).id;
      const m = (await saveCategory(t, actor, null, { name: "本舖 鎌倉店" })).id;
      // 跟實際一樣：吊娃一組、舞妓一組，角色名稱重複
      for (const ch of ["吉伊", "小八", "栗子", "獅薩", "兔兔", "師傅"]) await createProduct(t, actor, { name: `藝妓&和服${ch} 吊娃`, categoryIds: [k] });
      for (const ch of ["吉伊", "小八", "兔兔"]) await createProduct(t, actor, { name: `藝妓&和服${ch} 舞妓`, categoryIds: [k] });
      for (const ch of ["吉伊", "兔兔"]) await createProduct(t, actor, { name: `大佛${ch}`, categoryIds: [m] });
      await t.supplier.create({ data: { name: "星願日本代購" } });
      await (await import("@/server/services/ledger")).saveAgentAlias(t, actor, "星願", "星願日本代購");
      return [k, m];
    });
    const a = first(await send("U1", KIMONO));
    expect(a.text).toContain("收款通知：藝妓&和服 本舖限定｜星願日本代購");
    expect(JSON.stringify(a.flex)).toContain("→ 藝妓&和服吉伊 吊娃");
    expect(JSON.stringify(a.flex)).toContain("→ 藝妓&和服栗子 吊娃");
    expect(JSON.stringify(a.flex)).not.toContain("對不到");
    expect(JSON.stringify(a.flex)).toContain("伏見店限定 舞妓吊飾娃-吉伊");
    expect(JSON.stringify(a.flex)).not.toContain("戶名暫時無法顯示");
    first(await tap("U1", "notice|no"));
    const b = first(await send("U1", `吉伊卡哇本舖\n${KIMONO}`));
    expect(b.text).toContain("收款通知：藝妓&和服 本舖限定");
    first(await tap("U1", "notice|no"));
    const c = first(await send("U1", `藝妓和服\n${KIMONO}`));
    expect(c.text).toContain("收款通知：藝妓&和服 本舖限定");
    expect(first(await tap("U1", "notice|yes")).text).toContain("記好了");
    const v = await tx((t) => ledgerView(t, { categoryId: kim, owner: jing }));
    expect(v.rows[0].total).toBe(2470);
    expect(v.rows[0].items.map((i) => i.name)).toEqual(["藝妓&和服吉伊 吊娃", "藝妓&和服小八 吊娃", "藝妓&和服栗子 吊娃", "藝妓&和服獅薩 吊娃"]);
  });
  it("對不出來、兩個系列都像：給按鈕選", async () => {
    await bindAs("U1", jing);
    const k = await tx(async (t) => {
      const k1 = (await saveCategory(t, actor, null, { name: "本舖 和服A" })).id;
      await saveCategory(t, actor, null, { name: "本舖 和服B" });
      await t.supplier.create({ data: { name: "星願日本代購" } });
      await (await import("@/server/services/ledger")).saveAgentAlias(t, actor, "星願", "星願日本代購");
      return k1;
    });
    const q = first(await send("U1", `和服\n${KIMONO}`));
    expect(q.text).toContain("是哪個系列");
    const r = first(await tap("U1", `sfix|${k}`));
    expect(r.text).toContain("收款通知：本舖 和服A");
  });
});

describe("LINE 記帳機器人：收款通知對不到系列 → 選或新建；看不懂的存起來", () => {
  it("新建「吉伊卡哇本舖新品」選種類後接著記", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => {
      await t.supplier.create({ data: { name: "星願日本代購" } });
      await (await import("@/server/services/ledger")).saveAgentAlias(t, actor, "星願", "星願日本代購");
    });
    const notice = "您好～「1113吉伊卡哇本舖新品」的購買結果出來囉\n✅ 購得的商品\n・和服吊飾娃-吉伊 x1　$605\n・和服吊飾娃-小八 x1　$605\n💳 帳號：0000000000000\n星願無法協助追回";
    const q = first(await send("U1", notice));
    expect(q.text).toContain("對不到現有的系列");
    expect(q.quick!.map((x) => x.label)).toContain("新建「吉伊卡哇本舖新品」");
    const ty = first(await tap("U1", "nnew|ask"));
    expect(ty.text).toContain("是哪一種");
    const r = first(await tap("U1", "nnew|0"));
    expect(r.text).toContain("收款通知：吉伊卡哇本舖新品｜星願日本代購");
    expect(await prisma.category.count({ where: { name: "吉伊卡哇本舖新品" } })).toBe(1);
  });
  it("看不懂的訊息存起來；帳號那行不存；AI 猜錯也存", async () => {
    await bindAs("U1", jing);
    const { listUnknown } = await import("@/server/services/linebot");
    expect(first(await send("U1", "這個怎麼弄啦")).text).not.toContain("哪個系列");
    let u = await tx((t) => listUnknown(t));
    expect(u[0].reason).toBe("看不懂");
    expect(u[0].text).toBe("這個怎麼弄啦");
    const { maskPrivate } = await import("@/server/services/linebot");
    expect(maskPrivate("醫生兔兔$570\n帳號：0000000000000\n總金額：570")).toBe("醫生兔兔$570\n總金額：570");
    const { vi } = await import("vitest");
    process.env.GEMINI_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ command: "小芷 已付清", meaning: "付清小芷" }) }] } }] }), { status: 200 })));
    try {
      first(await send("U1", "小芷那邊搞定了啦"));
      first(await tap("U1", "ai|no"));
      u = await tx((t) => listUnknown(t));
      expect([u[0].reason, u[0].ai]).toEqual(["AI 猜錯", "小芷 已付清"]);
    } finally {
      vi.unstubAllGlobals();
      delete process.env.GEMINI_API_KEY;
    }
  });
});

describe("LINE 記帳機器人：收款通知跟預定的帳對", () => {
  it("預定記過的不重複記；沒買到、帳上有的砍單；伏見店限定的舞妓對到舞妓", async () => {
    await bindAs("U1", jing);
    const kim = await tx(async (t) => {
      const k = (await saveCategory(t, actor, null, { name: "藝妓&和服 本舖限定" })).id;
      for (const ch of ["吉伊", "小八", "栗子", "獅薩", "兔兔", "師傅"]) await createProduct(t, actor, { name: `藝妓&和服${ch} 吊娃`, categoryIds: [k] });
      for (const ch of ["吉伊", "小八", "兔兔"]) await createProduct(t, actor, { name: `藝妓&和服${ch} 舞妓`, categoryIds: [k] });
      await t.supplier.create({ data: { name: "星願日本代購" } });
      await (await import("@/server/services/ledger")).saveAgentAlias(t, actor, "星願", "星願日本代購");
      return k;
    });
    // 預定：七隻
    const pre = first(await send("U1", "藝妓&和服 本舖限定\n星願日本代購 吉伊吊娃605*1 小八吊娃605*1 栗子吊娃605*1 獅薩吊娃605*1 兔兔吊娃605*1 師傅吊娃605*1 吉伊舞妓605*1"));
    expect(pre.text).toContain("記好了");
    const notice = `您好～「1113吉伊卡哇本舖新品」的購買結果出來囉
✅ 購得的商品
・和服吊飾娃-吉伊 x1　$605
・和服吊飾娃-小八 x1　$605
・和服吊飾娃-栗子饅頭 x1　$605
・和服吊飾娃-獅薩 x1　$605
❌ 未購得的商品（不收費）
・和服吊飾娃-兔兔 x1
・和服吊飾娃-師傅 x1
・伏見店限定 舞妓吊飾娃-吉伊 x1
・伏見店限定 舞妓吊飾娃-小八 x1
・伏見店限定 藝妓吊飾娃-兔兔 x1

💴 商品金額：$2,420
🚚 日本境內運費平攤：$50
💰 本次應付金額：$2,470
（不含二補，商品抵台秤重後會再另外通知）
・轉帳前請再核對一次；星願無法協助追回`;
    const a = first(await send("U1", notice));
    const fx = JSON.stringify(a.flex);
    expect(fx).toContain("預定時記過了，不重複記");
    expect(fx).toContain("沒買到、帳上有 → 會砍單");
    expect(a.text).toContain("砍單：藝妓&和服兔兔 吊娃×1、藝妓&和服師傅 吊娃×1、藝妓&和服吉伊 舞妓×1");
    expect(a.text).toContain("新記：（沒有）");
    const r = (await tap("U1", "notice|yes"))!;
    expect(r[0].text).toContain("砍單");
    const v = await tx((t) => ledgerView(t, { categoryId: kim, owner: jing }));
    expect(v.rows.length).toBe(1);
    // 預定時沒記運費：照通知加上 50，跟通知的應付 2,470 一樣
    expect(r.map((m) => m.text).join("\n")).toContain("日本境內運費");
    expect(v.rows[0].total).toBe(2470);
    // 復原砍單
    first(await tap("U1", /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(r[0].flex))![1]));
    const v2 = await tx((t) => ledgerView(t, { categoryId: kim, owner: jing }));
    expect(v2.rows[0].total).toBe(605 * 7 + 50);
  });
});

describe("LINE 記帳機器人：之前的帳用的是同名的另一個商品", () => {
  it("同名也算記過；完全對不到時提醒可能重複", async () => {
    await bindAs("U1", jing);
    const { commitLedger } = await import("@/server/services/ledger");
    const kim = await tx(async (t) => {
      const k = (await saveCategory(t, actor, null, { name: "藝妓&和服 本舖限定" })).id;
      for (const ch of ["吉伊", "小八"]) await createProduct(t, actor, { name: `藝妓&和服${ch} 吊娃`, categoryIds: [k] });
      // 之前在 APP 記的：同名、但沒有放進這個系列的商品
      const dup = await createProduct(t, actor, { name: "藝妓&和服吉伊 吊娃", categoryIds: [] });
      await t.supplier.create({ data: { name: "星願日本代購" } });
      await (await import("@/server/services/ledger")).saveAgentAlias(t, actor, "星願", "星願日本代購");
      await commitLedger(t, actor, { categoryId: k, owner: jing, idemKey: "old-record-1", lines: [{ agent: "星願日本代購", raw: "", paid: 0, ship: 0, extra2: 0, need2: false, items: [{ productId: dup.id, newName: null, qty: 1, price: 605, mark: null }] }] });
      return k;
    });
    const notice = "「1113吉伊卡哇本舖新品」\n✅ 購得的商品\n・和服吊飾娃-吉伊 x1　$605\n・和服吊飾娃-小八 x1　$605\n星願無法協助追回";
    const a = first(await send("U1", notice));
    expect(JSON.stringify(a.flex)).toContain("預定時記過了，不重複記");
    expect(a.text).toContain("新記：和服吊飾娃-小八×1");
    first(await tap("U1", "notice|no"));
    // 帳上的商品完全對不起來：提醒
    await tx((t) => t.product.updateMany({ where: { categories: { none: {} } }, data: { name: "完全不同的名字" } }));
    const b = first(await send("U1", notice));
    expect(JSON.stringify(b.flex)).toContain("已經有一筆還沒付清的帳");
    void kim;
  });
});

describe("LINE 記帳機器人：日本境內運費", () => {
  it("星願 和服 境內運50：換掉原本的 38；復原；貼通知時運費不一樣也會改", async () => {
    await bindAs("U1", jing);
    const kim = await tx(async (t) => {
      const k = (await saveCategory(t, actor, null, { name: "藝妓&和服 本舖限定" })).id;
      for (const ch of ["吉伊", "小八"]) await createProduct(t, actor, { name: `藝妓&和服${ch} 吊娃`, categoryIds: [k] });
      await t.supplier.create({ data: { name: "星願日本代購" } });
      await (await import("@/server/services/ledger")).saveAgentAlias(t, actor, "星願", "星願日本代購");
      return k;
    });
    first(await send("U1", "藝妓&和服 本舖限定\n星願日本代購 吉伊吊娃605*1 小八吊娃605*1"));
    const bid = (await prisma.purchaseBatch.findFirstOrThrow({ where: { categoryId: kim } })).id;
    await tx((t) => import("@/server/services/purchase").then((m) => m.addBatchCost(t, actor, { batchId: bid, kind: "JP_DOMESTIC_SHIPPING", currency: "TWD", amount: 38, method: "BY_QTY" })));
    const total = async () => (await tx((t) => ledgerView(t, { categoryId: kim, owner: jing }))).rows[0].total;
    expect(await total()).toBe(1248);
    const a = first(await send("U1", "星願 和服 境內運50"));
    expect(a.text).toContain("日本境內運費：星願日本代購 藝妓&和服 本舖限定 38 → 50");
    expect(await total()).toBe(1260);
    first(await tap("U1", /"data":"(undo\|[0-9a-f]+)"/.exec(JSON.stringify(a.flex))![1]));
    expect(await total()).toBe(1248);
    // 收款通知：商品記過了，運費 38 → 50
    const n = first(await send("U1", "「1113吉伊卡哇本舖新品」\n✅ 購得的商品\n・和服吊飾娃-吉伊 x1　$605\n・和服吊飾娃-小八 x1　$605\n🚚 日本境內運費平攤：$50\n星願無法協助追回"));
    expect(JSON.stringify(n.flex)).toContain("帳上 38 → 改成");
    const r = (await tap("U1", "notice|yes"))!;
    expect(r.map((m) => m.text).join("\n")).toContain("38 → 50");
    expect(await total()).toBe(1260);
  });
});

describe("LINE 記帳機器人：還欠多少 按按鈕付款、改運費", () => {
  it("一個代購一塊、底下列系列；點了付清、付其他金額（只打數字）、改日本運費", async () => {
    await bindAs("U1", jing);
    const [ana, cl] = await tx(async (t) => {
      const a = (await saveCategory(t, actor, null, { name: "ANA" })).id;
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      await createProduct(t, actor, { name: "ANA吉伊 吊娃", categoryIds: [a] });
      await createProduct(t, actor, { name: "醫生師傅", categoryIds: [c] });
      return [a, c];
    });
    first(await send("U1", "ANA\n星願日本代購 ANA吉伊吊娃600*2"));
    first(await send("U1", "診所\n星願日本代購 醫生師傅500*1"));
    const due = first(await send("U1", "還欠多少"));
    expect(due.text).toContain("星願日本代購 1,700\n　ANA 1,200\n　診所 500");
    expect(JSON.stringify(due.flex)).toContain(`owe|s|${cl}|星願日本代購`);
    // 點代購：全部付清、各系列
    const a = first(await tap("U1", "owe|a|all|星願日本代購"));
    expect(a.quick!.map((q) => q.label)).toEqual(expect.arrayContaining(["全部付清 1,700", "付其他金額", "ANA 1,200", "診所 500"]));
    // 點系列 → 付其他金額 → 只打數字
    const s = first(await tap("U1", `owe|s|${ana}|星願日本代購`));
    expect(s.quick!.map((q) => q.label)).toEqual(["付清 1,200", "付其他金額", "改日本運費", "看還沒到的"]);
    expect(first(await tap("U1", `owe|amt|${ana}|星願日本代購`)).text).toContain("只打數字");
    const p = first(await send("U1", "1000"));
    expect(p.text).toContain("1,000");
    const total = async (c: string) => (await tx((t) => ledgerView(t, { categoryId: c, owner: jing }))).totals.due;
    expect(await total(ana)).toBe(200);
    // 改日本運費 → 只打數字
    first(await tap("U1", `owe|jp|${ana}|星願日本代購`));
    expect(first(await send("U1", "50")).text).toContain("日本境內運費");
    expect(await total(ana)).toBe(250);
    // 付清診所
    first(await tap("U1", `owe|full|${cl}|星願日本代購`));
    expect(await total(cl)).toBe(0);
    expect(await total(ana)).toBe(250);
  });
  it("庫存卡多一格缺貨", async () => {
    await bindAs("U1", jing);
    const [c, pid] = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "ANA" })).id;
      const p = await createProduct(t, actor, { name: "ANA吉伊 吊娃", categoryIds: [c] });
      return [c, p.id];
    });
    first(await send("U1", "ANA\n星願日本代購 ANA吉伊吊娃600*1"));
    // 客人訂了 3 隻（APP 上的訂單），手上只會有 1 隻 → 缺 2
    await tx(async (t) => {
      const { createOrder } = await import("@/server/services/orders");
      const { resolveBuyer } = await import("@/server/services/quick-sale");
      const b = await resolveBuyer(t, actor, "小明");
      const o = await createOrder(t, actor, { buyerId: b.id, source: "MANUAL", confirmation: "CONFIRMED", items: [{ productId: pid, qty: 3, unitPrice: 800, categoryId: c }] });
      await t.orderItem.updateMany({ where: { orderId: o.id }, data: { ownerKey: jing } });
    });
    const st = first(await send("U1", "ANA 庫存"));
    expect(st.text).toContain("缺貨 2");
    expect(JSON.stringify(st.flex)).toContain("缺貨");
  });
});

describe("LINE 記帳機器人：自己打的明細（已付＋留賣貨便）", () => {
  it("診所／yy／醫生兔兔受注$570…其他沒買到／已付1585 留20賣貨便：當成收款通知，不會把「留20賣貨便」當代購", async () => {
    await bindAs("U1", jing);
    const clinic = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      for (const nm of ["醫生兔兔", "護士栗子", "小甲蟲"]) await createProduct(t, actor, { name: nm, categoryIds: [c] });
      await t.supplier.create({ data: { name: "YY Select" } });
      return c;
    });
    const msg = "診所\nyy\n醫生兔兔受注$570\n護士栗子$570\n小甲蟲$465\n其他沒買到\n已付1585 留20賣貨便";
    const q = first(await send("U1", msg));
    expect(JSON.stringify(q)).not.toContain("留20賣貨便」");
    const a = /"data":"(afix\|[^"]+)"/.exec(JSON.stringify(q)) ? first(await tap("U1", /"data":"(afix\|[^"]+)"/.exec(JSON.stringify(q))![1])) : q;
    expect(a.text).toContain("收款通知：診所｜YY Select");
    const r = (await tap("U1", "notice|yes"))!;
    expect(r.map((m) => m.text).join("\n")).toContain("記好了：診所");
    const v = await tx((t) => ledgerView(t, { categoryId: clinic, owner: jing }));
    expect(v.rows[0].total).toBe(1605);
    expect(v.rows[0].agent).toBe("YY Select");
    expect(v.rows[0].paid).toBe(1585);
  });
});

describe("LINE 記帳機器人：留20賣貨便＝全部匯款扣 20、剩下走賣貨便", () => {
  beforeEach(async () => {
    await bindAs("U1", jing);
  });
  it("一行：只寫留20賣貨便 → 已轉＝應付－20，卡片寫走賣貨便、不寫還要轉", async () => {
    const r = first(await send("U1", "診所系列\n讀品 醫生兔兔540 小甲蟲420 留20賣貨便"));
    expect(r.text).toContain("已轉 940");
    expect(r.text).toContain("留 20 走賣貨便結帳");
    expect(JSON.stringify(r.flex)).toContain("走賣貨便結帳");
    expect(JSON.stringify(r.flex)).not.toContain("還要轉");
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].total).toBe(960);
    expect(v.rows[0].paid).toBe(940);
    expect(v.rows[0].keep).toBe(20);
    expect(v.totals.due).toBe(0);
    // 還欠多少：走賣貨便的 20 不算欠
    const q = first(await send("U1", "還欠多少"));
    expect(q.text).toContain("代購的錢都付清了");
    expect(q.text).toContain("走賣貨便結帳");
    // 另一筆真的欠的：卡片只算欠的，賣貨便另外列
    await send("U1", "診所系列\n飯鍋 醫生師傅540 已轉500");
    const q2 = first(await send("U1", "還欠多少"));
    expect(q2.text).toContain("合計 40");
    expect(q2.text).toContain("走賣貨便結帳（不算欠）20");
  });
  it("自己打的明細：沒寫已付、只寫留20賣貨便", async () => {
    const clinic = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      for (const nm of ["醫生兔兔", "護士栗子", "小甲蟲"]) await createProduct(t, actor, { name: nm, categoryIds: [c] });
      await t.supplier.create({ data: { name: "星願" } });
      return c;
    });
    const a = first(await send("U1", "診所\n星願\n醫生兔兔受注$570\n護士栗子$570\n小甲蟲$465\n其他沒買到\n留20賣貨便"));
    expect(a.text).toContain("收款通知：診所｜星願");
    const r = (await tap("U1", "notice|yes"))!;
    expect(JSON.stringify(r)).toContain("走賣貨便結帳");
    const v = await tx((t) => ledgerView(t, { categoryId: clinic, owner: jing }));
    expect(v.rows[0].total).toBe(1605);
    expect(v.rows[0].paid).toBe(1585);
  });
});

describe("LINE 記帳機器人：系列寫簡稱（診所→診所系列）", () => {
  it("診所／yy／醫生兔兔*1$570…已付1585 留20賣貨便：代購是 yy，不是診所", async () => {
    await bindAs("U1", jing);
    // 以前拆錯建出來的代購「留20賣貨便」：不能被當成代購
    await tx(async (t) => {
      await t.supplier.create({ data: { name: "YY Select" } });
      await t.supplier.create({ data: { name: "留20賣貨便" } });
    });
    const q = first(await send("U1", "診所\nyy\n醫生兔兔*1$570\n護士兔兔*1$570\n小甲蟲*1$465\n\n已付1585 留20賣貨便"));
    expect(JSON.stringify(q)).toContain("YY Select");
    const a = first(await tap("U1", "afix|0"));
    expect(a.text).toContain("收款通知：診所系列｜YY Select");
    const r = (await tap("U1", "notice|yes"))!;
    expect(r.map((m) => m.text).join("\n")).toContain("留 20 走賣貨便結帳");
    const v = await tx((t) => ledgerView(t, { categoryId: cat, owner: jing }));
    expect(v.rows[0].agent).toBe("YY Select");
    expect(v.rows[0].paid).toBe(1585);
  });
});

describe("LINE 記帳機器人：收款通知寫「其他都沒買到」", () => {
  it("預定時記的、這次沒列到的都砍；已付1585 留20賣貨便 → 不算欠", async () => {
    await bindAs("U1", jing);
    const clinic = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      for (const nm of ["醫生兔兔", "醫生師傅", "護士栗子", "小甲蟲", "護士兔兔"]) await createProduct(t, actor, { name: nm, categoryIds: [c] });
      await t.supplier.create({ data: { name: "星願" } });
      return c;
    });
    expect(first(await send("U1", "診所\n星願 醫生兔兔570 醫生師傅570 護士栗子570 小甲蟲465 護士兔兔570")).text).toContain("記好了");
    const a = first(await send("U1", "診所\n星願\n醫生兔兔*1$570\n護士栗子*1$570\n小甲蟲*1$465\n其他都沒買到\n已付1585 留20賣貨便"));
    expect(a.text).toContain("砍單：");
    expect(a.text).toContain("醫生師傅×1");
    expect(a.text).toContain("護士兔兔×1");
    await tap("U1", "notice|yes");
    const v = await tx((t) => ledgerView(t, { categoryId: clinic, owner: jing }));
    expect(v.totals.total).toBe(1605);
    expect(v.totals.paid).toBe(1585);
    expect(v.totals.due).toBe(0);
    expect(v.totals.keep).toBe(20);
  });
});

describe("LINE 記帳機器人：整個代購都沒買到", () => {
  it("聖誕市集／YY／全部沒買到：系列少打字也對得到，代購有空白也可以，全部砍單；打系列名稱回答也可以", async () => {
    await bindAs("U1", jing);
    const ids: Record<string, string> = {};
    const xmas = await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "2026 聖誕節市集" })).id;
      for (const nm of ["聖誕吉伊", "聖誕兔兔"]) ids[nm] = (await createProduct(t, actor, { name: nm, categoryIds: [c] })).id;
      await t.supplier.create({ data: { name: "YY Select" } });
      await t.supplier.create({ data: { name: "星願" } });
      return c;
    });
    await tx((t) => commitLedger(t, actor, { categoryId: xmas, owner: jing, idemKey: "xmas-yy-1", lines: [{ agent: "YY Select", raw: "x", paid: 0, ship: 0, extra2: 0, need2: false, items: [{ productId: null, newName: "聖誕吉伊", qty: 2, price: 500, mark: null }, { productId: null, newName: "聖誕兔兔", qty: 1, price: 500, mark: null }].map((i) => ({ ...i, productId: ids[i.newName], newName: null })) }] }));
    // 剛剛問系列時直接打名稱回答
    const q = first(await send("U1", "聖誕喔\n星願 聖誕吉伊500"));
    expect(q.text).toContain("系列");
    expect(first(await send("U1", "2026 聖誕節市集")).text).toContain("記好了");
    const r = await send("U1", "聖誕市集\nYY\n全部沒買到");
    expect(JSON.stringify(r)).toContain("YY Select");
    const pick = /"data":"(afix\|\d+)"/.exec(JSON.stringify(r));
    const c = pick ? first(await tap("U1", pick[1])) : first(r);
    expect(c.text).toContain("砍單：YY Select");
    expect(c.text).toContain("聖誕吉伊×2");
    const v = await tx((t) => ledgerView(t, { categoryId: xmas, owner: jing }));
    expect(v.rows.filter((x) => x.agent === "YY Select").every((x) => x.items.length === 0)).toBe(true);
    expect(v.rows.find((x) => x.agent === "星願")?.items.length).toBe(1);
  });
});

describe("LINE 記帳機器人：記住的說法，數字不同也照記", () => {
  it("小芷那邊匯了500 → 記住；小芷那邊匯了800 直接記 800", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      await createProduct(t, actor, { name: "醫生師傅", categoryIds: [c] });
    });
    first(await send("U1", "診所\n小芷\n醫生師傅*1\n總共2000"));
    const { vi } = await import("vitest");
    process.env.GEMINI_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ command: "小芷 已轉500", meaning: "付給小芷 500 元" }) }] } }] }), { status: 200 })));
    try {
      first(await send("U1", "小芷那邊我匯了500喔"));
      await tap("U1", "ai|yes");
    } finally {
      vi.unstubAllGlobals();
      delete process.env.GEMINI_API_KEY;
    }
    const r = first(await send("U1", "小芷那邊我匯了800喔"));
    expect(r.text).toContain("已轉帳 1,300");
    expect(await prisma.supplierPayment.count()).toBe(2);
  });
});

describe("LINE 記帳機器人：一行好幾個角色", () => {
  it("護士吊飾娃（兔兔、師傅）$1140 這種：拆成一個一個，價錢平分；「＋師傅 $570/只」每個 570", async () => {
    await bindAs("U1", jing);
    await tx(async (t) => {
      const c = (await saveCategory(t, actor, null, { name: "診所" })).id;
      for (const ch of ["師傅", "兔兔", "小甲蟲", "栗子"]) for (const ty of ["醫生吊娃", "護士吊娃"]) await createProduct(t, actor, { name: `醫生&護士${ch} ${ty}`, categoryIds: [c] });
      await t.supplier.create({ data: { name: "RCHM" } });
    });
    for (const msg of [
      "診所\nRCHM\n護士吊飾娃（兔兔、師傅）$1140\n護士吊飾娃（小甲蟲）$520\n醫生吊飾娃（兔兔、師傅）$1180\n已付 $2840",
      "診所\nRCHM\n護士吊飾娃兔兔＋師傅 $570/只\n護士吊飾娃（小甲蟲）$520\n醫生吊飾娃兔兔＋師傅 $590/只\n已付 $2840",
      "診所\nRCHM\n護士兔兔*1+護士師傅*1 $570/只\n護士小甲蟲$520\n醫生吊兔兔*1 醫生師傅*1 $590/只\n已付 $2840",
    ]) {
      const a = first(await send("U1", msg));
      expect(a.text).toContain("收款通知：診所｜RCHM");
      const js = JSON.stringify(a);
      for (const n of ["醫生&護士兔兔 護士吊娃", "醫生&護士師傅 護士吊娃", "醫生&護士小甲蟲 護士吊娃", "醫生&護士兔兔 醫生吊娃", "醫生&護士師傅 醫生吊娃"]) expect(js).toContain(n);
      expect(a.text).toContain("2,840");
      await send("U1", "取消");
    }
  });
});

describe("LINE 記帳機器人：沒看過的代購先問", () => {
  it("一行、收款通知都先問「是新的代購嗎？」；按打錯了不記、不建代購；按是才建立", async () => {
    await bindAs("U1", jing);
    const before = await prisma.supplier.count();
    const q = first(await sendRaw("U1", "診所系列\n小化 醫生兔兔570"));
    expect(q.text).toContain("「小化」是新的代購嗎？");
    expect(first(await tapRaw("U1", "afix|no")).text).toContain("沒有記");
    expect(await prisma.supplier.count()).toBe(before);
    expect(first(await sendRaw("U1", "診所系列\n小花 醫生兔兔570")).text).toContain("是新的代購嗎");
    expect(first(await tapRaw("U1", "afix|new")).text).toContain("記好了");
    // 第二次就認得
    expect(first(await sendRaw("U1", "診所系列\n小花 小甲蟲465")).text).toContain("記好了");
    const n2 = first(await sendRaw("U1", "診所系列\n大樹代購\n醫生兔兔$570\n小甲蟲$465\n已付1035"));
    expect(n2.text).toContain("「大樹代購」是新的代購嗎？");
    expect(first(await tapRaw("U1", "afix|new")).text).toContain("收款通知：診所系列｜大樹代購");
    // 記下來時不會再問一次
    expect((await tapRaw("U1", "notice|yes"))!.map((m) => m.text).join("\n")).toContain("記好了");
    // 新代購＋新角色：選完角色也不會再問一次代購
    expect(first(await sendRaw("U1", "診所系列\n小草 醫生兔兔570 聖誕新角色300")).text).toContain("是新的代購嗎");
    const r = first(await tapRaw("U1", "afix|new"));
    expect(r.text).not.toContain("是新的代購嗎");
    const btn = /"data":"((?:allnew|new|pick)[^"]*)"/.exec(JSON.stringify(r));
    if (btn) expect(first(await tapRaw("U1", btn[1])).text).not.toContain("是新的代購嗎");
  });
});

describe("LINE 記帳機器人：記事本沒寫單價 → 用已轉平均", () => {
  it("栗子 醫生 兔兔 師傅 護士 兔兔 已轉1630／20賣貨便 → 540、545、545，賣貨便 20 不算欠；各1 拆開；3453已付款", async () => {
    await bindAs("U1", jing);
    const c = await tx(async (t) => {
      const id = (await saveCategory(t, actor, null, { name: "診所新" })).id;
      for (const ch of ["師傅", "兔兔", "小甲蟲", "栗子", "獅薩"]) for (const ty of ["醫生", "護士"]) await createProduct(t, actor, { name: `${ty}${ch}`, categoryIds: [id] });
      for (const a of ["栗子", "小芷"]) await t.supplier.create({ data: { name: a } });
      return id;
    });
    const r = first(await send("U1", "診所新\n栗子 醫生 兔兔 師傅 護士 兔兔 已轉1630\n20賣貨便\n\n小芷 師傅兔兔護士醫生各1 護士栗子 3453已付款"));
    expect(r.text).toContain("記好了");
    const v = await tx((t) => ledgerView(t, { categoryId: c, owner: jing }));
    const li = v.rows.find((x) => x.agent === "栗子")!;
    expect(li.items.map((i) => i.unitCost ?? i.price)).toEqual([540, 545, 545]);
    expect(li.total).toBe(1650);
    expect(li.paid).toBe(1630);
    expect(li.keep).toBe(20);
    const zz = v.rows.find((x) => x.agent === "小芷")!;
    expect(zz.items.length).toBe(5);
    expect(zz.paid).toBe(3453);
    expect(zz.total).toBe(3453);
    expect(v.totals.due).toBe(0);
  });
});
