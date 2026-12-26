/**
 * `dsh-worldbook` 核心逻辑的离线验证。
 *
 * 跑法：node verify.mjs（在 bundle 目录下）
 * 输出用英文：Windows 控制台默认 GBK，中文断言标签会在管道里被打碎。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { __test } from './index.js';
import { learnOnce } from './learn.js';
import { advance, clockSummary, detectEvents, estimateMinutes, normalizeState, render, timeLabel, validate, IDLE_MINUTES } from './world.js';

let passed = 0;
const failures = [];

/**
 * 断言两值 JSON 等价。
 * @param {string} label
 * @param {unknown} actual
 * @param {unknown} expected
 * @returns {void}
 */
function check(label, actual, expected) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) {
        passed += 1;
        return;
    }
    failures.push(`${label}\n    expected ${e}\n    actual   ${a}`);
}

const {
    normalizeEntry, matchKey, activate, composeInjection, entryKey, applyLearned, parseLearnResult,
    hasReceipt, FORMAT_VERSION, FORMAT_KEY, DIRECTIVE_KEY,
    DEFAULT_FORMAT_NOTICE, DEFAULT_PLAY_DIRECTIVE, DEFAULT_RECEIPT_BOUNDARY, DEFAULT_ROLEPLAY_NOTE,
    FORMAT_NOTICE, PLAY_DIRECTIVE, RECEIPT_BOUNDARY, ROLEPLAY_NOTE,
    isLiveNoticeKey, isRoleplaySession, wantsStoryLayer,
    loadDirectives, resolveStateDir,
    entryIndex, advanceMisses, coldCandidateList,
    COLD_CANDIDATE_MISSES, RETIRE_MAX_PER_TURN, loadMisses, saveMisses, MISS_SAVE_EVERY
} = __test;

const plain = { caseSensitive: false, matchWholeWords: false };
const entry = (fields) => normalizeEntry(fields, fields.uid ?? 0);

// ── 规范化：默认值必须与 ST 源码一致，不能按直觉取 ──────────────────
check('normalize: comma string key split', normalizeEntry({ key: 'a, b' }, 7).key, ['a', 'b']);
check('normalize: selective defaults true', normalizeEntry({}, 0).selective, true);
check('normalize: selective=false kept', normalizeEntry({ selective: false }, 0).selective, false);
check('normalize: useProbability defaults true', normalizeEntry({}, 0).useProbability, true);
check('normalize: matchWholeWords defaults false', normalizeEntry({}, 0).matchWholeWords, false);
check('normalize: uid fallback', normalizeEntry({}, 7).uid, 7);
check('normalize: unknown fields kept in extra', normalizeEntry({ sticky: 3, group: 'g' }, 0).extra, { sticky: 3, group: 'g' });
check('normalize: order defaults 100', normalizeEntry({}, 0).order, 100);

// ── 关键词匹配 ────────────────────────────────────────────────────
check('match: substring hits', matchKey('harbor', 'went to harbor', 'went to harbor', plain), true);
check('match: case-insensitive', matchKey('silver', 'SILVERPORT', 'silverport', plain), true);
check('match: case-sensitive misses', matchKey('silver', 'SILVERPORT', 'SILVERPORT', { caseSensitive: true, matchWholeWords: false }), false);
check('match: whole word hits', matchKey('port', 'the port town', 'the port town', { matchWholeWords: true }), true);
check('match: whole word rejects inside', matchKey('port', 'portable', 'portable', { matchWholeWords: true }), false);
check('match: whole word on CJK acts as substring', matchKey('银港', '去银港吧', '去银港吧', { matchWholeWords: true }), true);
check('match: regex hits', matchKey('/har(bor|bor2)/', 'harbor2', 'harbor2', plain), true);
check('match: regex overrides case flag', matchKey('/SILVER/', 'silver', 'silver', plain), false);
check('match: broken regex does not degrade to substring', matchKey('/[unclosed/', '[unclosed', '[unclosed', plain), false);
check('match: empty key never hits', matchKey('', 'anything', 'anything', plain), false);

// ── 激活与排序 ────────────────────────────────────────────────────
const base = [
    entry({ uid: 0, key: ['harbor'], content: 'A', order: 100 }),
    entry({ uid: 1, key: ['dragon'], content: 'B', order: 200 }),
    entry({ uid: 2, key: ['missing'], content: 'C', order: 50 })
];
check('activate: two hits', activate(base, 'saw a dragon at the harbor', 0).map((e) => e.uid), [0, 1]);
check('activate: ascending order', activate(base, 'saw a dragon at the harbor', 0).map((e) => e.order), [100, 200]);
check('activate: disabled skipped', activate([entry({ uid: 0, key: ['x'], content: 'A', disable: true })], 'x', 0).length, 0);
check('activate: empty content skipped', activate([entry({ uid: 0, key: ['x'], content: '' })], 'x', 0).length, 0);
check('activate: constant needs no key', activate([entry({ uid: 0, constant: true, content: 'A' })], 'unrelated', 0).length, 1);

// ── selectiveLogic 真值表 ──────────────────────────────────────────
const sec = (logic, keys) => entry({ uid: 0, key: ['main'], keysecondary: keys, selectiveLogic: logic, content: 'A' });
check('logic 0 AND_ANY: secondary hit', activate([sec(0, ['sub'])], 'main sub', 0).length, 1);
check('logic 0 AND_ANY: no secondary', activate([sec(0, ['sub'])], 'main', 0).length, 0);
check('logic 1 NOT_ALL: partial hit', activate([sec(1, ['sub', 'other'])], 'main sub', 0).length, 1);
check('logic 1 NOT_ALL: all hit', activate([sec(1, ['sub', 'other'])], 'main sub other', 0).length, 0);
check('logic 2 NOT_ANY: none hit', activate([sec(2, ['sub'])], 'main', 0).length, 1);
check('logic 2 NOT_ANY: one hit', activate([sec(2, ['sub'])], 'main sub', 0).length, 0);
check('logic 3 AND_ALL: all hit', activate([sec(3, ['sub', 'other'])], 'main sub other', 0).length, 1);
check('logic 3 AND_ALL: partial hit', activate([sec(3, ['sub', 'other'])], 'main sub', 0).length, 0);

// ── 递归 ─────────────────────────────────────────────────────────
const chain = [
    entry({ uid: 0, key: ['start'], content: 'leads to end', order: 1 }),
    entry({ uid: 1, key: ['end'], content: 'finish', order: 2 })
];
check('recursion: 0 steps stops at seed', activate(chain, 'start', 0).map((e) => e.uid), [0]);
check('recursion: 1 step reaches chain end', activate(chain, 'start', 1).map((e) => e.uid), [0, 1]);
check('recursion: preventRecursion blocks spread', activate([
    entry({ uid: 0, key: ['start'], content: 'leads to end', preventRecursion: true }),
    entry({ uid: 1, key: ['end'], content: 'finish' })
], 'start', 3).map((e) => e.uid), [0]);
check('recursion: excludeRecursion blocks target', activate([
    entry({ uid: 0, key: ['start'], content: 'leads to end' }),
    entry({ uid: 1, key: ['end'], content: 'finish', excludeRecursion: true })
], 'start', 3).map((e) => e.uid), [0]);
check('recursion: cycle terminates', activate([
    entry({ uid: 0, key: ['alpha'], content: 'beta' }),
    entry({ uid: 1, key: ['beta'], content: 'alpha' })
], 'alpha', 20).map((e) => e.uid), [0, 1]);

// ── 预算 ─────────────────────────────────────────────────────────
const uidsOf = (entries, maxChars) => composeInjection(entries, maxChars).injected.map((e) => e.entry.uid);
check('budget: single oversized entry still injected', uidsOf([entry({ uid: 0, content: 'x'.repeat(100) })], 50), [0]);
check('budget: second entry degrades to summary when over', uidsOf([
    entry({ uid: 0, content: 'x'.repeat(30) }),
    entry({ uid: 1, content: 'y'.repeat(30) })
], 40), [0, 1]);
check('budget: over-budget entry keeps summary mode', composeInjection([
    entry({ uid: 0, content: 'x'.repeat(30) }),
    entry({ uid: 1, content: 'y'.repeat(30) })
], 40).injected.map((e) => e.mode), ['body', 'summary']);
check('budget: ignoreBudget exempt', uidsOf([entry({ uid: 0, content: 'z'.repeat(200), ignoreBudget: true })], 10), [0]);
check('budget: text joins with single newline', composeInjection([
    entry({ uid: 0, content: 'A' }),
    entry({ uid: 1, content: 'B' })
], 100).text, 'A\nB');

// ── 判重键 ───────────────────────────────────────────────────────
check('entryKey: same body, same key', entryKey(entry({ uid: 9, content: 'A' })), entryKey(entry({ uid: 0, content: 'A' })));
check('entryKey: same uid, different body, different key', entryKey(entry({ uid: 0, content: 'A' })) === entryKey(entry({ uid: 0, content: 'B' })), false);

// ── 归纳合并：四道闸 ─────────────────────────────────────────────
const seed = [
    entry({ uid: 0, comment: 'old', content: 'A', key: ['a'] }),
    entry({ uid: 1, comment: 'old', content: 'B', key: ['b'] })
];
const applied = (result, maxAdd = 5) => applyLearned(seed, result, maxAdd);

const upd = applied({ add: [], update: [{ uid: 1, content: 'B2' }] });
check('learn: update existing uid', upd.entries.find((e) => e.uid === 1).content, 'B2');
check('learn: update counts one', upd.changed, 1);
check('learn: update leaves input untouched', seed[1].content, 'B');
check('learn: update unknown uid dropped', applied({ add: [], update: [{ uid: 99, content: 'X' }] }).changed, 0);
check('learn: update empty content dropped', applied({ add: [], update: [{ uid: 0, content: '  ' }] }).changed, 0);
check('learn: add assigns next uid', applied({ add: [{ key: ['c'], content: 'C' }] }).entries.find((e) => e.content === 'C').uid, 2);
check('learn: add without key dropped', applied({ add: [{ content: 'no key' }] }).changed, 0);
const capped = applied({ add: [{ key: ['x1'], content: 'X1' }, { key: ['x2'], content: 'X2' }, { key: ['x3'], content: 'X3' }] }, 2);
check('learn: add capped at maxAdd', capped.entries.length, 4);
check('learn: add capped counts two', capped.changed, 2);
check('learn: no-op returns zero', applied({ add: [], update: [] }).changed, 0);
check('learn: pinned entry not updatable', applyLearned(
    [entry({ uid: 0, content: 'A', key: ['a'], resetKeep: true })],
    { add: [], update: [{ uid: 0, content: 'B' }] }, 5
).changed, 0);

// update 局部替换
const local = applyLearned(
    [entry({ uid: 0, content: '甲。乙。丙。', key: ['a'] })],
    { add: [], update: [{ uid: 0, old_text: '乙', new_text: '丁' }] }, 5
);
check('learn: partial replace keeps the rest', local.entries[0].content, '甲。丁。丙。');
check('learn: partial replace counts one', local.changed, 1);
check('learn: partial replace with missing anchor is dropped', applyLearned(
    [entry({ uid: 0, content: '甲。', key: ['a'] })],
    { add: [], update: [{ uid: 0, old_text: '不存在', new_text: 'X' }] }, 5
).changed, 0);

// 总量预算只挡新增，不挡 update。
check('learn: total budget blocks add', applyLearned(
    [entry({ uid: 0, content: 'x'.repeat(50), key: ['a'] })],
    { add: [{ key: ['b'], content: 'y'.repeat(50) }] }, 5, 50
).changed, 0);
check('learn: total budget still allows update', applyLearned(
    [entry({ uid: 0, content: 'x'.repeat(50), key: ['a'] })],
    { add: [], update: [{ uid: 0, old_text: 'x', new_text: 'z' }] }, 5, 50
).changed, 1);

// ── 归纳结果解析 ─────────────────────────────────────────────────
const EMPTY_LEARNED = { add: [], update: [], retire: [], anchor: '', facts: [] };
check('parse: bare json', parseLearnResult('{"add":[],"update":[]}'), EMPTY_LEARNED);
check('parse: fenced json', parseLearnResult('```json\n{"add":[],"update":[]}\n```'), EMPTY_LEARNED);
check('parse: prose around json', parseLearnResult('ok:{"add":[],"update":[]} done'), EMPTY_LEARNED);
check('parse: not json returns null', parseLearnResult('not json'), null);
check('parse: missing arrays default empty', parseLearnResult('{"add":[{"key":["a"]}]}'), { ...EMPTY_LEARNED, add: [{ key: ['a'] }] });

// ── 系统回执边界 ─────────────────────────────────────────────────
check('receipt: dsh-superagent counts as receipt', hasReceipt([{ source: { kind: 'dsh-superagent' } }]), true);
check('receipt: user text is not a receipt', hasReceipt([{ source: { kind: 'user' } }]), false);
check('receipt: message without source is not a receipt', hasReceipt([{}]), false);
check('receipt: undefined is safe', hasReceipt(undefined), false);
check('receipt: non-array is safe', hasReceipt('x'), false);
check('receipt: boundary says not the person', RECEIPT_BOUNDARY.includes('不是对方说的话'), true);
check('receipt: boundary forbids engineering format', RECEIPT_BOUNDARY.includes('不搬工程格式'), true);
check('receipt: boundary names bracket status line', RECEIPT_BOUNDARY.includes('以方括号起头的状态行'), true);
check('receipt: boundary keeps same-turn reply', RECEIPT_BOUNDARY.includes('同一轮里有对方的话'), true);
check('receipt: boundary does not embed the status-line template', RECEIPT_BOUNDARY.includes('已归档'), false);
check('receipt: boundary names item list', RECEIPT_BOUNDARY.includes('条目列表'), true);
check('receipt: boundary names completion report', RECEIPT_BOUNDARY.includes('办结汇报'), true);
check('roleplay: note asks for an in-character answer', ROLEPLAY_NOTE.includes('角色的口吻'), true);

// ── 状态恢复：过期格式键不再进内存 ───────────────────────────────
check('restore: keeps the current format key', isLiveNoticeKey(FORMAT_KEY), true);
check('restore: drops the previous format key', isLiveNoticeKey('notice:format:v1'), false);
check('restore: leaves other keys alone', isLiveNoticeKey('summary:abc') && isLiveNoticeKey('goal:once'), true);

// ── 扮演/故事层判据 ──────────────────────────────────────────────
check('roleplay: matches by preset name', isRoleplaySession({ agentPreset: 'example-roleplay' }, ['example-roleplay']), true);
check('roleplay: other presets are regular', isRoleplaySession({ agentPreset: 'superagent-general' }, ['example-roleplay']), false);
check('roleplay: missing header is regular', isRoleplaySession(undefined, ['example-roleplay']), false);
check('roleplay: note names the story body', ROLEPLAY_NOTE.includes('故事正文') && ROLEPLAY_NOTE.length > 10, true);
check('story layer: no config keeps everything', wantsStoryLayer({ agentPreset: 'anything' }, []), true);
check('story layer: no config and no header still keeps everything', wantsStoryLayer(undefined, undefined), true);
check('story layer: config narrows to listed presets', wantsStoryLayer({ agentPreset: 'worker' }, ['example-roleplay']), false);
check('story layer: listed preset passes', wantsStoryLayer({ agentPreset: 'example-roleplay' }, ['example-roleplay']), true);

// ── 默认模式（中性） ─────────────────────────────────────────────
check('default: format notice contains version', FORMAT_NOTICE.includes(`【叙述格式 · ${FORMAT_VERSION}】`), true);
check('default: format notice is generic (no private delivery name)', FORMAT_NOTICE.includes('系统投递标记'), true);
check('default: format key shape', /^notice:format:v\d+$/.test(FORMAT_KEY), true);
check('default: directive key shape', /^notice:play:v\d+$/.test(DIRECTIVE_KEY), true);
check('default: play directive is empty by default', PLAY_DIRECTIVE, '');
check('default: roleplay note is generic', ROLEPLAY_NOTE.includes('系统报来的事'), true);
check('default: aliases match defaults', {
    format: FORMAT_NOTICE === DEFAULT_FORMAT_NOTICE,
    play: PLAY_DIRECTIVE === DEFAULT_PLAY_DIRECTIVE,
    receipt: RECEIPT_BOUNDARY === DEFAULT_RECEIPT_BOUNDARY,
    role: ROLEPLAY_NOTE === DEFAULT_ROLEPLAY_NOTE,
}, { format: true, play: true, receipt: true, role: true });

// ── 外部私有覆盖模式（双路径回归）───────────────────────────────
{
    const dir = join(tmpdir(), `wb-directives-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'directives.json');
    writeFileSync(file, JSON.stringify({
        formatNotice: 'CUSTOM_FORMAT',
        playDirective: 'CUSTOM_PLAY',
        receiptBoundary: 'CUSTOM_RECEIPT',
        roleplayNote: 'CUSTOM_ROLE',
        formatKey: 'notice:format:custom',
        directiveKey: 'notice:play:custom'
    }), 'utf8');

    const fromFile = loadDirectives({ directivesFile: file });
    check('override: file overrides formatNotice', fromFile.formatNotice, 'CUSTOM_FORMAT');
    check('override: file overrides playDirective', fromFile.playDirective, 'CUSTOM_PLAY');
    check('override: file overrides receiptBoundary', fromFile.receiptBoundary, 'CUSTOM_RECEIPT');
    check('override: file overrides roleplayNote', fromFile.roleplayNote, 'CUSTOM_ROLE');
    check('override: file overrides keys', [fromFile.formatKey, fromFile.directiveKey], ['notice:format:custom', 'notice:play:custom']);

    const inlineWins = loadDirectives({ directivesFile: file, directives: { playDirective: 'INLINE_PLAY' } });
    check('override: inline wins over file', inlineWins.playDirective, 'INLINE_PLAY');
    check('override: file value remains when inline missing', inlineWins.formatNotice, 'CUSTOM_FORMAT');

    const badFile = loadDirectives({ directivesFile: join(dir, 'missing.json') });
    check('override: missing file falls back to defaults', badFile.formatNotice, DEFAULT_FORMAT_NOTICE);

    const badType = loadDirectives({ directives: { playDirective: 123, receiptBoundary: null } });
    check('override: invalid type falls back to default play', badType.playDirective, DEFAULT_PLAY_DIRECTIVE);
    check('override: invalid type falls back to default receipt', badType.receiptBoundary, DEFAULT_RECEIPT_BOUNDARY);

    rmSync(dir, { recursive: true, force: true });
}

// ── stateDir 解析 ────────────────────────────────────────────────
check('stateDir: explicit config wins', resolveStateDir({ stateDir: 'C:/data/state', bookPath: 'C:/data/books/main.json' }), 'C:/data/state');
check('stateDir: explicit bookPath derives sibling state dir', resolveStateDir({ bookPath: 'C:/private/books/main.json' }).replace(/\\/g, '/'), 'C:/private/state');
check('stateDir: no explicit bookPath does not default into bundle', resolveStateDir({}), '');
check('stateDir: empty bookPath does not default into bundle', resolveStateDir({ bookPath: '' }), '');

// ── 世界计算 ─────────────────────────────────────────────────────
check('world: pure talk costs zero minutes', estimateMinutes('just talking for a while'), { minutes: 0, note: '说话/静观' });
check('world: walking costs move time', estimateMinutes('我走过去读那张纸'), { minutes: 5, note: '移动' });
check('world: waiting costs the most', estimateMinutes('等天黑'), { minutes: 10, note: '等待' });
check('world: finishing a document costs reading time', estimateMinutes('读完这份守则'), { minutes: 8, note: '读完' });
check('world: idle minutes is positive', IDLE_MINUTES > 0, true);

const atState = normalizeState({
    timeBase: { label: '第一日 08:00', elapsed: 0 },
    elapsed: 0,
    clockSpec: { c: { mode: 'mixed', cells: [{ at: 10, text: 'a' }, { at: 20, text: 'b' }, { at: 30, text: 'c' }] } }
});
const jumped = advance(atState, { minutes: 25 });
check('world: at-clock fills every reached cell at once', jumped.filled.length, 2);
check('world: at-clock keeps the fill count', jumped.state.clocks.c.fill, 2);
check('world: clock summary format', clockSummary(jumped.state), 'c 2/3');
check('world: negative minutes clamp to zero', advance(atState, { minutes: -30 }).state.elapsed, 0);

const evState = normalizeState({
    clockSpec: { c: { mode: 'mixed', cells: [{ event: 'one|一', text: 'a' }, { event: 'two|二', text: 'b' }] } }
});
check('world: event-clock refuses to skip a cell', advance(evState, { minutes: 0, events: ['two'] }).filled.length, 0);
const ordered = advance(evState, { minutes: 0, events: ['one', 'two'] });
check('world: event-clock fills in order', ordered.filled.length, 2);
check('world: detectEvents returns the canonical name',
    detectEvents('我违反第一条了', normalizeState({ clockSpec: { c: { cells: [{ event: 'violation|违反|违规', text: 'x' }] } } })),
    ['violation']);

check('world: render is null when nothing changed', render({ changed: false, filled: [] }, atState), null);
check('world: render omits minute counts', /\d+\s*分钟/.test(render(jumped, jumped.state) ?? ''), false);

check('world: item in two places is flagged', validate(normalizeState({ items: { k: { holder: 'A', at: 'B' } } })).length, 1);
check('world: item with no place is flagged', validate(normalizeState({ items: { k: {} } })).length, 1);
check('world: clean bookkeeping passes', validate(normalizeState({ items: { k: { holder: 'A' } }, cast: { A: { at: 'x' } } })).length, 0);

const legacy = normalizeState({ time: '第一日 08:40', elapsed: 20, clockEvents: { c: { 1: 'a', 2: 'b' } } });
check('world: legacy timeBase does not drift', timeLabel(legacy), '第一日 08:40');
check('world: legacy clockEvents become cells', legacy.clockSpec.c.cells.length, 2);
check('world: timeLabel rolls into the next day',
    timeLabel(advance(normalizeState({ timeBase: { label: '第一日 23:00', elapsed: 0 }, elapsed: 0 }), { minutes: 90 }).state),
    '第二日 00:30');

// ── 归纳的 retire 与 add 去重 ────────────────────────────────────
{
    const scene = entry({ uid: 10, comment: 'scene point', key: ['scene'], content: 'A place.', layer: 'scene' });
    const locked = entry({ uid: 11, comment: 'locked', key: ['locked'], content: 'Rule.', resetKeep: true });
    const core = entry({ uid: 12, comment: 'core', key: ['core'], content: 'Always on.', constant: true });
    const already = entry({ uid: 13, comment: 'cold', key: ['cold'], content: 'Old.', layer: 'cold' });
    const retired = applyLearned([scene, locked, core, already],
        { update: [], add: [], retire: [{ uid: 10, reason: 'x' }, { uid: 11, reason: 'x' }, { uid: 12, reason: 'x' }, { uid: 13, reason: 'x' }, { uid: 999, reason: 'x' }] }, 5);
    check('retire: scene becomes cold', retired.entries.find((e) => e.uid === 10).layer, 'cold');
    check('retire: changed counts only real retire', retired.changed, 1);
    check('retire: resetKeep cannot be retired', retired.entries.find((e) => e.uid === 11).layer, 'scene');
    check('retire: constant cannot be retired', retired.entries.find((e) => e.uid === 12).layer, 'core');
    check('retire: already cold not counted', retired.entries.find((e) => e.uid === 13).layer, 'cold');
    check('retire: unknown uid ignored', retired.entries.length, 4);
    check('retire: retire-only is a change', applyLearned([scene], { update: [], add: [], retire: [{ uid: 10, reason: 'x' }] }, 5).changed, 1);
    check('retire: content unchanged', retired.entries.find((e) => e.uid === 10).content, 'A place.');
}

// 3c：add 去重（覆盖度判据）+ 索引带摘要
{
    const baseEntry = [entry({
        uid: 20, comment: '港口茶摊', key: ['茶摊', '港口'],
        content: '港口茶摊用热水沏茶，一碗两个铜板，旅客坐下就着热气看告示板。'
    })];
    const reworded = {
        comment: '港口的茶摊', key: ['茶摊'],
        content: '港口茶摊用热水沏茶，一碗两个铜板，旅客坐在摊前就着热气看告示板。'
    };
    const deduped = applyLearned(baseEntry, { update: [], add: [reworded] }, 5);
    check('dedup: high-coverage add dropped', deduped.entries.length, 1);
    check('dedup: dropped is recorded', deduped.dropped.length, 1);
    check('dedup: dropped record has uid and reason', deduped.dropped[0].uid === 20 && deduped.dropped[0].why.length > 0, true);
    const fresh = {
        comment: '山口驿站换马', key: ['驿站', '换马'],
        content: '山口驿站只在白天换马，过客要留宿得先在门口登记姓名和来路。'
    };
    const accepted = applyLearned(baseEntry, { update: [], add: [fresh] }, 5);
    check('dedup: fresh knowledge accepted', accepted.entries.length, 2);
    check('dedup: fresh knowledge not dropped', accepted.dropped.length, 0);
    check('dedup: duplicate pair in same batch keeps one', applyLearned([], { update: [], add: [reworded, { ...reworded, comment: '港口茶摊重复' }] }, 5).entries.length, 1);

    const index = entryIndex([entry({
        uid: 20, comment: '港口茶摊', key: ['茶摊'],
        content: '港口茶摊用热水沏茶，一碗两个铜板，旅客坐下就着热气看告示板。'
    })]);
    check('index: row includes summary text', index.includes('港口茶摊用热水沏茶'), true);
    check('index: row shape uid|key|summary', index.startsWith('- uid=20 港口茶摊 | key: 茶摊 | '), true);
    check('index: authored summary preferred', entryIndex([{ ...entry({ uid: 21, comment: 'X', key: ['x'], content: 'Body.' }), summary: 'Handwritten summary', summaryAuthored: true }]).includes('| Handwritten summary'), true);
}

// ── retire cap + cold candidates ─────────────────────────────────
{
    const many = Array.from({ length: 8 }, (_, i) => entry({ uid: 100 + i, comment: 'scene' + i, key: ['s' + i], content: 'place ' + i, layer: 'scene' }));
    const cappedRetire = applyLearned(many, { update: [], add: [], retire: many.map((e) => ({ uid: e.uid, reason: 'x' })) }, 5);
    check('retire cap: only 5 retired', cappedRetire.entries.filter((e) => e.layer === 'cold').length, RETIRE_MAX_PER_TURN);
    check('retire cap: changed is 5', cappedRetire.changed, RETIRE_MAX_PER_TURN);
    check('retire cap: overflow recorded', cappedRetire.retireDropped.length, 8 - RETIRE_MAX_PER_TURN);
    check('retire cap: dropped records have uid', cappedRetire.retireDropped.every((item) => Number.isInteger(item.uid)), true);

    const mixed = [
        entry({ uid: 200, comment: 'mechanism', key: ['m'], content: 'rule', resetKeep: true }),
        entry({ uid: 201, comment: 'core', key: ['c'], content: 'always', constant: true }),
        ...Array.from({ length: 6 }, (_, i) => entry({ uid: 210 + i, comment: 'p' + i, key: ['p' + i], content: 'place ' + i, layer: 'scene' })),
    ];
    const mixedOut = applyLearned(mixed, { update: [], add: [], retire: mixed.map((e) => ({ uid: e.uid, reason: 'x' })) }, 5);
    check('retire cap: protected do not consume slots', mixedOut.entries.filter((e) => e.layer === 'cold').length, RETIRE_MAX_PER_TURN);
    check('retire cap: only remaining one dropped', mixedOut.retireDropped.length, 1);
    check('retire cap: resetKeep not retired', mixedOut.entries.find((e) => e.uid === 200).layer, 'scene');
    check('retire cap: constant not retired', mixedOut.entries.find((e) => e.uid === 201).layer, 'core');
}

{
    const book = [
        entry({ uid: 300, comment: 'quiet place', key: ['quiet'], content: 'A quiet place.', layer: 'scene' }),
        entry({ uid: 301, comment: 'busy place', key: ['busy'], content: 'A busy place.', layer: 'scene' }),
        entry({ uid: 302, comment: 'core item', key: ['core'], content: 'Always.', constant: true }),
    ];
    let misses = new Map();
    for (let turn = 0; turn < COLD_CANDIDATE_MISSES; turn += 1) {
        misses = advanceMisses(misses, book, new Set([301]));
    }
    const coldBefore = book.filter((e) => e.layer === 'cold').length;
    const list = coldCandidateList(book, misses);
    check('cold candidates: stale one listed', list.length === 1 && list[0].uid === 300, true);
    check('cold candidates: hit one not listed', list.every((item) => item.uid !== 301), true);
    check('cold candidates: carries misses and chars', list[0].misses === COLD_CANDIDATE_MISSES && list[0].chars > 0, true);
    check('cold candidates: core never listed', list.every((item) => item.uid !== 302), true);
    check('cold candidates: listing does not change layer', book.filter((e) => e.layer === 'cold').length, coldBefore);
    check('cold candidates: entry still scene', book.find((e) => e.uid === 300).layer, 'scene');
    const reset = advanceMisses(misses, book, new Set([300]));
    check('cold candidates: hit resets to zero', reset.get(300), 0);
    check('cold candidates: reset removes from list', coldCandidateList(book, reset).length, 0);
    check('cold candidates: threshold is parameterized', coldCandidateList(book, misses, 1).map((item) => item.uid).join(','), '300');
}

// ── cold-misses persistence ──────────────────────────────────────
{
    const dir = join(tmpdir(), `wb-cold-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'cold-misses.json');
    const book = [
        entry({ uid: 400, comment: 'A', key: ['a'], content: 'A place.', layer: 'scene' }),
        entry({ uid: 401, comment: 'B', key: ['b'], content: 'B place.', layer: 'scene' }),
        entry({ uid: 402, comment: 'core', key: ['c'], content: 'Core.', constant: true }),
    ];
    const board = new Map([[400, 7], [401, 21], [402, 3], [999, 5]]);
    check('cold-misses: write ok', saveMisses(file, board), true);
    check('cold-misses: tmp file cleaned', existsSync(`${file}.tmp`), false);
    const back = loadMisses(file, book);
    check('cold-misses: count 7 restored', back.get(400), 7);
    check('cold-misses: count 21 restored', back.get(401), 21);
    check('cold-misses: unknown uid dropped', back.has(999), false);
    check('cold-misses: non-scene uid dropped', back.has(402), false);
    check('cold-misses: file shape has misses/updatedAt', Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort().join(','), 'misses,updatedAt');
    writeFileSync(file, '{ bad', 'utf8');
    check('cold-misses: bad file becomes empty map', loadMisses(file, book).size, 0);
    writeFileSync(file, JSON.stringify({ misses: { 400: 7 } }), 'utf8');
    const fresh = loadMisses(file, book);
    check('cold-misses: missing uid treated as absent', fresh.has(401), false);
    check('cold-misses: save interval is positive int', Number.isInteger(MISS_SAVE_EVERY) && MISS_SAVE_EVERY > 1, true);
    rmSync(dir, { recursive: true, force: true });
}

// ── static guard: shared.js export const must be imported where used ──
{
    const bundleDir = dirname(fileURLToPath(import.meta.url));
    const sharedSrc = readFileSync(join(bundleDir, 'shared.js'), 'utf8');
    const exportedConsts = [...sharedSrc.matchAll(/^export const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm)].map((m) => m[1]);
    // Only constant-like names (UPPER_SNAKE / ALLCAPS) to avoid false positives on generic names like `name`.
    const guarded = exportedConsts.filter((n) => /^[A-Z][A-Z0-9_]*$/.test(n));
    const modules = readdirSync(bundleDir).filter((f) => f.endsWith('.js') && f !== 'shared.js').sort();
    const stripComments = (src) => src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
    for (const mod of modules) {
        const src = readFileSync(join(bundleDir, mod), 'utf8');
        const code = stripComments(src);
        // Collect identifiers imported from shared.js in this module.
        const imported = new Set();
        for (const m of code.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]\.\/shared\.js['"]/g)) {
            for (const part of m[1].split(',')) {
                const token = part.trim().split(/\s+as\s+/).pop().trim();
                if (token) imported.add(token);
            }
        }
        for (const name of guarded) {
            const used = new RegExp(`\\b${name}\\b`).test(code);
            if (!used) continue;
            check(`static: ${mod} imports shared.${name} when used`, imported.has(name), true);
        }
    }
    check('static: guarded shared export-const list is non-empty', guarded.length > 0, true);
    // Sanity: the two bug constants are in the guarded list.
    check('static: guarded includes LEARN_MAX_TOKENS', guarded.includes('LEARN_MAX_TOKENS'), true);
    check('static: guarded includes LEARN_TIMEOUT_MS', guarded.includes('LEARN_TIMEOUT_MS'), true);
}

// ── learnOnce 运行期回归（驱动 callLearner，防漏 import 回归）────
{
    const dir = mkdtempSync(join(tmpdir(), 'wb-learnonce-'));
    try {
        const bookPath = join(dir, 'book.json');
        writeFileSync(bookPath, JSON.stringify({
            name: 'probe',
            entries: { '0': { uid: 0, key: ['probe'], content: 'probe content', comment: 'probe' } }
        }), 'utf8');
        let captured = null;
        const fakeCtx = {
            get(name) {
                if (name === 'llm') {
                    return {
                        stream: async function* (options) {
                            captured = options;
                            yield { type: 'finish', reason: { kind: 'tool-calls' } };
                        }
                    };
                }
                return undefined;
            },
            logger: { info() {}, warn() {}, error() {} }
        };
        let threw = null;
        let result = null;
        try {
            result = await learnOnce(
                fakeCtx,
                { bookPath, learnProvider: 'fake-provider', learnModel: 'fake-model', learnMaxAdd: 5, maxTotalChars: 60000 },
                'user: hello\nassistant: world',
                { story: { anchor: '', facts: [] }, turns: 1 }
            );
        } catch (e) {
            threw = e;
        }
        check('learnOnce: no throw (no ReferenceError)', threw === null ? null : `${threw.name}: ${threw.message}`, null);
        check('learnOnce: options captured', captured !== null, true);
        check('learnOnce: options.maxTokens === 2048', captured?.maxTokens, 2048);
        check('learnOnce: options.signal is AbortSignal', captured?.signal instanceof AbortSignal, true);
        check('learnOnce: returns status', typeof result?.status, 'string');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

// ── 结果 ─────────────────────────────────────────────────────────
if (failures.length === 0) {
    console.log(`OK ${passed} checks passed`);
    process.exit(0);
}
console.log(`FAIL ${failures.length} of ${passed + failures.length} checks failed:\n`);
for (const failure of failures) console.log(`  - ${failure}`);
process.exit(1);
