const OAUTH_AUTH_URL = "https://auth.youranzi.de/authorize";
const OAUTH_CLIENT_ID = "qdii";
// EdgeOne 回源时请求 Host 会变成 qdii-monitor.pages.dev，不能用请求 origin；
// 对外公开 origin 固定为本站域名。
const PUBLIC_ORIGIN = "https://qdii.youranzi.de";

export async function onRequestGet(context) {
  const { env } = context;
  if (!env.OAUTH_CLIENT_SECRET) {
    return Response.redirect(`${PUBLIC_ORIGIN}/#oauth_error=missing_secret`, 302);
  }
  const state = crypto.randomUUID();
  const redirectUri = `${PUBLIC_ORIGIN}/api/auth/callback`;
  const target = new URL(OAUTH_AUTH_URL);
  target.searchParams.set("client_id", OAUTH_CLIENT_ID);
  target.searchParams.set("redirect_uri", redirectUri);
  target.searchParams.set("response_type", "code");
  target.searchParams.set("state", state);

  return new Response(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      "Set-Cookie": `qdii_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`,
      "Cache-Control": "no-store, no-cache, must-revalidate"
    }
  });
}
