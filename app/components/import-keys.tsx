import type { Lang } from "@shared/l10n";
import type { ReactNode } from "react";
import { Form, useNavigation } from "react-router";

/** "Services for import" on the tokens page (ADR 0016): write-only per-user API keys with setup steps. */

export type KeyKind = "groq" | "gemini";
export type KeyCheck = "ok" | "invalid" | "rate_limited" | "unreachable";
export type KeyStatus = {
  last4: string;
  updatedAt: string;
  lastCheck: KeyCheck | null;
  lastCheckAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
};
export type KeyActionResult = { kind: KeyKind; check?: KeyCheck; error?: string };

const link = (href: string, label = href.replace(/^https:\/\//, "")) => (
  <a className="underline" href={href} target="_blank" rel="noreferrer">
    {label}
  </a>
);

const TEXT = {
  ru: {
    title: "Сервисы для импорта",
    intro:
      "Агент может попросить сервер скачать страницу или видео (start_import). Речь расшифровывает Groq, видео без речи описывает Gemini. Ключи ваши: сайт вызывает сервисы только с ними. Оба необязательны, бесплатных тарифов хватает.",
    unavailable: "Хранение ключей не настроено на сервере (SECRETS_KEY).",
    noExtractor: "Сервис импорта на сервере не запущен (EXTRACTOR_URL), ключи пока не используются.",
    placeholder: "Вставьте ключ",
    save: "Сохранить",
    replace: "Заменить",
    check: "Проверить",
    remove: "Удалить",
    set: (last4: string, date: string) => `Сохранён · заканчивается на …${last4} · обновлён ${date}`,
    used: "использован",
    howTo: "Как получить ключ",
    checks: {
      ok: "Ключ работает",
      invalid: "Сервис отклонил ключ",
      rate_limited: "Ключ верный, но лимит бесплатного тарифа сейчас исчерпан",
      unreachable: "Не удалось связаться с сервисом, ключ сохранён без проверки",
    },
    notSaved: "Ключ не сохранён",
  },
  en: {
    title: "Services for import",
    intro:
      "An agent can ask the server to download a page or video (start_import). Groq transcribes speech; Gemini describes videos without speech. The keys are yours: the site calls these services only with them. Both are optional, and the free tiers are enough.",
    unavailable: "Key storage is not configured on the server (SECRETS_KEY).",
    noExtractor:
      "The import service isn't running on the server (EXTRACTOR_URL), so the keys aren't used yet.",
    placeholder: "Paste the key",
    save: "Save",
    replace: "Replace",
    check: "Check",
    remove: "Remove",
    set: (last4: string, date: string) => `Set · ends in …${last4} · updated ${date}`,
    used: "last used",
    howTo: "How to get a key",
    checks: {
      ok: "The key works",
      invalid: "The service rejected the key",
      rate_limited: "The key is valid, but the free-tier limit is used up right now",
      unreachable: "Couldn't reach the service; the key is saved unchecked",
    },
    notSaved: "The key was not saved",
  },
};

type Service = { kind: KeyKind; name: Record<Lang, string>; steps: Record<Lang, ReactNode> };

const SERVICES: Service[] = [
  {
    kind: "groq",
    name: { ru: "Groq API key (расшифровка речи)", en: "Groq API key (speech-to-text)" },
    steps: {
      ru: (
        <>
          <ol className="list-decimal space-y-1 pl-5">
            <li>
              Откройте {link("https://console.groq.com")} и войдите (Google, GitHub или email). Карта не
              нужна.
            </li>
            <li>
              <b>Settings → Data Controls</b> ({link("https://console.groq.com/settings/data-controls")}):
              включите <b>Zero Data Retention</b>. Импорт не использует batch и fine-tuning, ничего не
              сломается.
            </li>
            <li>
              <b>API Keys</b> ({link("https://console.groq.com/keys")}) → <b>Create API Key</b>, назовите{" "}
              <code>recipes</code>.
            </li>
            <li>
              Сразу скопируйте ключ (начинается с <code>gsk_</code>): Groq показывает его один раз.
            </li>
            <li>Вставьте его сюда и нажмите «Сохранить». Страница проверит ключ.</li>
          </ol>
          <p className="mt-2">
            Бесплатно — примерно 100 расшифровок и 2 часа аудио в день; точные лимиты в консоли Groq:{" "}
            <b>Settings → Limits</b>. Чтобы отозвать ключ, удалите его там.
          </p>
        </>
      ),
      en: (
        <>
          <ol className="list-decimal space-y-1 pl-5">
            <li>
              Open {link("https://console.groq.com")} and sign in (Google, GitHub or email). No card needed.
            </li>
            <li>
              <b>Settings → Data Controls</b> ({link("https://console.groq.com/settings/data-controls")}):
              turn on <b>Zero Data Retention</b>. Imports don't use batch jobs or fine-tuning, so nothing
              breaks.
            </li>
            <li>
              <b>API Keys</b> ({link("https://console.groq.com/keys")}) → <b>Create API Key</b>, name it{" "}
              <code>recipes</code>.
            </li>
            <li>
              Copy the key right away (it starts with <code>gsk_</code>). Groq shows it only once.
            </li>
            <li>Paste it here and click Save. The page checks it.</li>
          </ol>
          <p className="mt-2">
            Free limits are roughly 100 transcriptions and 2 hours of audio a day; your exact numbers are
            under <b>Settings → Limits</b> in the Groq console. Remove the key there to revoke it.
          </p>
        </>
      ),
    },
  },
  {
    kind: "gemini",
    name: { ru: "Gemini API key (видео без речи)", en: "Gemini API key (videos without speech)" },
    steps: {
      ru: (
        <>
          <ol className="list-decimal space-y-1 pl-5">
            <li>
              Откройте {link("https://aistudio.google.com/apikey")} и войдите с Google-аккаунтом (18+).
              Примите условия — проект Google Cloud создастся сам.
            </li>
            <li>
              Нажмите <b>Create API key</b>. Если спросят, ограничьте ключ Gemini API.
            </li>
            <li>Скопируйте ключ, вставьте сюда и нажмите «Сохранить». Страница проверит ключ.</li>
            <li>
              Платёжный аккаунт не подключайте, если не нужен платный тариф: для импорта хватает бесплатного.
            </li>
          </ol>
          <p className="mt-2">
            На бесплатном тарифе Google может использовать отправленное для улучшения своих продуктов, а
            проверяющие могут это читать. Импорт отправляет только публичные видео. До 8 часов YouTube-видео в
            день; лимиты запросов видны в AI Studio. Чтобы отозвать ключ, удалите его в AI Studio.
          </p>
        </>
      ),
      en: (
        <>
          <ol className="list-decimal space-y-1 pl-5">
            <li>
              Open {link("https://aistudio.google.com/apikey")} and sign in with a Google account (18+).
              Accept the terms; a Google Cloud project is created for you.
            </li>
            <li>
              Click <b>Create API key</b>. If asked, restrict it to the Gemini API.
            </li>
            <li>Copy the key, paste it here and click Save. The page checks it.</li>
            <li>
              Don't add a billing account unless you want the paid tier; the free tier is enough for imports.
            </li>
          </ol>
          <p className="mt-2">
            On the free tier Google may use what's sent to improve its products, and reviewers may read it.
            Imports send only public videos. Up to 8 hours of YouTube video a day; your rate limits are shown
            in AI Studio. Delete the key in AI Studio to revoke it.
          </p>
        </>
      ),
    },
  },
];

export function ImportKeys({
  lang,
  statuses,
  available,
  extractor,
  result,
}: {
  lang: Lang;
  statuses: Record<KeyKind, KeyStatus | null>;
  available: boolean;
  extractor: boolean;
  result: KeyActionResult | undefined;
}) {
  const t = TEXT[lang];
  const nav = useNavigation();
  const busy = (kind: KeyKind) => nav.state !== "idle" && nav.formData?.get("kind") === kind;
  const date = (iso: string) => new Date(iso).toLocaleDateString(lang);

  return (
    <section className="mt-8">
      <h2 className="mb-2 text-xl">{t.title}</h2>
      <p className="mb-3 text-sm text-muted">{t.intro}</p>
      {!available && <p className="card mb-3 p-3 text-sm text-danger">{t.unavailable}</p>}
      {available && !extractor && <p className="card mb-3 p-3 text-sm text-muted">{t.noExtractor}</p>}
      {SERVICES.map((s) => {
        const status = statuses[s.kind];
        const mine = result?.kind === s.kind ? result : undefined;
        const check = mine?.check ?? status?.lastCheck ?? null;
        return (
          <div key={s.kind} className="card mb-3 p-4" data-testid={`key-${s.kind}`}>
            <label className="label mb-2 block" htmlFor={`key-${s.kind}`}>
              {s.name[lang]}
            </label>
            {status && (
              <p className="mb-2 text-sm">
                {t.set(status.last4, date(status.updatedAt))}
                {status.lastUsedAt && (
                  <span className="text-muted">
                    {" "}
                    · {t.used} {date(status.lastUsedAt)}
                  </span>
                )}
              </p>
            )}
            {mine?.error && (
              <p className="mb-2 text-sm text-danger" role="alert">
                {t.notSaved}: {mine.error}
              </p>
            )}
            {check && (
              <p
                className={`mb-2 text-sm ${check === "ok" ? "text-ink" : check === "invalid" ? "text-danger" : "text-muted"}`}
                role="status"
              >
                {mine?.check === "invalid" ? `${t.notSaved}: ` : ""}
                {check === "ok" ? "✓ " : ""}
                {t.checks[check]}
              </p>
            )}
            {status?.lastError && !mine && <p className="mb-2 text-sm text-danger">{status.lastError}</p>}
            {/* Remounts when the stored key changes, so a saved key never stays in the input. */}
            <Form method="post" className="flex flex-wrap gap-2" key={status?.updatedAt ?? "none"}>
              <input type="hidden" name="kind" value={s.kind} />
              <input
                id={`key-${s.kind}`}
                className="input min-w-0 flex-1 font-mono text-sm"
                name="value"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={t.placeholder}
                disabled={!available}
              />
              <button
                type="submit"
                name="intent"
                value="key-save"
                className="btn btn-primary flex-none"
                disabled={!available || busy(s.kind)}
              >
                {status ? t.replace : t.save}
              </button>
              {status && (
                <>
                  <button
                    type="submit"
                    name="intent"
                    value="key-check"
                    className="btn flex-none"
                    formNoValidate
                    disabled={busy(s.kind)}
                  >
                    {t.check}
                  </button>
                  <button
                    type="submit"
                    name="intent"
                    value="key-remove"
                    className="btn btn-ghost flex-none text-danger"
                    formNoValidate
                  >
                    {t.remove}
                  </button>
                </>
              )}
            </Form>
            <details className="mt-3 text-sm">
              <summary className="cursor-pointer text-muted">{t.howTo}</summary>
              <div className="mt-2">{s.steps[lang]}</div>
            </details>
          </div>
        );
      })}
    </section>
  );
}
