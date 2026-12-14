# Golden Dust Safaris website

Static site built with [Astro](https://astro.build). Hosted on Cloudflare Pages, domain at GoDaddy.

## Where things live

| What | File |
| --- | --- |
| Tours (itineraries, prices, SEO text) | `src/data/tours.wix.json` (content) and `src/data/tours.ts` (titles, descriptions, routes) |
| Blog posts | `src/content/blog/*.md`, one file per post |
| Homepage | `src/pages/index.astro` |
| WhatsApp number, Instagram, logo | `src/lib/site.ts` |
| Colors and fonts | `src/styles/global.css` |
| Old-URL redirects | `public/_redirects` |

## Commands

```
npm install
npm run dev      # local preview at http://localhost:4321
npm run build    # builds to dist/ (also copies images from Wix into public/images)
```

## Deploy (Cloudflare Pages)

- Framework preset: Astro
- Build command: `npm run build`
- Output directory: `dist`

Every push to `main` redeploys the site.

## Staff proposals (/team)

Staff build client proposals at `/team` (hidden from Google, behind one shared staff password).

- Uses the live admin rates, areas, camps and add-ons. Admin fee and margin always come from Costs & rules.
- For what the planner can't do, staff add camps or places that aren't in admin, a rate for a stop, or extra costs (flights, supplements, dinners). A fly-in place (e.g. Zanzibar) gets no vehicle or guide days.
- **Ask AI** (Gemini) turns a typed instruction (or a pasted client message) into those changes. What Gemini knows about how we build proposals (route rules, seasons, child policies, writing style, known prices) is in `ai/proposal-guide.md`: edit it in plain words and deploy. Prices are always worked out by the planner engine. Any price the AI uses that the staff member didn't type is removed and flagged.
- Every save is a new version (`GDP-1001` v1, v2 …) and keeps the admin rates it was priced with. The PDF is `/itinerary#proposal=<id>` (language prefix for other languages).

Setup in Cloudflare → Worker → Settings → Variables and Secrets: `STAFF_PASSWORD` (12+ characters) and `GEMINI_API_KEY` (Google AI Studio). The model is `GEMINI_MODEL` in `wrangler.jsonc`. Database: run `npx wrangler d1 migrations apply goldendust-planner --remote` once for the `proposals` table.
