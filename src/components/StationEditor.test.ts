// Structural accessibility guard for StationEditor.tsx (issue #26).
//
// The test suite runs in pure Node (no DOM/jsdom), so we inspect the TSX
// source directly to pin:
// 1. Every form field (<input> and <select>) has a programmatic accessible name
//    via `aria-label` (not placeholder-only), including the station name and
//    stream URL inputs while keeping their helpful placeholders.
// 2. The validation error container carries `role="alert"` so screen readers
//    announce validation failures immediately.

import { test, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const editorPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "StationEditor.tsx");
const source = fs.readFileSync(editorPath, "utf8");

/**
 * Extract all JSX opening/self-closing tags for a given element name while
 * respecting `{ ... }` expressions (so `=>` inside `onChange={(e) => ...}`
 * does not prematurely terminate the tag) and string literals.
 */
function extractJsxTags(src: string, tagName: string): string[] {
  const tags: string[] = [];
  const opener = new RegExp(`<${tagName}(?=[\\s/>])`, "g");
  let match: RegExpExecArray | null;

  while ((match = opener.exec(src)) !== null) {
    let i = match.index + match[0].length;
    let braceDepth = 0;
    let quote: string | null = null;

    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (ch === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
      } else if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === ">" && braceDepth === 0) {
        tags.push(src.slice(match.index, i + 1));
        break;
      }
      i += 1;
    }
  }

  return tags;
}

test("every <input> and <select> in StationEditor has a non-empty aria-label (issue #26)", () => {
  const inputs = extractJsxTags(source, "input");
  const selects = extractJsxTags(source, "select");

  expect(inputs.length).toBe(3); // name, frequency, stream URL
  expect(selects.length).toBe(1); // band

  for (const tag of [...inputs, ...selects]) {
    expect(tag, `form control missing aria-label:\n${tag}`).toMatch(
      /\baria-label=(?:"[^"]+"|\{[^}]+\})/
    );
  }
});

test("name and stream-URL inputs have programmatic aria-labels and keep their placeholders (issue #26)", () => {
  const inputs = extractJsxTags(source, "input");

  const nameInput = inputs.find((t) => /\bvalue=\{name\}/.test(t));
  expect(nameInput, "expected name input bound to value={name}").toBeDefined();
  expect(nameInput).toMatch(/\baria-label="[^"]*Name[^"]*"/i);
  expect(nameInput).toMatch(/\bplaceholder="Название \/ Name"/);

  const urlInput = inputs.find((t) => /\bvalue=\{url\}/.test(t));
  expect(urlInput, "expected stream URL input bound to value={url}").toBeDefined();
  expect(urlInput).toMatch(/\baria-label="[^"]*Stream URL[^"]*"/i);
  expect(urlInput).toMatch(/\bplaceholder="https:\/\/example\.com\/stream\.mp3"/);
});

test('validation error container uses role="alert" so screen readers announce it (issue #26)', () => {
  const errorBlockMatch = source.match(/\{error\s*&&\s*\(([\s\S]*?)\)\}/);
  expect(errorBlockMatch, "expected {error && (...)} block in StationEditor.tsx").not.toBeNull();

  const errorBlock = errorBlockMatch![1];
  const divs = extractJsxTags(errorBlock, "div");
  expect(divs.length).toBeGreaterThanOrEqual(1);
  expect(divs.some((tag) => /\brole="alert"/.test(tag))).toBe(true);
});
