/**
 * 世界计算：把「这个世界现在什么样」算成一段可注入的文本。
 *
 * 为什么单独一层：原先由 `world` 这个 teammate 每拍手写 `state/<副本>.world.json`。
 * teammate 不可用之后，记账必须落到代码上 —— LLM 记账会漂，现有账本里那些
 * 「旧账残留、本局不采」的注记就是漂的证据。这里只做确定性的事：推进、填格、校验、渲染；
 * 「这一拍发生了什么」仍归主会话，由它把 minutes 与 events 传进来。
 *
 * 纯函数，无 IO，无时钟：verify.mjs 直接调，不必起插件。
 *
 * @module world
 */

/**
 * 一轮里「什么都没做」也要走的时间。
 *
 * 没有它，纯对话局里 elapsed 永远是零，所有按 `at` 定义的时钟永远不动 ——
 * 世界就成了「玩家推一下才转一下」的摆设。一分钟一轮是「世界自己在呼吸」的最小可见量。
 */
export const IDLE_MINUTES = 1;

/**
 * 动作耗时表。照 WORLD.md 二之二那张表取，按耗时降序排列 ——
 * 取第一个命中就是取最耗时的那件事（一轮里做了多件事，时间按最久的那件算）。
 * 表里没有的动作按 0 算：宁可少推，不要凭空推。
 */
const ACTIONS = [
    { re: /(等|守着|蹲守|埋伏|守夜)/, minutes: 10, note: '等待' },
    { re: /(包扎|处理伤口|换衣服|换装|藏起来|藏好)/, minutes: 8, note: '处理' },
    { re: /(读完|看完整|翻完|通读|看完)/, minutes: 8, note: '读完' },
    { re: /(翻找|撬|搜身|搜查|翻箱|翻柜)/, minutes: 5, note: '翻找' },
    { re: /(走|跑|爬|穿过|绕|前往|赶到|回到|离开|上楼|下楼|走进|进入)/, minutes: 5, note: '移动' },
    { re: /(读|检查|打量|观察|端详|查)/, minutes: 2, note: '查看' }
];

/** 中文日号。账本里写的是「第一日」，不是「第1日」。 */
const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/**
 * 中文数字转阿拉伯数字，只覆盖 1–99 —— 账本不会写到三位数日号。
 * @param {string} text - 中文或阿拉伯数字
 * @returns {number} 数值
 */
function cnToNumber(text) {
    if (/^\d+$/.test(text)) return Number(text);
    if (text === '十') return 10;
    const tens = /^十(.)$/.exec(text);
    if (tens !== null) return 10 + (CN_DIGITS.indexOf(tens[1]) ?? 0);
    const both = /^(.)十(.)?$/.exec(text);
    if (both !== null) {
        const high = CN_DIGITS.indexOf(both[1]) * 10;
        return high + (both[2] === undefined ? 0 : CN_DIGITS.indexOf(both[2]));
    }
    const single = CN_DIGITS.indexOf(text);
    return single >= 0 ? single : 1;
}

/**
 * 阿拉伯数字转中文日号。
 * @param {number} n - 日号
 * @returns {string} 中文日号
 */
function numberToCn(n) {
    if (n <= 10) return n === 10 ? '十' : CN_DIGITS[n];
    if (n < 20) return `十${CN_DIGITS[n % 10]}`;
    return String(n);
}

/**
 * 从文本里估这一轮花了多少世界时间。
 *
 * 只认「做了什么事」，不认「说了什么话」—— 一分钟说十句也是零分钟。
 * 命中不了任何动作就返回 0，由调用方叠底噪。
 *
 * @param {string} text - 玩家这一轮的原话
 * @returns {{minutes: number, note: string}} 耗时与判据
 */
export function estimateMinutes(text) {
    const source = typeof text === 'string' ? text : '';
    for (const action of ACTIONS) {
        if (action.re.test(source)) return { minutes: action.minutes, note: action.note };
    }
    return { minutes: 0, note: '说话/静观' };
}

/**
 * 把一个事件描述拆成「规范名 + 别名」。
 *
 * 格子上写 `violation|违反|违规`，规范名是第一个，其余是正文里可能出现的说法。
 * @param {string} spec - 事件描述
 * @returns {{name: string, aliases: string[]}} 规范名与全部别名
 */
function splitEvent(spec) {
    const parts = String(spec).split('|').map((part) => part.trim()).filter((part) => part.length > 0);
    return { name: parts[0] ?? '', aliases: parts };
}

/**
 * 从文本里认出发生了哪些事件。
 *
 * 返回的是规范名（`violation`），不是正文里的说法（`违反`）—— 状态文件只认规范名，
 * 免得同一件事因为措辞不同被记成两件。
 *
 * @param {string} text - 玩家这一轮的原话
 * @param {object} state - 归一后的世界状态
 * @returns {string[]} 事件规范名
 */
export function detectEvents(text, state) {
    const source = typeof text === 'string' ? text : '';
    const found = [];
    for (const spec of Object.values(state?.clockSpec ?? {})) {
        for (const cell of spec.cells ?? []) {
            if (typeof cell.event !== 'string' || cell.event.length === 0) continue;
            const { name, aliases } = splitEvent(cell.event);
            if (name === '' || found.includes(name)) continue;
            if (aliases.some((alias) => source.includes(alias))) found.push(name);
        }
    }
    return found;
}

/**
 * 把旧账本的 `clockEvents` 转成结构化的 `clockSpec`。
 *
 * 旧形态是 `{ "传送与入场": { "1": "描述", "2": "描述" } }`，只有序号和文本，
 * 没有「到点」还是「按事件」的信息。转出来的格没有 `at` 也没有 `event`，
 * 因此不会自动填 —— 只能靠 `advance` 显式传事件推进。这是有意的：
 * 旧账里的条件本来就写在描述里，让代码去猜只会猜错。
 *
 * @param {object} raw - 旧形态的 clockEvents
 * @returns {object} clockSpec
 */
function migrateClockEvents(raw) {
    const spec = {};
    for (const [clockName, cells] of Object.entries(raw ?? {})) {
        if (cells === null || typeof cells !== 'object') continue;
        const ordered = Object.keys(cells)
            .filter((key) => /^\d+$/.test(key))
            .sort((a, b) => Number(a) - Number(b));
        spec[clockName] = {
            mode: 'legacy',
            cells: ordered.map((key) => ({ text: String(cells[key]) }))
        };
    }
    return spec;
}

/**
 * 归一化时钟定义。新形态直接用，旧形态转一道。
 * @param {object} raw - 状态文件里的 clockSpec 或 clockEvents
 * @returns {object} 归一后的 clockSpec
 */
function normalizeClockSpec(raw) {
    if (raw === null || typeof raw !== 'object') return {};
    const spec = {};
    for (const [clockName, value] of Object.entries(raw)) {
        if (value === null || typeof value !== 'object') continue;
        const cells = Array.isArray(value.cells) ? value.cells : [];
        spec[clockName] = {
            mode: typeof value.mode === 'string' ? value.mode : 'mixed',
            cells: cells.map((cell) => {
                const normalized = { text: typeof cell?.text === 'string' ? cell.text : '' };
                if (typeof cell?.at === 'number' && Number.isFinite(cell.at)) normalized.at = cell.at;
                if (typeof cell?.event === 'string' && cell.event.length > 0) normalized.event = cell.event;
                return normalized;
            })
        };
    }
    return spec;
}

/**
 * 归一化世界状态。
 *
 * 吃三种输入：本模块写出的新形态、旧账本（`clockEvents` + `time`）、以及手写的半截小文件。
 * 缺的字段补默认值，已有的原样留着 —— 状态文件是人也会手改的，多出来的字段不该被抹掉。
 *
 * `timeBase` 的兜底要特别小心：旧账里它是**一整句说明文字**（不是对象），
 * 真正的当前时刻在 `time` 字段、基准是当前的 `elapsed`。若把 `time` 当起点再从零累加，
 * 时间会整体偏掉 `elapsed` 那么多分钟（2026-11-21 实测：20 分钟的账会算成 09:00）。
 * 所以兜底时把 `elapsed` 一起当作基准。
 *
 * @param {object} raw - 状态文件内容
 * @returns {object} 归一后的状态
 */
export function normalizeState(raw) {
    const src = raw !== null && typeof raw === 'object' ? raw : {};
    const clockSpec = Object.keys(src.clockSpec ?? {}).length > 0
        ? normalizeClockSpec(src.clockSpec)
        : migrateClockEvents(src.clockEvents);
    const elapsed = Number.isFinite(Number(src.elapsed)) ? Math.max(0, Math.floor(Number(src.elapsed))) : 0;
    const timeBase = src.timeBase !== null && typeof src.timeBase === 'object'
        ? { label: String(src.timeBase.label ?? ''), elapsed: Number(src.timeBase.elapsed) || 0 }
        : { label: typeof src.time === 'string' ? src.time : '', elapsed };
    const clocks = {};
    for (const [clockName, spec] of Object.entries(clockSpec)) {
        const previous = src.clocks?.[clockName];
        const fill = Number.isFinite(Number(previous?.fill)) ? Number(previous.fill) : 0;
        clocks[clockName] = {
            fill: Math.min(Math.max(0, Math.floor(fill)), spec.cells.length),
            of: spec.cells.length
        };
    }
    return {
        ...src,
        arc: typeof src.arc === 'string' ? src.arc : '',
        timeBase,
        elapsed,
        clockSpec,
        clocks,
        cast: src.cast !== null && typeof src.cast === 'object' ? src.cast : {},
        items: src.items !== null && typeof src.items === 'object' ? src.items : {},
        places: src.places !== null && typeof src.places === 'object' ? src.places : {},
        log: Array.isArray(src.log) ? src.log : []
    };
}

/**
 * 推进世界。
 *
 * 两种钟分开推进，这是这个模块最要紧的一条规则：
 * - `at` 钟看时间：`elapsed` 到了就填，可以一次填好几格（时间跳过去，中间那些点
 *   本来就都该发生）。WORLD.md 说「该跳就跳」，指的就是这种。
 * - `event` 钟看事件：只填传进来的事件，而且必须按顺序 —— 前一格没填，后一格
 *   不许填。事件没发生就是没发生，不能因为时间过了就补上。
 *
 * @param {object} state - 归一后的状态
 * @param {{minutes?: number, events?: string[]}} input - 本轮耗时与发生的事件
 * @returns {{state: object, minutes: number, filled: {clock: string, index: number, text: string}[], changed: boolean}}
 */
export function advance(state, { minutes = 0, events = [] } = {}) {
    const next = normalizeState(structuredClone(state));
    const delta = Math.max(0, Math.floor(Number(minutes) || 0));
    next.elapsed += delta;
    const eventNames = new Set((Array.isArray(events) ? events : []).map(String));
    const filled = [];
    for (const [clockName, spec] of Object.entries(next.clockSpec)) {
        const clock = next.clocks[clockName];
        let index = clock.fill;
        while (index < spec.cells.length) {
            const cell = spec.cells[index];
            const byTime = typeof cell.at === 'number' && cell.at <= next.elapsed;
            const event = typeof cell.event === 'string' ? splitEvent(cell.event) : { name: '', aliases: [] };
            const byEvent = event.name !== '' && eventNames.has(event.name);
            if (!byTime && !byEvent) break;
            filled.push({ clock: clockName, index, text: cell.text });
            index += 1;
        }
        clock.fill = index;
        clock.of = spec.cells.length;
    }
    return { state: next, minutes: delta, filled, changed: delta > 0 || filled.length > 0 };
}

/**
 * 渲染注入文本。没有变化就返回 null，调用方据此跳过。
 *
 * 只给「变了什么」，不给分钟数，也不给「现在几点」。
 *
 * 为什么：WORLD.md:184 记过一次真实的反面 —— 正文里连写「二十分钟后」「此时是晚上
 * 八点四十」，读起来像值班记录。把数字放进注入，模型就会把它抄进正文。时间感该由
 * 场景自己长出来（灯亮了、人散了、声音变了），不该由账本喂给读者。
 *
 * @param {{filled: {clock: string, text: string}[], changed: boolean}} outcome - advance 的返回值
 * @param {object} state - 推进后的状态
 * @returns {string|null} 注入正文
 */
export function render(outcome, state) {
    if (!outcome?.changed || outcome.filled.length === 0) return null;
    const lines = ['【世界此刻】外面已经变了，下面这些是已经发生的事，不是预告。'];
    for (const item of outcome.filled) {
        lines.push(`· ${item.clock}：${item.text}`);
    }
    const castLines = [];
    for (const [name, person] of Object.entries(state?.cast ?? {})) {
        if (typeof person?.at === 'string' && person.at.length > 0) castLines.push(`${name}在${person.at}`);
    }
    if (castLines.length > 0) lines.push('', `【在场】${castLines.slice(0, 6).join('；')}`);
    return lines.join('\n');
}

/**
 * 一行时钟进度。给管理工具与日志用，不进注入。
 * @param {object} state - 归一后的状态
 * @returns {string} 形如「传送与入场 3/4 · 外部施压 1/4」
 */
export function clockSummary(state) {
    const parts = [];
    for (const [clockName, clock] of Object.entries(state?.clocks ?? {})) {
        parts.push(`${clockName} ${clock.fill}/${clock.of}`);
    }
    return parts.join(' · ');
}

/**
 * 世界内时间的可读形态。由 `timeBase` 加 `elapsed` 推出来，不读手写的 `time` 字段 ——
 * 手写的那个值会跟 `elapsed` 打架，账本里已经出现过这种不一致。
 * @param {object} state - 归一后的状态
 * @returns {string} 形如「第一日 08:40」
 */
export function timeLabel(state) {
    const base = state?.timeBase ?? {};
    const label = typeof base.label === 'string' ? base.label : '';
    const match = /第(.+?)日\s*(\d{1,2}):(\d{2})/.exec(label);
    if (match === null) return label !== '' ? label : `elapsed ${state?.elapsed ?? 0}`;
    const baseElapsed = Number(base.elapsed) || 0;
    let total = cnToNumber(match[1]) * 1440 + Number(match[2]) * 60 + Number(match[3])
        + (Number(state?.elapsed) || 0) - baseElapsed;
    total = Math.max(0, total);
    const day = Math.floor(total / 1440);
    const rest = total - day * 1440;
    const hh = String(Math.floor(rest / 60)).padStart(2, '0');
    const mm = String(rest % 60).padStart(2, '0');
    return `第${numberToCn(day)}日 ${hh}:${mm}`;
}

/**
 * 守恒校验。返回问题清单，空数组表示干净。
 *
 * 这几条是 WORLD.md 一之二、一之三写死的铁律，原先靠 world 那个 teammate 自觉遵守，
 * 现在靠代码拒写。它们不是格式检查，是世界会不会穿帮的底线。
 *
 * @param {object} state - 归一后的状态
 * @returns {string[]} 问题清单
 */
export function validate(state) {
    const issues = [];
    for (const [name, item] of Object.entries(state?.items ?? {})) {
        const holder = typeof item?.holder === 'string' && item.holder.length > 0;
        const at = typeof item?.at === 'string' && item.at.length > 0;
        if (holder && at) issues.push(`${name}：同时在 ${item.holder} 手里和 ${item.at}，一件东西只能在一个地方`);
        if (!holder && !at) issues.push(`${name}：既不在谁手里也不在哪个位置，它消失了`);
    }
    for (const [name, person] of Object.entries(state?.cast ?? {})) {
        if (typeof person?.at !== 'string' || person.at.length === 0) issues.push(`${name}：没有位置`);
    }
    return issues;
}
