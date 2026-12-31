#!/usr/bin/env node
/**
 * Bilingual docs parity gate.
 *
 * `docs/` is the English source of truth and `docs/zh/` mirrors it. This
 * check enforces the rules documented in CONTRIBUTING.md so translation
 * drift fails CI instead of reaching the rendered site:
 *
 * 1. Path parity — every file under docs/ has a twin at the same relative
 *    path under docs/zh/, and vice versa.
 * 2. Code-block parity — every fenced code block (delimiters included) is
 *    byte-identical between the English and Chinese page, in the same
 *    order; only prose is translated.
 * 3. Stability list parity — the `s200/...` entry tokens enumerated in the
 *    stability contract are identical in both languages (an entry added to
 *    one frozen/stable list must be added to the other).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const enDir = join(root, 'docs');
const zhDir = join(root, 'docs', 'zh');

/** All regular files under `dir`, as sorted POSIX relative paths. */
function listFiles(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push(relative(dir, full).split(sep).join('/'));
      }
    }
  };
  walk(dir);
  return files.sort();
}

/**
 * Extracts fenced code blocks with their opening/closing delimiters.
 * Handles backtick and tilde fences of any length (closing fence must use
 * the same character, at least the opening length, and nothing after it).
 * Each block keeps exact bytes — line endings included — by slicing the
 * source text between offsets.
 */
function extractCodeBlocks(text) {
  const blocks = [];
  const lines = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    lines.push({ text: line, start: offset });
    offset += line.length + 1;
  }
  let i = 0;
  while (i < lines.length) {
    const open = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(lines[i].text);
    if (!open) {
      i += 1;
      continue;
    }
    const fence = open[1];
    const ch = fence[0];
    const closeRe = new RegExp(
      `^ {0,3}${ch === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`
    );
    const startLine = i;
    let closeLine = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (closeRe.test(lines[j].text)) {
        closeLine = j;
        break;
      }
    }
    if (closeLine === -1) {
      blocks.push({
        unclosed: true,
        line: startLine + 1,
        text: lines.slice(startLine).map((line) => line.text).join('\n'),
      });
      break;
    }
    const end = lines[closeLine].start + lines[closeLine].text.length;
    blocks.push({
      line: startLine + 1,
      text: text.slice(lines[startLine].start, end),
    });
    i = closeLine + 1;
  }
  return blocks;
}

/** First line where two blocks differ, or -1 when identical. */
function firstDifferingLine(a, b) {
  const al = a.split('\n');
  const bl = b.split('\n');
  const max = Math.max(al.length, bl.length);
  for (let i = 0; i < max; i += 1) {
    if (al[i] !== bl[i]) {
      return i;
    }
  }
  return -1;
}

/** The `s200/...` package-entry tokens in one page's code blocks. */
function stabilityEntries(text) {
  const tokens = new Set();
  for (const block of extractCodeBlocks(text)) {
    for (const match of block.text.matchAll(/\bs200(?:\/[a-z0-9*-]+)*/g)) {
      tokens.add(match[0]);
    }
  }
  return tokens;
}

const errors = [];
const enFiles = listFiles(enDir).filter((rel) => !rel.startsWith('zh/'));
const zhFiles = listFiles(zhDir);
const enSet = new Set(enFiles);
const zhSet = new Set(zhFiles);

for (const rel of enFiles) {
  if (!zhSet.has(rel)) {
    errors.push(`missing in docs/zh/: ${rel}`);
  }
}
for (const rel of zhFiles) {
  if (!enSet.has(rel)) {
    errors.push(`missing in docs/: ${rel}`);
  }
}

let markdownPages = 0;
let codeBlocks = 0;
for (const rel of enFiles) {
  if (!zhSet.has(rel)) {
    continue;
  }
  if (!rel.endsWith('.md')) {
    continue;
  }
  markdownPages += 1;
  const enBlocks = extractCodeBlocks(readFileSync(join(enDir, rel), 'utf8'));
  const zhBlocks = extractCodeBlocks(readFileSync(join(zhDir, rel), 'utf8'));
  for (const [side, blocks] of [
    ['docs', enBlocks],
    ['docs/zh', zhBlocks],
  ]) {
    for (const block of blocks) {
      if (block.unclosed) {
        errors.push(`${side}/${rel}:${block.line}: unclosed fenced code block`);
      }
    }
  }
  codeBlocks += enBlocks.length;
  if (enBlocks.length !== zhBlocks.length) {
    errors.push(
      `${rel}: code block count differs (en ${enBlocks.length}, zh ${zhBlocks.length})`
    );
    continue;
  }
  for (let i = 0; i < enBlocks.length; i += 1) {
    const en = enBlocks[i];
    const zh = zhBlocks[i];
    if (en.text === zh.text) {
      continue;
    }
    const diffLine = firstDifferingLine(en.text, zh.text);
    errors.push(
      `${rel}: code block ${i + 1} differs (en line ${en.line + diffLine}, ` +
        `zh line ${zh.line + diffLine}) — code blocks must be byte-identical`
    );
  }
}

// The stability page doubles as the entry contract: the frozen and stable
// entry lists must name the same packages in both languages.
const enStability = join(enDir, 'stability.md');
const zhStability = join(zhDir, 'stability.md');
if (enSet.has('stability.md') && zhSet.has('stability.md')) {
  const enEntries = stabilityEntries(readFileSync(enStability, 'utf8'));
  const zhEntries = stabilityEntries(readFileSync(zhStability, 'utf8'));
  const missingZh = [...enEntries].filter((token) => !zhEntries.has(token)).sort();
  const extraZh = [...zhEntries].filter((token) => !enEntries.has(token)).sort();
  if (missingZh.length > 0) {
    errors.push(
      `stability.md entry list differs: missing in docs/zh/stability.md: ${missingZh.join(', ')}`
    );
  }
  if (extraZh.length > 0) {
    errors.push(
      `stability.md entry list differs: extra in docs/zh/stability.md: ${extraZh.join(', ')}`
    );
  }
}

if (errors.length > 0) {
  for (const error of errors) {
    console.error(error);
  }
  console.error(`\ndocs parity FAILED: ${errors.length} issue(s)`);
  process.exit(1);
}

console.log(
  `docs parity OK: ${markdownPages} pages paired, ${codeBlocks} code blocks byte-identical`
);
