import { handleAdmin } from "./admin";
import { handleSubmit } from "./forms";
import { corsHeaders, originKnown } from "./guard";
import { handleConfirm, handleJoin, handleUnsubscribe } from "./public";
import { json, log } from "./util";

export default {
  async fetch(req, env, ctx): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    try {
      if (!env.TOKEN_SECRET) {
        log("error", "config.missing_token_secret");
        return json({ ok: false, error: "server_not_configured" }, 500);
      }

      if (path === "/join" || path === "/submit") {
        if (req.method === "OPTIONS") {
          const origin = req.headers.get("origin");
          if (origin && (await originKnown(env, origin))) return new Response(null, { status: 204, headers: corsHeaders(origin) });
          return new Response(null, { status: 403 });
        }
        if (req.method === "POST") return path === "/join" ? await handleJoin(req, env, ctx) : await handleSubmit(req, env, ctx);
        return json({ ok: false, error: "method_not_allowed" }, 405);
      }

      if (path === "/confirm" && req.method === "GET") return await handleConfirm(req, env, ctx);
      if (path === "/unsubscribe" && (req.method === "GET" || req.method === "POST")) return await handleUnsubscribe(req, env);
      if (path === "/admin" || path.startsWith("/admin/")) return await handleAdmin(req, env, ctx);
      if (path === "/health") return json({ ok: true });

      return json({ ok: false, error: "not_found" }, 404);
    } catch (e) {
      log("error", "unhandled", { path, error: e instanceof Error ? e.message : String(e) });
      return json({ ok: false, error: "internal_error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
