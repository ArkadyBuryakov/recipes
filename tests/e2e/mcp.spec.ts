import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { ADMIN } from "../../playwright.config";
import { callTool, login, mcp } from "./helpers";

const recipe = {
  title: { ru: "Гренки", en: "Croutons" },
  servings: { amount: 2 },
  tags: [{ ru: "закуска", en: "snack" }],
  sections: [
    {
      id: "main",
      ingredients: [
        {
          id: "bread",
          name: { ru: "Хлеб", en: "Bread" },
          qty: { min: 200 },
          unit: "g",
          prep: { ru: "кубиками", en: "cubed" },
        },
        { id: "oil", name: { ru: "Масло", en: "Oil" }, qty: { min: 2 }, unit: "tbsp" },
      ],
      steps: [
        {
          id: "s1",
          text: {
            ru: "Обжарить {{ing:bread}} в {{ing:oil|масле}} {{timer:5m}}",
            en: "Fry {{ing:bread}} in {{ing:oil}} {{timer:5m}}",
          },
        },
      ],
    },
  ],
};

test.describe("MCP", () => {
  test("public endpoint is read-only and returns urls", async ({ baseURL }) => {
    const init = await mcp(baseURL!, "/mcp", "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "e2e", version: "1" },
    });
    expect(init.status).toBe(200);
    const { body } = await mcp(baseURL!, "/mcp", "tools/list");
    const names = ((body.result?.tools ?? []) as { name: string }[]).map((t) => t.name).sort();
    expect(names).toEqual([
      "get_prep_list",
      "get_recipe",
      "get_recipe_schema",
      "list_recipes",
      "list_tags",
      "search_recipes",
      "shopping_list",
    ]);

    const search = await callTool(baseURL!, "/mcp", "search_recipes", {
      ingredients: ["chicken"],
      lang: "en",
    });
    const found = JSON.parse(search.text).recipes as { slug: string; url: string }[];
    expect(found.some((r) => r.slug === "chicken-teriyaki")).toBe(true);
    expect(found[0]?.url).toMatch(/^http.*\/en\/r\//);

    const md = await callTool(baseURL!, "/mcp", "get_recipe", {
      slug: "chicken-teriyaki",
      lang: "en",
      servings: 4,
    });
    expect(md.text).toContain("# ");
    expect(md.text).toContain("/en/r/chicken-teriyaki");

    const missing = await callTool(baseURL!, "/mcp", "get_recipe", { slug: "nope" });
    expect(missing.isError).toBe(true);
  });

  test("editor endpoint challenges unauthenticated clients", async ({ baseURL }) => {
    const res = await mcp(baseURL!, "/mcp/editor", "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
    const meta = await (
      await fetch(new URL("/.well-known/oauth-protected-resource/mcp/editor", baseURL))
    ).json();
    expect(meta.resource).toBe(`${baseURL}/mcp/editor`);
  });

  test("tokens page: setup instructions per agent", async ({ page }) => {
    await login(page, "/en");
    await page.goto("/en/tokens");
    await expect(page.getByRole("tabpanel")).toContainText("claude mcp add --transport http recipes ");
    await page.getByRole("tab", { name: "Cursor" }).click();
    await expect(page.getByRole("tabpanel")).toContainText('"mcpServers"');
    await page.getByRole("tab", { name: "ChatGPT" }).click();
    await expect(page.getByRole("tabpanel")).toContainText("Developer mode");
  });

  test("import keys: save, check, remove; import tools need the extractor", async ({ page, baseURL }) => {
    await login(page, "/en");
    await page.goto("/en/tokens");
    const groq = page.getByTestId("key-groq");
    await expect(groq).toContainText("Groq API key");
    await expect(page.getByText("The import service isn't running")).toBeVisible();

    await groq.getByText("How to get a key").click();
    await expect(groq.getByRole("link", { name: "console.groq.com/keys" })).toBeVisible();

    await groq.getByLabel("Groq API key").fill("not a key");
    await groq.getByRole("button", { name: "Save" }).click();
    await expect(groq.getByRole("alert")).toContainText("doesn't look like an API key");

    await groq.getByLabel("Groq API key").fill("gsk_e2eTestKeyValue0000abcd");
    await groq.getByRole("button", { name: "Save" }).click();
    await expect(groq).toContainText("ends in …abcd");
    await expect(groq.getByRole("status")).toContainText("Couldn't reach the service");
    await expect(page.locator("input[name=value]").first()).toHaveValue("");
    expect(await page.content()).not.toContain("gsk_e2eTestKeyValue0000abcd");

    await groq.getByRole("button", { name: "Check" }).click();
    await expect(groq.getByRole("status")).toContainText("Couldn't reach the service");
    await groq.getByRole("button", { name: "Remove" }).click();
    await expect(groq).not.toContainText("ends in");

    await page.getByPlaceholder(/Name/).fill("import agent");
    await page.getByRole("button", { name: "Create token" }).click();
    const token = await page.locator("input[readonly]").inputValue();
    const { body } = await mcp(baseURL!, "/mcp/editor", "tools/list", {}, token);
    const names = ((body.result?.tools ?? []) as { name: string }[]).map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["start_import", "get_import", "get_frames", "save_import_image"]),
    );
    // Framed as the user's import service and the first step for any link, not a way around blocks: claude.ai
    // refused it as a workaround once its own fetch of a page had been declined (ADR 0016).
    const startImport = ((body.result?.tools ?? []) as { name: string; description: string }[]).find(
      (t) => t.name === "start_import",
    );
    expect(startImport?.description).toContain("Call it first for every recipe link");
    expect(startImport?.description).not.toMatch(/blocks you/);
    const started = await callTool(
      baseURL!,
      "/mcp/editor",
      "start_import",
      { url: "https://www.instagram.com/reel/ABC/" },
      token,
    );
    expect(started.isError).toBe(true);
    expect(started.text).toContain("import service is not running");
  });

  test("API token: create, publish and find a recipe", async ({ page, baseURL }) => {
    await login(page, "/en");
    await page.goto("/en/tokens");
    await page.getByPlaceholder(/Name/).fill("e2e agent");
    await page.getByRole("button", { name: "Create token" }).click();
    const token = await page.locator("input[readonly]").inputValue();
    expect(token).toMatch(/^rcp_/);

    const bad = await callTool(
      baseURL!,
      "/mcp/editor",
      "create_recipe",
      {
        slug: "bad",
        recipe: {
          ...recipe,
          sections: [
            {
              ...recipe.sections[0],
              ingredients: [{ id: "x", name: { en: "X" }, qty: { min: 1 }, unit: "oz" }],
            },
          ],
        },
      },
      token,
    );
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("imperial unit");

    const created = await callTool(
      baseURL!,
      "/mcp/editor",
      "create_recipe",
      { slug: "croutons", recipe },
      token,
    );
    expect(created.isError).toBe(false);
    expect(JSON.parse(created.text).status).toBe("draft");
    expect((await callTool(baseURL!, "/mcp", "get_recipe", { slug: "croutons" })).isError).toBe(true);
    // Drafts open by direct link for anyone, but stay noindex and out of search and the sitemap.
    const draftPage = await fetch(new URL("/en/r/croutons", baseURL));
    expect(draftPage.status).toBe(200);
    expect(await draftPage.text()).toContain('content="noindex"');
    expect(await (await fetch(new URL("/en?q=croutons", baseURL))).text()).not.toContain("/en/r/croutons");
    expect(await (await fetch(new URL("/sitemap.xml", baseURL))).text()).not.toContain("/r/croutons");

    await callTool(baseURL!, "/mcp/editor", "publish_recipe", { slug: "croutons" }, token);
    const pub = await callTool(baseURL!, "/mcp", "get_recipe", { slug: "croutons", lang: "ru" });
    expect(pub.text).toContain("Обжарить хлеб (200 г) в масле (2 ст. л.) 5 мин");

    const history = await page.goto("/en/r/croutons/history");
    expect(history?.status()).toBe(200);
    await expect(page.getByText(/API token/).first()).toBeVisible();

    // Editors can reload the recipe in place (the installed PWA has no browser reload button).
    await page.goto("/en/r/croutons");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Croutons");
    const renamed = { ...recipe, title: { ru: "Гренки", en: "Garlic croutons" } };
    await callTool(baseURL!, "/mcp/editor", "update_recipe", { slug: "croutons", recipe: renamed }, token);
    await page.getByRole("button", { name: "Reload" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Garlic croutons");
  });

  test("OAuth: register, login, consent, token, call tools", async ({ browser, baseURL }) => {
    const redirect = "http://127.0.0.1:9/callback";
    const reg = await fetch(new URL("/api/auth/oauth2/register", baseURL), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "E2E Agent",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(reg.status).toBeLessThan(300);
    const { client_id } = (await reg.json()) as { client_id: string };

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const resource = `${baseURL}/mcp/editor`;
    const authorize = new URL("/api/auth/oauth2/authorize", baseURL);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id,
      redirect_uri: redirect,
      scope: "openid profile offline_access",
      state: "xyz",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource,
    }))
      authorize.searchParams.set(k, v);

    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    let callback = "";
    await page.route("http://127.0.0.1:9/**", (route) => {
      callback = route.request().url();
      return route.fulfill({ body: "ok" });
    });
    await page.goto(authorize.toString());
    await expect(page).toHaveURL(/\/login/);
    await page.getByLabel(/Email/).fill(ADMIN.email);
    await page.getByLabel(/Пароль|Password/).fill(ADMIN.password);
    await page.getByRole("button", { name: /Войти|Sign in/ }).click();
    await expect(page).toHaveURL(/\/consent/);
    await expect(page.getByText("E2E Agent")).toBeVisible();
    await page.getByRole("button", { name: /Разрешить|Allow/ }).click();
    await expect.poll(() => callback).toContain("code=");
    const code = new URL(callback).searchParams.get("code") ?? "";
    expect(new URL(callback).searchParams.get("state")).toBe("xyz");
    await ctx.close();

    const tokenRes = await fetch(new URL("/api/auth/oauth2/token", baseURL), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirect,
        client_id,
        code_verifier: verifier,
        resource,
      }),
    });
    const tokens = (await tokenRes.json()) as { access_token?: string; error?: string };
    expect(tokens.error).toBeUndefined();
    const { body } = await mcp(baseURL!, "/mcp/editor", "tools/list", {}, tokens.access_token);
    const names = ((body.result?.tools ?? []) as { name: string }[]).map((t) => t.name);
    expect(names).toContain("create_recipe");
    const me = await callTool(baseURL!, "/mcp/editor", "list_recipes", { limit: 1 }, tokens.access_token);
    expect(JSON.parse(me.text).recipes[0].status).toBeDefined();
  });
  test("sub-recipes: as a section, inside the step that mentions them, or first", async ({
    page,
    baseURL,
  }) => {
    await login(page, "/en");
    await page.goto("/en/tokens");
    await page.getByPlaceholder(/Name/).fill("e2e sub-recipes");
    await page.getByRole("button", { name: "Create token" }).click();
    const token = await page.locator("input[readonly]").inputValue();
    const create = (slug: string, data: unknown) =>
      callTool(baseURL!, "/mcp/editor", "create_recipe", { slug, recipe: data }, token);
    const simple = (en: string, ru: string) => ({
      title: { ru, en },
      servings: { amount: 2 },
      sections: [{ id: "main", steps: [{ id: "s1", text: { ru: `${ru}: шаг`, en: `${en}: step` } }] }],
    });
    for (const [slug, en, ru] of [
      ["e2e-rice", "Rice", "Рис"],
      ["e2e-sauce", "Sauce", "Соус"],
      ["e2e-salad", "Salad", "Салат"],
    ] as const)
      expect((await create(slug, simple(en, ru))).isError).toBe(false);
    const parent = await create("e2e-bowl", {
      title: { ru: "Боул", en: "Bowl" },
      servings: { amount: 2 },
      subRecipes: [{ slug: "e2e-rice" }, { slug: "e2e-sauce" }, { slug: "e2e-salad" }],
      sections: [
        { id: "salad", title: { ru: "Начинка", en: "Filling" }, recipe: "e2e-salad" },
        {
          id: "main",
          title: { ru: "Сборка", en: "Assembly" },
          steps: [
            { id: "a", text: { ru: "Нарезать овощи", en: "Chop the vegetables" } },
            { id: "b", text: { ru: "Сделать {{recipe:e2e-sauce}}", en: "Make the {{recipe:e2e-sauce}}" } },
            { id: "c", text: { ru: "Собрать боул", en: "Assemble the bowl" } },
          ],
        },
      ],
    });
    expect(parent.isError, parent.text).toBe(false);

    await page.goto("/en/r/e2e-bowl");
    await page.getByRole("tab", { name: "Cook" }).click();
    const main = page.locator("main");
    // Collapsed: rice first, the salad section as one row, the sauce only as the step's toggle.
    await expect(main.locator("[aria-expanded], [role=checkbox]")).toHaveText([
      /Part of this recipe: Rice/,
      /01Filling: Salad/,
      /Chop the vegetables/,
      /Make the Sauce/,
      "Sauce",
      /▸/,
      /Assemble the bowl/,
    ]);
    await expect(main.getByText("Sauce: step")).toHaveCount(0);
    await page.screenshot({ path: "test-results/sub-recipes-collapsed.png", fullPage: true });

    const step = main.getByRole("checkbox").filter({ hasText: "Make the Sauce" });
    // The sub-recipe's name toggles the step's expansion too, instead of navigating away.
    await step.getByRole("button", { name: "Sauce", exact: true }).click();
    await expect(main.getByText("Sauce: step")).toBeVisible();
    await expect(page).toHaveURL(/\/en\/r\/e2e-bowl$/);
    await step.getByRole("button", { name: "Collapse" }).click();
    await expect(main.getByText("Sauce: step")).toHaveCount(0);
    await step.getByRole("button", { name: "Expand" }).click();
    await expect(main.getByText("Sauce: step")).toBeVisible();
    await expect(step).toHaveAttribute("aria-checked", "false");
    await main.getByRole("button", { name: /Filling: Salad/ }).click();
    await expect(main.getByText("Salad: step")).toBeVisible();
    await page.screenshot({ path: "test-results/sub-recipes-expanded.png", fullPage: true });

    await page.getByRole("tab", { name: "Prep" }).click();
    await expect(main.locator("[aria-expanded]")).toHaveText([/Rice/, /Sauce/, /01Filling: Salad/]);
  });
});
