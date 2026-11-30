// 出貨明細表：一張 A4 放 8 張（2 欄 × 4 列），放進包裹給客人核對
// 來源一：KOCA 或賣貨便匯出的訂單 Excel；來源二：APP 裡的出貨紀錄。兩邊整理成同一種格式再畫出來

export type Slip = {
  key: string;
  no: string; // 右上角的單號（#2230473 或出貨單號）
  date: string; // 11/26
  buyer: string;
  recipient: string; // 收件人（遮一個字，跟賣貨便一樣）
  store: string; // 7-11 古亭門市
  items: { name: string; qty: number }[];
  total: number | null; // 台幣
};

export const DEFAULT_NOTE = "收到後請拍照核對商品，如有缺少或問題，請於 3 天內告訴我們，謝謝你的支持！";

/** 林大宸 → 林*宸；兩個字 → 林*；已經有 * 的不動 */
export function maskName(s: string | null | undefined) {
  const v = (s ?? "").trim();
  if (!v || v.includes("*")) return v;
  const a = [...v];
  if (a.length <= 1) return v;
  if (a.length === 2) return `${a[0]}*`;
  return `${a[0]}${"*".repeat(a.length - 2)}${a[a.length - 1]}`;
}

const money = (v: unknown) => {
  if (typeof v === "number") return Math.round(v);
  const n = Number(String(v ?? "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) && String(v ?? "").trim() ? Math.round(n) : null;
};

/** 「…（選項：ANA聯名 吊娃 機長兔兔）」→「ANA聯名 吊娃 機長兔兔」；沒有選項就用整個商品名稱 */
export function itemName(raw: unknown) {
  const s = String(raw ?? "").trim();
  const m = /[（(]選項[:：]\s*([\s\S]*?)\s*[）)]\s*$/.exec(s);
  return (m ? m[1] : s).replace(/\s+/g, " ").trim();
}

/** 「7-ELEVEN 賣貨便」＋「古亭門市」→「7-11 古亭門市」 */
function storeLabel(method: unknown, place: unknown) {
  const m = String(method ?? "");
  const p = String(place ?? "").trim();
  const brand = /7-?ELEVEN|7-11|統一/i.test(m) ? "7-11" : /全家|family/i.test(m) ? "全家" : /萊爾富|hi-?life/i.test(m) ? "萊爾富" : /OK/i.test(m) ? "OK" : "";
  return [brand, p].filter(Boolean).join(" ");
}

const norm = (h: unknown) => String(h ?? "").replace(/\s+/g, "").trim();

/** 第一個符合的欄位（欄名去掉空白、換行後比對開頭） */
function findCol(head: string[], ...names: string[]) {
  for (const n of names) {
    const i = head.findIndex((h) => h === n || h.startsWith(n));
    if (i >= 0) return i;
  }
  return -1;
}

/** 「IG or Threads帳號(未留者…)：Nikkihsu」→「Nikkihsu」 */
const afterColon = (v: unknown) => {
  const t = String(v ?? "").trim();
  const i = Math.max(t.lastIndexOf("："), t.lastIndexOf(":"));
  return (i >= 0 ? t.slice(i + 1) : t).trim();
};

export type SheetKind = "KOCA" | "賣貨便";

/**
 * 讀一份匯出的訂單 Excel（每個工作表都看）：
 * - KOCA：第一列是欄名（訂單編號、商品、數量、訂單金額、買家、取貨人、取貨門市/地址、建立時間）；商品名稱取「選項：」後面
 * - 賣貨便：前面有一兩列說明，再來才是欄名（訂單編號、收件人姓名、取件地址／取件門市、商品名稱、數量、商品總額、訂購日期）
 * 同一張單的第二件以後，訂單編號那格是空的，或重複寫同一個編號
 */
export function slipsFromSheets(sheets: unknown[][][]): { slips: Slip[]; kind: SheetKind | null; error: string | null } {
  const out: Slip[] = [];
  let kind: SheetKind | null = null;
  for (const rows of sheets) {
    const hi = rows.slice(0, 10).findIndex((r) => (r ?? []).some((c) => norm(c) === "訂單編號"));
    if (hi < 0) continue;
    const head = (rows[hi] ?? []).map(norm);
    const myship = findCol(head, "取件地址", "取件門市") >= 0 || findCol(head, "收件人姓名") >= 0;
    const k: SheetKind = myship ? "賣貨便" : "KOCA";
    const c = {
      no: findCol(head, "訂單編號"),
      item: findCol(head, "商品名稱", "商品"),
      qty: findCol(head, "數量"),
      total: findCol(head, "商品總額", "訂單金額"),
      buyer: findCol(head, "買家"),
      contact: findCol(head, "回饋資訊1", "其它資訊", "其他資訊"),
      method: findCol(head, "運送方式", "配送方式"),
      who: findCol(head, "取貨人", "收件人姓名"),
      place: findCol(head, "取貨門市/地址", "取件地址", "取件門市"),
      at: findCol(head, "建立時間", "訂購日期", "買家下訂日期"),
    };
    if (c.item < 0 || c.qty < 0) continue;
    kind = kind ?? k;
    let cur: Slip | null = null;
    for (const r of rows.slice(hi + 1)) {
      if (!r) continue;
      const no = String(r[c.no] ?? "").trim();
      // 同一張單的其他商品：有的檔案訂單編號那格空白，有的（合併儲存格）會重複寫同一個編號
      const same = no ? out.find((x) => x.key === `x${k}${no}`) : null;
      if (same) cur = same;
      else if (no) {
        const d = /(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(String(r[c.at] ?? ""));
        const who = String(r[c.who] ?? "").trim();
        const buyer = (c.buyer >= 0 ? String(r[c.buyer] ?? "").trim() : "") || (c.contact >= 0 ? afterColon(r[c.contact]) : "") || who;
        cur = {
          key: `x${k}${no}`,
          no: k === "KOCA" && !no.startsWith("#") ? `#${no}` : no,
          date: d ? `${Number(d[2])}/${Number(d[3])}` : "",
          buyer,
          recipient: maskName(who),
          // 賣貨便的「配送方式」只寫「超商」，其實是 7-11
          store: myship ? ["7-11", String(r[c.place] ?? "").trim()].filter(Boolean).join(" ") : storeLabel(r[c.method], r[c.place]),
          items: [],
          total: c.total >= 0 ? money(r[c.total]) : null,
        };
        out.push(cur);
      }
      const name = itemName(r[c.item]);
      if (!cur || !name) continue;
      cur.items.push({ name, qty: Number(String(r[c.qty] ?? "").replace(/[^\d]/g, "")) || 1 });
    }
  }
  const slips = out.filter((s) => s.items.length);
  if (!kind) return { slips: [], kind: null, error: "這份檔案找不到「訂單編號」「商品」「數量」欄位，請用 KOCA 或賣貨便匯出的訂單檔" };
  return { slips, kind, error: slips.length ? null : "檔案裡沒有訂單（可能這段期間沒有要出貨的單）" };
}

/** 舊名稱：只有一個工作表時 */
export const slipsFromMyship = (rows: unknown[][]) => slipsFromSheets([rows]);

// ── 畫成 A4 圖片（150 dpi：1240 × 1754） ──
export const PAGE_W = 1240;
export const PAGE_H = 1754;
const MARGIN = 30;
const CELL_W = (PAGE_W - MARGIN * 2) / 2;
const CELL_H = (PAGE_H - MARGIN * 2) / 4;
const FONT = '"Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif';

/** 每頁最多 8 格；品項很多的佔兩格高 */
export function paginate(slips: Slip[]) {
  // 7 項以內一欄；8～12 項分兩欄；再多就佔上下兩格高（兩欄）
  const units = (s: Slip) => (s.items.length > 12 ? 2 : 1);
  const pages: { slip: Slip; col: number; row: number; span: number }[][] = [];
  let page: { slip: Slip; col: number; row: number; span: number }[] = [];
  let grid = Array.from({ length: 4 }, () => [false, false]);
  const place = (span: number) => {
    for (let row = 0; row <= 4 - span; row++)
      for (let col = 0; col < 2; col++) if ([...Array(span).keys()].every((k) => !grid[row + k][col])) return { row, col };
    return null;
  };
  for (const s of slips) {
    const span = units(s);
    let at = place(span);
    if (!at) {
      pages.push(page);
      page = [];
      grid = Array.from({ length: 4 }, () => [false, false]);
      at = place(span)!;
    }
    for (let k = 0; k < span; k++) grid[at.row + k][at.col] = true;
    page.push({ slip: s, ...at, span });
  }
  if (page.length) pages.push(page);
  return pages;
}

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number) {
  const lines: string[] = [];
  let line = "";
  for (const ch of [...text]) {
    if (ctx.measureText(line + ch).width > width && line) {
      lines.push(line);
      line = ch;
    } else line += ch;
  }
  if (line) lines.push(line);
  return lines;
}

function fit(ctx: CanvasRenderingContext2D, text: string, width: number) {
  if (ctx.measureText(text).width <= width) return text;
  let t = text;
  while (t && ctx.measureText(t + "…").width > width) t = t.slice(0, -1);
  return t + "…";
}

/** 畫一張；回傳商品表最下面的位置（單張圖用來決定高度） */
function drawSlip(ctx: CanvasRenderingContext2D, s: Slip, x: number, y: number, w: number, h: number, note: string) {
  let bottom = 0;
  const pad = 26;
  const L = x + pad;
  const R = x + w - pad;
  const ink = "#1c1f26";
  const mute = "#6b7080";
  ctx.fillStyle = ink;
  ctx.textBaseline = "alphabetic";
  // 標題列
  ctx.font = `700 26px ${FONT}`;
  ctx.textAlign = "left";
  ctx.fillText("出貨明細", L, y + pad + 24);
  ctx.font = `400 15px ${FONT}`;
  ctx.textAlign = "right";
  ctx.fillText(`${s.no}${s.date ? `　${s.date}` : ""}`, R, y + pad + 22);
  // 客人、收件人、門市
  const y2 = y + pad + 64;
  ctx.textAlign = "left";
  ctx.font = `700 24px ${FONT}`;
  const buyer = fit(ctx, s.buyer || "（沒有名字）", (R - L) * 0.45);
  ctx.fillText(buyer, L, y2);
  const bw = ctx.measureText(buyer).width;
  ctx.font = `400 15px ${FONT}`;
  if (s.recipient) ctx.fillText(`收件人 ${s.recipient}`, L + bw + 14, y2);
  ctx.textAlign = "right";
  ctx.fillText(fit(ctx, s.store, (R - L) * 0.4), R, y2);
  ctx.fillRect(L, y2 + 10, R - L, 2);

  // 商品表（多的分兩欄）
  const two = s.items.length > 7;
  const colGap = 24;
  const colW = two ? (R - L - colGap) / 2 : R - L;
  const fs = two ? 13 : 15;
  const rowH = two ? 26 : 30;
  const headY = y2 + 36;
  const box = two ? 13 : 15;
  const qtyW = two ? 30 : 40;
  const chkW = two ? 32 : 40;
  const foot = y + h - pad - 52;
  const cols = two ? 2 : 1;
  const per = Math.ceil(s.items.length / cols);
  for (let ci = 0; ci < cols; ci++) {
    const cx = L + ci * (colW + colGap);
    const right = cx + colW;
    const nameW = colW - qtyW - chkW * 2 - 8;
    ctx.font = `700 ${fs - 1}px ${FONT}`;
    ctx.fillStyle = ink;
    ctx.textAlign = "left";
    ctx.fillText("商品", cx, headY);
    ctx.textAlign = "center";
    ctx.fillText("數量", right - chkW * 2 - qtyW / 2, headY);
    ctx.fillText("賣家", right - chkW * 1.5, headY);
    ctx.fillText("買家", right - chkW / 2, headY);
    ctx.fillRect(cx, headY + 8, colW, 1.5);
    let ry = headY + 8;
    for (const it of s.items.slice(ci * per, ci * per + per)) {
      ctx.font = `400 ${fs}px ${FONT}`;
      ctx.textAlign = "left";
      const lines = wrap(ctx, it.name, nameW).slice(0, 2);
      const hh = Math.max(rowH, lines.length * (fs + 4) + 10);
      if (ry + hh + rowH > foot) {
        ctx.fillStyle = mute;
        ctx.fillText("…還有其他商品，請看訂單", cx, ry + fs + 8);
        ctx.fillStyle = ink;
        break;
      }
      lines.forEach((ln, i) => ctx.fillText(ln, cx, ry + (hh - lines.length * (fs + 4)) / 2 + (i + 1) * (fs + 4) - 3));
      const mid = ry + hh / 2;
      ctx.textAlign = "center";
      ctx.fillText(String(it.qty), right - chkW * 2 - qtyW / 2, mid + fs / 2 - 2);
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = ink;
      for (const k of [1.5, 0.5]) ctx.strokeRect(right - chkW * k - box / 2, mid - box / 2, box, box);
      ry += hh;
      bottom = Math.max(bottom, ry);
      ctx.fillStyle = "#d6d8de";
      ctx.fillRect(cx, ry, colW, 1);
      ctx.fillStyle = ink;
    }
  }

  // 合計＋提醒
  ctx.fillStyle = ink;
  ctx.fillRect(L, foot, R - L, 1.5);
  const qty = s.items.reduce((a, i) => a + i.qty, 0);
  ctx.textAlign = "left";
  ctx.font = `400 16px ${FONT}`;
  ctx.fillText(`共 ${s.items.length} 項　${qty} 件`, L, foot + 26);
  if (s.total != null) {
    ctx.textAlign = "right";
    ctx.font = `700 21px ${FONT}`;
    ctx.fillText(`NT$${s.total.toLocaleString("en-US")}`, R, foot + 27);
  }
  if (note.trim()) {
    ctx.textAlign = "left";
    ctx.font = `400 12px ${FONT}`;
    ctx.fillStyle = ink;
    ctx.fillText(fit(ctx, note.trim(), R - L), L, foot + 48);
  }
  return bottom - y;
}

/** 畫一頁（白底、虛線裁切線） */
export function drawPage(canvas: HTMLCanvasElement, page: ReturnType<typeof paginate>[number], note: string) {
  canvas.width = PAGE_W;
  canvas.height = PAGE_H;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  // 裁切線
  ctx.strokeStyle = "#9aa0ad";
  ctx.lineWidth = 1;
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  ctx.moveTo(PAGE_W / 2, MARGIN);
  ctx.lineTo(PAGE_W / 2, PAGE_H - MARGIN);
  for (let r = 1; r < 4; r++) {
    const covered = page.filter((p) => p.span === 2 && p.row === r - 1).map((p) => p.col);
    for (let c = 0; c < 2; c++) {
      if (covered.includes(c)) continue;
      ctx.moveTo(MARGIN + c * CELL_W, MARGIN + r * CELL_H);
      ctx.lineTo(MARGIN + (c + 1) * CELL_W, MARGIN + r * CELL_H);
    }
  }
  ctx.stroke();
  ctx.setLineDash([]);
  for (const p of page) drawSlip(ctx, p.slip, MARGIN + p.col * CELL_W, MARGIN + p.row * CELL_H, CELL_W, CELL_H * p.span, note);
}

/** 單張明細（截圖、傳給客人用）：畫成兩倍清晰度 */
export function drawOne(canvas: HTMLCanvasElement, slip: Slip, note: string) {
  // 高度照內容：商品少的不留一大片空白，多的也不會被截掉
  const w = CELL_W;
  const probe = document.createElement("canvas");
  probe.width = w;
  probe.height = 4000;
  const used = drawSlip(probe.getContext("2d")!, slip, 0, 0, w, 4000, note);
  const h = Math.max(300, Math.ceil(used + 26 + 52 + 40));
  canvas.width = w * 2;
  canvas.height = h * 2;
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  drawSlip(ctx, slip, 0, 0, w, h, note);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}
