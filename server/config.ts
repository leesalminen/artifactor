import { createHash } from "node:crypto";

/** The one place the product is named. */
export const PRODUCT = "Artifactor";

const env: Record<string, string | undefined> = process.env;
export const PROD = env.NODE_ENV === "production";
/** Where this server's source is. The licence asks anyone who runs a changed copy for others to offer theirs. */
export const SOURCE_URL = env.SOURCE_URL ?? "";
export const PORT = Number(env.PORT ?? 4400);

/** Where people and agents go. */
export const APP_URL = (env.APP_URL ?? `http://localhost:${PORT}`).replace(/\/$/, "");
export const APP_ORIGIN = new URL(APP_URL).origin;
/**
 * Every page runs on its own subdomain of this host. In production use a different registrable domain
 * from APP_URL. `*.localhost` resolves to loopback in browsers, so development needs no DNS.
 */
export const CONTENT_HOST = env.CONTENT_HOST ?? `view.localhost:${PORT}`;
export const CONTENT_SCHEME = env.CONTENT_SCHEME ?? (APP_URL.startsWith("https") ? "https" : "http");
export const contentOrigin = (id: string) => `${CONTENT_SCHEME}://${id}.${CONTENT_HOST}`;

export const MAIL_FROM = env.MAIL_FROM ?? `${PRODUCT} <hello@localhost>`;
export const ADMIN_EMAILS = (env.ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
/** "open" lets anyone sign up; "invite" only lets in people who already have an account, a share, or an admin email. */
export const SIGNUPS = env.SIGNUPS ?? "open";
/** Publishing without an account. Such pages last a day unless claimed. */
export const ANONYMOUS = (env.ANONYMOUS ?? "on") !== "off";

/** Signs page tokens and encrypts stored keys. */
let secret: Buffer | undefined;
export const setSecret = (s: string) => void (secret = createHash("sha256").update(s).digest());
export function SECRET() {
  if (!secret) {
    if (!env.SECRET) throw new Error("SECRET must be set: any long random string, kept the same between restarts.");
    setSecret(env.SECRET);
  }
  return secret!;
}

const mb = (name: string, fallback: number) => Number(env[name] ?? fallback) * 1048576;
export const LIMITS = {
  fileBytes: mb("MAX_FILE_MB", 32),
  publishBytes: mb("MAX_PUBLISH_MB", 64),
  filesPerVersion: 512,
  docBytes: 256 * 1024,
  dataBytesPerPage: mb("MAX_DATA_MB", 100),
  guestPages: Number(env.GUEST_PAGES ?? 25),
  /** Files, uploads and pictures of everything one person owns. 0 means no limit. */
  storageBytes: mb("MAX_STORAGE_MB", 2048) || Infinity,
  guestStorageBytes: mb("GUEST_STORAGE_MB", 100) || Infinity,
  /** All guests together. Making another guest is free, so a limit on each one alone would limit nothing. */
  allGuestsStorageBytes: mb("ALL_GUESTS_STORAGE_MB", 5120) || Infinity,
};
