// Supabase Edge Function: ai-chat
// The "Flash" (online) mode of the AI tab calls this when the person did not type a Gemini key.
// The real key stays here, as a secret. Only signed-in, approved accounts can use it.
//   { action: "ping" }              -> { ok: true }
//   { model, body }                 -> streams Gemini's answer (same format as streamGenerateContent?alt=sse)
// Deploy:   supabase functions deploy ai-chat
// Secret:   supabase secrets set GEMINI_API_KEY=AIza...   (free key from aistudio.google.com/apikey)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const GKEY = Deno.env.get("GEMINI_API_KEY");
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type" };
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const err = (m: string, s = 400) => out({ error: { message: m } }, s);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let b: any;
  try { b = await req.json(); } catch { return err("Bad request"); }

  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await sb.auth.getUser(jwt);
  if (!u?.user) return err("Sign in first.", 401);
  if (u.user.user_metadata?.status === "pending") return err("This account is still waiting for approval.", 403);
  if (!GKEY) return err("The online AI is not set up yet (GEMINI_API_KEY is missing in Supabase secrets).", 500);

  if (b.action === "ping") return out({ ok: true });

  const model = String(b.model || "");
  if (!/^gemini-[\w.\-]+$/.test(model) || !b.body || typeof b.body !== "object") return err("Bad request");

  try {
    const up = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": GKEY }, body: JSON.stringify(b.body) },
    );
    return new Response(up.body, {
      status: up.status,
      headers: { ...cors, "Content-Type": up.headers.get("Content-Type") || "text/event-stream", "Cache-Control": "no-store" },
    });
  } catch (e) {
    console.error(e);
    return err("Could not reach Google: " + (e as Error).message, 502);
  }
});
