#!/usr/bin/env node
// iteration-loop 硬闸脚本：把 SKILL.md 里靠人读散文核对的算术变成 exit code。
//
// 只读。唯一的写入是 `state` 重写 plan.md 的 `## STATE` 节正文（从 `## STATE` 到下一个 `## `
// 之前，保留标题与注释行，只重写列表项）。
// 零依赖，只用 node 内置模块。

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { execFileSync } from 'node:child_process';

const SECTIONS = [
  'STATE', '终局', '自主边界', '常驻 DoD', '冻结区',
  '版本', '已推迟', 'backlog', '粒度台账', '粒度读数',
];

// 表头按模板里的中文表头逐字比对（列数即数组长度）
const HEADERS = {
  '版本':     ['版本', '做成什么样（一句可观测）', '出口闸：命令 → 期望输出', '本版不做', '入口条件'],
  '粒度台账': ['版本', '实现耗时', '固定开销', 'L1：AC／DoD（秒）', '人读时长', '等待', '打回／回滚'],
  '提升记录': ['版本', '提升', '并入', '退役'],
  '粒度读数': ['版本对', '实现耗时／固定开销', '判定', '动作'],
  '已推迟':   ['内容', '推自', '为什么推', '什么时候回来看'],
  'backlog':  ['编号', '现象', '复现命令', '判定'],
  '冻结区':   ['决定', '冻结于', '选错要付什么', 'ADR'],
};

// 哪一节里该有哪张表（常驻 DoD 里那张表是「提升记录」）
const TABLE_OF_SECTION = [
  ['版本', '版本'],
  ['粒度台账', '粒度台账'],
  ['常驻 DoD', '提升记录'],
  ['粒度读数', '粒度读数'],
  ['已推迟', '已推迟'],
  ['backlog', 'backlog'],
  ['冻结区', '冻结区'],
];

const EMOJI_OK = '✓';
const EMOJI_NG = '✗';
const EMOJI_WARN = '⚠';

// ─────────────────────────── 通用小工具 ───────────────────────────

const stripTicks = (s) => String(s).replace(/`/g, '').trim();

function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(^|[^\r])\n/g) || []).length;
  return crlf > lf ? '\r\n' : '\n';
}

/** 表格行拆单元格 */
function splitCells(line) {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return s.split('|').map((c) => c.trim());
}

const isSeparatorRow = (cells) => cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c.replace(/\s/g, '')));

/** 把一段行里的连续 | 行切成若干张表 */
function tablesIn(lines) {
  const tables = [];
  let cur = null;
  for (const line of lines) {
    if (/^\s*\|/.test(line)) {
      if (!cur) { cur = []; tables.push(cur); }
      cur.push(line);
    } else {
      cur = null;
    }
  }
  return tables;
}

function parseTable(pipeLines) {
  if (!pipeLines || pipeLines.length === 0) return null;
  const rows = pipeLines.map(splitCells);
  const header = rows[0];
  const start = rows[1] && isSeparatorRow(rows[1]) ? 2 : 1;
  const body = rows.slice(start).filter((r) => r.some((c) => c !== ''));
  return { header, body };
}

/** 按 `## ` 切节，返回行数组与每节的 [start, end) 行下标 */
function parseDoc(text) {
  const lines = text.split(/\r\n|\n/);
  const sections = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^##[ \t]+(.+?)[ \t]*$/.exec(lines[i]);
    if (m) sections.push({ name: m[1], heading: i, start: i + 1, end: lines.length });
  }
  for (let k = 0; k < sections.length; k++) {
    if (k + 1 < sections.length) sections[k].end = sections[k + 1].heading;
  }
  return { lines, sections };
}

function bodyOf(doc, name) {
  const sec = doc.sections.find((s) => s.name === name);
  if (!sec) return null;
  return doc.lines.slice(sec.start, sec.end);
}

function tableOf(doc, sectionName, which) {
  const body = bodyOf(doc, sectionName);
  if (!body) return null;
  const ts = tablesIn(body);
  if (ts.length === 0) return null;
  return parseTable(which === 'last' ? ts[ts.length - 1] : ts[0]);
}

// ─────────────────────────── 数值解析 ───────────────────────────

/** `52m` / `1h20m` / `90` / `1.5h` → 分钟；认「估」标记 */
function parseMinutes(cellRaw) {
  let cell = stripTicks(cellRaw);
  const estimated = /估/.test(cell);
  cell = cell.replace(/估/g, '').replace(/[（）()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cell === '' || /^[—–-]+$/.test(cell)) {
    return { value: null, estimated, bad: !estimated };
  }
  const s = cell.toLowerCase().replace(/\s/g, '');
  let total = null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    total = parseFloat(s);
  } else if (/^\d+(\.\d+)?h(\d+(\.\d+)?m)?$/.test(s)) {
    const m = /^(\d+(\.\d+)?)h(?:(\d+(\.\d+)?)m)?$/.exec(s);
    total = parseFloat(m[1]) * 60 + (m[3] ? parseFloat(m[3]) : 0);
  } else if (/^\d+(\.\d+)?m$/.test(s)) {
    total = parseFloat(s);
  } else if (/^\d+(\.\d+)?分钟$/.test(cell)) {
    total = parseFloat(cell);
  }
  if (total === null) return { value: null, estimated, bad: true };
  return { value: Math.round(total * 100) / 100, estimated, bad: false };
}

/** `v1.2` → [1,2,0] */
function verKey(v) {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(stripTicks(v).replace(/\s/g, ''));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

const cmpKey = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** 版本号降序（新的在前）；任一解析不出就退回文件顺序 */
function sortNewestFirst(rows) {
  return rows
    .map((r, i) => ({ ...r, key: verKey(r.cells[0] || ''), i }))
    .sort((a, b) => (a.key && b.key ? cmpKey(b.key, a.key) : a.i - b.i));
}

const isCleanCell = (cell) => {
  const s = stripTicks(cell);
  return s === '' || /^[—–-]+$/.test(s) || s === '无';
};

/** 未填占位符：整格被尖括号包住，形如 `<...>` */
const isPlaceholder = (cell) => /^<.*>$/.test(stripTicks(cell));

/** 比对前把占位尖括号归一化掉：`<v1.1` 与 `<v1.1>` 视为同值 */
const normAngle = (cell) => stripTicks(cell).replace(/[<>]/g, '').trim();

/** 这一行哪几列是未填占位符（返回列名） */
function placeholderCols(cells, names) {
  const out = [];
  cells.forEach((c, i) => {
    if (isPlaceholder(c)) out.push(names[i] || `第 ${i + 1} 列`);
  });
  return out;
}

/** git tag --list 里形如 vX.Y[.Z] 的 tag，按版本号取最大 */
function maxTaggedVersion(cwd) {
  const r = git(['tag', '--list'], cwd);
  if (!r.ok || !r.out.trim()) return null;
  let best = null;
  for (const name of r.out.split('\n').map((s) => s.trim()).filter(Boolean)) {
    if (!/^v?\d+\.\d+/.test(name)) continue;
    const key = verKey(name);
    if (!key) continue;
    if (!best || cmpKey(key, best.key) > 0) best = { name, key };
  }
  return best;
}

/** 仓库里所有 tag 名（去不掉 git 时返回空集） */
function allTagNames(cwd) {
  const r = git(['tag', '--list'], cwd);
  if (!r.ok) return new Set();
  return new Set(r.out.split('\n').map((s) => s.trim()).filter(Boolean));
}

/** 版本表里版本号最大、且 git 里没有同名 tag 的那一行 */
function wipVersionRow(versionRows, taggedNames) {
  let best = null;
  for (const cells of versionRows) {
    const raw = stripTicks(cells[0] || '');
    const key = verKey(raw);
    if (!key) continue;
    if (taggedNames.has(raw)) continue;
    if (!best || cmpKey(key, best.key) > 0) best = { name: raw, key, cells };
  }
  return best;
}

// ─────────────────────────── STATE 解析与生成 ───────────────────────────

function parseState(doc) {
  const out = { current: null, nextEntry: null, dodGroups: null, ledger: [], blockers: null, slowGate: '未记录' };
  const body = bodyOf(doc, 'STATE');
  if (!body) return out;
  let inLedger = false;
  for (const raw of body) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    const nested = /^\s{2,}[-*]\s+(.*)$/.exec(line);
    if (nested && inLedger) { out.ledger.push(stripTicks(nested[1])); continue; }
    const top = /^[-*]\s+([^：:]+)[：:]\s*(.*)$/.exec(line);
    if (!top) continue;
    const key = top[1].trim();
    const val = stripTicks(top[2]);
    inLedger = false;
    if (key.startsWith('当前版本')) out.current = val;
    else if (key.startsWith('下一版入口条件')) out.nextEntry = val;
    else if (key.startsWith('常驻 DoD 组数')) out.dodGroups = val;
    else if (key.startsWith('最近两行台账')) { out.ledger = []; inLedger = true; }
    else if (key.startsWith('未闭阻断')) out.blockers = val;
    else if (key.startsWith('慢闸上次跑于')) out.slowGate = val || '未记录';
  }
  if (!out.slowGate) out.slowGate = '未记录';
  return out;
}

function stateLedgerCells(stateLine) {
  return stateLine.split('｜').map((c) => stripTicks(c));
}

function buildStateList(doc, cwd) {
  const versionTable = tableOf(doc, '版本', 'first');
  const ledgerTable = tableOf(doc, '粒度台账', 'first');
  const backbone = tableOf(doc, 'backlog', 'first');
  const prevState = parseState(doc);

  const versionRows = (versionTable?.body || []).map((cells) => ({ cells }));
  const ledgerRows = sortNewestFirst((ledgerTable?.body || []).map((cells) => ({ cells }))).slice(0, 2);

  // 常驻 DoD 组数：数带 [闸] 的条目
  const dodBody = (bodyOf(doc, '常驻 DoD') || []).filter((l) => !/^\s*\|/.test(l));
  const groups = (dodBody.join('\n').match(/\[闸\]/g) || []).length;

  // 未闭阻断：backlog 判定列含「阻断」但排除「非阻断」
  let blockers = 0;
  for (const row of backbone?.body || []) {
    const verdict = stripTicks(row[3] || '');
    if (verdict.includes('阻断') && !verdict.includes('非阻断')) blockers++;
  }

  // 版本槽：当前版本取 git tag 里最大的那个，在制版本取版本表里最大且未被 tag 的那一行
  const tagged = allTagNames(cwd);
  const maxTag = maxTaggedVersion(cwd);
  const curName = maxTag ? maxTag.name : '无';
  const wip = wipVersionRow(versionTable?.body || [], tagged);
  const wipName = wip
    ? wip.name
    : (versionRows.length ? '无（全部已打 tag）' : '未知');
  const entry = wip ? stripTicks(wip.cells[4] || '') : '无';

  const lines = [
    `- 当前版本 / 在制版本：\`${curName} / ${wipName}\``,
    `- 下一版入口条件：\`${entry}\``,
    `- 常驻 DoD 组数：\`${groups}\``,
  ];
  if (ledgerRows.length === 0) {
    lines.push('- 最近两行台账：', '  - `无`');
  } else {
    lines.push('- 最近两行台账：');
    for (const r of ledgerRows) {
      lines.push('  - `' + r.cells.map((c) => stripTicks(c)).join(' ｜ ') + '`');
    }
  }
  lines.push(`- 未闭阻断：\`${blockers === 0 ? '无' : blockers}\``);
  lines.push(`- 慢闸上次跑于：\`${prevState.slowGate || '未记录'}\``);
  return { lines };
}

// ─────────────────────────── check ───────────────────────────

function collectCheck(planPath) {
  const problems = [];
  const warnings = [];
  const notes = [];

  // 未填占位符：按「行」登记明细，最后汇总成一条错误
  let phCells = 0;
  const phRows = [];
  const notePlaceholderRow = (label, cols) => {
    phCells += cols.length;
    phRows.push(`${label}存在未填占位符：${cols.join('、')}`);
  };

  if (!existsSync(planPath)) {
    return { problems: [`找不到 plan.md：${planPath}`], warnings, notes, doc: null };
  }
  const text = readFileSync(planPath, 'utf8');
  const doc = parseDoc(text);
  const cwd = dirname(resolve(planPath));

  // 1. 节完整性
  for (const name of SECTIONS) {
    if (!doc.sections.some((s) => s.name === name)) problems.push(`缺节：## ${name}`);
  }

  // 2. 表头列数 / 列名
  for (const [section, key] of TABLE_OF_SECTION) {
    if (!doc.sections.some((s) => s.name === section)) continue;
    const t = tableOf(doc, section, key === '提升记录' ? 'last' : 'first');
    const exp = HEADERS[key];
    if (!t) {
      problems.push(`## ${section} 里没有「${key}」表格（应为 ${exp.length} 列：${exp.join(' ｜ ')}）`);
      continue;
    }
    if (t.header.length !== exp.length) {
      problems.push(`「${key}」表头 ${t.header.length} 列，应为 ${exp.length} 列（读到：${t.header.join(' ｜ ')}）`);
    } else if (t.header.join('|') !== exp.join('|')) {
      problems.push(`「${key}」表头与模板不一致：读到「${t.header.join(' ｜ ')}」，应为「${exp.join(' ｜ ')}」`);
    }
  }

  // 3. 台账数值
  const ledgerTable = tableOf(doc, '粒度台账', 'first');
  const ledgerRowsAll = (ledgerTable?.body || []).map((cells) => ({ cells }));
  const ledgerRows = sortNewestFirst(ledgerRowsAll);
  const ledgerHdr = ledgerTable?.header || HEADERS['粒度台账'];

  // 带未填占位符的行：只登记一条「未填占位符」，该行其余检查全部跳过
  const phLedger = new Set();
  for (const r of ledgerRows) {
    const ph = placeholderCols(r.cells, ledgerHdr);
    if (ph.length) {
      notePlaceholderRow(`第 ${stripTicks(r.cells[0] || '?')} 版台账行`, ph);
      phLedger.add(r);
    }
  }

  for (const r of ledgerRows) {
    if (phLedger.has(r)) continue;
    const ver = stripTicks(r.cells[0] || '?');

    // 3a L1：AC／DoD（秒）
    const rawCell = stripTicks(r.cells[3] || '');
    const starred = /\*/.test(rawCell);
    const raw = rawCell.replace(/\*/g, '').trim();
    const m = /^(\d+(?:\.\d+)?)／(\d+(?:\.\d+)?)$/.exec(raw.replace(/\s/g, ''));
    if (!m) {
      problems.push(`第 ${ver} 版「L1：AC／DoD（秒）」须写成 数字／数字（全角斜杠），读到「${rawCell}」`);
    } else {
      const ac = Number(m[1]);
      const dod = Number(m[2]);
      const sum = ac + dod;
      if (sum > 180) {
        problems.push(`第 ${ver} 版 L1 合计 ${sum} 秒 > 180：分项或合计超预算，先按 SKILL.md §3 的三种动作压缩`);
      } else if ((ac > 60 || dod > 120) && !starred) {
        // 分项只是警告：分配可调、合计不可超
        warnings.push(`第 ${ver} 版分项超默认分配（AC ${ac}／DoD ${dod}），合计未超；若已调整分配，在台账行加 * 标记`);
      }
    }

    // 3b 打回／回滚：下一版收紧那道闸，本版照旧可以打 tag
    if (!isCleanCell(r.cells[6] || '')) {
      warnings.push(`第 ${ver} 版打回或回滚非空（「${stripTicks(r.cells[6])}」）：先收紧那道闸，本轮不判粒度`);
    }
  }

  // 3c 人读时长：不为 0 的最新那一行（下一版补闸，本版不拦）
  for (const r of ledgerRows) {
    if (phLedger.has(r)) continue;
    const ver = stripTicks(r.cells[0] || '?');
    const h = parseMinutes(r.cells[4] || '');
    if (h.bad) { problems.push(`第 ${ver} 版「人读时长」无法解析：「${stripTicks(r.cells[4] || '')}」`); break; }
    if (h.value !== null && h.value > 0) {
      warnings.push(`第 ${ver} 版人读时长 ${h.value}m > 0：下一版必须把那次人读变成一条闸`);
      break;
    }
  }

  // 3d 粒度窗口：最近两行都是实测
  if (ledgerRows.length < 2) {
    notes.push('粒度判定跳过：实测窗口不成立');
  } else if (phLedger.size > 0) {
    notes.push('粒度判定跳过：实测窗口不成立');
  } else {
    const pair = ledgerRows.slice(0, 2).map((r) => ({
      ver: stripTicks(r.cells[0] || '?'),
      implRaw: stripTicks(r.cells[1] || ''),
      fixedRaw: stripTicks(r.cells[2] || ''),
      impl: parseMinutes(r.cells[1] || ''),
      fixed: parseMinutes(r.cells[2] || ''),
    }));
    for (const p of pair) {
      if (p.impl.bad) problems.push(`第 ${p.ver} 版「实现耗时」无法解析：「${p.implRaw}」`);
      if (p.fixed.bad) problems.push(`第 ${p.ver} 版「固定开销」无法解析：「${p.fixedRaw}」`);
    }
    const usable = pair.every((p) => !p.impl.estimated && !p.fixed.estimated && p.impl.value !== null && p.fixed.value !== null);
    if (!usable || pair.some((p) => p.impl.bad || p.fixed.bad)) {
      notes.push('粒度判定跳过：实测窗口不成立');
    } else {
      const tooFine = pair.every((p) => p.impl.value < p.fixed.value * 5);
      if (tooFine) {
        warnings.push(`连续两版拆细了（${pair[0].ver} ${pair[0].impl.value}m < ${pair[0].fixed.value}m×5，${pair[1].ver} ${pair[1].impl.value}m < ${pair[1].fixed.value}m×5）：从下一版起合并相邻版本`);
      }
    }
  }

  // 4. 提升记录：本版新增组数 + 揉数据
  //    不再用 STATE 的「常驻 DoD 组数」当基线——那个字段由 state 用当前 [闸] 条数重写，
  //    基线永远等于现值，比对恒为 0。
  const st = parseState(doc);
  const promoTable = tableOf(doc, '常驻 DoD', 'last');
  const promoRows = sortNewestFirst((promoTable?.body || []).map((cells) => ({ cells })));
  const promoHdr = promoTable?.header || HEADERS['提升记录'];
  if (promoRows.length) {
    const cells = promoRows[0].cells;
    const ph = placeholderCols(cells, promoHdr);
    if (ph.length) {
      notePlaceholderRow(`提升记录「${stripTicks(cells[0] || '?')}」`, ph);
    } else {
      const countItems = (c) => {
        const t = stripTicks(c || '').replace(/[—–]/g, ' ').trim();
        if (!t) return 0;
        return t.split(/[、,，;；]/).map((x) => x.trim()).filter(Boolean).length;
      };
      const nImp = countItems(cells[1]);
      const nRet = countItems(cells[3]);
      const merged = !isCleanCell(cells[2] || '');
      const prevVer = stripTicks(cells[0]) || '?';
      if (nImp >= 2 && !merged && isCleanCell(cells[3] || '')) {
        problems.push(`提升记录最新一行「${prevVer}」一次写了 ${nImp} 项提升而并入、退役都为空：揉数据，改为并入／新增一组／退役`);
      } else if (!merged && nImp - nRet > 1) {
        problems.push(`提升记录最新一行「${prevVer}」净增 ${nImp - nRet} 组（提升 ${nImp} − 退役 ${nRet}），超过每版至多一组`);
      }
    }
  }

  // 4b 慢闸债务：从「慢闸上次跑于」记的版本算起，已打 tag 的版本数 ≥ 3 就到期
  const slowRaw = stripTicks(st.slowGate || '');
  const slowKey = verKey(slowRaw);
  if (!slowRaw || slowRaw === '未记录' || isPlaceholder(slowRaw) || !slowKey) {
    warnings.push('慢闸上次跑于未记录，债务无法判定');
  } else {
    const slowName = /v?\d+\.\d+(?:\.\d+)?/.exec(slowRaw)[0];
    const newer = [...allTagNames(cwd)].filter((t) => {
      const k = verKey(t);
      return k && cmpKey(k, slowKey) > 0;
    });
    if (newer.length >= 3) {
      problems.push(`慢闸债务到期：自 ${slowName} 起已有 ${newer.length} 个版本未跑慢闸，本版不得打 tag`);
    }
  }

  // 5. 版本表：行序必须升序、不得重复；每行出口闸与「本版不做」
  const versionTable = tableOf(doc, '版本', 'first');
  const versionHdr = versionTable?.header || HEADERS['版本'];
  let prevKey = null;
  for (const cells of versionTable?.body || []) {
    const ver = stripTicks(cells[0] || '?');
    const key = verKey(ver);
    if (key) {
      if (prevKey && cmpKey(key, prevKey) <= 0) {
        problems.push(`版本表行序应为升序（读到 ${ver} 排在更大或相同的版本之后），版本号只增不减、不得重复`);
        prevKey = null;
      } else {
        prevKey = key;
      }
    } else {
      prevKey = null;
    }

    const ph = placeholderCols(cells, versionHdr);
    if (ph.length) { notePlaceholderRow(`第 ${ver} 版`, ph); continue; }

    const gate = stripTicks(cells[2] || '');
    if (!/→/.test(gate) && !/同\s*v\S+\s*\+/.test(gate)) {
      problems.push(`第 ${ver} 版出口闸不是可执行断言（缺 → 或「同 vX +」）：「${gate}」`);
    }
    if ((cells[3] || '').trim() === '') {
      problems.push(`第 ${ver} 版「本版不做」为空：写清不做什么，或写「—」`);
    }
  }

  // 6. backlog 复现命令
  const backbone = tableOf(doc, 'backlog', 'first');
  const backlogHdr = backbone?.header || HEADERS['backlog'];
  for (const cells of backbone?.body || []) {
    const id = stripTicks(cells[0] || '?');
    const ph = placeholderCols(cells, backlogHdr);
    if (ph.length) { notePlaceholderRow(`backlog ${id} 行`, ph); continue; }
    const cmd = stripTicks(cells[2] || '');
    if (cmd === '') problems.push(`backlog ${id} 缺复现命令`);
  }

  // 7. STATE 与台账一致性：只比最近两行台账，七列全比；比对前归一化占位尖括号
  const ledTop = ledgerRows.slice(0, 2).map((r) => r.cells.map((c) => normAngle(c)));
  if (st.ledger.length < ledTop.length) {
    problems.push('STATE 已过期，跑 state 重新生成');
  } else {
    for (let i = 0; i < ledTop.length; i++) {
      const a = stateLedgerCells(st.ledger[i]).map((c) => normAngle(c));
      const b = ledTop[i];
      for (const idx of [0, 1, 2, 3, 4, 5, 6]) {
        if ((a[idx] || '') !== (b[idx] || '')) {
          problems.push(`STATE 已过期，跑 state 重新生成（台账第 ${i + 1} 行第 ${idx + 1} 列：STATE「${a[idx] || ''}」≠ 台账「${b[idx] || ''}」）`);
          i = ledTop.length;
          break;
        }
      }
    }
  }

  // 未填占位符：一条概括错误 + 逐行明细（明细只作 info）
  if (phCells > 0) {
    problems.unshift(`plan.md 有 ${phCells} 处未填占位符，先填完再跑 check`);
    notes.unshift(...phRows.map((r) => `  · ${r}`));
  }

  return { problems, warnings, notes, doc, text, ledgerRows, st };
}

function printFindings({ problems, warnings, notes }) {
  for (const p of problems) console.log(`${EMOJI_NG} ${p}`);
  for (const w of warnings) console.log(`${EMOJI_WARN} ${w}`);
  for (const n of notes) console.log(n);
}

function cmdCheck(planPath) {
  const res = collectCheck(planPath);
  printFindings(res);
  if (res.problems.length === 0) {
    console.log(res.warnings.length > 0
      ? `${EMOJI_OK} check 全绿（${res.warnings.length} 条警告）`
      : `${EMOJI_OK} check 全绿`);
    return 0;
  }
  console.log(`check 未通过：${res.problems.length} 项错误`);
  return 1;
}

// ─────────────────────────── state ───────────────────────────

function rewriteState(text, newList) {
  const doc = parseDoc(text);
  const eol = detectEol(text);
  const sec = doc.sections.find((s) => s.name === 'STATE');

  // 没有 STATE 节：在文件末尾补一节
  if (!sec) {
    const lines = text.split(/\r\n|\n/);
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    const out = [...lines, '', '## STATE', ...newList, ''].join(eol);
    return { out, created: true };
  }

  const head = doc.lines.slice(0, sec.start);
  const body = doc.lines.slice(sec.start, sec.end);
  const tail = doc.lines.slice(sec.end);

  let first = -1;
  let last = -1;
  body.forEach((l, i) => {
    if (/^\s*[-*]\s/.test(l)) {
      if (first < 0) first = i;
      last = i;
    }
  });

  let newBody;
  if (first < 0) {
    // 节里只有标题与注释：追加到正文末尾（跳过尾部空行）
    let at = body.length;
    while (at > 0 && body[at - 1].trim() === '') at--;
    newBody = [...body.slice(0, at), ...newList, ...body.slice(at)];
  } else {
    newBody = [...body.slice(0, first), ...newList, ...body.slice(last + 1)];
  }

  return { out: [...head, ...newBody, ...tail].join(eol), created: false };
}

function cmdState(dirPath) {
  const planPath = join(dirPath, 'plan.md');
  if (!existsSync(planPath)) {
    console.log(`${EMOJI_NG} 找不到 plan.md：${planPath}`);
    return 1;
  }
  const text = readFileSync(planPath, 'utf8');
  const doc = parseDoc(text);
  const { lines } = buildStateList(doc, dirPath);
  const { out, created } = rewriteState(text, lines);
  writeFileSync(planPath, out, 'utf8');
  if (created) console.log('plan.md 里没有 ## STATE 节，已在文件末尾补建');
  for (const l of lines) console.log(l);
  console.log(`state 已写入：${planPath}`);
  return 0;
}

// ─────────────────────────── audit ───────────────────────────

function git(args, cwd) {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out: out };
  } catch (e) {
    return { ok: false, out: (e.stdout || '').toString(), err: (e.stderr || e.message || '').toString() };
  }
}

function cmdAudit(dirPath, tag) {
  const planPath = join(dirPath, 'plan.md');
  const res = collectCheck(planPath);
  const { doc } = res;
  printFindings(res);
  if (res.problems.length > 0) {
    console.log('结论：没做完');
    return 2;
  }
  console.log(res.warnings.length > 0
    ? `${EMOJI_OK} check 全绿（${res.warnings.length} 条警告）`
    : `${EMOJI_OK} check 全绿`);

  const facts = []; // exit 3：记录与事实不符
  const pre = [];   // exit 4：前置未满足

  // 2. 台账里有当前版本（当前版本 = git tag 里版本号最大的那个）
  const maxTag = maxTaggedVersion(dirPath);
  const ledgerTable = tableOf(doc, '粒度台账', 'first');
  const ledgerVers = (ledgerTable?.body || []).map((cells) => stripTicks(cells[0] || ''));
  if (!maxTag) {
    console.log('无 tag：当前版本为「无」，跳过台账行核对');
  } else if (!ledgerVers.includes(maxTag.name)) {
    facts.push(`粒度台账里没有当前版本「${maxTag.name}」这一行：记录与事实不符`);
  } else {
    console.log(`当前版本 ${maxTag.name}（取自 git tag）在台账里有对应行`);
  }

  // 3. tag 核对：给了 --tag 就必须指在 HEAD 上
  if (!tag) {
    console.log('未指定 tag，跳过 tag 核对');
  } else {
    const exists = git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], dirPath);
    if (!exists.ok || !exists.out.trim()) {
      pre.push(`tag 不存在：${tag}（打 tag 之前跑 audit 属正常，此时省略 --tag）`);
    } else {
      const tagCommit = exists.out.trim();
      const head = git(['rev-parse', 'HEAD'], dirPath);
      if (!head.ok || !head.out.trim()) {
        pre.push('取不到 HEAD：tag 无法与工作区比对');
      } else {
        const headCommit = head.out.trim();
        const same = headCommit === tagCommit;
        console.log(`tag ${tag} → ${tagCommit.slice(0, 12)}；HEAD → ${headCommit.slice(0, 12)}${same ? '（相同）' : '（不同）'}`);
        if (!same) {
          pre.push(`tag ${tag} 指向 ${tagCommit.slice(0, 12)}，HEAD 是 ${headCommit.slice(0, 12)}：tag 必须指向验过的那个 commit`);
        }
      }
    }
  }

  // 4. 工作区干净
  const status = git(['status', '--porcelain'], dirPath);
  if (!status.ok) {
    pre.push(`不是 git 仓库或 git 不可用，无法核对工作区：${status.err.trim().split('\n')[0] || '未知原因'}`);
  } else if (status.out.trim() !== '') {
    pre.push('工作区不干净：tag 前工作区必须干净');
    for (const line of status.out.split('\n').filter(Boolean)) console.log(`  ${line}`);
  } else {
    console.log('工作区干净');
  }

  // 5. plan 文件自基线的 diff stat（给人看「本版不做」有没有被做掉）
  const head = git(['rev-parse', 'HEAD'], dirPath);
  let h1 = null;
  const desc = git(['describe', '--tags', '--abbrev=0'], dirPath);
  if (desc.ok && desc.out.trim()) h1 = desc.out.trim();
  else {
    const prev = git(['rev-parse', 'HEAD~1'], dirPath);
    if (prev.ok && prev.out.trim()) h1 = prev.out.trim();
  }
  if (head.ok && h1) {
    const top = git(['rev-parse', '--show-toplevel'], dirPath);
    const root = top.ok ? top.out.trim() : dirPath;
    let rel = null;
    try { rel = relative(root, resolve(planPath)).split(sep).join('/'); } catch { rel = null; }
    if (rel && !rel.startsWith('..')) {
      const d = git(['diff', '--stat', `${h1}..${head.out.trim()}`, '--', rel], dirPath);
      console.log(`plan diff ${h1.slice(0, 12)}..${head.out.trim().slice(0, 12)} -- ${rel}`);
      console.log(d.ok && d.out.trim() ? d.out.trimEnd() : '（plan 自基线起无改动）');
    } else {
      console.log('跳过 plan diff：plan 不在 git 仓库内');
    }
  } else {
    console.log('跳过 plan diff：找不到可比基线');
  }

  for (const f of facts) console.log(`${EMOJI_NG} ${f}`);
  for (const p of pre) console.log(`${EMOJI_NG} ${p}`);
  if (pre.length > 0) {
    console.log('结论：前置未满足');
    return 4;
  }
  if (facts.length > 0) {
    console.log('结论：记录与事实不符');
    return 3;
  }
  console.log('结论：可以打 tag');
  return 0;
}

// ─────────────────────────── 入口 ───────────────────────────

const HELP = `iterate.mjs — iteration-loop 的硬闸脚本（只读，唯一写入是 state 重写 ## STATE）

用法：
  node scripts/iterate.mjs check [--dir <topic-dir> | --plan <plan.md>]
      版本结束 / 打 tag 之前跑。十节齐全、七张表表头、台账数值与分项预算、
      提升记录新增组数、慢闸债务、版本表可执行性与升序、backlog 复现命令、
      STATE 与台账七列一致。下一版才处置的信号只出 ⚠ 警告，不拦 tag。
      无错误 exit 0（有警告时写「check 全绿（N 条警告）」），有错误 exit 1。

  node scripts/iterate.mjs audit [--dir <topic-dir>] [--tag <name>]
      L2 用。先跑 check；红 → 「没做完」exit 2。再核台账行、tag、工作区干净，
      并打印 plan 文件的 diff stat。
      给了 --tag 时，tag 必须指在 HEAD 上。只认 --dir，不接受 --plan。

  node scripts/iterate.mjs state [--dir <topic-dir>]
      重写 plan.md 的 ## STATE 列表项（当前版本、在制版本、下一版入口条件、
      DoD 组数、最近两行台账、未闭阻断、慢闸上次跑于），并把同样内容打到 stdout。
      当前版本 = git tag 里版本号最大的那个；在制版本 = 版本表里版本号最大且未被 tag 的那一行。

选项：
  --dir <path>    topic 目录（含 plan.md / log.md / history.md），默认 .
  --plan <path>   只给 check 用，直接指定 plan.md
  --tag <name>    只给 audit 用，核这个 tag
  -h, --help      显示本帮助

退出码：
  check: 0 全绿（可能带警告）/ 1 有错误
  audit: 0 可以打 tag / 2 没做完 / 3 记录与事实不符 / 4 前置未满足
  state: 0 已写入 / 1 找不到 plan.md
`;

function main(argv) {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    console.log(HELP);
    return 0;
  }
  const cmd = argv[0];
  let dir = '.';
  let plan = null;
  let tag = null;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') dir = argv[++i];
    else if (a === '--plan') plan = argv[++i];
    else if (a === '--tag') tag = argv[++i];
    else {
      console.log(`${EMOJI_NG} 未知参数：${a}`);
      return 1;
    }
  }
  if (dir === undefined || plan === undefined || tag === undefined) {
    console.log(`${EMOJI_NG} 参数缺值：--dir / --plan / --tag 后面要跟一个值`);
    return 1;
  }
  if (cmd === 'audit' && plan !== null) {
    console.log(`${EMOJI_NG} audit 只认 --dir（audit --dir <topic-dir>），不接受 --plan`);
    return 1;
  }
  if (cmd === 'check') return cmdCheck(plan ? plan : join(dir, 'plan.md'));
  if (cmd === 'audit') return cmdAudit(dir, tag);
  if (cmd === 'state') return cmdState(dir);
  console.log(`${EMOJI_NG} 未知子命令：${cmd}（可用 check / audit / state / --help）`);
  return 1;
}

process.exitCode = main(process.argv.slice(2));
