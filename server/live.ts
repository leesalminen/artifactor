import { linkEnds, need, type Page } from "./access.ts";
import { sessionCookieFrom, userFromCookie, type User } from "./auth.ts";
import { APP_ORIGIN } from "./config.ts";
import type { Who } from "./hub.ts";
import { person } from "./ops.ts";
import { Oops } from "./util.ts";

export const unlockName = (id: string) => `af_unlock_${id}`;
export const cookieIn = (header: string | null | undefined, name: string) => header?.split(/;\s*/).find((s) => s.startsWith(`${name}=`))?.slice(name.length + 1);

/** Checks a request to open a page's live connection. Both hosts call this before upgrading the socket. */
export async function authorizeLive(headers: { origin?: string | null; cookie?: string | null }, ref: string): Promise<{ page: Page; who: Who; user: User }> {
  // Browsers send cookies with cross-site WebSockets, so the origin has to be ours.
  if (headers.origin !== APP_ORIGIN) throw new Oops(403, "bad_origin", "Open the page in its viewer.");
  const user = await userFromCookie(sessionCookieFrom(headers.cookie ?? undefined));
  if (!user) throw new Oops(401, "no_session", "Reload the page.");
  const { page, role } = await need(ref, user, "viewer", cookieIn(headers.cookie, unlockName(ref)));
  return { page, user, who: { id: user.id, role, person: person(user), until: linkEnds(page, role) } };
}
export const LIVE_PATH = /^\/api\/pages\/([\w-]+)\/live$/;
