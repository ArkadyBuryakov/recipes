import { expect, test } from "@playwright/test";

test.describe("public cookbook", () => {
  test("root redirects by language and lists seeded recipes", async ({ page }) => {
    await page.goto("/", { waitUntil: "commit" });
    await expect(page).toHaveURL(/\/(ru|en)$/);
    await page.goto("/ru");
    await expect(page.getByRole("link", { name: "Чашу и нитамаго" })).toBeVisible();
    expect(await page.locator("main tbody tr").count()).toBeGreaterThan(25);
  });

  test("public MCP page: linked from home, read-only server only", async ({ page }) => {
    await page.goto("/en");
    await page.getByRole("link", { name: /AI agents/ }).click();
    await expect(page).toHaveURL(/\/en\/agents$/);
    await expect(page.getByRole("tabpanel")).toContainText("claude mcp add --transport http recipes ");
    await page.getByRole("tab", { name: "Claude.ai / Desktop" }).click();
    await expect(page.getByRole("tabpanel")).toContainText("Customize");
    await expect(page.getByRole("tabpanel")).not.toContainText("/mcp/editor");
  });

  test("search", async ({ page }) => {
    await page.goto("/en");
    await page.getByRole("searchbox").fill("lentil");
    await expect(page.getByRole("link", { name: /Turkish lentil soup/i })).toBeVisible();
    await expect(page.locator("main tbody tr")).toHaveCount(1);
    await expect(page.getByText("1 recipe", { exact: true })).toBeVisible();
  });

  test("/ reopens the language last used", async ({ page }) => {
    await page.goto("/en");
    await page.getByRole("link", { name: "ru", exact: true }).click();
    await expect(page).toHaveURL(/\/ru$/);
    await page.goto("/");
    await expect(page).toHaveURL(/\/ru$/);
    await page.getByRole("link", { name: "en", exact: true }).click();
    await expect(page).toHaveURL(/\/en$/);
    await page.goto("/");
    await expect(page).toHaveURL(/\/en$/);
  });

  test("language toggle keeps the page", async ({ page }) => {
    await page.goto("/ru/r/kombucha");
    await page.getByRole("link", { name: "en", exact: true }).click();
    await expect(page).toHaveURL(/\/en\/r\/kombucha$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Kombucha/i);
  });

  test("All recipes returns to the search and scroll position it came from", async ({ page }) => {
    await page.goto("/en");
    await page.getByRole("searchbox").fill("a");
    await expect(page).toHaveURL(/\/en\?q=a$/);
    const last = page.locator("main tbody tr a").last();
    await last.scrollIntoViewIfNeeded();
    const title = await last.textContent();
    const y = await page.evaluate(() => window.scrollY);
    expect(y).toBeGreaterThan(0);
    await last.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title!);
    await page.getByRole("link", { name: /All recipes/ }).click();
    await expect(page).toHaveURL(/\/en\?q=a$/);
    await expect(page.getByRole("searchbox")).toHaveValue("a");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(y);
  });

  test("All recipes goes to the home page when the recipe was opened directly", async ({ page }) => {
    await page.goto("/en/r/kombucha");
    await page.getByRole("link", { name: /All recipes/ }).click();
    await expect(page).toHaveURL(/\/en$/);
  });

  test("share button shares the clean recipe link", async ({ page }) => {
    await page.addInitScript(() => {
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      (navigator as any).share = async (d: ShareData) => {
        // biome-ignore lint/suspicious/noExplicitAny: test stub
        (window as any).shared = d;
      };
    });
    await page.goto("/en/r/kombucha?x=1");
    await page.getByRole("button", { name: "Share" }).click();
    // biome-ignore lint/suspicious/noExplicitAny: test stub
    const shared = await page.waitForFunction(() => (window as any).shared).then((h) => h.jsonValue());
    expect(shared.url).toMatch(/\/en\/r\/kombucha$/);
    expect(shared.title).toMatch(/Kombucha/i);
  });

  test("prep checklist and servings persist across reloads", async ({ page }) => {
    await page.goto("/ru/r/chicken-teriyaki");
    const first = page.getByRole("checkbox").first();
    await first.click();
    await expect(first).toHaveAttribute("aria-checked", "true");
    const qty = page.getByRole("checkbox").filter({ hasText: /Соевый соус/ });
    await expect(qty).toContainText("3 ст. л.");
    await page.getByRole("button", { name: "+" }).click();
    await page.getByRole("button", { name: "+" }).click();
    await expect(qty).toContainText("6 ст. л.");
    await page.reload();
    await expect(page.getByRole("checkbox").first()).toHaveAttribute("aria-checked", "true");
    await expect(qty).toContainText("6 ст. л.");
    await page.getByRole("button", { name: /Сбросить/ }).click();
    await expect(page.getByRole("checkbox").first()).toHaveAttribute("aria-checked", "false");
  });

  test("cook mode inlines quantities and starts timers", async ({ page }) => {
    await page.goto("/en/r/chashu-and-nitamago");
    await page.getByRole("tab", { name: "Cook" }).click();
    await expect(
      page.getByRole("button", { name: /pork belly 750–1000 g|pork belly 0.75–1 kg/i }).first(),
    ).toBeVisible();
    await page
      .getByRole("button", { name: /⏱ 1 min/ })
      .first()
      .click();
    await expect(page.getByText(/^0:5\d$/)).toBeVisible();
    await page.getByRole("button", { name: "dismiss" }).click();
  });

  test("groceries merge the whole recipe", async ({ page }) => {
    await page.goto("/en/r/chashu-and-nitamago");
    await page.getByRole("tab", { name: "Groceries" }).click();
    await expect(page.getByRole("checkbox").filter({ hasText: /garlic/i })).toHaveCount(1);
  });

  test("youtube source opens in the sidebar on laptops", async ({ page }) => {
    await page.goto("/en/r/chashu-and-nitamago");
    await expect(page.locator("aside iframe")).toHaveAttribute("src", /youtube-nocookie\.com\/embed\//);
    await expect(page.getByRole("link", { name: /Open on YouTube/ })).toHaveAttribute("href", /youtube\.com/);
  });

  test("TikTok and Instagram sources are embedded too", async ({ page }) => {
    await page.goto("/en/r/chinese-beef-salad");
    await expect(page.locator("aside iframe")).toHaveAttribute("src", /tiktok\.com\/player\/v1\/\d+/);
    await expect(page.getByRole("link", { name: /Open on TikTok/ })).toBeVisible();
    await page.goto("/en/r/chakhokhbili");
    await expect(page.locator("aside iframe")).toHaveAttribute(
      "src",
      /instagram\.com\/reel\/[\w-]+\/embed\//,
    );
  });

  test("SEO: JSON-LD, hreflang, sitemap, robots", async ({ page, request }) => {
    await page.goto("/en/r/kombucha");
    const ld = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent()) ?? "{}");
    expect(ld["@type"]).toBe("Recipe");
    expect(ld.recipeIngredient.length).toBeGreaterThan(2);
    await expect(page.locator('link[rel="alternate"][hreflang="ru"]')).toHaveAttribute(
      "href",
      /\/ru\/r\/kombucha$/,
    );
    expect(await (await request.get("/sitemap.xml")).text()).toContain("/en/r/kombucha");
    expect(await (await request.get("/robots.txt")).text()).toContain("Disallow: /login");
  });

  test("unknown recipe is a 404", async ({ request }) => {
    expect((await request.get("/ru/r/does-not-exist")).status()).toBe(404);
  });

  test("timer push scheduling validates input", async ({ request }) => {
    const ok = await request.post("/api/timers", {
      data: {
        id: crypto.randomUUID(),
        subscription: { endpoint: "https://push.example.com/x", keys: { p256dh: "k", auth: "a" } },
        endsAt: Date.now() + 60_000,
        title: "Eggs",
        url: "/en/r/chashu-and-nitamago",
      },
    });
    expect(ok.status()).toBe(204);
    const bad = await request.post("/api/timers", { data: { id: "nope" } });
    expect(bad.status()).toBe(400);
  });
});
