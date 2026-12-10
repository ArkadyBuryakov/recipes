import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sessionPrincipal } from "../../server/access";
import { auth } from "../../server/auth";
import { createUserWithPassword } from "../../server/bootstrap";
import { session } from "../../server/db/schema";
import { db, resetDb } from "./db";

beforeEach(resetDb);

const DAY = 86400_000;

test("an active web session slides: the refreshed cookie reaches the browser", async () => {
  await createUserWithPassword(db, { email: "u@x.test", password: "password1", name: "U", role: "editor" });
  const signIn = await auth.api.signInEmail({
    body: { email: "u@x.test", password: "password1" },
    returnHeaders: true,
  });
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const headers = new Headers({ cookie });

  // Fresh session: nothing to refresh.
  const fresh = new Headers();
  expect(await sessionPrincipal(headers, fresh)).not.toBeNull();
  expect(fresh.getSetCookie()).toHaveLength(0);

  // Two days later the session is due for its daily extension.
  await db.update(session).set({ expiresAt: new Date(Date.now() + 5 * DAY) });
  const refreshed = new Headers();
  expect(await sessionPrincipal(headers, refreshed)).not.toBeNull();
  const tokenCookie = refreshed.getSetCookie().find((c) => c.includes("session_token="));
  expect(tokenCookie).toContain("Max-Age=604800");
  const [row] = await db.select().from(session).where(eq(session.userId, signIn.response.user.id));
  expect(row?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6.9 * DAY);
});
