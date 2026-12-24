import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CORE_MAX_CHARS, SUMMARY_QUOTA } from './book.js';

// ─────────────────────────── 激活匹配 ───────────────────────────

/**
 * 单个关键词是否命中扫描文本。
 *
 * `/regex/flags` 形态视为正则，并**覆盖**大小写与全词两项设置 —— 同 ST 的
 * `WorldInfoBuffer.matchKeys`（正则分支直接 test，不再做后续处理）。
 * @param {string} key - 关键词
 * @param {string} scanText - 扫描文本原样
 * @param {string} lowered - 扫描文本的小写副本（调用方缓存，避免每条重算）
 * @param {object} entry - 条目（读 caseSensitive / matchWholeWords）
 * @returns {boolean} 命中返回 true
 */
export function matchKey(key, scanText, lowered, entry) {
    if (typeof key !== 'string' || key.length === 0) return false;
    const asRegex = /^\/(.+)\/([gimsuy]*)$/s.exec(key);
    if (asRegex !== null) {
        try {
            return new RegExp(asRegex[1], asRegex[2]).test(scanText);
        } catch {
            // 正则写坏了就当这条关键词不存在。**不能退化成子串匹配** ——
            // 那会让一个笔误变成一条过宽的触发词，症状比直接不触发难查得多。
            return false;
        }
    }
    const hay = entry.caseSensitive ? scanText : lowered;
    const needle = entry.caseSensitive ? key : key.toLowerCase();
    if (!entry.matchWholeWords) return hay.includes(needle);
    // 全词匹配照抄 ST 的 `(?:^|\W)…(?:$|\W)`。两处细节都来自源码而非直觉：
    //   · 含空格的 key 直接走子串（ST 的 `words.length > 1` 分支）；
    //   · `\W` 对中文恒为真，所以中文下全词匹配退化成子串 —— 那正是中文想要的
    //     （key「银港」应当被「我去了银港」触发）。别改成 `\p{L}` 边界：
    //     那样「去银港吧」反而不触发，是把英文的词边界概念硬套到中文上。
    if (/\s/.test(needle)) return hay.includes(needle);
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
        return new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`).test(hay);
    } catch {
        return hay.includes(needle);
    }
}

/**
 * 次要关键词的四种逻辑，取值同 SillyTavern 的 selectiveLogic：
 *   0 = AND_ANY  至少一个命中
 *   1 = NOT_ALL  不是全部都命中
 *   2 = NOT_ANY  一个都不命中
 *   3 = AND_ALL  全部命中
 * @param {object} entry - 条目
 * @param {string} scanText - 扫描文本原样
 * @param {string} lowered - 扫描文本的小写副本
 * @returns {boolean} 通过返回 true
 */
export function secondaryPass(entry, scanText, lowered) {
    const hits = entry.keysecondary.filter((key) => matchKey(key, scanText, lowered, entry)).length;
    const total = entry.keysecondary.length;
    switch (entry.selectiveLogic) {
        case 1: return hits < total;
        case 2: return hits === 0;
        case 3: return hits === total;
        default: return hits > 0;
    }
}

/**
 * 单轮扫描。
 * @param {object[]} entries - 全部条目
 * @param {string} scanText - 本轮扫描文本
 * @param {string} lowered - 扫描文本的小写副本
 * @param {Map<number, object>} activated - 已激活集合（跨轮去重）
 * @param {boolean} recursion - 是否递归轮
 * @returns {object[]} 本轮命中的条目
 */
function scanOnce(entries, scanText, lowered, activated, recursion) {
    const hits = [];
    for (const entry of entries) {
        if (entry.disable || entry.content.length === 0) continue;
        if (activated.has(entry.uid)) continue;
        if (recursion && entry.excludeRecursion) continue;
        if (!entry.constant) {
            if (entry.key.length === 0) continue;
            if (!entry.key.some((key) => matchKey(key, scanText, lowered, entry))) continue;
            if (entry.selective && entry.keysecondary.length > 0
                && !secondaryPass(entry, scanText, lowered)) continue;
        }
        if (entry.useProbability && Math.random() * 100 > entry.probability) continue;
        hits.push(entry);
    }
    return hits;
}

/**
 * 激活：首轮扫对话窗口，之后拿命中条目的正文继续扫（递归），让条目之间互相触发 ——
 * 世界书是一张网，不是一张平表。
 *
 * 防无限递归靠三样（ST 的四道闸取其可用者）：已激活集合去重、
 * `preventRecursion` 不让某条参与下一轮、`maxSteps` 封顶。
 * @param {object[]} entries - 全部条目
 * @param {string} scanText - 首轮扫描文本
 * @param {number} maxSteps - 递归轮数上限（0 = 只扫一轮）
 * @returns {object[]} 命中的条目，按 order 升序（大的靠后，同 ST 构建 prompt 的最终顺序）
 */
export function activate(entries, scanText, maxSteps) {
    const activated = new Map();
    const loweredCache = new Map();
    const loweredOf = (text) => {
        let cached = loweredCache.get(text);
        if (cached === undefined) {
            cached = text.toLowerCase();
            loweredCache.set(text, cached);
        }
        return cached;
    };
    let hay = scanText;
    for (let step = 0; step <= maxSteps; step += 1) {
        const hits = scanOnce(entries, hay, loweredOf(hay), activated, step > 0);
        if (hits.length === 0) break;
        for (const entry of hits) activated.set(entry.uid, entry);
        const seeds = hits.filter((entry) => !entry.preventRecursion).map((entry) => entry.content);
        if (seeds.length === 0) break;
        hay = seeds.join('\n');
    }
    return [...activated.values()].sort((a, b) => a.order - b.order || a.uid - b.uid);
}

/**
 * 按层与闸门拼注入正文。
 *
 * 闸门来自外部调研（reports/worldbook-research-context.md 6.2）：
 *   · 1–3 条且装得下 → 全给正文。这时走检索省不下什么，还多一次往返。
 *   · 4–8 条 → 前 3 条给正文，其余给「ID + 标题 + 摘要」。
 *   · 超过 8 条 → 同上，模型知道还有多少可查。
 *
 * 三层各管各的：
 *   · `core`  —— 无条件全给，受 `CORE_MAX_CHARS` 约束。超限时**两种退法都有**：单条装不下
 *                就截断到剩余字符加省略号；剩余预算归零就 `break`，**后面的 core 条目整条不给**。
 *                所以上限抬不抬不是余量好不好看的问题，是「哪几条会整个消失」的问题。
 *   · `scene` —— 按上面的闸门。
 *   · `cold`  —— 不注入。它们只活在 `worldbook_search` 的索引里。
 *
 * 与 ST 一致：**正文整条丢弃，不截断** —— 半条设定比没有这条更坏，模型会把它当完整事实。
 * `ignoreBudget` 的条目先占位且不受上限约束。
 * @param {object[]} entries - 待注入条目（已按 order 升序）
 * @param {number} maxChars - 正文上限
 * @returns {{text: string, injected: {entry: object, mode: 'body'|'summary'}[], cold: number}}
 *   正文、实际进了上下文的东西（正文还是摘要）、被压下的冷条目数
 */
export function composeInjection(entries, maxChars) {
    const parts = [];
    const injected = [];
    let used = 0;

    const cold = entries.filter((entry) => entry.layer === 'cold').length;
    const living = entries.filter((entry) => entry.layer !== 'cold');

    // ignoreBudget 的老约定：先占位，不看上限。它们通常是一两行硬约束。
    for (const entry of living.filter((item) => item.ignoreBudget)) {
        parts.push(entry.content);
        injected.push({ entry, mode: 'body' });
        used += entry.content.length + 2;
    }

    const rest = living.filter((item) => !item.ignoreBudget);

    // 内核层：全给。剩余预算装不下单条就截断加省略号，预算归零就 break 丢掉后面所有 core 条目
    //（`CORE_MAX_CHARS` 的注释里写了为什么这个 break 比余量本身更要紧）。
    // `+ 2` 是**保守**的预算口径，不是真实分隔符长度：拼接走 `parts.join('\n')`，一条只隔 1 字符，
    // 所以每条多算 1 字。留这点余量是为了让「刚好装满」的情况不会因为差一个换行就 break。
    let coreUsed = used;
    for (const entry of rest.filter((item) => item.layer === 'core')) {
        const room = CORE_MAX_CHARS - (coreUsed - used);
        if (room <= 0) break;
        const body = entry.content.length > room ? `${entry.content.slice(0, room)}…` : entry.content;
        parts.push(body);
        injected.push({ entry, mode: 'body' });
        coreUsed += body.length + 2;
    }
    used = coreUsed;

    // 场景层：闸门。严格按剩余预算放，没有「第一条必放」的例外 ——
    // 那个例外会让一条长条目单独撑爆上限（实测 8 条内核 + 3 条场景 = 3651 字，超了一倍）。
    const scene = rest.filter((item) => item.layer === 'scene');
    const remaining = Math.max(0, maxChars - used);
    const sceneTotal = scene.reduce((sum, entry) => sum + entry.content.length + 2, 0);
    // 1–3 条且装得下 → 全给正文；否则按 order 顺序放到预算用完为止。
    const giveAll = scene.length > 0 && scene.length <= 3 && sceneTotal <= remaining;
    const bodyQuota = giveAll ? scene.length : Math.min(3, scene.length);
    let bodyUsed = 0;
    let bodyGiven = 0;
    const summaries = [];
    for (const entry of scene) {
        if (bodyGiven < bodyQuota) {
            const next = bodyUsed + entry.content.length + 2;
            if (next <= remaining) {
                parts.push(entry.content);
                injected.push({ entry, mode: 'body' });
                bodyUsed = next;
                bodyGiven += 1;
                continue;
            }
        }
        summaries.push(entry);
    }
    if (summaries.length > 0) {
        // 摘要额度 3 条 —— 调研给的数（worldbook-research-context.md 6.1：每次 ≤3 条、合计 ≤400 token）。
        // 一开始我列了全部，25 条摘要行把整份注入撑到 3700 字，等于换了个地方超预算。
        const shown = summaries.slice(0, SUMMARY_QUOTA);
        parts.push('（以下条目本轮没展开；需要细节就用 worldbook_search 按词查：）');
        for (const entry of shown) {
            // 摘要行只给「编号 + 标题 + 一句概括」。标题已经带了冒号的话不再补冒号，
            // 否则会拼成「某某：某某：正文首句」这种三重冒号。
            const title = entry.comment || '（无标题）';
            const tail = entry.summary && !title.includes(entry.summary.slice(0, 12)) ? ` —— ${entry.summary}` : '';
            parts.push(`- [${entry.uid}] ${title}${tail}`);
            injected.push({ entry, mode: 'summary' });
        }
        if (summaries.length > shown.length) {
            parts.push(`- 另有 ${summaries.length - shown.length} 条命中未列出，换更具体的词再查。`);
        }
        // 没列出来的也算「见过」：否则下一轮还是按 order 取同样那几条，
        // 后面那些永远轮不到，也永远不会被标成已读。它们留在 worldbook_search 里。
        for (const entry of summaries.slice(SUMMARY_QUOTA)) {
            injected.push({ entry, mode: 'summary' });
        }
    }

    return { text: parts.join('\n'), injected, cold };
}

/**
 * 检索用：把查询拆成去重的词。中文没有空白就整段当一个词 —— 这正是想要的：
 * 「银港的守卫是谁」整串去撞正文，比切成「银港/的/守卫/是/谁」准。
 * @param {string} query - 查询原样
 * @returns {string[]} 小写词表
 */
export function searchTerms(query) {
    return [...new Set(query.toLowerCase().split(/\s+/).map((term) => term.trim()).filter((term) => term.length > 0))];
}

/**
 * 按查询给条目打分。
 *
 * 三档照 dsh-tavern 的 `scoreRound`（`lib/domain/history-recall.js:87-99`）：
 * 整串命中 1000、逐词命中各 100、覆盖率 10 × 比例。前两档判「像不像」，
 * 第三档防「撞了一个常见词」压过「撞了两个冷词」。
 * @param {object[]} entries - 全部条目
 * @param {string} query - 查询原样
 * @returns {{entry: object, score: number, why: string}[]} 按分数降序，同分按 uid 升序
 */
export function searchEntries(entries, query) {
    const loweredQuery = query.toLowerCase();
    const terms = searchTerms(query);
    const scored = [];
    for (const entry of entries) {
        if (entry.disable || entry.content.length === 0) continue;
        const keys = entry.key.map((key) => key.toLowerCase());
        const title = String(entry.comment ?? '').toLowerCase();
        const body = entry.content.toLowerCase();
        let score = 0;
        let why = '';
        if (entry.key.some((key) => matchKey(key, query, loweredQuery, entry))) {
            score += 1000;
            why = '关键词';
        } else if (title.includes(loweredQuery) || body.includes(loweredQuery)) {
            score += 1000;
            why = '整串';
        }
        let covered = 0;
        for (const term of terms) {
            const inKey = keys.some((key) => key.includes(term));
            const inBody = title.includes(term) || body.includes(term);
            if (!inKey && !inBody) continue;
            score += 100;
            covered += 1;
            if (why === '') why = inKey ? '关键词' : '正文';
        }
        if (terms.length > 0 && covered > 0) score += Math.round((covered / terms.length) * 10);
        if (score > 0) scored.push({ entry, score, why });
    }
    // 同分按 uid 升序：顺序稳定，同一个词查两次看到同样的次序。
    scored.sort((left, right) => right.score - left.score || left.entry.uid - right.entry.uid);
    return scored;
}

/**
 * 条目的判重键：正文的 SHA-1 前 16 位。
 *
 * **不用 uid**：换一本世界书、或改掉某条正文之后，同一个 uid 可能指向完全不同的内容，
 * 而旧的注入记录会把它挡在门外 —— 2026-10-23 实测撞上过：把示例世界书换成正式世界书后，
 * 常驻的「讲述契约」与「世界基调」两条因为 uid 0/1 已被记录，一条都没注入
 * （日志里是 `命中 4/9 条`，两条常驻不在其中）。
 * **正文才是「模型见过什么」的稳定标识** —— 与 memory-tdai 用去空白的正文判重同一判据。
 * @param {object} entry - 条目
 * @returns {string} 判重键
 */
export function entryKey(entry) {
    return createHash('sha1').update(entry.content).digest('hex').slice(0, 16);
}

/**
 * 条目正文可以来自一份外部文件：`contentFile` 指向角色自己维护的文本。
 * 每次注入前按 mtime 读一次，正文变了判重键也跟着变 —— 这就是「案头」的落点：
 * 世界书负责把它带进上下文，内容由角色写，写一次换一次。
 *
 * 文件不存在、读不动、读出来是空串，都退回条目自带的 `content`：
 * 一份还没写过的案头不该让整条消失。
 * @param {object} entry - 条目（就地改 content）
 * @returns {object} 同一个条目
 */
export function resolveContentFile(entry) {
    const file = entry.contentFile;
    if (typeof file !== 'string' || file.length === 0) return entry;
    const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
    const path = file.startsWith('~') ? join(home, file.slice(1).replace(/^[\\/]/, '')) : file;
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined || entry.contentFileMtime === stat.mtimeMs) return entry;
    try {
        const text = readFileSync(path, 'utf8').trim();
        if (text.length === 0) return entry;
        entry.content = text;
        entry.contentFileMtime = stat.mtimeMs;
        return entry;
    } catch {
        return entry;
    }
}

