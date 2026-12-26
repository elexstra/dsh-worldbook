import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { currentBook, normalizeEntry, writeBook } from './book.js';
import { applyStory } from './sessions.js';
import { LEARN_MAX_TOKENS, LEARN_TIMEOUT_MS, note } from './shared.js';

// ─────────────────────────── 自动归纳 ───────────────────────────

// ─────────────────────── 冷候选统计（3b，round58）───────────────────────

/**
 * 进冷候选清单的门槛：连续多少轮没被关键词命中。要改就改这一处。
 *
 * 20 轮的来由：`learnEveryTurns` 默认 4，20 轮 ≈ 5 次归纳周期；一个 60 条 scene 的书，
 * 一轮通常只命中个位数，20 轮连续不中说明它确实不在这个故事的光照里。
 */
export const COLD_CANDIDATE_MISSES = 20;
/** 清单最多列几条。`worldbook_status` 的输出不该被这份清单撑爆。 */
const COLD_CANDIDATE_LIMIT = 20;

/**
 * 每多少次「轮结算」把 misses 落一次盘（2026-12-14 round59）。
 *
 * 为什么不是每轮：这张表每轮都在动，逐轮写盘等于每轮多一次小文件写；而它丢一轮的代价
 * 只是「候选晚一轮出现」。取 10 —— 门槛是 20，崩掉最多丢半个门槛，够用且写得少。
 * 另外两种情况不受这个节流限制，见 `settleMisses()`：首次结算必定落一次（否则重载后
 * 可能长期没有文件），清单发生实质变化（有条目进/出清单）也立即落。
 */
export const MISS_SAVE_EVERY = 10;

/**
 * uid → 连续未命中轮数。**一幅书一份表，进程内，不落盘。**
 *
 * 为什么不落盘：判定单位是书不是会话，而落盘就要多一份与 `main.json` 同步清理的陈旧 uid 表；
 * 这张表被重置的代价只是「候选出现晚 20 轮」，不影响正确性（见 round58 回执 decisions①）。
 * 清理：每次结算都按当前条目集合重建，书里删掉的 uid 自然消失；插件重载后从零开始。
 * @type {Map<number, number>}
 */
export const bookMisses = new Map();

/** `books/cold-misses.json` 的路径；`apply()` 里按 `bookPath` 同目录定，未装载时为 null。 */
let missesPath = null;

/**
 * 冷候选计数文件路径。入口在 apply 里定，本模块读写这一份。
 * @returns {string|null} 路径
 */
export function getMissesPath() {
    return missesPath;
}

/**
 * 设定冷候选计数文件路径。
 * @param {string|null} value - 路径
 * @returns {void}
 */
export function setMissesPath(value) {
    missesPath = value;
}

/** 本进程结算过多少轮。只用来做落盘节流，不落盘。 */
let missSettles = 0;
/** 上一次落盘时清单的指纹（uid 串），用来判「实质变化」。 */
let lastCandidateKey = '';

/**
 * 设定上一次落盘时清单的指纹。
 * @param {string} value - uid 串
 * @returns {void}
 */
export function setLastCandidateKey(value) {
    lastCandidateKey = value;
}

/**
 * 从 `cold-misses.json` 读回计数。
 *
 * **清理规则就在这里**：只留「当前书里仍存在、且层是 scene」的 uid，其余一律丢掉 ——
 * 删条目、把条目降成 cold、换一本书，都不会留下垃圾计数。文件不存在/坏了就当空表。
 * @param {string} path - `cold-misses.json` 的绝对路径
 * @param {object[]} entries - 当前全部条目
 * @returns {Map<number, number>} uid → 连续未命中轮数
 */
export function loadMisses(path, entries) {
    const board = new Map();
    let raw;
    try {
        raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return board;
    }
    const saved = raw !== null && typeof raw === 'object' && typeof raw.misses === 'object' && raw.misses !== null
        ? raw.misses
        : {};
    const inBook = new Map(entries.map((entry) => [entry.uid, entry]));
    for (const [key, value] of Object.entries(saved)) {
        const uid = Number(key);
        if (!Number.isInteger(uid)) continue;
        const entry = inBook.get(uid);
        if (entry === undefined || entry.layer !== 'scene') continue;
        const count = Number(value);
        if (!Number.isFinite(count) || count < 0) continue;
        board.set(uid, Math.floor(count));
    }
    return board;
}

/**
 * 把计数写盘。临时文件 + rename，和 `writeBook()` 一样 —— 读到半份文件比丢一轮计数糟得多。
 * @param {string} path - `cold-misses.json` 的绝对路径
 * @param {Map<number, number>} board - 要写的表
 * @returns {boolean} 写入成功返回 true
 */
export function saveMisses(path, board) {
    try {
        const misses = {};
        for (const [uid, count] of board) misses[String(uid)] = count;
        const text = `${JSON.stringify({ updatedAt: new Date().toISOString(), misses }, null, 2)}\n`;
        const temp = `${path}.tmp`;
        writeFileSync(temp, text, 'utf8');
        renameSync(temp, path);
        return true;
    } catch {
        return false;
    }
}

/**
 * 结算一轮：这一轮被命中的 scene 条目清零，其余 +1。**纯函数**，不改条目。
 * @param {Map<number, number>} misses - 上一轮的计数
 * @param {object[]} entries - 当前全部条目
 * @param {Set<number>} hitUids - 这一轮被关键词命中的 uid
 * @returns {Map<number, number>} 新表（只含当前仍在书里的 scene 条目）
 */
export function advanceMisses(misses, entries, hitUids) {
    const next = new Map();
    for (const entry of entries) {
        if (entry.layer !== 'scene') continue;
        const before = misses.get(entry.uid) ?? 0;
        next.set(entry.uid, hitUids.has(entry.uid) ? 0 : before + 1);
    }
    return next;
}

/**
 * 冷候选清单：连续未命中 ≥ `COLD_CANDIDATE_MISSES` 的 scene 条目，按未命中轮数降序。
 * **只出清单，绝不改 `layer`** —— 降不降由人决定（走 `retire` 或手改 JSON）。
 * @param {object[]} entries - 当前全部条目
 * @param {Map<number, number>} misses - `bookMisses`
 * @param {number} [min] - 门槛，缺省用 `COLD_CANDIDATE_MISSES`
 * @param {number} [limit] - 最多几条，缺省用 `COLD_CANDIDATE_LIMIT`
 * @returns {Array<{uid: number, comment: string, misses: number, chars: number}>}
 */
export function coldCandidateList(entries, misses, min = COLD_CANDIDATE_MISSES, limit = COLD_CANDIDATE_LIMIT) {
    return entries
        .filter((entry) => entry.layer === 'scene' && (misses.get(entry.uid) ?? 0) >= min)
        .map((entry) => ({
            uid: entry.uid,
            comment: entry.comment,
            misses: misses.get(entry.uid) ?? 0,
            chars: entry.content.length
        }))
        .sort((a, b) => b.misses - a.misses || a.uid - b.uid)
        .slice(0, limit);
}

/**
 * 把这一轮的命中结算进 `bookMisses`。由 `turn/end` 调用，一轮一次。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {object} cfg - 生效配置
 * @param {object} state - 会话状态（读 `turnHits`）
 * @returns {void}
 */
export function settleMisses(ctx, cfg, state) {
    const hitUids = state.turnHits;
    if (hitUids === undefined) return;
    delete state.turnHits;
    const book = currentBook(ctx, cfg.bookPath);
    if (book === null) return;
    const next = advanceMisses(bookMisses, book.entries, hitUids);
    bookMisses.clear();
    for (const [uid, count] of next) bookMisses.set(uid, count);

    // 落盘节流（round59）：首次必定落一次（否则重载后可能长期没有文件），
    // 清单实质变化立即落，其余每 `MISS_SAVE_EVERY` 轮落一次。
    missSettles += 1;
    const list = coldCandidateList(book.entries, bookMisses);
    const key = list.map((item) => item.uid).join(',');
    const listChanged = key !== lastCandidateKey;
    if (missesPath !== null && (missSettles === 1 || listChanged || missSettles % MISS_SAVE_EVERY === 0)) {
        if (!saveMisses(missesPath, bookMisses)) note(ctx, `冷候选统计落盘失败：${missesPath}`);
    }
    // 清单变化才打日志，跟着节流走 —— 每轮打等于把日志变成噪声。
    if (listChanged) {
        lastCandidateKey = key;
        note(ctx, `冷候选：${list.length} 条超过 ${COLD_CANDIDATE_MISSES} 轮未命中（最多列 ${COLD_CANDIDATE_LIMIT}）`
            + (list.length === 0
                ? ''
                : `：${list.slice(0, 5).map((item) => `uid${item.uid} ${item.misses}轮 ${item.comment || '(无备注)'}`).join('；')}`
                    + (list.length > 5 ? ' …' : '')));
    }
}

/**
 * 归纳用的系统提示。
 *
 * 四条硬约束写在里面，缺一条产出就不可用：
 *   · 只输出 JSON —— 否则要在自由文本里猜结构；
 *   · 只收「设定」，不收「发生过什么」—— 后者是另一套记忆系统的活，
 *     收进来只会让两层重叠，同一件事被注入两遍；
 *   · **只收故事世界内的东西**，不收工作与元信息。这条是打补丁打出来的：
 *     2026-10-23 首次实测，模型把「归纳周期」「插件热重载」「注入基线」五条
 *     工程笔记当成设定写进了世界书 —— 原提示只排除了「情节」，没排除「工作」；
 *   · 正文自足 —— 注入时条目之间直接拼接，靠关键词触发，正文里出现
 *     「如上所述」这类指代就没有上下文可指。
 */
/**
 * 归纳结果的提交通道。
 *
 * 不让模型「输出 JSON 正文」，而是让它调用一个工具：判据来自 dsh-tavern 的实测注释
 * （`lib/domain/history-tool-call.js:5-13`，「同一份内容走 assistant 正文会被 provider 拒绝、
 * 走工具参数则通过」），以及它自己那份 prompt 里明写的「不得输出 JSON」。
 * 更实际的原因是校验：结构化产出落在工具参数上，可以在这里逐字段判，失败了还能回一句让它改；
 * 落在自由文本上只能靠正则猜，猜错与「模型没回内容」看起来一模一样。
 * @type {{name: string, description: string, parameters: object}}
 */
const LEARN_SUBMIT_TOOL = {
    name: 'worldbook_submit',
    description: '提交本轮归纳结果。必须调用它，不要用普通文本回答，也不要把 JSON 写进回复。',
    parameters: {
        type: 'object',
        properties: {
            add: {
                type: 'array',
                description: '新增条目；没有就传空数组',
                items: {
                    type: 'object',
                    properties: {
                        comment: { type: 'string', description: '给人看的短备注' },
                        key: { type: 'array', items: { type: 'string' }, description: '会在对话里字面出现的触发词，2-6 个' },
                        content: { type: 'string', description: '注入正文，自足，不超过 200 字' }
                    },
                    required: ['key', 'content']
                }
            },
            update: {
                type: 'array',
                description: '修订已有条目；没有就传空数组',
                items: {
                    type: 'object',
                    properties: {
                        uid: { type: 'integer', description: '要修订的条目 uid' },
                        old_text: { type: 'string', description: '原文里要被推翻的那一句，必须逐字' },
                        new_text: { type: 'string', description: '改成什么' }
                    },
                    required: ['uid', 'old_text', 'new_text']
                }
            },
            // 2026-12-14（round57）：让归纳器能显性把「已经过去的东西」降成 cold。
            // 没有这一栏时，模型只能靠 update 改写正文，或者干脆再 add 一条 —— 后者正是
            // 174/175 那两条重复条目的来路。
            retire: {
                type: 'array',
                description: '已经过去的东西：历史事件、一次性场景、已经消失的物件。把它的 uid 放进这里，'
                    + '条目改为 cold —— 不再主动注入，靠 worldbook_search 仍查得到。'
                    + '不收此刻仍在生效的规则、仍可到达的地点、未退场的人。',
                items: {
                    type: 'object',
                    properties: {
                        uid: { type: 'integer', description: '要降为 cold 的条目 uid' },
                        reason: { type: 'string', description: '为什么它已经过去了，一句话' }
                    },
                    required: ['uid', 'reason']
                }
            },
            // 下面两栏是剧情台账，和上面的世界书是两回事。分开发是有原因的：
            // 长时程一致性研究（Can LLM Agents Stick to the Script?）测到首要失败模式就是
            // 事实冲突，占 40%–68%，最强模型 20 轮后只剩 42% 存活；有效解法是活跃台账加独立审计。
            anchor: {
                type: 'string',
                description: '前情锚点：五行以内，写清此刻谁在哪、正要做什么、下一步卡在哪。'
                    + '只写已经发生的事实，不写计划、不写推测。没有新内容就传空字符串。'
            },
            facts: {
                type: 'array',
                description: '本轮新定下、以后不能推翻的事实，每条一句、20 字以内。没有就传空数组',
                items: { type: 'string' }
            }
        },
        required: ['add', 'update'],
        additionalProperties: false
    }
};

const LEARN_SYSTEM = [
    '你在维护一份**虚构世界**的世界书（world book）：一组靠关键词触发的背景设定条目，',
    '它们会在对话提到相应关键词时被静默注入模型上下文。',
    '',
    '只收**故事世界内部成立**的设定：世界规则、地点、人物、组织、术语、习俗、长期的背景。',
    '',
    '同一次调用还兼管**剧情台账**（`anchor` 与 `facts` 两栏）：世界书装「世界是什么」，',
    '台账装「到现在为止发生过什么」。分工要守住：',
    '· 世界书收长期设定，靠关键词触发，可能过很久才用得上；',
    '· 台账收当下的处境与已经钉死的事实，每轮都会注入，所以要短。',
    '同一件事两边都不要写。',
    '',
    '**不收**这四类：',
    '· 情节 —— 某一轮发生了什么，那是另一套记忆系统的职责；',
    '· 工作与开发 —— 代码、配置、测试、日志、工具行为、调试过程、对话本身怎么进行；',
    '· 元信息 —— 「归纳周期」「注入基线」「证据来源」这类关于系统自身的描述；',
    '· 规则说明 —— 「叙事模式默认开启」「世界可变性」「NPC 该怎么演」这类关于怎么讲、',
    '  怎么运转的约定。它们是规则，不是这个世界里的事实。',
    '判断标准只有一句：**这句话放在故事里，故事里的人读了会懂吗**。不会，就不收。',
    '**包装成故事也不算**：把一条规则写成「一片由光丝构成的虚空」，它仍然是规则。',
    '再问一句：这条说的是「世界里有什么」，还是「该怎么讲这个世界」？后者一律不收。',
    '',
    // 2026-12-14（round57）：retire 的判据。只有这三类能降；反过来那三类不许降。
    '**把已经过去的东西 retire 掉**（`retire` 栏，只放 uid）：现行条目里那些「这一轮没出现也不影响讲故事」的东西——',
    '· **历史事件**：已经发生完的事（某场清洗、某次崩盘、某个已经过去的那一夜）；',
    '· **一次性场景**：某局副本、某个关卡、某次只走一遍的地点；',
    '· **已经消失或不可再取的物件**：被毁掉、被用掉、再也拿不到的东西。',
    '**不许 retire** 这三类：此刻仍在生效的规矩（怎么报事、怎么计价、怎么称谓）、',
    '仍能走回去的地点（城、集镇、要塞）、还会出场的人（同行者、未结的线索人物）。',
    '它们要留在 scene 里，命中就该自动注入。',
    '**拿不准就不要 retire** —— 宁可漏降一条，也不要误降一条：误降的后果是模型后来再也看不到它。',
    '',
    '**必须调用 `worldbook_submit` 提交结果**：不要输出 JSON 正文，也不要把 JSON 写进普通回复。',
    '工具参数结构：',
    '{',
    '  "add": [ { "comment": "给人看的短备注", "key": ["触发词1", "触发词2"],',
    '             "content": "注入正文，自足的一句话或几句话" } ],',
    '  "update": [ { "uid": 3, "old_text": "原文里要被推翻的那一句", "new_text": "改成什么" } ],',
    '  "retire": [ { "uid": 12, "reason": "为什么它已经过去了，一句话" } ],',
    '  "anchor": "五行以内：谁在哪、正要做什么、卡在哪。只写已经发生的",',
    '  "facts": [ "本轮新钉死的一条事实，20 字以内" ]',
    '}',
    '没有可归纳的内容时也要调用它，数组传空数组、anchor 传空字符串。',
    '',
    '**anchor 每轮重写**（不是追加）：它描述的是「现在」，旧内容该删就删。',
    '**facts 只收钉死的**：谁死了、哪扇门锁了、哪句话说死了、哪条规则已经触发过。',
    '不收推测、不收计划、不收心情。一条一句，超过 20 字就说明它不是一条事实。',
    'facts 一旦写进去就不许推翻 —— 后面要改，必须有场内发生的理由。',
    '',
    // 踩过的坑：2026-10-31 那几轮，对话本身是在改手册、补世界书设定，
    // 结果 anchor/facts 把「我们改了什么规则」记成了「剧情已经发生的事」，
    // 每轮注入到故事里 —— 读者看到的是「讲述人已收到硬规则，尚未写正文」这种话。
    // 上面那四条「不收」只管世界书，台账两栏必须各自再说一遍。
    '**anchor 和 facts 都不收工作和元信息**：不收代码、配置、工具、日志、调试过程；'
    + '不收「改了哪条规则」「注入了什么」「手册怎么写的」「样本被定为反面教材」；'
    + '也不收关于这场对话本身的事。只收**故事世界里发生过的事**。'
    + '判断法：这句话如果让故事里的人听见，他会以为是剧情，还是以为你在说系统？后者一律不收。',
    '',
    '规则：',
    '- key 是会在对话里**字面出现**的词，2-6 个，含同义说法与常见简称；不要写整句。',
    '- content 必须自足：读它的人没有上文。不超过 200 字。',
    '- 已有条目列表里已经覆盖的内容，不要重复 add；需要修订就放进 update。',
    '- **update 是局部替换**：`old_text` 必须逐字出现在该条目正文里，只把这一句换成',
    '  `new_text`，其余原样保留。不要给整条 content —— 整条重写会静默删掉没提到的细节',
    '  （实测一次 update 赔掉了四条没被推翻的设定）。定位不到就说明你记错了原文，别硬改。',
    '- 没有可归纳的内容时，三个数组都留空。'
].join('\n');

/**
 * 归纳结果归一化：只认 `add` / `update` / `retire` 三个数组，其它字段一律丢掉。
 * 工具参数与正文兜底两条路都走这里 —— 产出的形状只有一处定义。
 * @param {object} parsed - 解析后的对象
 * @returns {{add: object[], update: object[], retire: object[]}} 归一化结果
 */
export function normalizeLearned(parsed) {
    const facts = Array.isArray(parsed?.facts)
        ? parsed.facts
            .map((item) => (typeof item === 'string' ? item.trim() : ''))
            .filter((item) => item !== '')
        : [];
    return {
        add: Array.isArray(parsed?.add) ? parsed.add : [],
        update: Array.isArray(parsed?.update) ? parsed.update : [],
        retire: Array.isArray(parsed?.retire) ? parsed.retire : [],
        anchor: typeof parsed?.anchor === 'string' ? parsed.anchor.trim() : '',
        facts
    };
}

/**
 * 兜底：模型没调工具、直接在正文里写了 JSON 时用它接。
 * 模型可能裹一层 ```json 围栏或前后加解释，所以先剥围栏、再取第一个 `{` 到最后一个 `}` 的片段。
 * @param {string} text - 模型返回原文
 * @returns {{add: object[], update: object[]} | null} 解析结果，失败为 null
 */
export function parseLearnResult(text) {
    const unfenced = String(text ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        return normalizeLearned(JSON.parse(unfenced.slice(start, end + 1)));
    } catch {
        return null;
    }
}

/**
 * 调一次模型做归纳。走 `ctx.llm.stream` —— 它经过 `llm/stream` waterfall，
 * 与主循环用同一套重试与路由，不另开一条 HTTP 通道。
 *
 * 为什么单独取 `ctx.get('llm')` 而不是声明 `inject`：llm 不可用时本插件应当
 * 降级成「只注入不归纳」，而不是整个装载失败 —— 世界书的读取与匹配不依赖模型。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {object} cfg - 生效配置
 * @param {string} transcript - 待归纳的对话转录
 * @param {string} index - 现有条目索引（uid + 备注 + 关键词）
 * @returns {Promise<{add: object[], update: object[]} | null>} 归纳结果，失败为 null
 */
async function callLearner(ctx, cfg, transcript, index) {
    const llm = ctx.get('llm');
    if (llm === undefined) return null;
    const prompt = [
        '【已有条目】',
        index.length > 0 ? index : '（空）',
        '',
        '【最近对话】',
        transcript
    ].join('\n');
    const options = {
        provider: cfg.learnProvider,
        model: cfg.learnModel,
        system: LEARN_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        // 结构化产出走工具参数，不走正文：正文里的 JSON 只能靠正则猜，
        // 参数里的 JSON 能被 provider 正常接受，也能在这里逐字段校验。
        tools: [LEARN_SUBMIT_TOOL],
        maxTokens: LEARN_MAX_TOKENS,
        temperature: 0.2,
        signal: AbortSignal.timeout(LEARN_TIMEOUT_MS)
    };
    let text = '';
    let submitted = null;
    let failure = null;
    for await (const chunk of llm.stream(options)) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call'
            && chunk.block.name === LEARN_SUBMIT_TOOL.name) submitted = chunk.block.arguments;
        // `tool-calls` 是「按约定调了工具」的正常收尾，不是失败。
        else if (chunk?.type === 'finish' && chunk.reason?.kind !== 'stop' && chunk.reason?.kind !== 'tool-calls') {
            failure = chunk.reason?.failure?.message ?? chunk.reason?.kind ?? 'unknown';
        }
    }
    if (failure !== null) {
        note(ctx, `归纳调用未正常结束：${failure}`);
        return null;
    }
    if (typeof submitted === 'string' && submitted.length > 0) {
        try {
            return normalizeLearned(JSON.parse(submitted));
        } catch {
            // 参数不是合法 JSON：退回正文解析，别把这一轮整个丢掉。
            note(ctx, '归纳工具参数不是合法 JSON，退回正文解析');
        }
    }
    return parseLearnResult(text);
}

/** 索引里每条摘要截多少字。24 字够认出「讲的是哪件事」，又不至于让索引翻倍 —— 见下方的增量算式。 */
const INDEX_SUMMARY_CHARS = 24;

/**
 * 现有条目的索引文本：uid、备注、关键词，外加一句短摘要。
 *
 * 正文不进 prompt（否则每次归纳输入会随条目增长膨胀），但只有 uid/备注/关键词不够——
 * 标题没覆盖到的细节会让模型误判为“未收录”而重复 add。摘要补上这条线索。
 * @param {object[]} entries - 全部条目
 * @returns {string} 索引文本
 */
export function entryIndex(entries) {
    if (entries.length === 0) return '';
    return entries
        .map((entry) => {
            const summary = typeof entry.summary === 'string' ? entry.summary.trim().slice(0, INDEX_SUMMARY_CHARS) : '';
            const head = `- uid=${entry.uid} ${entry.comment || '(无备注)'} | key: ${entry.key.join('、') || '(无)'}`;
            return summary === '' ? head : `${head} | ${summary}`;
        })
        .join('\n');
}

/**
 * 去重用的相似度：`Intl.Segmenter` 分词 → 去掉虚词 → 比「候选的内容词有多大比例已出现在
 * 某条现有条目里」。
 *
 * 算法照抄 `vendor/superagent-general/src/core/evals.ts:27-73`（那套是词集 Dice：
 * `2 * shared / (|A| + |B|)`）。`bundles/` 不能跨包 import，所以分词与去虚词这一步照抄，
 * 但**度量换成覆盖度** `shared / |候选词集|`：Dice 会被长度差压扁 —— 实测「分身」那条候选
 * 对 uid 15 的 Dice 只有 0.416（uid 15 比它长四倍），覆盖度却是 0.920。而「这条是不是已经
 * 说过了」问的正是覆盖度。
 */
const DEDUP_FUNCTION_WORDS = new Set(['的', '了', '把', '并', '与', '和', '在', '里', '中', '对', '将', '为', '是', '要', '一个', '这', '那', '个', '有',
    '按', '从', '到', '上', '下', '只', '不', '也', '都', '就', '让', '给', '用', '即', '其', '该', '每', '各', '本', '些', '而', '后', '前', '再', '又',
    '且', '则', '被', '由', '以', '及', '地', '得', '着', '过', '会', '能', '可', '需要', '可以', '它', '他', '你', '我', '们', '一', '二', '三', '四',
    '五', '条', '种', '说']);
const DEDUP_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const dedupFolded = (text) => String(text ?? '').toLowerCase()
    .replace(/[\s，。、；：！？,.;:!?"'“”‘’（）【】《》<>|~—+=\/\\]+/g, '');

/**
 * 一段文本的内容词集合。
 * @param {string} text
 * @returns {Set<string>}
 */
function dedupTokens(text) {
    const folded = dedupFolded(text);
    if (folded === '') return new Set();
    return new Set([...DEDUP_SEGMENTER.segment(folded)]
        .filter((part) => part.isWordLike && !DEDUP_FUNCTION_WORDS.has(part.segment))
        .map((part) => part.segment));
}

/**
 * 候选词集有多大比例落在目标词集里。
 * @param {Set<string>} candidate
 * @param {Set<string>} target
 * @returns {number} 0–1
 */
function tokenCoverage(candidate, target) {
    if (candidate.size === 0) return 0;
    let shared = 0;
    for (const word of candidate) if (target.has(word)) shared += 1;
    return shared / candidate.size;
}

/** 判成重复的门槛：候选内容词有 3/4 以上已在某条现有条目里。 */
const DUPLICATE_COVERAGE = 0.75;
/** 临界带下沿：到这个数就记日志但**保留**（宁可漏挡不误杀）。 */
const NEAR_COVERAGE = 0.5;

/**
 * 每轮最多 retire 几条（2026-12-14 round58，派活定：5）。
 *
 * `resetKeep` / `constant` 只挡机制条目，挡不住「模型整体误判时把一批 scene 一起降冷」。
 * 而 cold 一旦降下去就不在注入里了 —— 可逆只对人可逆，对**那一轮的模型**不可逆。
 * 超出的不降，进 `applyLearned` 返回值的 `retireDropped`，由 `mergeLearned` 记一行日志。
 */
export const RETIRE_MAX_PER_TURN = 5;

/**
 * 把条目预处理成去重比对用的记录（每个 add 候选都会拿来比，所以只算一次）。
 * @param {object[]} entries
 * @returns {Array<{uid: number, content: Set<string>, comment: Set<string>, keys: Set<string>}>}
 */
export function prepareDedup(entries) {
    return entries.map((entry) => ({
        uid: entry.uid,
        content: dedupTokens(entry.content),
        comment: dedupTokens(entry.comment),
        keys: new Set(entry.key.map((key) => key.trim().toLowerCase()).filter((key) => key !== '')),
    }));
}

/**
 * 这条 add 是不是已经在库里了。
 *
 * 两条判据，都要求「有据可依」：
 *   1. 正文覆盖度 ≥ `DUPLICATE_COVERAGE`：候选说的内容词有四分之三已在某条里出现过；
 *   2. 标题覆盖度 ≥ `DUPLICATE_COVERAGE` **且** key 有交集：近乎同名又抢同一批触发词。
 *
 * 保守优先：**做不到的那一类要认** —— 「同一事实换个说法」（实测 draft-174 覆盖度 0.400）
 * 与真新知识（实测「熔雪镇征兵处」0.381）只差 0.019，任何能把前者挡住的阈值都会把后者一起误杀。
 * 所以这类漏挡，靠 `entryIndex()` 的摘要让模型自己别写，与 retire 兜住。
 * @param {{comment?: string, key: string[], content: string}} draft
 * @param {ReturnType<typeof prepareDedup>} records
 * @returns {{uid: number, score: number, why: string} | null}
 */
export function duplicateOf(draft, records) {
    const tokens = dedupTokens(draft.content);
    const titleTokens = dedupTokens(draft.comment ?? '');
    const keys = new Set(draft.key.map((key) => key.toLowerCase()));
    let best = null;
    for (const record of records) {
        let score = 0;
        let why = '';
        const body = tokenCoverage(tokens, record.content);
        if (body >= DUPLICATE_COVERAGE) {
            score = body;
            why = '正文已被覆盖';
        }
        const title = tokenCoverage(titleTokens, record.comment);
        const keyHits = draft.key.some((key) => record.keys.has(key.toLowerCase()));
        if (title >= DUPLICATE_COVERAGE && keyHits && title > score) {
            score = title;
            why = '标题与关键词都重合';
        }
        if (why !== '' && (best === null || score > best.score)) best = { uid: record.uid, score, why };
    }
    return best;
}

/**
 * 最接近但没到判重线的那个（只用来记日志，不影响接受与否）。
 * @param {{comment?: string, key: string[], content: string}} draft
 * @param {ReturnType<typeof prepareDedup>} records
 * @returns {{uid: number, score: number} | null}
 */
export function nearestDuplicate(draft, records) {
    const tokens = dedupTokens(draft.content);
    let best = null;
    for (const record of records) {
        const score = tokenCoverage(tokens, record.content);
        if (score >= NEAR_COVERAGE && (best === null || score > best.score)) best = { uid: record.uid, score };
    }
    return best;
}

/**
 * 把归纳结果合并进条目列表。**纯函数**：不改动传入的数组与对象，
 * 有新内容时返回新数组 —— 落盘失败时内存里的世界书不该已经被改掉。
 *
 * 四道闸都在这里，它们决定「模型给的东西能不能进库」：
 *   · `update` 的 uid 必须已存在：模型偶尔会编一个不存在的 uid，
 *     照着它新建等于让归纳悄悄往库里塞东西；
 *   · 正文为空一律丢弃；
 *   · 没有关键词的 add 丢弃：那种条目永远激活不了（除非常驻），收进来只是占位；
 *   · 与既有条目重复的 add 丢弃（`duplicateOf()`，2026-12-14 round57）：174/175 那两条
 *     重复条目就是这一闸缺位的后果。丢弃会记进返回值的 `dropped`，由调用方写日志；
 *   · 单次新增封顶 `maxAdd`，防止一次灌进一大坨；正文总量封顶 `maxTotalChars`，
 *     超了就不再接受新增（update 仍允许 —— 修订不该被预算挡住，它也是收缩的出路）。
 *   · `retire` 只降层不删条目，且跳过 resetKeep / constant / 已 cold；
 * @param {object[]} entries - 当前条目
 * @param {{add: object[], update: object[], retire?: object[]}} result - 归纳结果
 * @param {number} maxAdd - 单次最多接受几条新增
 * @param {number} [maxTotalChars] - 条目正文总量上限，缺省不限
 * @returns {{entries: object[], changed: number, dropped: object[], near: object[], retired: number, retireDropped: object[]}}
 *   新条目列表、实际改动数、被去重丢弃的 add、接近阈值但保留的 add、实际 retire 条数、被每轮上限挡下的 retire
 */
export function applyLearned(entries, result, maxAdd, maxTotalChars = Number.POSITIVE_INFINITY) {
    const next = entries.slice();
    let changed = 0;

    for (const patch of result.update ?? []) {
        const uid = Number(patch?.uid);
        const index = next.findIndex((entry) => entry.uid === uid);
        if (index < 0) continue;
        // 机制条目（带 `resetKeep` 的讲述契约）不受归纳改写：它是行为规范，不是世界知识。
        // 判据来自 AgentSoul 的一条设计 ——「蒸馏只写蒸馏层，绝不自动改写人格文件」
        // （yuhui-sama/dsh-agentsoul）。让归纳能改讲述契约，等于让被归纳的内容顺手改掉
        // 归纳自己的规则，而且改坏了没有人会发现。
        if (next[index].extra?.resetKeep === true) continue;
        const target = next[index];
        const oldText = typeof patch?.old_text === 'string' ? patch.old_text.trim() : '';
        const newText = typeof patch?.new_text === 'string' ? patch.new_text.trim() : '';
        let content;
        if (oldText.length > 0 && newText.length > 0) {
            // 局部替换：只动这一句，其余原样保留。做法取自 dsh-companion 的
            // `update_memory action=replace old_text=…`。整条重写会静默丢掉没提到的细节 ——
            // 2026-10-23 实测一次 update 赔掉了「合时、光幕暗、街上没人点灯、灰线是守夜人」四条。
            if (!target.content.includes(oldText)) continue;
            content = target.content.replace(oldText, newText);
        } else {
            // 兼容整条替换：模型不按新协议走时仍然收，但提示里已不推荐这条。
            const whole = typeof patch?.content === 'string' ? patch.content.trim() : '';
            if (whole.length === 0) continue;
            content = whole;
        }
        if (content === target.content) continue;
        const comment = typeof patch?.comment === 'string' && patch.comment.trim().length > 0
            ? patch.comment.trim()
            : target.comment;
        next[index] = { ...target, content, comment };
        changed += 1;
    }

    // retire：把「已经过去的东西」降成 cold。三条保护都在 ——
    // 机制条目（resetKeep）与 core 条目（constant）永远降不了；已经 cold 的不重复计数。
    // 2026-12-14（round57）：没有这一栏时，模型面对「这条已经过去了」只能改写正文或者再 add 一条，
    // 后者正是 174/175 那两条重复条目的来路。
    // round58：另加每轮上限，超出的进 `retireDropped`（见 `RETIRE_MAX_PER_TURN`）。
    let retired = 0;
    const retireDropped = [];
    for (const item of result.retire ?? []) {
        const uid = Number(item?.uid);
        const index = next.findIndex((entry) => entry.uid === uid);
        if (index < 0) continue;
        const target = next[index];
        if (target.extra?.resetKeep === true || target.constant === true) continue;
        if (target.layer === 'cold') continue;
        // 上限在三条保护之后：被跳过的条目不占名额（round58）。
        if (retired >= RETIRE_MAX_PER_TURN) {
            retireDropped.push({ uid: target.uid, comment: target.comment });
            continue;
        }
        next[index] = { ...target, layer: 'cold' };
        retired += 1;
        changed += 1;
    }

    let nextUid = next.reduce((max, entry) => Math.max(max, entry.uid), -1) + 1;
    // 总量预算只挡新增：update 不该被拦，它有时正是把库缩小的手段。
    const totalChars = next.reduce((sum, entry) => sum + entry.content.length, 0);
    const allowAdd = totalChars < maxTotalChars ? maxAdd : 0;
    let added = 0;
    const dropped = [];
    const near = [];
    // 去重比对用的既有条目记录：每次 applyLearned 只算一遍，接受的新条目也补进记录，
    // 免得同一次调用里两条互相重复的 add 都被收下。
    const dedupRecords = prepareDedup(next);
    for (const draft of result.add ?? []) {
        if (added >= allowAdd) break;
        const content = typeof draft?.content === 'string' ? draft.content.trim() : '';
        if (content.length === 0) continue;
        const keys = (Array.isArray(draft?.key) ? draft.key : [])
            .filter((key) => typeof key === 'string' && key.trim().length > 0)
            .map((key) => key.trim());
        if (keys.length === 0) continue;
        // 去重（round57）：174/175 那两条重复条目就是这一步缺位的直接后果。
        // 判据与阈值见 `duplicateOf()` / `nearestDuplicate()` —— 保守优先，宁可漏挡不误杀。
        const dup = duplicateOf({ comment: draft?.comment, key: keys, content }, dedupRecords);
        if (dup !== null) {
            dropped.push({ comment: typeof draft?.comment === 'string' ? draft.comment.trim() : '', uid: dup.uid, score: dup.score, why: dup.why });
            continue;
        }
        const closest = nearestDuplicate({ comment: draft?.comment, key: keys, content }, dedupRecords);
        if (closest !== null) near.push({ comment: typeof draft?.comment === 'string' ? draft.comment.trim() : '', uid: closest.uid, score: closest.score });
        next.push(normalizeEntry({
            uid: nextUid,
            comment: typeof draft?.comment === 'string' ? draft.comment.trim() : '',
            key: keys,
            content,
            order: 100
        }, nextUid));
        dedupRecords.push({
            uid: nextUid,
            content: dedupTokens(content),
            comment: dedupTokens(typeof draft?.comment === 'string' ? draft.comment.trim() : ''),
            keys: new Set(keys.map((key) => key.toLowerCase())),
        });
        nextUid += 1;
        added += 1;
        changed += 1;
    }

    return { entries: next, changed, dropped, near, retired, retireDropped };
}

/**
 * 合并结果并落盘。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {string} path - 世界书路径
 * @param {object} current - 当前世界书
 * @param {{add: object[], update: object[]}} result - 归纳结果
 * @param {number} maxAdd - 单次最多接受几条新增
 * @param {number} [maxTotalChars] - 条目正文总量上限
 * @returns {number} 实际改动的条目数
 */
function mergeLearned(ctx, path, current, result, maxAdd, maxTotalChars) {
    const applied = applyLearned(current.entries, result, maxAdd, maxTotalChars);
    // 去重的账要看得见：静默丢等于让人以为模型没写（round57，174/175 那次的教训）。
    if (applied.dropped.length > 0) {
        note(ctx, `归纳去重：丢弃 ${applied.dropped.length} 条重复 add（`
            + applied.dropped.slice(0, 3).map((item) => `${item.comment || '(无备注)'}≈uid${item.uid} ${item.why} ${item.score.toFixed(2)}`).join('；')
            + `${applied.dropped.length > 3 ? ' …' : ''}）`);
    }
    if (applied.near.length > 0) {
        note(ctx, `归纳去重：${applied.near.length} 条 add 与既有条目接近但未达阈值，已保留（`
            + applied.near.slice(0, 3).map((item) => `${item.comment || '(无备注)'}≈uid${item.uid} ${item.score.toFixed(2)}`).join('；')
            + `${applied.near.length > 3 ? ' …' : ''}）`);
    }
    // retire 上限的账也要看得见：否则「模型给了 8 条，只降了 5 条」会看起来像丢了数据。
    if (applied.retireDropped.length > 0) {
        note(ctx, `归纳 retire 上限：本轮最多降 ${RETIRE_MAX_PER_TURN} 条，丢弃 ${applied.retireDropped.length} 条`
            + `（${applied.retireDropped.slice(0, 3).map((item) => `uid${item.uid} ${item.comment || '(无备注)'}`).join('；')}`
            + `${applied.retireDropped.length > 3 ? ' …' : ''}）—— 下一轮归纳可以再提`);
    }
    if (applied.changed === 0) return 0;
    return writeBook(ctx, path, applied.entries, current.name) ? applied.changed : 0;
}

/**
 * 跑一次归纳：取世界书 → 调模型 → 合并落盘。
 *
 * 自动（`turn/end` 到点触发）与手动（`worldbook_distill` 工具）**共用这一条路径** ——
 * 两处各写一遍的话，迟早一处改了另一处没改。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {object} cfg - 生效配置
 * @param {string} transcript - 待归纳的对话转录
 * @returns {Promise<{status: string, changed?: number, add?: number, update?: number}>} 结果摘要
 */
export async function learnOnce(ctx, cfg, transcript, state) {
    const current = currentBook(ctx, cfg.bookPath);
    if (current === null) return { status: 'no-book' };
    const result = await callLearner(ctx, cfg, transcript, entryIndex(current.entries));
    if (result === null) return { status: 'failed' };
    // 台账先落：故事得往前走，世界书这一轮没得写也不影响。
    const storyChanged = applyStory(result, state?.story, state?.turns ?? 0);
    // retire 也算「有活干」：只 retire 的一轮必须落盘，否则降层永远发不出去（round57）。
    if (result.add.length === 0 && result.update.length === 0 && (result.retire ?? []).length === 0) {
        return { status: storyChanged ? 'story' : 'empty', story: storyChanged };
    }
    const changed = mergeLearned(ctx, cfg.bookPath, current, result, cfg.learnMaxAdd, cfg.maxTotalChars);
    return {
        status: changed > 0 || storyChanged ? 'written' : 'filtered',
        changed,
        add: result.add.length,
        update: result.update.length,
        retire: (result.retire ?? []).length,
        story: storyChanged
    };
}

