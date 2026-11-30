"use client";
// 出貨明細表：選來源（APP 的出貨紀錄／匯入賣貨便 Excel）→ 勾要印的 → 列印或存成圖片
import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_NOTE, drawOne, drawPage, paginate, slipsFromSheets, type Slip } from "@/lib/slips";
import { Button, inputCls } from "@/components/client";

const NOTE_KEY = "dg_slip_note";

export function SlipsView({ appSlips, date }: { appSlips: Slip[]; date: string }) {
  const [src, setSrc] = useState<"app" | "excel">(appSlips.length ? "app" : "excel");
  const [xl, setXl] = useState<{ name: string; slips: Slip[]; kind: string | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [note, setNote] = useState(DEFAULT_NOTE);
  useEffect(() => {
    try {
      const v = localStorage.getItem(NOTE_KEY);
      if (v !== null) setNote(v);
    } catch {}
  }, []);
  const saveNote = (v: string) => {
    setNote(v);
    try {
      localStorage.setItem(NOTE_KEY, v);
    } catch {}
  };

  const all = src === "app" ? appSlips : (xl?.slips ?? []);
  const chosen = all.filter((s) => !off.has(s.key));
  const pages = useMemo(() => paginate(chosen), [chosen]);
  const [imgs, setImgs] = useState<string[]>([]);
  // 看法：整頁（一張 A4 八張，列印用）／一張一張（截圖、分享到相簿或傳給客人用）
  const [mode, setMode] = useState<"page" | "one">("one");
  const [ones, setOnes] = useState<{ key: string; buyer: string; url: string }[]>([]);
  const cv = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    let alive = true;
    // 等字型載好再畫，不然中文會用到備用字型
    (document.fonts?.ready ?? Promise.resolve()).then(() => {
      if (!alive) return;
      const c = cv.current ?? (cv.current = document.createElement("canvas"));
      setImgs(pages.map((p) => (drawPage(c, p, note), c.toDataURL("image/png"))));
      setOnes(chosen.map((s) => (drawOne(c, s, note), { key: s.key, buyer: s.buyer, url: c.toDataURL("image/png") })));
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, note]);

  const readFile = async (f: File) => {
    setErr(null);
    try {
      const XLSX = await import("@e965/xlsx");
      const wb = XLSX.read(await f.arrayBuffer(), { type: "array" });
      // 每個工作表都讀（賣貨便會分「非訂單匯入」「訂單匯入」兩個）
      // 賣貨便的檔案記錄的範圍會少算（只到欄名那列），照實際有內容的格子重算一次
      const fixRef = (ws: (typeof wb.Sheets)[string]) => {
        let maxR = 0, maxC = 0;
        for (const k of Object.keys(ws)) {
          if (k.startsWith("!")) continue;
          const a = XLSX.utils.decode_cell(k);
          if (a.r > maxR) maxR = a.r;
          if (a.c > maxC) maxC = a.c;
        }
        ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } });
        return ws;
      };
      const sheets = wb.SheetNames.map((n) => XLSX.utils.sheet_to_json<unknown[]>(fixRef(wb.Sheets[n]), { header: 1, raw: false, defval: null }));
      const r = slipsFromSheets(sheets);
      if (r.error) setErr(r.error);
      setXl({ name: f.name, slips: r.slips, kind: r.kind });
      setOff(new Set());
    } catch {
      setErr("讀不了這個檔案，請用 KOCA 或賣貨便匯出的 Excel 檔");
    }
  };


  const fileName = (extra: string) => `出貨明細-${src === "app" ? date : (xl?.name.replace(/\.[^.]+$/, "") ?? "excel")}${extra}.png`;
  const toFile = async (url: string, name: string) => new File([await (await fetch(url)).blob()], name, { type: "image/png" });
  const save = (url: string, name: string) => {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
  };
  // 分享：手機會跳出分享選單，可以「儲存影像」存到相簿，或直接傳 LINE；不支援的（電腦）就直接下載
  const share = async (list: { url: string; name: string }[]) => {
    try {
      const files = await Promise.all(list.map((x) => toFile(x.url, x.name)));
      if (navigator.canShare?.({ files })) {
        await navigator.share({ files });
        return;
      }
    } catch (e) {
      if ((e as Error)?.name === "AbortError") return;
    }
    list.forEach((x) => save(x.url, x.name));
  };
  const oneName = (o: { buyer: string }, i: number) => fileName(`-${i + 1}-${o.buyer.replace(/[\\/:*?"<>|]/g, "")}`);

  // 列印：另外開一個只有這幾張圖的頁面來印（不會印到選單、按鈕），一張 A4 一頁
  const print = () => {
    const fr = document.createElement("iframe");
    fr.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
    document.body.appendChild(fr);
    const doc = fr.contentDocument!;
    doc.open();
    doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>出貨明細</title><style>@page{size:A4;margin:0}html,body{margin:0}img{display:block;width:210mm;height:297mm;page-break-after:always}img:last-child{page-break-after:auto}</style></head><body>${imgs.map((u) => `<img src="${u}">`).join("")}</body></html>`);
    doc.close();
    const go = () => {
      fr.contentWindow?.focus();
      fr.contentWindow?.print();
      setTimeout(() => fr.remove(), 60_000);
    };
    const pics = [...doc.images];
    Promise.all(pics.map((im) => (im.complete ? Promise.resolve() : new Promise((r) => (im.onload = im.onerror = r))))).then(go);
  };

  const tab = (k: "app" | "excel", label: string) => (
    <button type="button" onClick={() => { setSrc(k); setOff(new Set()); }} aria-pressed={src === k} className={`flex min-h-10 items-center rounded-full border px-4 text-[14px] ${src === k ? "border-ai bg-ai font-medium text-on-fill" : "border-line bg-card text-ink-2"}`}>{label}</button>
  );

  return (
    <div className="space-y-3">
      <div className="no-print flex flex-wrap gap-2">
        {tab("app", "APP 的出貨")}
        {tab("excel", "匯入 Excel（KOCA／賣貨便）")}
      </div>

      <div className="no-print rounded-xl border border-line bg-card p-3">
        {src === "app" ? (
          <form className="flex flex-wrap items-center gap-2 text-[14px]">
            <label className="flex items-center gap-2">
              <span className="shrink-0">出貨日期</span>
              <input type="date" name="date" defaultValue={date} className={`${inputCls} w-44`} />
            </label>
            <Button small type="submit">查看</Button>
            <span className="text-[13px] text-mute">這天在 APP 按出貨的（現貨出售不算），共 {appSlips.length} 張</span>
          </form>
        ) : (
          <div className="grid gap-1.5">
            <label className="flex flex-wrap items-center gap-2 text-[14px]">
              <span className="shrink-0 font-medium">訂單 Excel</span>
              <input type="file" accept=".xlsx,.xls,.csv" onChange={(e) => e.target.files?.[0] && readFile(e.target.files[0])} data-testid="slip-file" />
            </label>
            <p className="text-[12.5px] text-mute">KOCA 或賣貨便後台匯出的訂單 Excel 都可以，會自動認是哪一種。只用來印明細，不會存進 APP。</p>
            {xl && !err && <p className="text-[13px] text-good">{xl.kind ? `${xl.kind}　` : ""}{xl.name}：讀到 {xl.slips.length} 張訂單</p>}
            {err && <p className="text-[13px] text-bad" role="alert">{err}</p>}
          </div>
        )}
      </div>

      {all.length > 0 && (
        <div className="no-print rounded-xl border border-line bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 text-[14px]">
            <span>要印哪幾張（已選 {chosen.length}／{all.length}）</span>
            <span className="flex gap-3">
              <button type="button" className="text-ai" onClick={() => setOff(new Set())}>全選</button>
              <button type="button" className="text-ai" onClick={() => setOff(new Set(all.map((s) => s.key)))}>全不選</button>
            </span>
          </div>
          <ul className="max-h-64 divide-y divide-line-2 overflow-y-auto">
            {all.map((s) => (
              <li key={s.key}>
                <label className="flex min-h-11 items-center gap-3 px-3 py-1.5 text-[14px]">
                  <input type="checkbox" className="h-5 w-5 accent-ai" checked={!off.has(s.key)} onChange={() => setOff((o) => { const n = new Set(o); if (n.has(s.key)) n.delete(s.key); else n.add(s.key); return n; })} />
                  <span className="min-w-0 flex-1 truncate"><b className="font-medium">{s.buyer}</b> <span className="text-mute">{s.items.length} 項 {s.items.reduce((a, i) => a + i.qty, 0)} 件</span></span>
                  <span className="num shrink-0 text-mute">{s.no}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}

      {all.length > 0 && (
        <div className="no-print flex flex-wrap items-center gap-2">
          <Button variant="primary" disabled={!imgs.length} onClick={print}>列印（{imgs.length} 頁 A4）</Button>
          <Button disabled={!ones.length} onClick={() => (mode === "one" ? share(ones.map((o, i) => ({ url: o.url, name: oneName(o, i) }))) : share(imgs.map((u, i) => ({ url: u, name: fileName(imgs.length > 1 ? `-第${i + 1}頁` : "") }))))}>{mode === "one" ? `全部分享／存相片（${ones.length} 張）` : `全部分享／存相片（${imgs.length} 頁）`}</Button>
          <label className="flex min-w-0 flex-1 items-center gap-2 text-[13px]">
            <span className="shrink-0 text-mute">底部提醒</span>
            <input className={`${inputCls} min-w-0 text-[13px]`} value={note} onChange={(e) => saveNote(e.target.value)} aria-label="底部提醒文字" />
          </label>
        </div>
      )}
      {src === "app" && !appSlips.length && <p className="text-[14px] text-mute">這天沒有在 APP 按出貨的。可以換日期，或改用「匯入 Excel」。</p>}

      {all.length > 0 && (
        <div className="no-print flex flex-wrap items-center gap-2 text-[14px]">
          <span className="text-mute">預覽</span>
          {([["one", "一張一張（截圖、傳給客人）"], ["page", "整頁 A4（列印）"]] as const).map(([k, l]) => (
            <button key={k} type="button" aria-pressed={mode === k} onClick={() => setMode(k)} className={`flex min-h-9 items-center rounded-full border px-3 text-[13.5px] ${mode === k ? "border-ai bg-ai-soft font-medium text-ink" : "border-line bg-card text-ink-2"}`}>{l}</button>
          ))}
        </div>
      )}
      {/* 預覽：畫面上看的、分享的、列印的都是同一張圖；可以直接截圖 */}
      {mode === "one" ? (
        <div className="grid gap-4 md:grid-cols-2" data-testid="slip-ones">
          {ones.map((o, i) => (
            <figure key={o.key} className="grid gap-1.5">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={o.url} alt={`${o.buyer} 的出貨明細`} className="w-full rounded-lg border border-line bg-white" />
              <div className="flex justify-end">
                <Button small onClick={() => share([{ url: o.url, name: oneName(o, i) }])}>分享／存相片</Button>
              </div>
            </figure>
          ))}
        </div>
      ) : (
        <div className="slip-pages grid gap-3" data-testid="slip-pages">
          {imgs.map((u, i) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={i} src={u} alt={`出貨明細第 ${i + 1} 頁`} className="slip-page mx-auto w-full max-w-[720px] border border-line bg-white" />
          ))}
        </div>
      )}
    </div>
  );
}
