// Turns ai/proposal-guide.md (the briefing Gemini gets in the staff portal) into worker/aiGuide.gen.ts,
// so the Worker can send it. Runs first in every build; also run it by hand after editing the guide:
//   node scripts/gen-ai-guide.mjs
// Prices in the "## Known prices" section may be used by the AI without staff typing them (see guardPrices).
import { readFileSync, writeFileSync } from "node:fs";

const md = readFileSync("ai/proposal-guide.md", "utf8").replace(/\r\n/g, "\n");
const body = md.slice(md.indexOf("\n## ") + 1).trim(); // the intro for humans stays out
const known = ("\n" + body).split("\n## ").find((sec) => sec.startsWith("Known prices\n")) ?? "";
const prices = [...new Set([...known.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1])))];
const out = `// Generated from ai/proposal-guide.md by scripts/gen-ai-guide.mjs. Don't edit: edit the .md and run the script.
export const AI_GUIDE = ${JSON.stringify(body)};
export const KNOWN_PRICES: number[] = ${JSON.stringify(prices)};
`;
writeFileSync("worker/aiGuide.gen.ts", out);
console.log(`AI guide: ${body.length} characters, known prices: ${prices.join(", ") || "none"}`);
