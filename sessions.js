import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FORMAT_KEY, note, resolveStateDir, worldCache } from './shared.js';
import { normalizeState } from './world.js';

// ─────────────────────────── 会话状态 ───────────────────────────

/**
 * 每会话派生状态：扫描窗口、已注入条目、轮次计数、压缩基线。
 * @type {Map<string, {recent: string[], keys: Set<string>, nodes: number, turns: number}>}
 */
export const sessions = new Map();

/** 检索工具每次生成最多调几次。超了回一句提示而不是报错——报错模型会反复重试。 */
export const SEARCH_MAX_CALLS = 4;

/** 一条检索结果给多少字正文。够判断「是不是这条」，不够就让模型按 uid 再读。 */
export const SEARCH_ENTRY_CHARS = 600;

/**
 * 每会话的检索状态：当前轮号、本轮已用次数、本轮查过的词。
 * 不进 `sessions` —— 它随轮次清零，也不该被 `persistSessions` 落盘。
 * @type {Map<string, {turn: number, used: number, seen: Set<string>}>}
 */
export const searchBudget = new Map();

/**
 * 状态落盘位置。与 memory-tdai 用同一个 Temp 约定。
 * @type {string}
 */
const STATE_PATH = join(process.env.TEMP ?? process.env.USERPROFILE ?? '.', 'worldbook-state.json');

/**
 * 取（必要时建）一个会话的状态。
 * @param {string} id - SessionId
 * @returns {{recent: string[], keys: Set<string>, nodes: number, turns: number}} 状态
 */
export function stateOf(id) {
    let state = sessions.get(id);
    if (state === undefined) {
        // story 是剧情台账：anchor 描述「现在」，ledger 存已经钉死的事实。
        // 两者都由后台归纳顺带产出，见 applyStory。
        // arcs 记本会话跑过哪些副本：同一个 ID 里同一个怪谈不许出现第二次，
        // 否则规则会混（上一局的守则和这一局的对不上，读者分不清哪条还算数）。
        state = {
            recent: [],
            keys: new Set(),
            nodes: 0,
            turns: 0,
            story: { anchor: '', ledger: [], updatedTurn: 0 },
            arcs: [],
            worldTickTurn: -1
        };
        sessions.set(id, state);
    }
    return state;
}

/**
 * 世界账本在哪。
 *
 * 优先用配置里的绝对路径；没配就按会话最后打开的那个副本找。
 * @param {object} state - 会话状态
 * @param {object} cfg - 生效配置
 * @returns {string|null} 账本路径
 */
export function resolveWorldPath(state, cfg) {
    if (typeof cfg.worldPath === 'string' && cfg.worldPath.length > 0) return cfg.worldPath;
    const arcs = Array.isArray(state.arcs) ? state.arcs : [];
    if (arcs.length === 0) return null;
    const stateDir = resolveStateDir(cfg);
    if (stateDir === '') return null;
    return join(stateDir, `${arcs[arcs.length - 1]}.world.json`);
}

/**
 * 读世界账本。按 mtime 缓存，读不出来只记日志、不抛 —— 账本坏了不该让对话停住。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {string} path - 账本路径
 * @returns {object|null} 归一后的状态
 */
export function readWorld(ctx, path) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return null;
    const cached = worldCache.get(path);
    if (cached !== undefined && cached.mtime === stat.mtimeMs) return cached.state;
    try {
        const state = normalizeState(JSON.parse(readFileSync(path, 'utf8')));
        worldCache.set(path, { mtime: stat.mtimeMs, state });
        return state;
    } catch (error) {
        note(ctx, `世界账本读不出来：${String(error)}`);
        return null;
    }
}

/**
 * 写世界账本。原子替换（先写 `.tmp` 再 rename），跟世界书同一个做法 ——
 * 读到写了一半的账本，比读到旧账本坏得多。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {string} path - 账本路径
 * @param {object} state - 要写的状态
 * @returns {void}
 */
export function writeWorld(ctx, path, state) {
    try {
        mkdirSync(dirname(path), { recursive: true });
        const tmp = `${path}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
        renameSync(tmp, path);
        worldCache.delete(path);
    } catch (error) {
        note(ctx, `世界账本写不进去：${String(error)}`);
    }
}

/** 台账最多存多少条事实。超了从最旧的丢。 */
const STORY_FACTS_MAX = 40;

/** 每轮注入带几条事实。带多了吃预算，带少了接不上。 */
const STORY_FACTS_INJECT = 12;

/**
 * 台账里不该出现的东西：关于「我们怎么改这个系统」的话。
 *
 * 踩过的坑：2026-10-31 那几轮，主会话聊的是改手册、补设定、清样本，
 * 后台归纳把这些当成了「剧情已经发生的事」，于是每轮往故事里注入
 * 「讲述人已收到硬规则，尚未写正文」「开篇样本中某段被定为反面教材」。
 * prompt 里那四条「不收」压不住，只能在写和读两头各拦一道。
 * @param {string} text - 一条候选内容
 * @returns {boolean} 是不是关于系统自身的元信息
 */
function isMetaNote(text) {
    return /样本|反面教材|注入|手册|世界书|条目|硬规则|尚未写|基线|测试|调试|探针|台账/.test(text);
}

/**
 * 把归纳产出的台账写进会话状态。
 *
 * 这套结构照的是长时程一致性的主流解法：**活跃台账 + 独立审计**。benchmark
 * （Can LLM Agents Stick to the Script?, 2026）测到首要失败模式就是事实冲突，
 * 占 40%–68%，最强模型 20 轮后只剩 42% 存活率 —— 靠模型自己记是记不住的，
 * 得把「已经发生过什么」摆成结构化的一份，每轮硬塞回上下文。
 *
 * anchor 是覆盖写（它描述「现在」），facts 是追加（它描述「已经钉死的」）。
 * @param {{anchor: string, facts: string[]}} result - 归纳结果
 * @param {{anchor: string, ledger: {text: string, turn: number}[], updatedTurn: number}} story - 会话台账
 * @param {number} turn - 当前轮次
 * @returns {boolean} 有没有改动
 */
export function applyStory(result, story, turn) {
    if (!story) return false;
    let changed = false;
    if (result.anchor !== '' && result.anchor !== story.anchor && !isMetaNote(result.anchor)) {
        story.anchor = result.anchor;
        changed = true;
    }
    const known = new Set(story.ledger.map((item) => item.text));
    for (const fact of result.facts) {
        if (known.has(fact) || isMetaNote(fact)) continue;
        story.ledger.push({ text: fact, turn });
        known.add(fact);
        changed = true;
    }
    if (story.ledger.length > STORY_FACTS_MAX) story.ledger = story.ledger.slice(-STORY_FACTS_MAX);
    if (changed) story.updatedTurn = turn;
    return changed;
}

/**
 * 台账转成注入正文。没有内容就返回 null，调用方据此跳过。
 * @param {{anchor: string, ledger: {text: string}[]}} story - 会话台账
 * @returns {string|null} 注入正文
 */
export function storyMessage(story) {
    if (!story) return null;
    // 读的时候再滤一道：旧数据是清不掉的 —— persistSessions 每轮会把进程里的
    // 状态写回文件，清文件等于白清。让它在这里失效，比追着文件跑可靠。
    const anchor = isMetaNote(story.anchor) ? '' : story.anchor;
    const recent = story.ledger.filter((item) => !isMetaNote(item.text)).slice(-STORY_FACTS_INJECT);
    if (anchor === '' && recent.length === 0) return null;
    const lines = [
        '【前情 · 已定事实】',
        '这些是已经发生过的事。不许推翻 —— 要改，必须有场内发生的理由，并在正文里写出来。'
    ];
    if (anchor !== '') lines.push('', anchor);
    if (recent.length > 0) {
        lines.push('');
        for (const item of recent) lines.push(`· ${item.text}`);
    }
    return lines.join('\n');
}

/**
 * 把派生状态落盘。跨热重载恢复用 —— 丢了最多让窗口重来一遍，
 * 不写回 L0、不影响世界书文件本身。
 * @returns {void}
 */
export function persistSessions() {
    try {
        const keep = {};
        for (const [id, state] of sessions) {
            if (state.recent.length > 0) {
                keep[id] = {
                    recent: state.recent,
                    keys: [...state.keys],
                    turns: state.turns,
                    story: state.story,
                    arcs: state.arcs,
                    worldTickTurn: state.worldTickTurn
                };
            }
        }
        writeFileSync(STATE_PATH, JSON.stringify(keep));
    } catch {
        /* 落盘失败只影响跨重载恢复 */
    }
}

/**
 * 恢复时要不要留下这个键。
 *
 * `state.keys` 记的是「哪些一次性提示已经发过」。格式键带版本（`notice:format:vN`），
 * 升版本时旧键就成死值：代码只查 `FORMAT_KEY`，旧键永远查不到，却会跟着会话留在文件里、
 * 被 `restoreSessions()` 原样读回来、再被 `saveSessions()` 写回去。2026-11-15 实测：
 * 127 个会话里 88 个还拖着 v1，手工清过一次，插件一写盘又长回来了。
 *
 * 判据只认一条：`notice:format:` 开头的键只留等于 `FORMAT_KEY` 的那个，别的键一概不动。
 *
 * @param {unknown} key - `state.keys` 里的一个元素
 * @returns {boolean}
 */
export function isLiveNoticeKey(key) {
    return typeof key !== 'string' || !key.startsWith('notice:format:') || key === FORMAT_KEY;
}

/**
 * apply 时读回上一次的派生状态。
 * @returns {void}
 */
export function restoreSessions() {
    try {
        for (const [id, saved] of Object.entries(JSON.parse(readFileSync(STATE_PATH, 'utf8')))) {
            if (Array.isArray(saved?.recent)) {
                sessions.set(id, {
                    recent: saved.recent.filter((item) => typeof item === 'string'),
                    keys: new Set((Array.isArray(saved.keys) ? saved.keys : []).filter(isLiveNoticeKey)),
                    nodes: 0,
                    turns: Number.isFinite(saved.turns) ? saved.turns : 0,
                    story: {
                        anchor: typeof saved?.story?.anchor === 'string' ? saved.story.anchor : '',
                        ledger: Array.isArray(saved?.story?.ledger)
                            ? saved.story.ledger.filter((item) => typeof item?.text === 'string')
                            : [],
                        updatedTurn: Number.isFinite(saved?.story?.updatedTurn) ? saved.story.updatedTurn : 0
                    },
                    arcs: Array.isArray(saved.arcs) ? saved.arcs.filter((item) => typeof item === 'string') : [],
                    worldTickTurn: Number.isFinite(saved.worldTickTurn) ? saved.worldTickTurn : -1
                });
            }
        }
    } catch {
        /* 没有旧文件或读不动，从空开始 */
    }
}
