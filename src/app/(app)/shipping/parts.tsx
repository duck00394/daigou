"use client";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { Button, Modal, TextField, useRun, useIdemKey, notify, DateTimeField } from "@/components/client";
import { createShipmentAction, switchShipmentOwnerAction, updateShipmentAction } from "@/actions/ops";
import { Choice } from "@/components/choice";
import { bulkFlagsAction } from "@/actions/orders";
import { toDateTimeInput } from "@/lib/labels";

export type ShipItem = { id: string; orderNo: string; orderId: string; name: string; spec: string | null; pending: number; reserved: number; packFlag: string; reservedBy?: string; ownerKey?: string | null; shippable?: number; wholeOrder?: boolean }; // shippable＝出貨排程算出來現在可以出幾件
type Op = { id: string; name: string };
const ownerOpts = (operators: Op[]) => [...operators.map((o) => ({ value: o.id, label: o.name })), { value: "joint", label: "合資的" }, { value: "none", label: "未指定的" }];

/**
 * 出貨：預設這位客人可以出的全部一起寄，不用一件一件勾
 * 某件要晚點寄才按「延後寄」（這次不寄，留著下次）；按錯可以「改回一起寄」
 */
function ShipDefer({ name, can, pending, deferred, onToggle }: { name: string; can: number; pending: number; deferred: boolean; onToggle: () => void }) {
  if (can <= 0) return <span className="text-[13px] text-mute">還沒到<span className="sr-only" data-k="can">0</span></span>;
  return (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      <span className={deferred ? "text-mute" : ""}>
        <b className="num font-medium" data-k="can">{can}</b> 件{pending > can && <span className="ml-1 text-[12px] text-mute">（還差 {pending - can} 件沒到）</span>}
      </span>
      <button type="button" onClick={onToggle} aria-pressed={deferred} aria-label={`${name} ${deferred ? "改回一起寄" : "延後寄"}`} className={`min-h-9 rounded-lg border px-2.5 text-[13px] ${deferred ? "border-warn bg-warn-soft text-warn" : "border-line bg-card text-ink-2 hover:bg-line-2"}`}>
        {deferred ? "延後寄（改回）" : "延後寄"}
      </button>
    </div>
  );
}

// ── 「出貨全部」：頁面上每位客人到了的貨一次出（按了「延後寄」的不出） ──
type Shipper = { name: string; count: number; ship: () => Promise<string | null> };
const shippers = new Map<string, Shipper>();
const subs = new Set<() => void>();
let snap: Shipper[] = [];
const emit = () => {
  snap = [...shippers.values()];
  subs.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

/** 頁面最上面的大按鈕：一次出全部；配送方式用客人預設的、出貨時間是現在 */
export function ShipAllButton() {
  const list = useSyncExternalStore(subscribe, () => snap, () => snap);
  const ready = list.filter((x) => x.count > 0);
  const total = ready.reduce((a, x) => a + x.count, 0);
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  if (!ready.length) return null;
  return (
    <Button
      variant="primary"
      loading={busy}
      data-testid="ship-all"
      onClick={async () => {
        setBusy(true);
        const bad: string[] = [];
        let ok = 0;
        for (const x of ready) {
          const err = await x.ship();
          if (err) bad.push(`${x.name}：${err}`);
          else ok++;
        }
        setBusy(false);
        notify(bad.length ? `出了 ${ok} 位，${bad.length} 位沒出：${bad.join("；")}` : `已出貨 ${ok} 位客人、${total} 件`);
        router.refresh();
      }}
    >
      出貨全部（{ready.length} 位、{total} 件）
    </Button>
  );
}

/** 一位買家的待出貨商品：勾選、填數量、建立出貨單（支援部分出貨） */
export function BuyerShipCard({ buyerId, buyerName, defaultMethod, items, available, operators = [] }: { buyerId: string; buyerName: string; defaultMethod: string | null; items: ShipItem[]; available: Record<string, number>; operators?: Op[] }) {
  // 誰出的貨（扣誰的庫存）：空白＝照已保留的，不夠的先扣先買進的
  // 預訂記了跟誰訂的（而且都一樣）就預設扣他的
  // 預設不指定：照已保留的、不夠的從「跟誰訂的」那個人的貨依批次進貨先後（FIFO）保留（沒記跟誰訂的才誰的都可以）；要改扣誰的庫存再手動選
  const [owner, setOwner] = useState("");
  const ownerLabel = ownerOpts(operators).find((o) => o.value === owner)?.label.replace(/的$/, "") ?? "";
  const canOf = (i: ShipItem) => i.shippable ?? i.reserved;
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(items.map((i) => [i.id, canOf(i) > 0 ? String(Math.min(canOf(i), i.pending)) : ""])));
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ method: defaultMethod ?? "", tracking: "", shippedAt: toDateTimeInput(new Date()), note: "" });
  const [auto, setAuto] = useState(false);
  const { run, pending } = useRun();
  const idem = useIdemKey();
  const lines = useMemo(() => items.map((i) => ({ i, q: Number(qty[i.id] || 0) })).filter((x) => x.q > 0), [items, qty]);
  // 排程算得出來的件數內：自動從可用庫存保留（FIFO），不用另外勾；超過的（會用到排在前面客人的貨）才要確認
  const needsAuto = lines.some((x) => x.q > canOf(x.i));
  const autoNeeded = lines.some((x) => x.q > x.i.reserved);
  const total = lines.reduce((s, x) => s + x.q, 0);
  // 登記給「出貨全部」用：只出「可出」以內的（不會動到排在前面客人的貨）
  useEffect(() => {
    const safe = lines.filter((x) => x.q <= canOf(x.i));
    shippers.set(buyerId, {
      name: buyerName,
      count: safe.reduce((a, x) => a + x.q, 0),
      ship: async () => {
        const r = await createShipmentAction({ buyerId, method: defaultMethod || null, trackingNo: null, shippedAt: toDateTimeInput(new Date()), note: null, items: safe.map((x) => ({ orderItemId: x.i.id, qty: x.q })), autoReserve: safe.some((x) => x.q > x.i.reserved), dedupeKey: idem.key, owner: null });
        if (r.ok) idem.renew();
        return r.ok ? null : r.error;
      },
    });
    emit();
    return () => {
      shippers.delete(buyerId);
      emit();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, buyerId, buyerName, defaultMethod, idem.key]);
  return (
    <div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[12px] text-mute">
            <th className="py-1 font-normal">商品／訂單</th>
            <th className="text-right font-normal" title="已到貨、排給這一項可以出的數量（先下單的先分）">這次寄</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} className="border-t border-line-2">
              <td className="py-1.5 pr-2">
                {i.name}
                {i.spec && <span className="text-[12px] text-mute">｜{i.spec}</span>}
                {i.packFlag !== "NONE" && <span className="ml-1 text-[12px] text-info">（{i.packFlag === "READY" ? "已備妥" : "備貨中"}）</span>}
                {/* 訂單編號放在商品下面：手機上不用多擠一欄 */}
                <div className="num mt-0.5 flex flex-wrap items-center gap-1 text-[12.5px]"><a href={`/orders/${i.orderId}`} className="whitespace-nowrap text-ai hover:underline">{i.orderNo}</a>{i.wholeOrder && <span className="inline-block rounded-full bg-good-soft px-1.5 text-[11px] whitespace-nowrap text-good" data-testid="whole-order">整張可出</span>}</div>
                {i.reservedBy && <div className="text-[12px] text-mute" data-testid="reserved-by">保留的是：{i.reservedBy}</div>}
              </td>

              <td className="text-right">
                <ShipDefer name={i.name} can={Math.min(canOf(i), i.pending)} pending={i.pending} deferred={!qty[i.id] && canOf(i) > 0} onToggle={() => setQty({ ...qty, [i.id]: qty[i.id] ? "" : String(Math.min(canOf(i), i.pending)) })} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button disabled={total === 0} onClick={() => setOpen(true)}>出貨 {total} 件</Button>
        <Button small loading={pending} onClick={() => run(() => bulkFlagsAction(items.map((i) => i.id), { packFlag: "PREPARING" }), { success: "已標記備貨中" })}>標記備貨中</Button>
        <Button small loading={pending} onClick={() => run(() => bulkFlagsAction(items.filter((i) => canOf(i) > 0).map((i) => i.id), { packFlag: "READY" }), { success: "已標記已備妥" })}>標記已備妥</Button>
        <a href={`/shipping/pack?buyerId=${buyerId}`} target="_blank" rel="noopener" className="self-center text-[13px] text-ai hover:underline">包貨核對清單</a>
      </div>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={`出貨給 ${buyerName}`}
        footer={
          <Button
            variant="primary"
            loading={pending}
            disabled={needsAuto && !auto}
            onClick={() => {
              for (const x of lines) {
                if (!Number.isInteger(x.q) || x.q > x.i.pending) return notify(`「${x.i.name}」最多只能出貨 ${x.i.pending} 件`);
              }
              run(
                () => createShipmentAction({ buyerId, method: f.method || null, trackingNo: f.tracking || null, shippedAt: f.shippedAt, note: f.note || null, items: lines.map((x) => ({ orderItemId: x.i.id, qty: x.q })), autoReserve: autoNeeded && (!needsAuto || auto), dedupeKey: idem.key, owner: owner || null }),
                { success: (d) => (d.duplicated ? `此筆出貨已完成（${d.shipmentNo}），沒有重複出貨` : `已建立出貨單 ${d.shipmentNo}`), onOk: () => { idem.renew(); setOpen(false); } },
              );
            }}
          >
            確認出貨
          </Button>
        }
      >
        <ul className="mb-3 space-y-0.5 text-sm">
          {lines.map((x) => <li key={x.i.id}>{x.i.name} × <b className="num">{x.q}</b>（{x.i.orderNo}）</li>)}
        </ul>
        {operators.length > 0 && (
          <Choice
            className="mb-3"
            label="誰出的貨（扣誰的庫存）"
            value={owner}
            onChange={setOwner}
            options={[{ value: "", label: "照已保留的（不換）" }, ...ownerOpts(operators)]}
            hint={owner ? `已保留的會換成${ownerLabel}的貨，${ownerLabel}的不夠會擋下來。` : "沒選：照已保留的，不夠的扣這張單「跟誰訂的」那個人的貨（各賣各的）。選了人，就改扣那個人的庫存。"}
          />
        )}
        {needsAuto && (
          <div className="mb-3 rounded-lg bg-warn-soft px-3 py-2 text-sm">
            <p>有商品的出貨數量超過「可出」：多的會用到排在前面、比較早下單的客人的貨。</p>
            <label className="mt-1 flex items-center gap-2">
              <input type="checkbox" className="h-4 w-4" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
              確定先給這位客人（從{owner ? `${ownerLabel}的` : ""}可用庫存保留；可用：{lines.filter((x) => x.q > canOf(x.i)).map((x) => `${x.i.name} ${available[x.i.id] ?? 0} 件`).join("、")}）
            </label>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label="配送方式" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} placeholder="例：7-11 店到店" />
          <TextField label="物流單號" value={f.tracking} onChange={(e) => setF({ ...f, tracking: e.target.value })} />
          <DateTimeField label="出貨時間" value={f.shippedAt} onChange={(v) => setF({ ...f, shippedAt: v })} />
          <TextField label="備註" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        </div>
        <p className="mt-3 text-[12px] text-mute">只會出貨上面列出的數量，其餘商品維持待出貨。重複送出不會重複扣庫存。</p>
      </Modal>
    </div>
  );
}

export function ShipmentEdit({ id, method, tracking, delivered }: { id: string; method: string | null; tracking: string | null; delivered: boolean }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ method: method ?? "", tracking: tracking ?? "" });
  const { run, pending } = useRun();
  return (
    <div className="flex flex-wrap gap-1">
      <Button small onClick={() => setOpen(true)}>修改</Button>
      <Button small variant="ghost" loading={pending} onClick={() => run(() => updateShipmentAction(id, { delivered: !delivered }), { success: delivered ? "已改回已出貨" : "已標記送達" })}>
        {delivered ? "改回已出貨" : "標記已送達"}
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="修改出貨資料" footer={<Button variant="primary" loading={pending} onClick={() => run(() => updateShipmentAction(id, { method: f.method, trackingNo: f.tracking }), { success: "已儲存", onOk: () => setOpen(false) })}>儲存</Button>}>
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label="配送方式" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} />
          <TextField label="物流單號" value={f.tracking} onChange={(e) => setF({ ...f, tracking: e.target.value })} />
        </div>
      </Modal>
    </div>
  );
}

/** 改出貨人：已經出貨的這張，換成扣另一個人的庫存（出貨單件數、收款不變） */
export function ShipOwnerButton({ id, now, operators }: { id: string; now: string; operators: Op[] }) {
  const [open, setOpen] = useState(false);
  const [owner, setOwner] = useState("");
  const { run, pending } = useRun();
  if (!operators.length) return null;
  return (
    <>
      <Button small onClick={() => { setOwner(""); setOpen(true); }}>改出貨人</Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="改出貨人"
        footer={<Button variant="primary" loading={pending} disabled={!owner} onClick={() => run(() => switchShipmentOwnerAction(id, owner), { success: (d) => (d.moved ? `已改成${d.name}出貨（換了 ${d.moved} 件）` : `本來就是${d.name}的，不用換`), onOk: () => setOpen(false) })}>確認更改</Button>}
      >
        <p className="mb-3 text-[14px]">現在扣的是：<b>{now || "無"}</b></p>
        <Choice label="改成誰出的貨（扣誰的庫存）" value={owner} onChange={setOwner} placeholder="選一個人" options={ownerOpts(operators)} />
        <p className="mt-2 text-[12px] text-mute">原本扣到的貨會退回原本那個人的庫存，改扣新選的人。出貨件數、收款不變；成本和「誰賺多少」會跟著重新算。新選的人庫存不夠會擋下來，什麼都不改。</p>
      </Modal>
    </>
  );
}
