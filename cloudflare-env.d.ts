declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    BUCKET?: R2Bucket;
    PRODUCT_DATA_OWNER_ID?: string;
    CELLPHONE_API_KEY?: string;
    PRODUCT_LOGIN_ID?: string;
    PRODUCT_LOGIN_PASSWORD?: string;
    PRODUCT_SESSION_SECRET?: string;
    PRODUCT_PREVIEW_MODE?: string;
    PRODUCT_BACKEND_BRIDGE_URL?: string;
    PRODUCT_BACKEND_BRIDGE_TOKEN?: string;
    PRODUCT_BACKEND_BRIDGE_TIMEOUT_MS?: string;
  }
}
