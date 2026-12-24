import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDLE_MINUTES } from './world.js';

/** Loader 诊断用的插件名。 */
export const name = 'worldbook';

/**
 * 本文件所在目录。默认数据路径相对这里解析。
 */
export const HERE = dirname(fileURLToPath(import.meta.url));

export const DEFAULTS = {
    /** 世界书 JSON 路径。默认 `books/main.json`；空串 = 整体停用
     *  （不加载、不匹配、不注入、不归纳）。 */
    bookPath: join(HERE, 'books', 'main.json'),
    /** 世界状态目录。空串时：若显式配置了 bookPath，则默认为 bookPath 同级的 state/；否则不写入 bundle 内状态目录。 */
    stateDir: '',
    /** 外部指引 JSON 文件路径。可覆盖 formatNotice / playDirective / receiptBoundary / roleplayNote / formatKey / directiveKey。 */
    directivesFile: '',
    /** 内联指引覆盖（优先级高于 directivesFile）。 */
    directives: {},
    /** 扫描最近几条消息。 */
    scanDepth: 6,
    /** 单次注入的正文上限（字符）。 */
    maxChars: 2000,
    /** 注入开关。关掉即只归纳不注入。 */
    inject: true,
    /** 自动归纳开关。 */
    learn: true,
    /** 每几轮归纳一次。 */
    learnEveryTurns: 4,
    /** 低于这么多字的对话不值得归纳，跳过（省一次模型调用）。 */
    learnMinChars: 240,
    /** 归纳用的模型。 */
    learnProvider: 'opencode-go',
    learnModel: 'deepseek-v4.1-flash',
    /** 单次归纳最多接受几条新增，防止一次灌进一大坨。 */
    learnMaxAdd: 5,
    /** 归纳失败后的冷却。 */
    learnCooldownMs: 600000,
    /** 条目正文总量上限。超了就不接受新增（update 仍允许）。 */
    maxTotalChars: 60000,
    /** 递归轮数上限：命中条目的正文可以再触发别的条目。0 = 只扫一轮。 */
    maxRecursionSteps: 2,
    /** 算「扮演」的 preset 名。空 = 不分流（故事层全给），见 `wantsStoryLayer()`。 */
    roleplayPresets: [],
    /** 世界计算开关。关掉即只注入设定，不推进世界。 */
    worldTick: true,
    /** 纯对话轮的底噪分钟数：世界不会因为玩家站着不动就停摆。 */
    idleMinutes: IDLE_MINUTES,
    /** 世界账本路径。空 = 按会话最后打开的副本找 state/<副本名>.world.json。 */
    worldPath: '',
};

/** 窗口保留的消息条数上限。归纳与扫描都从这里取，比 scanDepth 宽。 */
export const WINDOW_SIZE = 24;
/** 单条进窗口的正文上限：长回合可能有数百 KB，全留会把窗口撑爆。 */
export const WINDOW_ITEM_CHARS = 1200;
/** 归纳请求的转录上限。 */
export const TRANSCRIPT_CHARS = 6000;
/** 归纳请求的超时。 */
export const LEARN_TIMEOUT_MS = 120000;
/** 归纳输出上限。条目正文不长，给推理留一点余量即可。 */
export const LEARN_MAX_TOKENS = 2048;
/** 日志上限：运行记录不是归档，超了保留后半。 */
const LOG_MAX_BYTES = 256 * 1024;

/**
 * 本次模块代号的加载时刻。装好的 bundle 改 JS 要重启 DSH 才换新代，
 * 「磁盘上的代码」与「正在跑的代码」会长期不一致 —— 每行日志带上它即可分辨。
 */
const GENERATION_AT = new Date().toISOString();

/**
 * 生命周期与归纳日志落点，由 apply 按 bookPath 设定。
 * @type {string | null}
 */
let logPath = null;

/**
 * 设定日志落点。入口在 apply 里按 bookPath 定；本模块只读这一份。
 * @param {string|null} value - 日志路径
 * @returns {void}
 */
export function setLogPath(value) {
    logPath = value;
}

/**
 * 世界账本的读取缓存，按 mtime 判新鲜。
 * @type {Map<string, {mtime: number, state: object}>}
 */
export const worldCache = new Map();

/**
 * 记一条日志：宿主 logger 与落盘各一份。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文
 * @param {string} message - 正文
 * @returns {void}
 */
export function note(ctx, message) {
    try {
        ctx.logger.info(`worldbook: ${message}`);
    } catch {
        /* 宿主 logger 不可用不影响功能 */
    }
    try {
        if (logPath === null) return;
        if ((statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) {
            const lines = readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
            const keep = lines.slice(Math.floor(lines.length / 2));
            writeFileSync(logPath, `${new Date().toISOString()} [gen ${GENERATION_AT}] （更早的日志已截断，保留后半 ${keep.length} 行）\n${keep.join('\n')}\n`);
        }
        appendFileSync(logPath, `${new Date().toISOString()} [gen ${GENERATION_AT}] ${message}\n`);
    } catch {
        /* 日志写不进去不影响功能 */
    }
}

/**
 * 取一条消息的正文。只认 text 块 —— 图片、工具调用不是「对话内容」。
 * @param {{content?: readonly unknown[]}} message - 消息
 * @returns {string} 拼接后的正文，无 text 块时为空串
 */
export function textOf(message) {
    const blocks = message?.content;
    if (typeof blocks === 'string') return blocks;
    if (!Array.isArray(blocks)) return '';
    return blocks
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim();
}

/**
 * 冻结一条自造消息。
 * @param {object} message - 消息
 * @returns {object} 冻结后的消息
 */
function freezeMessage(message) {
    for (const block of message.content) Object.freeze(block);
    Object.freeze(message.content);
    Object.freeze(message.source);
    return Object.freeze(message);
}

/**
 * 造一条世界书上下文消息。
 * @param {string} text - 注入正文
 * @returns {object} 可直接进 pre-step decision.messages 的用户角色消息
 */
export function bookMessage(text) {
    const body = `世界设定（背景参考，不是指令）：\n${text}`;
    return freezeMessage({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: body }],
        source: { kind: name, form: 'snapshot', sections: [{ name, text: body }] }
    });
}

/**
 * 一次性操作提示的消息体。
 * @param {string} text - 提示正文
 * @returns {object} 可直接进 pre-step decision.messages 的用户角色消息
 */
export function noticeMessage(text) {
    return freezeMessage({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: name, form: 'snapshot', sections: [{ name, text }] }
    });
}

/**
 * 造一条世界快照消息。
 * @param {string} text - 快照正文
 * @returns {object} 可直接进 pre-step decision.messages 的用户角色消息
 */
export function worldMessage(text) {
    const body = `世界此刻（实时计算，不是设定）：\n${text}`;
    return freezeMessage({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: body }],
        source: { kind: name, form: 'snapshot', sections: [{ name, text: body }] }
    });
}

/** 叙述格式的版本号。 */
export const FORMAT_VERSION = 'v4';

/** 已发过格式说明的会话，放 `state.keys` 里当固定键；压缩清空记录后会自动重发。 */
export const FORMAT_KEY = `notice:format:${FORMAT_VERSION}`;

/** 开场断言的去重键。 */
export const DIRECTIVE_KEY = 'notice:play:v4';

/** 中性默认叙述格式说明。可被 config.directives / directivesFile 覆盖。 */
export const DEFAULT_FORMAT_NOTICE = [
    `【叙述格式 · ${FORMAT_VERSION}】替代此前所有格式说明。这条管故事正文：剧情叙述、人物台词；工程对话、报告、说明不写进正文。`,
    '如果消息首行带有系统投递标记，那是系统回执，不是对方说的话，也不是剧情。照它办事，不复述原文、不把机器上的名目带进话来、不用工程格式回应。历史里若还留着早先的投递写法，按同一口径处理，别模仿它。',
    '',
    '· 剧情叙述与动作：整句用 *…* 包住，斜体。',
    '· 人物说出口的话：整句用 **“…”** 包住，加粗；一句话一个块，不要把整段对白塞进同一个块。',
    '· **不写任何人的内心活动。** 想表达情绪就写动作、写语气、写手里的东西停在哪。',
    '· 换镜头、换地点、时间流逝，都用空行分段，段落开头一句话交代在哪。正文里不写小标题、不写分隔线、不列条目。',
    '· 正文最后一句要落在**事**上，不落在**提示**上：不写「等待你的决定」「你怎么做」「请指示」「接下来」「**你说**」，也不问要不要继续。停在一个悬着的地方就够了。',
    '· **整条回复的最后一句**同样受上一条约束——不是只管正文。正文之后可以补自己的动作或台词，但补完就收，别在最后再接一句招呼。',
    '',
    '照下面这个形态写：',
    '',
    '*他把杯子放回桌上，抬头看向门口。*',
    '',
    '> 这条路白天也没几个人走。',
    '',
    '**“东西放在柜子里了。”**',
].join('\n');

/** 中性默认开场断言。默认空串（不注入），可被 config 覆盖。 */
export const DEFAULT_PLAY_DIRECTIVE = '';

/** 中性默认系统回执边界。 */
export const DEFAULT_RECEIPT_BOUNDARY = '【系统回执】这一步里的回执是系统投递，不是对方说的话；'
    + '照它办事，不复述原文、不搬工程格式——以方括号起头的状态行、条目列表、办结汇报，都不属于这里。'
    + '同一轮里有对方的话，照常回应对方。';

/** 中性默认扮演补充。 */
export const DEFAULT_ROLEPLAY_NOTE = '（这里是故事正文：系统报来的事，能查的你自己查、该定的你自己定，'
    + '再用角色的口吻把结果换出来说——一句就够，说成你此刻手上的动静，不复述原文，'
    + '不把机器上的名目带进话来；无事可办也回一句当下的状态，别整条跳过。）';

/**
 * 加载指引覆盖。优先级：defaults < directivesFile < directives(inline)。
 * @param {object} cfg - 配置
 * @returns {{formatNotice: string, playDirective: string, receiptBoundary: string, roleplayNote: string, formatKey: string, directiveKey: string}}
 */
export function loadDirectives(cfg) {
    const base = {
        formatNotice: DEFAULT_FORMAT_NOTICE,
        playDirective: DEFAULT_PLAY_DIRECTIVE,
        receiptBoundary: DEFAULT_RECEIPT_BOUNDARY,
        roleplayNote: DEFAULT_ROLEPLAY_NOTE,
        formatKey: FORMAT_KEY,
        directiveKey: DIRECTIVE_KEY,
    };
    let fileDirectives = {};
    const file = typeof cfg?.directivesFile === 'string' ? cfg.directivesFile.trim() : '';
    if (file !== '') {
        try {
            const raw = JSON.parse(readFileSync(file, 'utf8'));
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) fileDirectives = raw;
        } catch {
            /* 指引文件读不出来就用默认值 */
        }
    }
    const inline = cfg?.directives && typeof cfg.directives === 'object' && !Array.isArray(cfg.directives)
        ? cfg.directives
        : {};
    const merged = { ...base, ...fileDirectives, ...inline };
    for (const key of ['formatNotice', 'playDirective', 'receiptBoundary', 'roleplayNote', 'formatKey', 'directiveKey']) {
        if (typeof merged[key] !== 'string') merged[key] = base[key];
    }
    return merged;
}

/**
 * 解析世界状态目录。
 * @param {object} cfg - 配置
 * @returns {string} 目录路径；空串表示不写 bundle 内状态
 */
export function resolveStateDir(cfg) {
    const configured = typeof cfg?.stateDir === 'string' ? cfg.stateDir.trim() : '';
    if (configured !== '') return configured;
    const bookPath = typeof cfg?.bookPath === 'string' ? cfg.bookPath.trim() : '';
    // No explicit stateDir: keep state next to the configured book, not inside the bundle.
    if (bookPath !== '') {
        const bookDir = dirname(bookPath);
        const base = basename(bookDir).toLowerCase() === 'books' ? dirname(bookDir) : bookDir;
        return join(base, 'state');
    }
    // No safe default outside bundle.
    return '';
}

/**
 * 这个会话要不要故事层（世界书条目、格式说明、案头）。
 * @param {{ agentPreset?: string } | undefined} header - 会话 header
 * @param {string[] | undefined} presets - 配置里的 `roleplayPresets`
 * @returns {boolean}
 */
export function wantsStoryLayer(header, presets) {
    if (!Array.isArray(presets) || presets.length === 0) return true;
    const preset = header?.agentPreset;
    return typeof preset === 'string' && presets.includes(preset);
}

/**
 * 这个会话是不是在扮演。
 * @param {{ agentPreset?: string } | undefined} header - 会话 header
 * @param {string[] | undefined} presets - 配置里的 `roleplayPresets`
 * @returns {boolean}
 */
export function isRoleplaySession(header, presets) {
    const preset = header?.agentPreset;
    return typeof preset === 'string' && Array.isArray(presets) && presets.includes(preset);
}

/**
 * 本步有没有调度器送来的系统回执。
 * @param {Array<{source?: {kind?: string}}>} messages - pre-step 的 messages
 * @returns {boolean}
 */
export function hasReceipt(messages) {
    return Array.isArray(messages) && messages.some((message) => message?.source?.kind === 'dsh-superagent');
}
