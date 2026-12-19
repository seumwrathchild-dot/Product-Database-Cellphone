const cookieName = "__Host-product-database";
const sessionSeconds = 12 * 60 * 60;
const encoder = new TextEncoder();

export type LoginEnv = Pick<Cloudflare.Env, "PRODUCT_LOGIN_ID" | "PRODUCT_LOGIN_PASSWORD" | "PRODUCT_SESSION_SECRET" | "PRODUCT_DATA_OWNER_ID">;

function importKey(secret: string) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function bytesToHex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string) {
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

function sessionMessage(owner: string, expiration: string) {
  return encoder.encode(`session\n${owner}\n${expiration}`);
}

export async function hasProductSession(request: Request, env: LoginEnv) {
  const owner = env.PRODUCT_DATA_OWNER_ID;
  if (!owner || !env.PRODUCT_SESSION_SECRET) return false;
  const cookies = request.headers.get("cookie")?.split(";").map((item) => item.trim()) ?? [];
  const matches = cookies.filter((item) => item.startsWith(cookieName + "="));
  if (matches.length !== 1) return false;
  const match = /^(\d{10,11})\.([a-f0-9]{64})$/.exec(matches[0].slice(cookieName.length + 1));
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  const key = await importKey(env.PRODUCT_SESSION_SECRET);
  return crypto.subtle.verify("HMAC", key, hexToBytes(match[2]), sessionMessage(owner, match[1]));
}

function cookie(value: string, maxAge: number) {
  return `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export function productLoginError(error: string, status: number) {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

export function validProductOrigin(request: Request) {
  const origin = request.headers.get("origin");
  return request.headers.get("sec-fetch-site") !== "cross-site" &&
    (!origin || origin === new URL(request.url).origin);
}

export async function productLogin(request: Request, env: LoginEnv) {
  const owner = env.PRODUCT_DATA_OWNER_ID;
  if (!validProductOrigin(request)) return productLoginError("Request origin is not allowed.", 403);
  if (!owner || !env.PRODUCT_LOGIN_ID || !env.PRODUCT_LOGIN_PASSWORD || !env.PRODUCT_SESSION_SECRET) {
    return productLoginError("Sign-in is unavailable. Please try again later.", 503);
  }
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return productLoginError("Unsupported sign-in request.", 415);
  }
  if (Number(request.headers.get("content-length")) > 8192) return productLoginError("Sign-in request is too large.", 413);

  const body = await request.json<{ login_id?: unknown; password?: unknown }>().catch(() => null);
  if (typeof body?.login_id !== "string" || !body.login_id.trim() || body.login_id.length > 100 ||
      typeof body.password !== "string" || !body.password || body.password.length > 1024) {
    return productLoginError("Enter your Login ID and password.", 400);
  }
  const key = await importKey(env.PRODUCT_SESSION_SECRET);
  const expected = await crypto.subtle.sign("HMAC", key, encoder.encode("password\n" + env.PRODUCT_LOGIN_PASSWORD));
  const passwordMatches = await crypto.subtle.verify("HMAC", key, expected, encoder.encode("password\n" + body.password));
  if (!passwordMatches || body.login_id.trim() !== env.PRODUCT_LOGIN_ID) {
    return productLoginError("The Login ID or password is incorrect.", 401);
  }

  const expiration = String(Math.floor(Date.now() / 1000) + sessionSeconds);
  const signature = await crypto.subtle.sign("HMAC", key, sessionMessage(owner, expiration));
  return Response.json({ success: true }, { headers: {
    "Cache-Control": "no-store",
    "Set-Cookie": cookie(`${expiration}.${bytesToHex(signature)}`, sessionSeconds),
  } });
}

export function productLogout(request: Request) {
  if (!validProductOrigin(request)) return productLoginError("Request origin is not allowed.", 403);
  return new Response(null, { status: 303, headers: {
    Location: "/login",
    "Cache-Control": "no-store",
    "Set-Cookie": cookie("", 0),
  } });
}
