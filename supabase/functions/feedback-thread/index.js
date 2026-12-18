import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false, autoRefreshToken: false }
});
const bucket = db.storage.from("feedback-attachments");
const maxImageBytes = 200 * 1024;
const maxRequestBytes = 850_000;
const uid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const attachmentFields = "id,message_id,expires_at,state";

function requireData({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

async function readPayload(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("缺少请求内容");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxRequestBytes) {
      await reader.cancel();
      throw new Error("附件超过大小限制");
    }
    json += decoder.decode(value, { stream: true });
  }
  return JSON.parse(json + decoder.decode());
}

function decodeImage(encoded) {
  if (typeof encoded !== "string" || encoded.length > Math.ceil(maxImageBytes / 3) * 4) throw new Error("单张图片最多 200 KB");
  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  const header = new TextDecoder().decode(bytes.subarray(0, 16));
  if (bytes.length > maxImageBytes || !header.startsWith("RIFF") || !/^WEBPVP8[ LX]$/.test(header.slice(8))) {
    throw new Error("附件必须是压缩后的 WebP 图片");
  }
  return bytes;
}

async function storeImages(feedbackId, messageId, input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 3) throw new Error("每条消息最多 3 张图片");
  const images = input.map(decodeImage);
  const slots = requireData(await db.rpc("reserve_feedback_images", {
    p_feedback: feedbackId, p_message: messageId, p_sizes: images.map((image) => image.length)
  }));
  const results = await Promise.allSettled(slots.map(async (slot, index) => {
    requireData(await bucket.upload(`${slot.id}.webp`, images[index], { contentType: "image/webp" }));
    requireData(await db.from("feedback_attachments").update({ state: "ready" }).eq("id", slot.id));
  }));
  const uploaded = results.filter((item) => item.status === "fulfilled").length;
  return { uploaded, warning: uploaded === images.length ? "" : `已上传 ${uploaded}/${images.length} 张图片` };
}

async function cleanImages() {
  const now = new Date().toISOString();
  const stalePending = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const slots = requireData(await db.from("feedback_attachments").select("id,state")
    .or(`and(state.eq.ready,expires_at.lte.${now}),and(state.eq.pending,created_at.lte.${stalePending})`).limit(250));
  if (!slots.length) return { removed: 0 };
  requireData(await bucket.remove(slots.map(({ id }) => `${id}.webp`)));
  const pending = slots.filter((slot) => slot.state === "pending").map(({ id }) => id);
  const ready = slots.filter((slot) => slot.state === "ready").map(({ id }) => id);
  if (pending.length) requireData(await db.from("feedback_attachments").delete().in("id", pending));
  if (ready.length) requireData(await db.from("feedback_attachments").update({ state: "expired" }).in("id", ready));
  return { removed: slots.length };
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });
  try {
    const input = await readPayload(request);
    if (input.action === "cleanup") {
      const secret = request.headers.get("x-feedback-cleanup-secret") || "";
      const authorized = /^[0-9a-f]{64}$/.test(secret)
        && requireData(await db.rpc("authorize_feedback_cleanup", { p_secret: secret }));
      if (!authorized) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      return Response.json(await cleanImages());
    }
    const clientId = request.headers.get("x-feedback-client-id") || "";
    const feedbackId = String(input.feedbackId || "");
    if (clientId.length < 16 || clientId.length > 80 || !uid.test(feedbackId)) {
      return Response.json({ error: "反馈不存在" }, { status: 404 });
    }
    const feedback = requireData(await db.from("feedback").select("id,title,content,status,created_at")
      .eq("id", feedbackId).eq("client_id", clientId).maybeSingle());
    if (!feedback) return Response.json({ error: "反馈不存在" }, { status: 404 });
    if (input.action === "read") {
      const [messages, attachments] = await Promise.all([
        db.from("feedback_messages").select("id,author,content,reply_to,created_at")
          .eq("feedback_id", feedbackId).order("created_at", { ascending: false }).order("id").limit(100),
        db.from("feedback_attachments").select(attachmentFields).eq("feedback_id", feedbackId)
          .neq("state", "pending").order("created_at").limit(100)
      ]);
      return Response.json({ feedback, messages: requireData(messages).reverse(), attachments: requireData(attachments) });
    }
    if (input.action === "post") {
      const content = typeof input.content === "string" ? input.content.trim() : "";
      if (!content || content.length > 3000 || !uid.test(input.messageId)
        || (input.replyTo && !uid.test(input.replyTo))) throw new Error("请填写不超过 3000 字的跟进内容");
      const messageId = requireData(await db.rpc("add_feedback_followup", {
        p_feedback: feedbackId, p_client: clientId, p_message: input.messageId,
        p_content: content, p_reply_to: input.replyTo || null
      }));
      return Response.json({ messageId });
    }
    if (input.action === "upload") {
      if (input.messageId && !uid.test(input.messageId)) throw new Error("跟进消息不存在");
      return Response.json(await storeImages(feedbackId, input.messageId || null, input.images));
    }
    if (input.action === "image") {
      if (!uid.test(input.attachmentId)) throw new Error("附件不存在");
      const row = requireData(await db.from("feedback_attachments").select("id")
        .eq("feedback_id", feedbackId).eq("id", input.attachmentId).eq("state", "ready")
        .gt("expires_at", new Date().toISOString()).maybeSingle());
      if (!row) return Response.json({ error: "附件已过期" }, { status: 404 });
      const { signedUrl } = requireData(await bucket.createSignedUrl(`${row.id}.webp`, 120));
      return Response.json({ url: signedUrl });
    }
    return Response.json({ error: "未知操作" }, { status: 400 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const isUserMessage = /^(反馈不存在|原回复不存在|今天的跟进|附件|单张图片|每条|请填写|跟进消息不存在)/.test(message);
    if (!isUserMessage) console.error("feedback-thread request failed", message);
    return Response.json({ error: isUserMessage ? message : "反馈服务暂时不可用" }, { status: isUserMessage ? 400 : 500 });
  }
});
