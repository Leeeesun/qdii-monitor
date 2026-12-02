import { bytesToBase64Url, sha256 } from "../../../lib/security.js";

const OAUTH_AUTH_URL = "https://auth.youranzi.de/authorize";
const OAUTH_CLIENT_ID = "qdii";

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  if (!env.OAUTH_CLIENT_SECRET) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${url.origin}/#oauth_error=missing_secret`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin"
      }
    });
  }

  const state = crypto.randomUUID();
  // M4: OAuth PKCE (S256)
  const codeVerifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const codeChallenge = bytesToBase64Url(await sha256(codeVerifier));

  const redirectUri = `${url.origin}/api/auth/callback`;
  const target = new URL(OAUTH_AUTH_URL);
  target.searchParams.set("client_id", OAUTH_CLIENT_ID);
  target.searchParams.set("redirect_uri", redirectUri);
  target.searchParams.set("response_type", "code");
  target.searchParams.set("state", state);
  target.searchParams.set("code_challenge", codeChallenge);
  target.searchParams.set("code_challenge_method", "S256");

  const headers = new Headers({
    Location: target.toString(),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin"
  });
  headers.append(
    "Set-Cookie",
    `qdii_oauth_state=${encodeURIComponent(state)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`
  );
  headers.append(
    "Set-Cookie",
    `qdii_oauth_verifier=${encodeURIComponent(codeVerifier)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`
  );

  return new Response(null, { status: 302, headers });
}
