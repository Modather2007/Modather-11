// Supabase Edge Function: ai-chat
// Lets signed-in Modather users chat with Gemini Flash WITHOUT typing any key.
// The Gemini key lives only here, as a secret named GEMINI_API_KEY (never in the website).
//   {action:"ping"}                         -> {ok:true}                    (the app uses it to know the service is ready)
//   {model:"gemini-flash-latest", body:{}}  -> streams Gemini's answer (server-sent events)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const KEY = Deno.env.get("GEMINI_API_KEY");
const MAX_BODY = 8_000_000; // about 8 MB: enough for a few images, stops abuse

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info" };
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const err = (m: string, s = 400) => out({ error: { message: m } }, s);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (!KEY) return err("The Gemini key is not set on the server yet (secret GEMINI_API_KEY).", 503);

  // only signed-in, approved users
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await sb.auth.getUser(jwt);
  if (!u?.user || u.user.user_metadata?.status === "pending") return err("Sign in first.", 401);

  const raw = await req.text();
  if (raw.length > MAX_BODY) return err("This message is too big.", 413);
  let b: any;
  try { b = JSON.parse(raw); } catch { return err("Bad request"); }

  if (b.action === "ping") return out({ ok: true });

  // Flash models only (fast and cheap on the free tier)
  const model = String(b.model || "");
  if (!/^gemini-[a-z0-9.\-]*flash[a-z0-9.\-]*$/.test(model)) return err("This model is not allowed.", 400);
  if (!b.body || typeof b.body !== "object") return err("Bad request");

  const up = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
    { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": KEY }, body: JSON.stringify(b.body) },
  );
  return new Response(up.body, {
    status: up.status,
    headers: { ...cors, "Content-Type": up.headers.get("Content-Type") || "text/event-stream", "Cache-Control": "no-store" },
  });
});
