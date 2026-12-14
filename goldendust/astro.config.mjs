import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";

export default defineConfig({
  site: "https://www.goldendustsafaris.com",
  trailingSlash: "never",
  build: { format: "file" },
  // keep scripts in separate files so the admin pages can use a strict Content-Security-Policy
  vite: { build: { assetsInlineLimit: 0 } },
  integrations: [
    sitemap({
      // the printable itinerary, the 404 pages, the admin and staff pages stay out of Google (in every language)
      filter: (p) => !/^\/(?:(?:nl|de|fr|it|es)\/)?(admin|team|itinerary|404)(\/|\.html|$)/.test(new URL(p).pathname),
      // English at the root, the other languages under /nl, /de, /fr, /it and /es (adds hreflang links)
      i18n: { defaultLocale: "en", locales: { en: "en", nl: "nl", de: "de", fr: "fr", it: "it", es: "es" } },
    }),
  ],
});
