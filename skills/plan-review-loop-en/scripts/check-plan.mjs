#!/usr/bin/env node
// check-plan — the mechanical gate in front of the review dispatch.
//
// It answers the questions that a review round was previously spending itself on:
// does every landing anchor resolve, does every (new) name really not exist,
// does every Decision N have a row, does the acceptance table have its four
// columns and a non-exit-code message set, and did this version drop a token
// that the previous version had put in.
//
// Design rule: this script decides only what the text can decide. It never
// judges goal, scope, or whether a step is a good idea. A FAIL means "do not
// dispatch yet"; it does not mean "the plan is wrong".
//
// No dependencies. Node >= 18.
//
// Usage:
//   node check-plan.mjs --plan plans/topic/topic-v2.md --record plans/topic/topic-v2-record.md \
//        --prev plans/topic/archive/topic-v1.md --repo . [--json] [--strict] [--allow-drop a,b]
//   node check-plan.mjs --self-test
//
// Exit: 0 = no FAIL, 1 = at least one FAIL, 2 = usage error.

import { readFileSync, readdirSync, statSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join, dirname, basename, extname, relative } from 'node:path';
import { tmpdir } from 'node:os';

// ---------------------------------------------------------------- arguments

function parseArgs(argv) {
  const out = { repo: '.', json: false, strict: false, allowDrop: [], maxFiles: 20000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) fail(`missing value for ${a}`);
      return v;
    };
    if (a === '--plan') out.plan = next();
    else if (a === '--record') out.record = next();
    else if (a === '--prev') out.prev = next();
    else if (a === '--repo') out.repo = next();
    else if (a === '--json') out.json = true;
    else if (a === '--strict') out.strict = true;
    else if (a === '--sheet') out.sheet = true;
    else if (a === '--self-test') out.selfTest = true;
    else if (a === '--allow-drop') out.allowDrop = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--max-files') out.maxFiles = Number(next()) || 20000;
    else if (a === '-h' || a === '--help') out.help = true;
    else fail(`unknown argument: ${a}`);
  }
  return out;
}

function fail(msg) {
  console.error(`check-plan: ${msg}`);
  process.exit(2);
}

// ---------------------------------------------------------------- helpers

const ANCHOR_RE = /`([^`\n]+?)\s*::\s*([^`\n]+?)`/g;
const ANCHOR_ALT_RE = /([\w./\\-]+\.[A-Za-z0-9]{1,6})\s*::\s*`([^`\n]+?)`/g;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'target', 'coverage', '.trash', '__pycache__', '.venv', 'venv', '.next', '.nuxt', 'vendor']);
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.py', '.java', '.go', '.rs', '.kt', '.cs', '.php', '.rb', '.sql', '.json', '.yaml', '.yml', '.md', '.txt', '.toml', '.ini', '.sh', '.ps1', '.xml', '.gradle', '.html', '.css', '.scss', '.properties']);

function readText(p) {
  return readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/** An anchor is a backticked `path :: symbol`. The left side must look like a path. */
function looksLikePath(left) {
  return /[\\/]/.test(left) || (/\.[A-Za-z0-9]{1,6}$/.test(left) && /[A-Za-z]/.test(left));
}

function parseAnchors(text) {
  const found = [];
  const lines = text.split('\n');
  const take = (line, i, file, symbol) => {
    file = file.trim();
    symbol = symbol.trim();
    if (!looksLikePath(file)) return;
    if (/[*?]/.test(file) || /[*?]/.test(symbol)) return; // patterns, not anchors
    found.push({ file, symbol, line: i + 1 });
  };
  lines.forEach((line, i) => {
    for (const m of line.matchAll(ANCHOR_RE)) take(line, i, m[1], m[2]);
    for (const m of line.matchAll(ANCHOR_ALT_RE)) take(line, i, m[1], m[2]);
  });
  return found;
}

function resolveAnchor(anchor, repo) {
  const abs = resolve(repo, anchor.file);
  let st = null;
  try { st = statSync(abs); } catch { return { ok: false, why: 'file not found' }; }
  if (!st.isFile()) return { ok: false, why: 'not a file' };
  if (st.size > 4 * 1024 * 1024) return { ok: true, why: 'file too large to search; skipped' };
  let body;
  try { body = readText(abs); } catch { return { ok: false, why: 'unreadable' }; }
  if (!body.includes(anchor.symbol)) return { ok: false, why: 'symbol not present in file' };
  return { ok: true };
}

function stripMarkdownLine(line) {
  return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '');
}

// ---------------------------------------------------------------- report

function makeReport() {
  const items = [];
  return {
    items,
    add(level, code, where, msg) { items.push({ level, code, where, msg }); },
    get fails() { return items.filter((i) => i.level === 'FAIL'); },
    get warns() { return items.filter((i) => i.level === 'WARN'); },
  };
}

// ---------------------------------------------------------------- checks

const PLAN_ITEMS = [
  [/what the user wants/i, 'item 1: What the User wants'],
  [/core task/i, 'item 2: Core Task and failure symptom'],
  [/start instructions/i, 'item 3: Start instructions'],
  [/^#{1,6}.*\bsteps\b|^\s*(?:\*\*)?steps(?:\*\*)?\b/im, 'item 4: Steps'],
  [/no-go/i, 'item 5: No-go items'],
  [/acceptance/i, 'item 6: Acceptance'],
  [/stop and ask/i, 'item 7: When to stop and ask'],
  [/blind spot/i, 'item 8: Blind Spot List'],
];

function checkPlanItems(plan, rep, strict) {
  for (const [re, label] of PLAN_ITEMS) {
    if (!re.test(plan)) rep.add(strict ? 'FAIL' : 'WARN', 'plan-item', 'plan', `missing ${label}`);
  }
}

function checkVersionLine(plan, planPath, rep) {
  const first = plan.split('\n').find((l) => l.trim().length > 0) || '';
  const fromName = (basename(planPath).match(/-v(\d+)(?:-record)?\.md$/i) || [])[1];
  const fromText = (first.match(/\bv(\d+)\b/i) || [])[1];
  if (!fromText) rep.add('FAIL', 'version-line', 'plan:1', 'the first line gives no version number (vN)');
  else if (fromName && fromText !== fromName) rep.add('FAIL', 'version-line', 'plan:1', `first line says v${fromText}, file name says v${fromName}`);
}

function checkAnchors(text, repo, rep, where) {
  const anchors = parseAnchors(text);
  for (const a of anchors) {
    const r = resolveAnchor(a, repo);
    if (!r.ok) rep.add('FAIL', 'anchor', `${where}:${a.line}`, `\`${a.file} :: ${a.symbol}\` — ${r.why}`);
    else if (r.why) rep.add('WARN', 'anchor', `${where}:${a.line}`, `\`${a.file} :: ${a.symbol}\` — ${r.why}`);
  }
  return anchors;
}

function repoHasName(name, repo, maxFiles) {
  const needle = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^A-Za-z0-9_$])${needle}([^A-Za-z0-9_$]|$)`);
  let seen = 0;
  const stack = [repo];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (seen >= maxFiles) return false;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(p); continue; }
      if (!e.isFile() || !TEXT_EXT.has(extname(e.name).toLowerCase())) continue;
      seen++;
      let body;
      try { if (statSync(p).size > 1024 * 1024) continue; body = readText(p); } catch { continue; }
      if (re.test(body)) return true;
    }
  }
  return false;
}

function checkNameMarks(plan, repo, rep, maxFiles) {
  const newRe = /`([A-Za-z_][\w.$]*)`\s*\(new\)|(?<![`\w])([A-Za-z_][\w.$]*)\s*\(new\)/g;
  for (const m of plan.matchAll(newRe)) {
    const name = (m[1] || m[2] || '').trim();
    if (!name || name.length < 3) continue;
    if (repoHasName(name, repo, maxFiles)) {
      rep.add('FAIL', 'name-mark', 'plan', `\`${name}\` is marked (new) but the name already exists in the repo`);
    }
  }
  const existRe = /\(existing:\s*([^`)]+?)\s*::\s*([^`)]+?)\)/g;
  for (const m of plan.matchAll(existRe)) {
    const r = resolveAnchor({ file: m[1].trim(), symbol: m[2].trim() }, repo);
    if (!r.ok) rep.add('FAIL', 'name-mark', 'plan', `\`${m[1].trim()} :: ${m[2].trim()}\` marked (existing) — ${r.why}`);
  }
}

function splitRow(line) {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let buf = '';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '\\' && inner[i + 1] === '|') { buf += '|'; i++; continue; }
    if (c === '|') { cells.push(buf.trim()); buf = ''; continue; }
    buf += c;
  }
  cells.push(buf.trim());
  return cells;
}

function tableRows(text, headerPredicate) {
  const lines = text.split('\n');
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('|')) continue;
    if (!headerPredicate(lines[i])) continue;
    let j = i + 1;
    if (!/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[j] || '')) continue;
    j++;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (!line.includes('|') || line.trim() === '') break;
      if (/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line)) break;                 // a separator: the table ended
      if (/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[j + 1] || '')) break;   // this line is the next table's header
      if (/^\s*\|\s*(problem\s*id|no\.?|recipe|source)\s*\|/i.test(line)) break;
      rows.push({ line: j + 1, cells: splitRow(line) });
    }
    i = j;
  }
  return rows;
}

function checkAcceptance(plan, rep) {
  const rows = tableRows(plan, (l) => /recipe/i.test(l) && /expected/i.test(l));
  if (!rows.length) { rep.add('FAIL', 'acceptance', 'plan', 'no acceptance table with the four columns (Recipe | source of state and input | expected exit code | expected message set)'); return; }
  for (const r of rows) {
    const c = r.cells;
    if (c.length !== 4) { rep.add('FAIL', 'acceptance', `plan:${r.line}`, `row has ${c.length} columns, not 4`); continue; }
    if (!c[1]) rep.add('FAIL', 'acceptance', `plan:${r.line}`, 'the source of the state and the input is empty (production path / hand-made fixture / real machine)');
    if (!c[3] || c[3] === '-' || c[3] === '—') rep.add('FAIL', 'acceptance', `plan:${r.line}`, 'no expected message set — an assertion that checks the exit code only is not acceptable');
    else if (/^`?exit(?:\s*code)?\s*[:=]?\s*-?\d+`?$/i.test(c[3])) rep.add('FAIL', 'acceptance', `plan:${r.line}`, 'the expected output is an exit code only');
  }
  return rows.length;
}

function checkDecisions(plan, record, rep) {
  const cited = new Set([...plan.matchAll(/\bDecision\s+(\d+)\b/g)].map((m) => Number(m[1])));
  if (!cited.size) return 0;
  if (!record) { rep.add('WARN', 'decision', 'plan', `${cited.size} Decision reference(s) and no record given; closure unchecked`); return cited.size; }
  const rows = tableRows(record, DECISION_HEADER);
  const have = new Set(rows.map((r) => Number((r.cells[0].match(/Decision\s+(\d+)/i) || [])[1])).filter(Boolean));
  for (const n of [...cited].sort((a, b) => a - b)) {
    if (!have.has(n)) rep.add('FAIL', 'decision', 'record', `the plan cites Decision ${n}; the record has no row for it`);
  }
  const max = Math.max(...have, 0);
  if (have.size && max !== have.size) rep.add('WARN', 'decision', 'record', `Decision rows are not contiguous 1..${max} (found ${[...have].sort((a, b) => a - b).join(', ')})`);
  return cited.size;
}

function checkClosureEvidence(record, plan, repo, rep) {
  if (!record) return 0;
  const rows = tableRows(record, (l) => /problem\s*id/i.test(l) && /status/i.test(l));
  let checked = 0;
  for (const r of rows) {
    const status = (r.cells[2] || '').toLowerCase();
    if (!status.startsWith('resolved')) continue;
    checked++;
    const evidence = r.cells[3] || '';
    if (!evidence || evidence === '-' || evidence === '—') {
      rep.add('FAIL', 'closure', `record:${r.line}`, `${r.cells[0]} is Resolved with no evidence position; count it as open`);
      continue;
    }
    for (const a of parseAnchors(evidence)) {
      const res = resolveAnchor(a, repo);
      if (!res.ok) rep.add('FAIL', 'closure', `record:${r.line}`, `evidence position \`${a.file} :: ${a.symbol}\` — ${res.why}`);
    }
    for (const q of evidence.matchAll(/"([^"]{3,80})"/g)) {
      if (!plan.includes(q[1])) rep.add('FAIL', 'closure', `record:${r.line}`, `evidence quotes "${q[1]}"; the plan text does not contain it`);
    }
  }
  return checked;
}

const HISTORY_PATTERNS = [
  [/\bR\d[A-Z]-\d{2}\b/, 'a problem ID'],
  [/\bround\s+\d+\b/i, 'a round number'],
  [/\bhigh,\s*medium,?\s*and\s*low\b/i, 'a severity count'],
  [/\bchoice list\b/i, 'a Choice List'],
  [/\b(review history|dispute record|version history)\b/i, 'review history'],
];

function checkNoHistory(plan, rep) {
  plan.split('\n').forEach((line, i) => {
    for (const [re, what] of HISTORY_PATTERNS) {
      if (re.test(line)) rep.add('WARN', 'plan-history', `plan:${i + 1}`, `the plan holds ${what}: "${line.trim().slice(0, 90)}"`);
    }
  });
}

/** Tokens a step owns: backticked identifiers, signed/suffixed numbers, and other marked constants.
 *  Table lines are skipped: a table row is its own item, not part of the step above it. */
function blockTokens(block) {
  const idents = new Set();
  const numbers = new Set();
  const text = block.split('\n').filter((l) => !/^\s*\|/.test(l)).map(stripMarkdownLine).join('\n');
  for (const m of text.matchAll(/`([A-Za-z_][\w.$]*)`/g)) idents.add(m[1]);
  for (const m of text.matchAll(/(?:\+|-)\s?\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|minutes|m|%|bytes|KB|MB|times|x)\b/g)) {
    numbers.add(m[0].replace(/\s+/g, ' ').trim());
  }
  for (const m of text.matchAll(/`([^`\n]{1,40}\d[^`\n]{0,40})`/g)) numbers.add(m[1].trim());
  return { idents, numbers };
}

function anchorBlocks(text) {
  const lines = text.split('\n');
  const marks = parseAnchors(text).map((a) => ({ key: `${a.file}::${a.symbol}`, line: a.line - 1 }));
  marks.sort((a, b) => a.line - b.line);
  const map = new Map();
  for (let k = 0; k < marks.length; k++) {
    const start = marks[k].line;
    let end = k + 1 < marks.length ? marks[k + 1].line : lines.length;
    for (let i = start + 1; i < end; i++) if (/^#{1,6}\s/.test(lines[i])) { end = i; break; }
    const block = lines.slice(start, Math.min(end, start + 60)).join('\n');
    map.set(marks[k].key, map.has(marks[k].key) ? `${map.get(marks[k].key)}\n${block}` : block);
  }
  return map;
}

function checkRegression(prev, curr, allowDrop, rep) {
  const before = anchorBlocks(prev);
  const after = anchorBlocks(curr);
  let compared = 0;
  for (const [key, oldBlock] of before) {
    if (!after.has(key)) { rep.add('WARN', 'regression', 'plan', `the anchor \`${key}\` of the previous version is gone`); continue; }
    compared++;
    const a = blockTokens(oldBlock);
    const b = blockTokens(after.get(key));
    for (const id of a.idents) {
      if (allowDrop.includes(id) || b.idents.has(id)) continue;
      rep.add('FAIL', 'regression', 'plan', `\`${id}\` was in the previous version of \`${key}\` and is not in this one`);
    }
    for (const num of a.numbers) {
      if (allowDrop.includes(num) || b.numbers.has(num)) continue;
      const elsewhere = curr.includes(num);
      rep.add(elsewhere ? 'WARN' : 'FAIL', 'regression', 'plan',
        `the constant "${num}" was in the previous version of \`${key}\` and is in ${elsewhere ? 'no place of this step' : 'no place of this version'}`);
    }
  }
  return compared;
}

function checkDecisionEvidence(record, repo, rep) {
  if (!record) return 0;
  const rows = tableRows(record, DECISION_HEADER);
  let checked = 0;
  for (const r of rows) {
    const evidence = r.cells[2] || '';
    for (const a of parseAnchors(evidence)) {
      checked++;
      const res = resolveAnchor(a, repo);
      if (!res.ok) rep.add('FAIL', 'decision-evidence', `record:${r.line}`, `\`${a.file} :: ${a.symbol}\` — ${res.why}`);
    }
  }
  return checked;
}

// ---------------------------------------------------------------- invariant sheet

const DECISION_HEADER = (l) => /No\.?\s*\|/.test(l) && /evidence/i.test(l);

const BOUNDARY_RE = /\b(deliver(?:y|s|ed)?|stop and ask|stop\b|ask the user|must not|do not|only|no-go|locked|irreversible|rollback|approval|authori[sz]ation|wait)\b/i;

/** The part of the plan that a slice-local reader cannot see: every sentence that states a
 *  delivery, a stop, a permission, or a prohibition, plus the decisions and the preconditions.
 *  A route that reads one slice reads this sheet as well, so a cross-section contradiction
 *  stays visible without a full-text read. */
function buildSheet(plan, record) {
  const out = [];
  const boundary = [];
  plan.split('\n').forEach((line, i) => {
    const t = stripMarkdownLine(line).trim();
    if (!t || t.startsWith('|') || t.startsWith('#')) return;
    if (BOUNDARY_RE.test(t)) boundary.push({ line: i + 1, text: t.length > 220 ? `${t.slice(0, 220)}…` : t });
  });
  out.push('## Boundary sentences (read these whatever your slice is)');
  out.push('');
  if (!boundary.length) out.push('_none_');
  else {
    out.push('| plan line | sentence |', '|---|---|');
    for (const b of boundary.slice(0, 60)) out.push(`| ${b.line} | ${b.text.replace(/\|/g, '\\|')} |`);
    if (boundary.length > 60) out.push(`| — | _${boundary.length - 60} more, cut at 60_ |`);
  }
  out.push('', '## Decisions', '');
  const drows = record ? tableRows(record, DECISION_HEADER) : [];
  if (!drows.length) out.push('_none in the record_');
  else {
    out.push('| No. | selected implementation |', '|---|---|');
    for (const r of drows) out.push(`| ${r.cells[0]} | ${(r.cells[1] || '').replace(/\|/g, '\\|')} |`);
  }
  out.push('', '## Core Preconditions', '');
  const pre = plan.split('\n').map(stripMarkdownLine).map((s) => s.trim())
    .filter((t) => /precondition/i.test(t) && !t.startsWith('#'));
  out.push(pre.length ? pre.map((t) => `- ${t}`).join('\n') : '_none in the plan_');
  out.push('', '## No-go items', '');
  const nogo = [];
  let inNogo = false;
  for (const line of plan.split('\n')) {
    if (/^#{1,6}\s/.test(line)) inNogo = /no-go/i.test(line);
    else if (inNogo) { const t = stripMarkdownLine(line).trim(); if (t) nogo.push(`- ${t}`); }
  }
  out.push(nogo.length ? nogo.join('\n') : '_no no-go section found_');
  return out.join('\n');
}

// ---------------------------------------------------------------- main

function run(opts) {
  const rep = makeReport();
  const repo = resolve(opts.repo);
  const plan = readText(opts.plan);
  const record = opts.record ? readText(opts.record) : '';
  const prev = opts.prev ? readText(opts.prev) : '';

  checkPlanItems(plan, rep, opts.strict);
  checkVersionLine(plan, opts.plan, rep);
  const anchors = checkAnchors(plan, repo, rep, 'plan');
  checkNameMarks(plan, repo, rep, opts.maxFiles);
  const acceptRows = checkAcceptance(plan, rep);
  const decisions = checkDecisions(plan, record, rep);
  const closures = checkClosureEvidence(record, plan, repo, rep);
  checkDecisionEvidence(record, repo, rep);
  checkNoHistory(plan, rep);
  const compared = prev ? checkRegression(prev, plan, opts.allowDrop, rep) : 0;

  return {
    rep,
    summary: {
      plan: relative(process.cwd(), resolve(opts.plan)),
      record: opts.record ? relative(process.cwd(), resolve(opts.record)) : null,
      prev: opts.prev ? relative(process.cwd(), resolve(opts.prev)) : null,
      anchors: anchors.length,
      acceptanceRows: acceptRows,
      decisions,
      closures,
      regressionAnchors: compared,
      fails: rep.fails.length,
      warns: rep.warns.length,
    },
  };
}

const USAGE = `check-plan — mechanical gate in front of a review dispatch

  node check-plan.mjs --plan <plan.md> [--record <record.md>] [--prev <archive/vN-1.md>]
                     [--repo <dir>] [--strict] [--allow-drop a,b] [--json]
  node check-plan.mjs --sheet --plan <plan.md> [--record <record.md>]

  FAIL = do not dispatch yet. WARN = read it, then decide.
  --sheet   print the invariant sheet: a route's slice plus this sheet is the whole input.
  --strict  treat a missing plan item as FAIL.
  --allow-drop  a token the new version may remove on purpose (repeat with commas).
  --self-test   build a fixture in a temp directory and check the checks.`;

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return; }
  if (opts.selfTest) return selfTest();
  if (!opts.plan) fail('--plan is required (or use --self-test)');

  if (opts.sheet) {
    const plan = readText(opts.plan);
    const record = opts.record ? readText(opts.record) : '';
    console.log(buildSheet(plan, record));
    return;
  }

  let result;
  try { result = run(opts); } catch (e) { fail(e.message); }
  const { rep, summary } = result;

  if (opts.json) {
    console.log(JSON.stringify({ summary, items: rep.items }, null, 2));
  } else {
    for (const i of rep.items) console.log(`${i.level.padEnd(4)} ${i.code.padEnd(11)} ${i.where.padEnd(18)} ${i.msg}`);
    console.log('');
    console.log(`check-plan: ${summary.fails} fail, ${summary.warns} warn · ${summary.anchors} anchors · ${summary.acceptanceRows} acceptance rows · ${summary.decisions} decisions · ${summary.closures} closed rows · ${summary.regressionAnchors} compared with the previous version`);
  }
  process.exit(rep.fails.length ? 1 : 0);
}

// ---------------------------------------------------------------- self-test

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'check-plan-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'plans', 't', 'archive'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.js'), 'export function onInbound(x){ return x + 1; }\nexport function route(x){ return onInbound(x); }\n');
  writeFileSync(join(repo, 'src', 'b.js'), 'export const hopCounter = new Map();\n');
  const prevPlan = `# t — v1
- \`src/a.js :: onInbound\` — route calls onInbound, the counter adds +1.
| Recipe | Source | Expected exit code | Expected messages |
|---|---|---|---|
| run x | production path \`src/a.js :: onInbound\` | 0 | ok \\| one message |
`;
  writeFileSync(join(repo, 'plans', 't', 'archive', 't-v1.md'), prevPlan);
  const plan = `# t — v2
## What the User wants
"make the bridge stop waking itself"
## Core Task
the peer bots stop waking each other
## Start instructions
1. read \`src/a.js :: route\`
## Steps
- \`src/a.js :: onInbound\` — route calls onInbound, the counter adds +0.
- \`src/nope.js :: onInbound\` — a file that does not exist.
- \`hopCounter\` (new) is the counter; it already exists in the repo.
- \`src/a.js :: routeIt\` (existing: src/a.js :: routeIt) — a symbol that does not exist.
## No-go items
Decision 3 is locked.
## Acceptance
| Recipe | Source | Expected exit code | Expected messages |
|---|---|---|---|
| run x | production path \`src/a.js :: onInbound\` | 0 | ok \\| one message |
| run y | - | 1 | exit code 1 |
| run z | hand-made fixture | 0 | |
## When to stop and ask
a false precondition
## Blind Spot List
the peer identity
R1F-02 was fixed in round 4, high, medium, and low counts follow.
`;
  writeFileSync(join(repo, 'plans', 't', 't-v2.md'), plan);
  const record = `# t — v2 record
| No. | Selected implementation | Evidence | What would reject it |
|---|---|---|---|
| Decision 1 | a | b | c |
| Problem ID | Source route | Status | Evidence position | Next step |
|---|---|---|---|---|
| R1F-02 | Adversarial | Resolved | "three-state guard" | - |
| R1F-03 | Adversarial | Resolved | - | - |
`;
  writeFileSync(join(repo, 'plans', 't', 't-v2-record.md'), record);

  const { rep } = run({ plan: join(repo, 'plans', 't', 't-v2.md'), record: join(repo, 'plans', 't', 't-v2-record.md'), prev: join(repo, 'plans', 't', 'archive', 't-v1.md'), repo, allowDrop: [], maxFiles: 200, strict: false });
  const codes = rep.items.map((i) => `${i.level}:${i.code}`);

  const expect = [
    'FAIL:anchor',
    'FAIL:name-mark',
    'FAIL:acceptance',
    'FAIL:decision',
    'FAIL:closure',
    'FAIL:regression',
    'WARN:plan-history',
  ];
  const missing = expect.filter((e) => !codes.includes(e));
  const bad = rep.items.filter((i) => i.level === 'FAIL' && /v2/i.test(i.msg) && /version-line/.test(i.code));

  console.log(rep.items.map((i) => `${i.level.padEnd(4)} ${i.code.padEnd(11)} ${i.where.padEnd(18)} ${i.msg}`).join('\n'));
  console.log('');
  if (missing.length || bad.length) {
    console.log(`self-test: FAILED — never produced ${missing.join(', ') || '(none)'}${bad.length ? ' (a false version FAIL)' : ''}`);
    process.exit(1);
  }
  const okCounts = codes.filter((c) => c === 'FAIL:anchor').length === 2
    && codes.filter((c) => c === 'FAIL:acceptance').length === 2
    && codes.filter((c) => c === 'FAIL:name-mark').length === 2
    && codes.filter((c) => c === 'FAIL:closure').length === 2;
  if (!okCounts) { console.log('self-test: FAILED — a count is lower or higher than the fixture implies'); process.exit(1); }
  rmSync(dir, { recursive: true, force: true }); // the fixture is kept only when a check fails
  console.log(`self-test: ok — ${rep.fails.length} fail, ${rep.warns.length} warn, every seeded fault was caught`);
}

main();
