import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { classifyUrl, youtubeWatchUrl } from "@server/imports/url";
import { checkKey, seal, unseal } from "@server/secrets";

describe("secret sealing", () => {
  const key = randomBytes(32);

  test("round-trips and binds the ciphertext to its row", () => {
    const sealed = seal(key, "gsk_live_secret", "user-1:groq");
    expect(sealed.ciphertext).not.toContain("gsk_");
    expect(unseal(key, sealed, "user-1:groq")).toBe("gsk_live_secret");
    expect(() => unseal(key, sealed, "user-2:groq")).toThrow();
    expect(() => unseal(randomBytes(32), sealed, "user-1:groq")).toThrow();
  });

  test("uses a fresh IV every time", () => {
    expect(seal(key, "same", "a").ciphertext).not.toBe(seal(key, "same", "a").ciphertext);
  });
});

describe("key check", () => {
  const respond = (status: number) => async () => new Response("{}", { status });

  test("maps provider responses", async () => {
    expect(await checkKey("groq", "k", respond(200))).toBe("ok");
    expect(await checkKey("groq", "k", respond(401))).toBe("invalid");
    expect(await checkKey("gemini", "k", respond(400))).toBe("invalid");
    expect(await checkKey("gemini", "k", respond(429))).toBe("rate_limited");
    expect(await checkKey("gemini", "k", respond(502))).toBe("unreachable");
    expect(
      await checkKey("groq", "k", async () => {
        throw new Error("offline");
      }),
    ).toBe("unreachable");
  });

  test("sends the key in the provider's header", async () => {
    const seen: Request[] = [];
    const capture = async (req: Request | string | URL) => {
      seen.push(req as Request);
      return new Response("{}");
    };
    await checkKey("groq", "gsk_abc", capture as never);
    await checkKey("gemini", "AIza_abc", capture as never);
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer gsk_abc");
    expect(seen[1]?.headers.get("x-goog-api-key")).toBe("AIza_abc");
  });
});

describe("import urls", () => {
  test("accepts public http(s) only", () => {
    expect(classifyUrl("ftp://example.com/x")).toBeNull();
    expect(classifyUrl("http://localhost:3000/")).toBeNull();
    expect(classifyUrl("http://10.0.0.5/")).toBeNull();
    expect(classifyUrl("http://169.254.169.254/latest")).toBeNull();
    expect(classifyUrl("https://user:pw@example.com/")).toBeNull();
    expect(classifyUrl("not a url")).toBeNull();
  });

  test("detects platforms and drops tracking params", () => {
    expect(classifyUrl("https://www.instagram.com/reel/DgNxndUNc-o/?igsh=abc&evlk=x")).toEqual({
      url: "https://www.instagram.com/reel/DgNxndUNc-o/",
      platform: "instagram",
    });
    expect(classifyUrl("https://youtu.be/dQw4w9WgXcQ?si=xyz")?.platform).toBe("youtube");
    expect(classifyUrl("https://instagram.com/reel/ABC/")?.url).toBe("https://www.instagram.com/reel/ABC/");
    expect(classifyUrl("https://m.facebook.com/reel/1/")?.url).toBe("https://www.facebook.com/reel/1/");
    expect(classifyUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10&si=x")?.url).toBe(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    );
    expect(classifyUrl("https://www.facebook.com/watch/?v=987&ref=sharing")?.url).toBe(
      "https://www.facebook.com/watch/?v=987",
    );
    expect(classifyUrl("https://vm.tiktok.com/ZMabc/")?.platform).toBe("tiktok");
    expect(classifyUrl("https://x.com/user/status/1")?.platform).toBe("x");
    expect(classifyUrl("https://eda.ru/recepty/syrniki?utm_source=tg&page=2#top")).toEqual({
      url: "https://eda.ru/recepty/syrniki?page=2",
      platform: null,
    });
  });

  test("youtube watch url for Gemini", () => {
    expect(youtubeWatchUrl("https://youtu.be/dQw4w9WgXcQ", "youtube")).toBe(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    );
    expect(youtubeWatchUrl("https://www.youtube.com/shorts/dQw4w9WgXcQ", "youtube")).toBe(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    );
    expect(youtubeWatchUrl("https://www.instagram.com/reel/x/", "instagram")).toBeNull();
  });
});
