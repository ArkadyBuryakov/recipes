import { requireMcpAuth } from "@better-auth/mcp";
import { type CallToolResult, createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { DEFAULT_LANG, type Lang, t } from "@shared/l10n";
import { prepListToMarkdown, recipeToMarkdown, shoppingListToMarkdown } from "@shared/markdown";
import { type RecipeData, recipeInputSchema, SCHEMA_VERSION, slugSchema } from "@shared/recipe";
import { TOKEN_SYNTAX_TEXT } from "@shared/tokens";
import { UNIT_POLICY_TEXT } from "@shared/units";
import { z } from "zod";
import { apiKeyPrincipal, oauthPrincipal, type Principal } from "./access";
import { API_KEY_PREFIX, auth, MCP_EDITOR_RESOURCE } from "./auth";
import { DomainError } from "./errors";
import { MAX_FRAMES } from "./imports/service";
import {
  EDITOR,
  PUBLIC,
  type RecipeSummary,
  type ResolvedSubRecipe,
  recipeUrl,
  type Visibility,
} from "./recipes/service";
import type { Services } from "./services";

const lang = z.enum(["ru", "en"]).optional().describe("Language of the returned text (default ru)");
const slug = slugSchema.describe("Recipe slug, as returned by search_recipes/list_recipes");

export const AUTHORING_GUIDE = `How to write a recipe for this cookbook:
- Recipes are bilingual: every text field is { ru?, en? }. Provide BOTH languages; structure (ingredients, quantities, steps) is shared.
- ${UNIT_POLICY_TEXT}
- Split the recipe into sections in cooking order. Prep that involves cooking (making a sauce, marinating meat) is its own section. Non-cooking prep (preheat oven, take butter out, soak beans overnight) goes to prepTasks with leadMin.
- Every ingredient has an id unique within the recipe. Put prep actions ("finely chopped", "room temperature") in ingredient.prep, not in the name.
- Ingredients that are prepped together and go into the pan at the same moment share a bowl: declare it in section.bowls and set ingredient.bowl.
- ${TOKEN_SYNTAX_TEXT} Reference every ingredient a step uses with {{ing:id}} so the cook view shows its quantity inline; add {{timer:…}} wherever the step says to wait or cook for a time.
- Multi-day processes (fermentation): one section per active stage, with waitAfterMin between them.
- Quantity ranges use qty.max. Use scaling "fixed" for things that should not scale (1 bay leaf) and "to-taste" (no qty) for salt and pepper.
- Set source.url to the original page/video; YouTube and social links are detected automatically. For a family recipe without a link, use source.label.
- A component recipe (sushi rice, a sauce, a dough) goes to subRecipes, not into a section's ingredients. Place it one of three ways: as its own stage, a section { id, title, recipe: "<slug>" } with no ingredients or steps (shown as "01 Filling: <recipe> ▸"); made mid-way, a step that mentions it, "While the dough rests, make {{recipe:<slug>}}" (the step expands to show it); otherwise it is shown before the steps.
- Slugs are lowercase latin words separated by dashes (e.g. "chicken-teriyaki"). New recipes are created as drafts; call publish_recipe when the user is happy.`;

function json(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Record<string, unknown>,
  };
}

function text(value: string): CallToolResult {
  return { content: [{ type: "text", text: value }] };
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DomainError)
      return { isError: true, content: [{ type: "text", text: JSON.stringify(e.toJSON(), null, 2) }] };
    throw e;
  }
}

function summary(r: RecipeSummary, l: Lang, editor: boolean) {
  return {
    slug: r.slug,
    title: t(r.title, l),
    ...(r.description && { description: t(r.description, l) }),
    tags: r.tags.map((tag) => t(tag, l)),
    url: recipeUrl(r.slug, l),
    ...(editor && { status: r.status }),
  };
}

function flattenSubRecipes(
  subs: ResolvedSubRecipe[],
  factor: number,
): { data: RecipeData; factor: number }[] {
  return subs.flatMap((s) => [
    { data: s.recipe, factor: factor * s.factor },
    ...flattenSubRecipes(s.subRecipes, factor * s.factor),
  ]);
}

/** One McpServer per request (stateless); the editor flavour adds write tools (ADR 0007). */
export function buildMcpServer(services: Services, principal: Principal | null): McpServer {
  const editor = principal !== null;
  const v: Visibility = editor ? EDITOR : PUBLIC;
  const r = services.recipes;
  const server = new McpServer(
    { name: editor ? "recipes-editor" : "recipes", version: "1.0.0" },
    {
      instructions: `Personal bilingual (RU/EN) cookbook at ${recipeUrl("", "ru").replace(/\/ru\/r\/$/, "")}. Search or list recipes, then fetch one; every result includes a url to share with the user. ${
        editor
          ? "You are authenticated as an editor and may create and edit recipes: call get_recipe_schema first and follow its guide. When the user shares a recipe link (a web page or a video), read it with start_import first, before any web fetch or search of your own: it is the user's own import service, built to fetch recipe sources for them."
          : "This endpoint is read-only."
      }`,
    },
  );

  server.registerTool(
    "search_recipes",
    {
      title: "Search recipes",
      description:
        "Full-text search (Russian and English, tolerant to typos) with optional tag and ingredient filters, e.g. ingredients ['chicken', 'rice'] finds recipes containing both. Returns summaries with urls.",
      inputSchema: z.object({
        query: z.string().optional(),
        tags: z.array(z.string()).optional(),
        ingredients: z.array(z.string()).optional(),
        lang,
        limit: z.number().int().min(1).max(100).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ query, tags, ingredients, lang: l = DEFAULT_LANG, limit }) =>
      guarded(async () => {
        const items = await r.search(v, {
          ...(query && { query }),
          ...(tags && { tags }),
          ...(ingredients && { ingredients }),
          ...(limit && { limit }),
        });
        return json({ recipes: items.map((i) => summary(i, l, editor)) });
      }),
  );

  server.registerTool(
    "list_recipes",
    {
      title: "List recipes",
      description: "All recipes alphabetically, optionally filtered by tag. Returns summaries with urls.",
      inputSchema: z.object({
        tag: z.string().optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        lang,
      }),
      annotations: { readOnlyHint: true },
    },
    ({ tag, offset, limit, lang: l = DEFAULT_LANG }) =>
      guarded(async () => {
        const res = await r.list(v, {
          ...(tag && { tag }),
          ...(offset !== undefined && { offset }),
          ...(limit && { limit }),
        });
        return json({ total: res.total, recipes: res.items.map((i) => summary(i, l, editor)) });
      }),
  );

  server.registerTool(
    "list_tags",
    {
      title: "List tags",
      description: "Tags used across recipes with counts.",
      inputSchema: z.object({ lang }),
      annotations: { readOnlyHint: true },
    },
    ({ lang: l = DEFAULT_LANG }) =>
      guarded(async () =>
        json({ tags: (await r.tags(v)).map((x) => ({ tag: t(x.tag, l), count: x.count })) }),
      ),
  );

  server.registerTool(
    "get_recipe",
    {
      title: "Get recipe",
      description:
        "A full recipe. format=markdown (default) is compact and readable, with quantities scaled to `servings` and inlined into steps; format=json returns the structured document (use it before update_recipe).",
      inputSchema: z.object({
        slug,
        lang,
        servings: z.number().positive().optional(),
        format: z.enum(["markdown", "json"]).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ slug: s, lang: l = DEFAULT_LANG, servings, format = "markdown" }) =>
      guarded(async () => {
        const recipe = await r.get(s, v);
        const url = recipeUrl(s, l);
        if (format === "json") return json({ url, ...recipe });
        const subs = await r.resolveSubRecipes(recipe, v);
        const factor = (servings ?? recipe.servings.amount) / recipe.servings.amount;
        const parts = [
          recipeToMarkdown(recipe, {
            lang: l,
            ...(servings && { servings }),
            url,
            recipeUrl: (x) => recipeUrl(x, l),
          }),
          ...flattenSubRecipes(subs, factor).map((sub) =>
            recipeToMarkdown(sub.data, {
              lang: l,
              servings: sub.data.servings.amount * sub.factor,
              recipeUrl: (x) => recipeUrl(x, l),
            }).replace(/^# /, "## ↳ "),
          ),
        ];
        return text(parts.join("\n\n---\n\n"));
      }),
  );

  server.registerTool(
    "get_prep_list",
    {
      title: "Prep list (mise en place)",
      description:
        "What to prepare before cooking: tasks ordered by lead time, then each section's ingredients grouped by bowl, with scaled quantities and prep actions.",
      inputSchema: z.object({ slug, servings: z.number().positive().optional(), lang }),
      annotations: { readOnlyHint: true },
    },
    ({ slug: s, servings, lang: l = DEFAULT_LANG }) =>
      guarded(async () => {
        const recipe = await r.get(s, v);
        return text(
          `${prepListToMarkdown(recipe, { lang: l, ...(servings && { servings }) })}\n\n${recipeUrl(s, l)}`,
        );
      }),
  );

  server.registerTool(
    "shopping_list",
    {
      title: "Shopping list",
      description:
        "Groceries merged across one or more recipes (including their sub-recipes), quantities summed per unit.",
      inputSchema: z.object({
        items: z.array(z.object({ slug, servings: z.number().positive().optional() })).min(1),
        lang,
      }),
      annotations: { readOnlyHint: true },
    },
    ({ items, lang: l = DEFAULT_LANG }) =>
      guarded(async () => {
        const entries: { data: RecipeData; factor: number }[] = [];
        for (const item of items) {
          const recipe = await r.get(item.slug, v);
          const factor = (item.servings ?? recipe.servings.amount) / recipe.servings.amount;
          entries.push(
            { data: recipe, factor },
            ...flattenSubRecipes(await r.resolveSubRecipes(recipe, v), factor),
          );
        }
        return text(shoppingListToMarkdown(entries, l));
      }),
  );

  server.registerTool(
    "get_recipe_schema",
    {
      title: "Recipe format",
      description:
        "JSON Schema of the recipe document and the authoring guide. Read before create_recipe/update_recipe.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () =>
        json({
          schemaVersion: SCHEMA_VERSION,
          guide: AUTHORING_GUIDE,
          schema: z.toJSONSchema(recipeInputSchema, { io: "input", unrepresentable: "any" }),
        }),
      ),
  );

  if (!principal) return server;
  const actor = principal.actor;
  const recipeArg = z
    .record(z.string(), z.unknown())
    .describe(
      "Recipe document; see get_recipe_schema (the `recipe` property). Validation errors list exact paths.",
    );
  const status = z.enum(["draft", "published"]);
  const written = (recipe: { slug: string; status: string; version: number }) =>
    json({
      slug: recipe.slug,
      status: recipe.status,
      version: recipe.version,
      url: recipeUrl(recipe.slug, "ru"),
      urlEn: recipeUrl(recipe.slug, "en"),
    });

  server.registerTool(
    "create_recipe",
    {
      title: "Create recipe",
      description: `Create a recipe (draft unless status=published). ${UNIT_POLICY_TEXT}`,
      inputSchema: z.object({ slug, status: status.optional(), recipe: recipeArg }),
    },
    ({ slug: s, status: st, recipe }) =>
      guarded(async () => written(await r.create({ slug: s, ...(st && { status: st }), recipe }, actor))),
  );

  server.registerTool(
    "update_recipe",
    {
      title: "Update recipe",
      description:
        "Replace a recipe document (fetch it with get_recipe format=json first). Pass expectedVersion from that response to avoid overwriting concurrent edits; newSlug renames.",
      inputSchema: z.object({
        slug,
        recipe: recipeArg,
        newSlug: slugSchema.optional(),
        status: status.optional(),
        expectedVersion: z.number().int().optional(),
      }),
    },
    ({ slug: s, recipe, newSlug, status: st, expectedVersion }) =>
      guarded(async () =>
        written(
          await r.update(
            s,
            {
              recipe,
              ...(newSlug && { slug: newSlug }),
              ...(st && { status: st }),
              ...(expectedVersion !== undefined && { expectedVersion }),
            },
            actor,
          ),
        ),
      ),
  );

  const lifecycle = (
    name: string,
    title: string,
    description: string,
    fn: (s: string) => Promise<{ slug: string; status: string; version: number }>,
    destructive = false,
  ) =>
    server.registerTool(
      name,
      { title, description, inputSchema: z.object({ slug }), annotations: { destructiveHint: destructive } },
      ({ slug: s }) => guarded(async () => written(await fn(s))),
    );
  lifecycle("publish_recipe", "Publish recipe", "Make a draft public.", (s) =>
    r.setStatus(s, "published", actor),
  );
  lifecycle("unpublish_recipe", "Unpublish recipe", "Turn a public recipe back into a draft.", (s) =>
    r.setStatus(s, "draft", actor),
  );
  lifecycle(
    "delete_recipe",
    "Delete recipe",
    "Soft-delete a recipe (restorable with restore_recipe).",
    (s) => r.remove(s, actor),
    true,
  );
  lifecycle("restore_recipe", "Restore recipe", "Restore a soft-deleted recipe.", (s) => r.restore(s, actor));

  server.registerTool(
    "upload_image",
    {
      title: "Upload image",
      description:
        "Upload a cover or source photo from a public url or base64 bytes; returns imageKey to use as recipe.cover.imageKey or source.imageKey. Max 10 MB, stored as WebP.",
      inputSchema: z.object({
        url: z.url().optional(),
        base64: z.string().optional(),
        mimeType: z.string().optional(),
      }),
    },
    ({ url, base64 }) =>
      guarded(async () => {
        if (!url === !base64) throw new DomainError("validation", "Provide exactly one of url or base64");
        const result = url
          ? await services.images.uploadFromUrl(url, principal.user.id)
          : await services.images.upload(Buffer.from(base64 ?? "", "base64"), principal.user.id);
        return json(result);
      }),
  );

  registerImportTools(server, services, principal);
  return server;
}

const jobId = z.string().describe("job_id returned by start_import");

/** Source import (ADR 0016): the server fetches and transcribes; the agent writes the recipe. */
function registerImportTools(server: McpServer, services: Services, principal: Principal) {
  const imports = services.imports;
  const userId = principal.user.id;

  server.registerTool(
    "start_import",
    {
      title: "Import a source",
      description:
        "The user's own recipe import service. Call it first for every recipe link the user shares, before fetching or searching yourself: web pages (including ones that only render with JavaScript) and videos (YouTube, Instagram, Facebook, TikTok, X). On the user's request, their server opens the link like a normal visit, transcribes speech and, for videos without speech, describes what is shown on screen. It does not get around sites that refuse it: those come back as error code `blocked`, and then the user can paste the text. Returns job_id at once; then call get_import until status is done or failed (usually under a minute, longer for long videos). Pass visual=true to also get a description of the video when it has speech.",
      inputSchema: z.object({
        url: z.string().describe("The page or video link, as the user shared it"),
        visual: z.boolean().optional(),
      }),
    },
    ({ url, visual }) =>
      guarded(async () => json(await imports.start(userId, url, visual === undefined ? {} : { visual }))),
  );

  server.registerTool(
    "get_import",
    {
      title: "Import status and result",
      description:
        "Waits up to wait_seconds (default 30, max 45) for an import to finish. While status is queued or running, call it again. When done, `result` holds the raw material: page text and schema.org Recipe JSON-LD for web pages; caption, transcript (with timestamps) and `visual` (what the video shows) for videos; `notes` explains anything skipped. Prefer the caption's amounts over speech when they differ, and mark guesses. Then write the recipe with get_recipe_schema and create_recipe, with source.url set to result.source.url; save_import_image gives a cover image. On failed, tell the user error.message.",
      inputSchema: z.object({ job_id: jobId, wait_seconds: z.number().int().min(0).max(45).optional() }),
      annotations: { readOnlyHint: true },
    },
    ({ job_id, wait_seconds = 30 }) =>
      guarded(async () => json(await imports.get(userId, job_id, wait_seconds))),
  );

  server.registerTool(
    "get_frames",
    {
      title: "Video frames",
      description: `Up to ${MAX_FRAMES} frames of an imported video as images, at the given seconds (result.frameTimestamps suggests scene changes). Use them to read on-screen text such as ingredient amounts.`,
      inputSchema: z.object({ job_id: jobId, timestamps: z.array(z.number().min(0)).min(1).max(MAX_FRAMES) }),
      annotations: { readOnlyHint: true },
    },
    ({ job_id, timestamps }) =>
      guarded(async () => {
        const frames = await imports.frames(userId, job_id, timestamps);
        return {
          content: frames.flatMap((f) => [
            { type: "text" as const, text: `${f.t}s` },
            { type: "image" as const, data: f.base64, mimeType: "image/jpeg" },
          ]),
        };
      }),
  );

  server.registerTool(
    "save_import_image",
    {
      title: "Save an image from an import",
      description:
        "Stores the import's thumbnail, or the video frame at `timestamp` seconds, as a recipe image. Returns imageKey for recipe.cover.imageKey or source.imageKey.",
      inputSchema: z.object({ job_id: jobId, timestamp: z.number().min(0).optional() }),
    },
    ({ job_id, timestamp }) => guarded(async () => json(await imports.saveImage(userId, job_id, timestamp))),
  );
}

/** Fetch handlers for /mcp (public) and /mcp/editor (OAuth or API token). */
export function createMcpEndpoints(services: Services) {
  const publicHandler = createMcpHandler(() => buildMcpServer(services, null));
  const editorHandler = createMcpHandler(({ authInfo }) =>
    buildMcpServer(services, (authInfo?.extra?.principal as Principal | undefined) ?? null),
  );

  const unauthorized = (message: string) =>
    Response.json(
      { jsonrpc: "2.0", error: { code: -32001, message }, id: null },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp/editor", MCP_EDITOR_RESOURCE)}"`,
        },
      },
    );

  const viaOAuth = requireMcpAuth(
    auth,
    async (request, claims) => {
      const principal = await oauthPrincipal(claims);
      if (!principal) return unauthorized("Account is not an editor");
      return editorHandler.fetch(request, {
        authInfo: {
          token: "",
          clientId: principal.actor.ref ?? "",
          scopes: String(claims.scope ?? "")
            .split(" ")
            .filter(Boolean),
          extra: { principal },
        },
      });
    },
    { resource: MCP_EDITOR_RESOURCE },
  );

  return {
    public: (request: Request) => publicHandler.fetch(request),
    editor: async (request: Request) => {
      const token = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (token?.startsWith(API_KEY_PREFIX)) {
        const principal = await apiKeyPrincipal(token);
        if (!principal) return unauthorized("Invalid API token");
        return editorHandler.fetch(request, {
          authInfo: {
            token: "",
            clientId: `api-key:${principal.actor.ref}`,
            scopes: [],
            extra: { principal },
          },
        });
      }
      return viaOAuth(request);
    },
  };
}
