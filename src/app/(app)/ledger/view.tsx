"use client";
// 採購帳畫面：上面打字（下面即時顯示看得懂什麼）→ 記下來；中間一個代購一塊（名稱一行、商品下一行、金額一行）；最下面每個角色統計
import { useEffect, useMemo, useState } from "react";
import { Button, Modal, notify, useIdemKey, useRun, inputCls } from "@/components/client";
import { commitLedgerAction, cutLedgerAction, ledgerRefundAction, previewLedgerAction, setLedgerPricesAction, setLedgerStatusAction, uncutLedgerAction, undoLedgerAction } from "@/actions/ledger";
import type { CommitLine, ResolvedLine, ledgerView } from "@/server/services/ledger";

type Data = Awaited<ReturnType<typeof ledgerView>>;
type Prod = { id: string; name: string; estCostTwd: number | null; salePriceTwd: number | null };
const nt = (n: number) => n.toLocaleString("en-US");

function MoneyLine({ total, paid, need2, keep = 0, onRefund }: { total: number; paid: number; need2?: boolean; keep?: number; onRefund?: () => void }) {
  const d = total - paid - keep;
  return (
    <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-t border-dashed border-line pt-1.5 text-[13px] text-ink-2">
      <span>應付 <b className="num font-semibold text-ink">{nt(total)}</b></span>
      <span>已轉 <b className="num font-semibold text-ink">{nt(paid)}</b></span>
      {d > 0 ? (
        <span className="text-bad">還要轉 {nt(d)}{need2 ? "（需二補）" : ""}</span>
      ) : d < 0 ? (
        <span className="flex items-center gap-2 text-warn">
          {onRefund ? "代購要退" : "多轉"} {nt(-d)}
          {onRefund && <button type="button" onClick={onRefund} className="min-h-8 rounded-lg border border-line px-2 text-[12.5px] text-ai">記退款</button>}
        </span>
      ) : keep > 0 ? null : (
        <span className="text-good">付清</span>
      )}
      {keep > 0 && <span className="text-mute">走賣貨便 {nt(keep)}</span>}
    </div>
  );
}

export function LedgerClient({ categoryId, owner, data, products }: { categoryId: string; owner: string; data: Data; products: Prod[] }) {
  const { run, pending } = useRun();
  const idem = useIdemKey();
  const [text, setText] = useState("");
  const [pv, setPv] = useState<{ lines: ResolvedLine[]; ignored: string[] } | null>(null);
  // 對不到、好幾個像的：使用者選的（key＝第幾行-第幾個）；"new" 表示新建
  const [pick, setPick] = useState<Record<string, string>>({});
  const [undo, setUndo] = useState<{ batchIds: string[]; orderIds: string[]; n: number } | null>(null);

  useEffect(() => {
    if (!text.trim()) {
      setPv(null);
      return;
    }
    const h = setTimeout(async () => {
      const r = await previewLedgerAction(categoryId, text);
      if (r.ok) setPv(r.data);
    }, 350);
    return () => clearTimeout(h);
  }, [text, categoryId]);

  useEffect(() => {
    if (!undo) return;
    const h = setTimeout(() => setUndo(null), 15_000);
    return () => clearTimeout(h);
  }, [undo]);

  const unresolved = (pv?.lines ?? []).some((l, li) => l.items.some((it, ii) => it.status === "ambiguous" && !pick[`${li}-${ii}`]));
  const commit = () => {
    if (!pv?.lines.length) return;
    if (pv.lines.some((l) => l.noAgent)) return notify("有一行最前面是角色，請先寫代購名稱");
    if (unresolved) return notify("有角色對到好幾個，請先選是哪一個");
    const lines: CommitLine[] = pv.lines.map((l, li) => ({
      agent: l.agent,
      raw: l.raw,
      paid: l.paid,
      ship: l.ship,
      extra2: l.extra2,
      need2: l.need2,
      reserve: l.reserve,
      items: l.items.map((it, ii) => {
        const p = pick[`${li}-${ii}`];
        const pid = p && p !== "new" ? p : p === "new" ? null : it.productId;
        return { productId: pid, newName: pid ? null : it.text, qty: it.qty, price: it.price, mark: it.mark };
      }),
    }));
    run(() => commitLedgerAction({ categoryId, owner, lines, idemKey: idem.key }), {
      success: (d) => `記好了：${d.batchIds.length} 個代購`,
      onOk: (d) => {
        idem.renew();
        setUndo({ ...d, n: d.batchIds.length });
        setText("");
        setPick({});
      },
    });
  };

  return (
    <div className="space-y-4">
      <PriceBar products={products} />

      <section className="rounded-xl border border-line bg-card p-3">
        <label className="block text-[13px] font-medium text-ink-2" htmlFor="ledger-in">打一行或貼好幾行（打完按「記下來」）</label>
        <textarea
          id="ledger-in"
          className={`${inputCls} mt-1 min-h-24 text-[15px] leading-relaxed`}
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={"QQ 護士兔兔 獅薩*2 已轉1750 20賣貨便\n讀品交易所 醫生兔兔*2 ❌小甲蟲 已付1900"}
          data-testid="ledger-input"
        />
        {pv && (
          <div className="mt-2 space-y-2" data-testid="ledger-preview">
            {pv.lines.map((l, li) => (
              <div key={li} className="rounded-lg bg-paper px-3 py-2 text-[13.5px]">
                <div className="font-semibold">{l.agent}</div>
                <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-1 leading-7">
                  {l.items.map((it, ii) => {
                    const k = `${li}-${ii}`;
                    return (
                      <span key={ii} className="inline-flex flex-wrap items-center gap-1">
                        {it.status === "exact" && <span>{it.productName}</span>}
                        {it.status === "ambiguous" && (
                          <select aria-label={`${it.text} 是哪一個`} className="min-h-8 rounded-md border border-warn bg-warn-soft px-1.5 text-[13px]" value={pick[k] ?? ""} onChange={(e) => setPick({ ...pick, [k]: e.target.value })}>
                            <option value="">「{it.text}」是哪個？</option>
                            {it.candidates.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                            <option value="new">新建「{it.text}」</option>
                          </select>
                        )}
                        {it.status === "new" && (
                          <span className="rounded-md bg-warn-soft px-1.5 text-warn">
                            新建「{it.text}」
                            {it.candidates.length > 0 && (
                              <select aria-label={`${it.text} 改成現有的`} className="ml-1 bg-transparent text-[12.5px]" value={pick[k] ?? ""} onChange={(e) => setPick({ ...pick, [k]: e.target.value })}>
                                <option value="">或選現有的</option>
                                {it.candidates.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                              </select>
                            )}
                          </span>
                        )}
                        {it.qty > 1 && <span className="text-mute">×{it.qty}</span>}
                        <span className="num text-mute">{it.price != null ? nt(it.price) : "沒單價"}</span>
                        {it.mark === "koca" && <span className="rounded bg-line-2 px-1 text-[12px] text-ink-2">KOCA 上架</span>}
                        {it.mark === "myship" && <span className="rounded bg-line-2 px-1 text-[12px] text-ink-2">賣貨便上架</span>}
                        {it.mark === "sold" && <span className="rounded bg-good-soft px-1 text-[12px] text-good">已賣</span>}
                      </span>
                    );
                  })}
                  {l.ship > 0 && <span className="text-ai">賣貨便 {l.ship}</span>}
                  {l.extra2 > 0 && <span className="text-warn">二補 {l.extra2}</span>}
                </div>
                <MoneyLine total={l.total} paid={l.paid} need2={l.need2} keep={Math.min(l.reserve, Math.max(0, l.total - l.paid))} />
                {l.warnings.map((w, i) => <p key={i} className="mt-1 text-[12.5px] text-warn">{w}</p>)}
              </div>
            ))}
            {pv.ignored.length > 0 && <p className="text-[12.5px] text-mute">略過：{pv.ignored.join("／")}</p>}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button variant="primary" loading={pending} disabled={!pv?.lines.length} onClick={commit} data-testid="ledger-commit">記下來{pv?.lines.length ? `（${pv.lines.length} 個代購）` : ""}</Button>
          {undo && (
            <span className="flex items-center gap-2 text-[13.5px]">
              剛記了 {undo.n} 個代購
              <Button small onClick={() => run(() => undoLedgerAction(undo), { success: "已復原", onOk: () => setUndo(null) })}>復原</Button>
            </span>
          )}
        </div>
      </section>

      <section className="rounded-xl border border-line bg-card" data-testid="ledger-rows">
        {data.rows.length === 0 && <p className="p-4 text-[14px] text-mute">這個系列還沒有記你的採購。</p>}
        {data.rows.map((r) => <AgentRow key={r.id} r={r} owner={owner} categoryId={categoryId} products={products} />)}
      </section>

      {data.chars.length > 0 && (
        <section className="rounded-xl border border-line bg-card text-[14px]">
          <table className="w-full">
            <thead>
              <tr className="text-[12px] text-mute">
                <th className="px-3 py-2 text-left font-medium">角色</th>
                <th className="px-2 py-2 text-right font-medium">買了</th>
                <th className="px-1.5 py-2 text-right font-medium">KOCA</th>
                <th className="px-1.5 py-2 text-right font-medium">賣貨便</th>
                <th className="px-2 py-2 text-right font-medium">已賣</th>
                <th className="bg-ai-soft px-2 py-2 text-right font-semibold text-ink">庫存</th>
                <th className="px-2 py-2 text-right font-medium">現有</th>
              </tr>
            </thead>
            <tbody>
              {data.chars.map((c) => (
                <tr key={c.productId} className="border-t border-line-2">
                  <td className="px-3 py-1.5">{c.name}</td>
                  <td className="num px-2 text-right">{c.bought}</td>
                  <td className="num px-1.5 text-right">{c.koca}</td>
                  <td className="num px-1.5 text-right">{c.myship}</td>
                  <td className="num px-2 text-right">{c.sold}</td>
                  <td className={`num bg-ai-soft px-2 text-right font-semibold ${c.left < 0 ? "text-bad" : ""}`}>{c.left}</td>
                  <td className="num px-2 text-right text-mute">{c.onHand}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="space-y-0.5 border-t border-line px-3 py-2 text-[13.5px]">
            <div className="flex justify-between"><span>這系列應付</span><b className="num">NT${nt(data.totals.total)}</b></div>
            <div className="flex justify-between"><span>已轉給代購</span><b className="num">NT${nt(data.totals.paid)}</b></div>
            {data.totals.due > 0 && <div className="flex justify-between text-bad"><span>還要轉：{data.totals.dueAgents.join("、")}</span><b className="num">NT${nt(data.totals.due)}</b></div>}
            {data.totals.keep > 0 && <div className="flex justify-between text-mute"><span>走賣貨便結帳（不算欠）</span><b className="num">NT${nt(data.totals.keep)}</b></div>}
            {data.totals.overAgents.length > 0 && <div className="text-warn">多轉：{data.totals.overAgents.join("、")}</div>}
            {data.totals.shipCount > 0 && <div className="text-mute">賣貨便運費 {data.totals.shipCount} 筆、NT${nt(data.totals.ship)}</div>}
          </div>
          <p className="px-3 pb-2 text-[12px] text-mute">KOCA、賣貨便＝上架中；已賣含還沒給客人的；庫存跟「庫存」頁一樣＝現有＋一定到－客人訂；現有＝已經收到、在手上的</p>
        </section>
      )}
    </div>
  );
}

/** 一個代購：名稱一行（右邊「改」）、商品下一行、金額一行；按「改」才能勾角色改狀態，不會誤觸 */
function AgentRow({ r, owner, categoryId, products }: { r: Data["rows"][number]; owner: string; categoryId: string; products: Prod[] }) {
  const { run, pending } = useRun();
  const [edit, setEdit] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [soldOpen, setSoldOpen] = useState(false);
  const [price, setPrice] = useState("");
  const [channel, setChannel] = useState<"KOCA" | "賣貨便">("KOCA");
  const [refundOpen, setRefundOpen] = useState(false);
  const [refund, setRefund] = useState("");
  const cutSel = () =>
    run(() => cutLedgerAction({ owner, items: chosen.map((i) => ({ batchItemId: i.id, qty: i.qty })) }), {
      success: `${chosen.map((i) => i.name).join("、")} 記成沒買到`,
      onOk: () => {
        setEdit(false);
        setSel(new Set());
      },
    });
  const chosen = r.items.filter((i) => sel.has(i.id));
  const LABEL = { hand: "在手上", koca: "KOCA 上架", myship: "賣貨便上架", sold: "已賣掉" } as const;
  const qtyFor = (i: (typeof r.items)[number], to: keyof typeof LABEL) =>
    to === "hand" ? i.koca + i.myship + i.sold || i.qty : Math.max(1, i.qty - i.sold - (to === "koca" ? i.koca : to === "myship" ? i.myship : 0));
  const apply = (to: keyof typeof LABEL, p: number | null) =>
    run(() => setLedgerStatusAction({ owner, categoryId, to, price: p, channel: to === "sold" ? channel : null, items: chosen.map((i) => ({ batchItemId: i.id, productId: i.productId, qty: qtyFor(i, to) })) }), {
      success: `${chosen.map((i) => i.name).join("、")} 改成${LABEL[to]}`,
      onOk: () => {
        setEdit(false);
        setSel(new Set());
        setSoldOpen(false);
      },
    });
  return (
    <div className={`border-t border-line-2 px-3 py-2.5 first:border-t-0 ${edit ? "rounded-xl bg-ai-soft/40 outline-2 outline-ai" : ""}`}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[15.5px] font-bold">{r.agent}</span>
        {!edit && <button type="button" className="min-h-8 rounded-lg border border-line bg-card px-2.5 text-[13px] text-ai" onClick={() => setEdit(true)} aria-label={`改 ${r.agent}`}>改</button>}
      </div>
      {!edit ? (
        <div className="mt-1 flex flex-wrap gap-1 text-[13.5px] leading-7">
          {r.items.map((i) => (
            <span key={i.id} className={`rounded-md border px-1.5 ${i.sold >= i.qty ? "border-transparent bg-good-soft text-good" : i.koca + i.myship + i.sold >= i.qty ? "border-transparent bg-line-2 text-ink-2" : "border-line"}`}>
              {i.name}{i.qty > 1 ? `×${i.qty}` : ""}
              {i.koca > 0 && <span className="ml-1 text-[11.5px] text-mute">KOCA{i.qty > 1 ? ` ${i.koca}` : ""}</span>}
              {i.myship > 0 && <span className="ml-1 text-[11.5px] text-mute">賣貨便{i.qty > 1 ? ` ${i.myship}` : ""}</span>}
              {i.sold > 0 && <span className="ml-1 text-[11.5px]">已賣{i.qty > 1 ? ` ${i.sold}` : ""}</span>}
            </span>
          ))}
          {r.cut.map((c) => (
            <span key={`c${c.id}`} className="rounded-md px-1.5 text-mute">
              <s>{c.name}{c.qty > 1 ? `×${c.qty}` : ""}</s>
              <span className="ml-1 text-[11.5px] text-bad">沒買到</span>
            </span>
          ))}
          {r.ship > 0 && <span className="rounded-md bg-ai-soft px-1.5 text-[12.5px] text-ai">賣貨便 {r.ship}</span>}
          {r.need2 && <span className="rounded-md bg-warn-soft px-1.5 text-[12.5px] text-warn">需二補</span>}
        </div>
      ) : (
        <div className="mt-1">
          {r.items.map((i) => (
            <label key={i.id} className="flex min-h-11 items-center gap-3 border-t border-line-2 text-[15px] first:border-t-0">
              <input type="checkbox" className="h-5 w-5 accent-ai" checked={sel.has(i.id)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(i.id)) n.delete(i.id); else n.add(i.id); return n; })} />
              <span className="flex-1">{i.name}{i.qty > 1 ? ` ×${i.qty}` : ""}</span>
              <span className="text-[12.5px] text-mute">{[i.sold ? `已賣 ${i.sold}` : "", i.koca ? `KOCA ${i.koca}` : "", i.myship ? `賣貨便 ${i.myship}` : ""].filter(Boolean).join("、") || "在手上"}</span>
            </label>
          ))}
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Button disabled={!chosen.length} loading={pending} onClick={() => apply("hand", null)}>在手上</Button>
            <Button disabled={!chosen.length} loading={pending} onClick={() => apply("koca", null)}>KOCA 上架</Button>
            <Button disabled={!chosen.length} loading={pending} onClick={() => apply("myship", null)}>賣貨便上架</Button>
            <Button className="order-last col-span-2 sm:col-span-4" disabled={!chosen.length} loading={pending} onClick={cutSel}><span className="text-bad">沒買到（砍單）</span></Button>
            <Button variant="primary" disabled={!chosen.length} onClick={() => { setPrice(String(products.find((p) => p.id === chosen[0]?.productId)?.salePriceTwd ?? "")); setChannel(chosen.some((i) => i.myship > 0) && !chosen.some((i) => i.koca > 0) ? "賣貨便" : "KOCA"); setSoldOpen(true); }}>已賣掉</Button>
          </div>
          {r.cut.length > 0 && (
            <div className="mt-2 space-y-1 text-[13.5px]">
              {r.cut.map((c) => (
                <div key={c.id} className="flex min-h-10 items-center justify-between gap-2">
                  <span className="text-mute"><s>{c.name} ×{c.qty}</s> 沒買到</span>
                  <Button small loading={pending} onClick={() => run(() => uncutLedgerAction([{ batchItemId: c.id, qty: c.qty }]), { success: `${c.name} 改回有買到` })}>其實有買到</Button>
                </div>
              ))}
            </div>
          )}
          <button type="button" className="mt-1 w-full py-2 text-[14px] text-ink-2" onClick={() => { setEdit(false); setSel(new Set()); }}>不改了</button>
        </div>
      )}
      <MoneyLine total={r.total} paid={r.paid} need2={r.need2} keep={r.keep} onRefund={() => { setRefund(String(r.paid - r.total)); setRefundOpen(true); }} />
      <Modal open={refundOpen} onClose={() => setRefundOpen(false)} title={`${r.agent} 退錢給你`} footer={<Button variant="primary" loading={pending} onClick={() => run(() => ledgerRefundAction({ batchId: r.id, amount: Number(refund) }), { success: "退款記好了", onOk: () => setRefundOpen(false) })}>好</Button>}>
        <label className="flex items-center gap-2 text-[14px]">
          <span className="shrink-0">退了多少</span>
          <span className="text-mute">NT$</span>
          <input className={`${inputCls} max-w-32 text-right`} inputMode="numeric" value={refund} onChange={(e) => setRefund(e.target.value.replace(/\D/g, ""))} aria-label="退款金額" />
        </label>
      </Modal>
      <Modal open={soldOpen} onClose={() => setSoldOpen(false)} title={`${chosen.map((i) => i.name).join("、")} 已賣掉`} footer={<Button variant="primary" loading={pending} onClick={() => apply("sold", price.trim() ? Number(price) : null)}>好</Button>}>
        <div className="mb-3 flex items-center gap-2 text-[14px]" role="radiogroup" aria-label="在哪賣掉">
          <span className="shrink-0">在哪賣掉</span>
          {(["KOCA", "賣貨便"] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={channel === c} onClick={() => setChannel(c)} className={`min-h-10 rounded-lg border px-3 ${channel === c ? "border-ai bg-ai-soft font-semibold text-ink" : "border-line text-ink-2"}`}>{c}</button>
          ))}
        </div>
        <label className="flex items-center gap-2 text-[14px]">
          <span className="shrink-0">每隻賣多少</span>
          <span className="text-mute">NT$</span>
          <input className={`${inputCls} max-w-32 text-right`} inputMode="numeric" value={price} onChange={(e) => setPrice(e.target.value.replace(/\D/g, ""))} />
        </label>
        <p className="mt-2 text-[12.5px] text-mute">「賺多少」會照這個價錢算這隻賺多少。</p>
      </Modal>
    </div>
  );
}

/** 單價（跟代購買的價格）：設一次，每行自動帶入 */
function PriceBar({ products }: { products: Prod[] }) {
  const { run, pending } = useRun();
  const [open, setOpen] = useState(false);
  const [v, setV] = useState<Record<string, string>>({});
  const shown = useMemo(() => products.filter((p) => p.estCostTwd != null), [products]);
  return (
    <section className="rounded-xl border border-line bg-card px-3 py-2 text-[13.5px]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-ink-2">單價（跟代購買的價格）：</span>
        {shown.length ? shown.slice(0, 8).map((p) => <span key={p.id}>{p.name} <b className="num font-semibold">{p.estCostTwd}</b></span>) : <span className="text-mute">還沒設，打的時候在角色後面寫數字也可以</span>}
        {shown.length > 8 && <span className="text-mute">…等 {shown.length} 個</span>}
        <button type="button" className="text-ai" onClick={() => { setV(Object.fromEntries(products.map((p) => [p.id, p.estCostTwd != null ? String(p.estCostTwd) : ""]))); setOpen(true); }}>改</button>
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="這系列的單價" footer={<Button variant="primary" loading={pending} onClick={() => run(() => setLedgerPricesAction(products.map((p) => ({ productId: p.id, price: v[p.id]?.trim() ? Number(v[p.id]) : null }))), { success: "單價存好了", onOk: () => setOpen(false) })}>儲存</Button>}>
        {products.length === 0 && <p className="text-[14px] text-mute">這個系列還沒有商品，記第一筆時會自動建立。</p>}
        <div className="grid gap-1.5">
          {products.map((p) => (
            <label key={p.id} className="flex items-center justify-between gap-2 text-[14px]">
              <span className="min-w-0 truncate">{p.name}</span>
              <input className={`${inputCls} max-w-28 text-right`} inputMode="numeric" value={v[p.id] ?? ""} onChange={(e) => setV({ ...v, [p.id]: e.target.value.replace(/\D/g, "") })} aria-label={`${p.name} 單價`} />
            </label>
          ))}
        </div>
      </Modal>
    </section>
  );
}
