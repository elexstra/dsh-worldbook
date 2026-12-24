import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { note } from './shared.js';

// ─────────────────────────── 世界书读写 ───────────────────────────

/**
 * 已加载的世界书。按 mtime 缓存：改文件即生效，不必重启。
 * @type {{path: string, mtimeMs: number, entries: object[], name: string} | null}
 */
let book = null;

/**
 * 规范化一条条目。字段名沿用 SillyTavern 的世界书（key / keysecondary /
 * selectiveLogic / constant / order / disable …），少一个自造的平行命名。
 * 只保留本插件真正会用的字段，未知字段原样留在文件里不丢 —— 归纳写回时
 * 只覆盖它自己产出的字段，不做整份重写。
 * @param {object} raw - 文件里的一条
 * @param {number} fallbackUid - 缺 uid 时的补位
 * @returns {object} 规范化后的条目
 */
/** 本插件认识并会写回的字段。其余一律原样保留在 `extra` 里。 */
const KNOWN_FIELDS = new Set([
    'uid', 'comment', 'key', 'keysecondary', 'content', 'contentFile', 'constant', 'selective',
    'selectiveLogic', 'disable', 'order', 'caseSensitive', 'matchWholeWords',
    'useProbability', 'probability', 'ignoreBudget', 'excludeRecursion', 'preventRecursion',
    'layer', 'summary'
]);

/**
 * 条目分层。三层的分工是外部调研收敛出来的结论（reports/worldbook-research-context.md 第 6 节）：
 *
 *   · `core`  —— 内核：说话方式、身份、与玩家的关系、格式约束。每轮全塞，永不检索。
 *   · `scene` —— 场景：地名、人物、组织、规则。命中后按闸门给正文或摘要。
 *   · `cold`  —— 冷条目：历史事件、次要 NPC、一次性地名。不注入，只进检索索引。
 *
 * 为什么不改成「只给裸标题」省上下文：主流产品一家都没这么做。Marinara 的 Knowledge Router
 * 是给目录让模型挑、挑中仍注入**原文**；MDRP（arXiv:2603.19313）的结论是模型在没有显性线索时
 * 经常不召回人设知识 —— 只给标题最可能的失败不是漏召回，是它根本不伸手，把「漂」换成「空」。
 */
const LAYERS = new Set(['core', 'scene', 'cold']);

/** 摘要上限（字）。够模型判断「值不值得读」，又不占正文的量。 */
const SUMMARY_CHARS = 80;

/** 每次最多列几条摘要。调研给的额度是 3 条 / ≤400 token。 */
export const SUMMARY_QUOTA = 3;

/**
 * core 层每轮注入的字符预算。
 * 超出时 `composeInjection` 会截断/丢弃尾部 core 条目，因此上限要留余量。
 * `worldbook_status.coreOverBudget` 用它暴露是否超限。
 */
export const CORE_MAX_CHARS = 2800;

/**
 * 推断分层。手写 `layer` 优先；没写就看是不是常驻条目。
 * @param {object} raw - 文件里的一条
 * @returns {'core' | 'scene' | 'cold'} 分层
 */
function layerOf(raw) {
    const declared = typeof raw?.layer === 'string' ? raw.layer.trim().toLowerCase() : '';
    if (LAYERS.has(declared)) return declared;
    return raw?.constant === true ? 'core' : 'scene';
}

/**
 * 条目摘要：给模型判断「值不值得读正文」用，所以必须自带专名。
 * 没写就退回正文首句，并让 `worldbook_status` 把「多少条没写摘要」暴露出来 ——
 * 与 Marinara 的 `75% described (9/12)` 覆盖率徽章是同一个想法：缺的那部分要看得见。
 * @param {object} raw - 文件里的一条
 * @param {string} content - 已解析的正文
 * @returns {{text: string, authored: boolean}} 摘要与是否为手写
 */
function summaryOf(raw, content) {
    const declared = typeof raw?.summary === 'string' ? raw.summary.trim() : '';
    if (declared !== '') return { text: declared, authored: true };
    const first = content.split(/[\n。！？]/).map((line) => line.trim()).filter(Boolean)[0] ?? '';
    return { text: first.slice(0, SUMMARY_CHARS), authored: false };
}

/**
 * 规范化一条条目。字段名沿用 SillyTavern 的世界书（key / keysecondary /
 * selectiveLogic / constant / order / disable …），少一个自造的平行命名。
 *
 * 三处默认值按 **ST 源码**取，不按直觉取 —— 官方文档与源码在这几项上不一致，
 * 以源码为准（2026-10-23 核对 release 分支 world-info.js）：
 *   · `selective` 默认 **true**（源码注释「all entries are selective now」）。
 *     写成 false 会让手写条目里给了 keysecondary 却不生效。
 *   · `useProbability` 默认 **true**，配合 probability 默认 100 等于总触发。
 *   · `matchWholeWords` 默认 **false**（文档称默认开启，源码是 false）。
 * @param {object} raw - 文件里的一条
 * @param {number} fallbackUid - 缺 uid 时的补位
 * @returns {object} 规范化后的条目
 */
export function normalizeEntry(raw, fallbackUid) {
    const list = (value) => Array.isArray(value)
        ? value.filter((item) => typeof item === 'string')
        : typeof value === 'string'
            ? value.split(',').map((item) => item.trim()).filter(Boolean)
            : [];
    const keys = list(raw?.key);
    const secondary = list(raw?.keysecondary);
    const content = typeof raw?.content === 'string' ? raw.content : '';
    // 不认识的字段原样留住：归纳写回时只覆盖本插件产出的那几个，
    // 否则用户手写的其余 SillyTavern 字段（sticky、group、depth…）会被一次归纳抹掉。
    const extra = {};
    for (const [field, value] of Object.entries(raw ?? {})) {
        if (!KNOWN_FIELDS.has(field)) extra[field] = value;
    }
    const summary = summaryOf(raw, content);
    return {
        uid: Number.isInteger(raw?.uid) ? raw.uid : fallbackUid,
        comment: typeof raw?.comment === 'string' ? raw.comment : '',
        key: keys,
        keysecondary: secondary,
        content,
        contentFile: typeof raw?.contentFile === 'string' ? raw.contentFile : '',
        constant: raw?.constant === true,
        selective: raw?.selective !== false,
        selectiveLogic: Number.isInteger(raw?.selectiveLogic) ? raw.selectiveLogic : 0,
        disable: raw?.disable === true,
        order: Number.isFinite(raw?.order) ? raw.order : 100,
        caseSensitive: raw?.caseSensitive === true,
        matchWholeWords: raw?.matchWholeWords === true,
        useProbability: raw?.useProbability !== false,
        probability: Number.isFinite(raw?.probability) ? raw.probability : 100,
        ignoreBudget: raw?.ignoreBudget === true,
        excludeRecursion: raw?.excludeRecursion === true,
        preventRecursion: raw?.preventRecursion === true,
        layer: layerOf(raw),
        summary: summary.text,
        summaryAuthored: summary.authored,
        extra
    };
}

/**
 * 读并解析世界书文件。两种形态都收：
 *   · SillyTavern 原生：`{ entries: { "0": {...}, "1": {...} }, name }`
 *   · 简写数组：`{ entries: [ {...} ] }` 或裸数组
 * @param {string} path - 文件路径
 * @returns {{name: string, entries: object[]}} 解析结果
 * @throws {Error} 文件不存在或 JSON 非法时抛错，由调用方记日志
 */
function readBook(path) {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const container = Array.isArray(raw) ? raw : raw?.entries;
    const list = Array.isArray(container)
        ? container
        : container && typeof container === 'object'
            ? Object.values(container)
            : [];
    const entries = list
        .filter((entry) => entry && typeof entry === 'object')
        .map((entry, index) => normalizeEntry(entry, index));
    return {
        name: typeof raw?.name === 'string' ? raw.name : '',
        entries
    };
}

/**
 * 按 mtime 取世界书。mtime 没变就复用上一份解析结果 —— 每步都重新 parse
 * 一个可能很大的 JSON 是白费；mtime 变了立刻换新，改完即生效。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {string} path - 世界书路径
 * @returns {{name: string, entries: object[]} | null} 解析结果，读不动为 null
 */
export function currentBook(ctx, path) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined) {
        if (book !== null) {
            note(ctx, `世界书已消失：${path}，本次起停止匹配`);
            book = null;
        }
        return null;
    }
    if (book !== null && book.path === path && book.mtimeMs === stat.mtimeMs) return book;
    try {
        const parsed = readBook(path);
        book = { path, mtimeMs: stat.mtimeMs, name: parsed.name, entries: parsed.entries };
        note(ctx, `已加载世界书「${parsed.name || path}」：${parsed.entries.length} 条`);
        return book;
    } catch (error) {
        // 解析失败保留上一份可用的：一份坏文件不该让记忆整体失效。
        note(ctx, `世界书解析失败（沿用上一份）：${String(error)}`);
        return book !== null && book.path === path ? book : null;
    }
}

/**
 * 把世界书写回磁盘。原子替换（先写临时文件再 rename），避免写到一半被读到。
 *
 * 保留文件里原有条目的未知字段：归纳只覆盖它自己产出的那几个字段，
 * 不做整份重写 —— 否则一次归纳会把用户手写的其它 SillyTavern 字段抹掉。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {string} path - 世界书路径
 * @param {object[]} entries - 完整条目列表（含未改动的）
 * @param {string} bookName - 世界书名
 * @returns {boolean} 写入成功返回 true
 */
export function writeBook(ctx, path, entries, bookName) {
    const container = {};
    for (const entry of entries) {
        container[String(entry.uid)] = {
            uid: entry.uid,
            comment: entry.comment,
            // 只写回手写摘要。`entry.summary` 在没有手写时是正文首句的截断（`summaryOf`），
            // 无条件直写等于把推断结果冒充成手写摘要 —— 下次读回 `summaryAuthored` 就是 true，
            // 覆盖率报出假数，而且正文再改摘要也不跟着变。写法同下面的 `contentFile`。
            ...(entry.summaryAuthored === true ? { summary: entry.summary } : {}),
            key: entry.key,
            keysecondary: entry.keysecondary,
            content: entry.content,
            ...(entry.contentFile ? { contentFile: entry.contentFile } : {}),
            constant: entry.constant,
            selective: entry.selective,
            selectiveLogic: entry.selectiveLogic,
            disable: entry.disable,
            order: entry.order,
            // 分层。`readBook` 对每条都跑过 `normalizeEntry`，所以这里总是实值（core/scene/cold）。
            // 以前漏写这一项，手写的 `layer` 过一遍写盘就没了。
            layer: entry.layer,
            caseSensitive: entry.caseSensitive,
            matchWholeWords: entry.matchWholeWords,
            useProbability: entry.useProbability,
            probability: entry.probability,
            ignoreBudget: entry.ignoreBudget,
            excludeRecursion: entry.excludeRecursion,
            preventRecursion: entry.preventRecursion,
            ...(entry.extra ?? {})
        };
    }
    const document = {
        name: bookName,
        updatedAt: new Date().toISOString(),
        entries: container
    };
    const temp = `${path}.tmp`;
    try {
        writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`);
        renameSync(temp, path);
        // 自己刚写的这份就是最新内容，把缓存 mtime 一起推进，
        // 免得下一步 pre-step 又整份 parse 一遍。
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat !== undefined && book !== null && book.path === path) book.mtimeMs = stat.mtimeMs;
        return true;
    } catch (error) {
        note(ctx, `世界书写入失败：${String(error)}`);
        return false;
    }
}

