// LINE 記帳機器人的接收網址（Webhook）：不靠登入，只認 LINE 的簽章
// 金鑰只放伺服器環境變數：LINE_BOT_CHANNEL_SECRET、LINE_BOT_ACCESS_TOKEN
import { tx } from "@/server/db";
import { appUrl } from "@/server/line";
import { handleEvent, toLine, verifyLineSignature, type BotMessage } from "@/server/services/linebot";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const env = () => ({ secret: (process.env.LINE_BOT_CHANNEL_SECRET || "").trim(), token: (process.env.LINE_BOT_ACCESS_TOKEN || "").trim() });

type LineEvent = {
  type: string;
  replyToken?: string;
  webhookEventId?: string;
  deliveryContext?: { isRedelivery?: boolean };
  source?: { type?: string; userId?: string };
  message?: { type: string; text?: string };
  postback?: { data?: string };
};

async function reply(token: string, replyToken: string, msgs: BotMessage[]) {
  const r = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ replyToken, messages: msgs.slice(0, 5).map(toLine) }),
    cache: "no-store",
  });
  if (!r.ok) console.error("[line-bot reply]", r.status);
}

async function profileName(token: string, userId: string) {
  try {
    const r = await fetch(`https://api.line.me/v2/bot/profile/${encodeURIComponent(userId)}`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    if (!r.ok) return null;
    return String(((await r.json()) as { displayName?: string }).displayName ?? "").slice(0, 40) || null;
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  const { secret, token } = env();
  if (!secret || !token) return Response.json({ error: "還沒設定" }, { status: 503 });
  const body = await req.text();
  if (!verifyLineSignature(secret, body, req.headers.get("x-line-signature"))) return Response.json({ error: "簽章不正確" }, { status: 401 });
  let events: LineEvent[] = [];
  try {
    events = ((JSON.parse(body) as { events?: LineEvent[] }).events ?? []).slice(0, 20);
  } catch {
    return Response.json({ error: "格式不正確" }, { status: 400 });
  }
  for (const e of events) {
    // 只理一對一聊天的文字和按鈕
    const userId = e.source?.type === "user" ? e.source.userId : undefined;
    if (!userId || !e.replyToken) continue;
    const text = e.type === "message" && e.message?.type === "text" ? e.message.text : undefined;
    const postback = e.type === "postback" ? e.postback?.data : undefined;
    if (!text && !postback) continue;
    try {
      const displayName = text && /^綁定/.test(text.trim()) ? await profileName(token, userId) : null;
      const msgs = await tx((t) => handleEvent(t, { lineUserId: userId, eventId: e.webhookEventId ?? e.replyToken!, text, postback, displayName }, appUrl()), { timeout: 50_000 });
      if (msgs?.length) await reply(token, e.replyToken, msgs);
    } catch (err) {
      console.error("[line-bot]", err);
      await reply(token, e.replyToken, [{ text: "系統出了點問題，這筆沒有記到。請稍後再傳一次。" }]).catch(() => {});
    }
  }
  return Response.json({ ok: true });
}
