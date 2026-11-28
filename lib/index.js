/**
 * dsh-delivery-quality —— 轻量“交付质量反馈”插件
 *
 * 差异化定位：不做步数熔断、不做 goal/todo 门禁、不强制拉满推理档。
 * 只做三件事，全部“只提示、不拦截”：
 *
 * 1. 推理档位结果反馈（/gear on|off|status，默认开）
 *    回答结束或用户下一条消息到达时判定“档位错配”；同一任务类型连续 2 次
 *    错配，下一轮同类请求自动上调一档（low→high→max，max 封顶）。
 * 2. 语义漂移轻量预警（/drift on|off|status，默认开）
 *    每 3 步或每次工具调用后，用当前 turn 用户原话 + 最近 3 步工具调用摘要
 *    做关键词比对；连续 2 次调用目标与用户原话零重合时打“偏离嫌疑”标。
 *    纯规则 + 词表；检测到 step-governor 存在时让位。
 * 3. 交付条件校验（/deliver on|off|status，默认开）
 *    从用户原话机械抽取验收条件（数量 / 包含项 / 字数上限），交付前校验，
 *    缺项时在回复末尾追加一行 ⚠️ 未覆盖：…（≤80 字），不重写正文。
 *
 * 全局：连续降级 3 次自动关闭本会话插件；日志前缀 [dq]，debug 默认关闭。
 * 所有簿记状态仅存内存（按会话），不落文件；唯一 durable 写入是升档时经
 * agent.model.select() 落库的 model/selection 会话事件（即档位变更本身）。
 *
 * 实现的扩展点均来自 dsh 文档化事件：session/event、agent/pre-step、
 * agent/turn-stopping、agent/inbox-inserted、internal/status、ctx.commands。
 */
import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
function gearControlOf(agent) {
    return agent.model;
}
/** pre-step 载荷上的档位快照；同样按结构取用以兼容旧发布类型。 */
function stepEffortOf(payload) {
    const selection = payload.modelSelection;
    return selection?.reasoningEffort;
}
export const name = 'dsh-delivery-quality';
export const Config = z.object({
    gear: z.boolean().default(true),
    drift: z.boolean().default(true),
    deliver: z.boolean().default(true),
    debug: z.boolean().default(false),
});
// ---------------------------------------------------------------------------
// 常量与词表
// ---------------------------------------------------------------------------
/** 档位阶梯：low→high→max，max 封顶。off 视为“低于 low”，上调落到 low。 */
const GEAR_LADDER = ['low', 'high', 'max'];
/** 任务类型分类词表（轻量关键词打分，命中最多者胜，平手/无命中为 general）。 */
const TASK_TYPE_WORDS = [
    ['code', ['代码', '编程', '函数', 'bug', '重构', '脚本', '报错', '编译', '类型错误', '接口', '算法', '单测', '测试用例', 'typescript', 'javascript', 'python', 'java', 'golang', 'rust', 'sql', '正则', '仓库', 'commit', '分支', 'merge', '源码', '部署脚本']],
    ['file', ['文件', '目录', '路径', '读取', '写入', '保存', '删除', '复制', '移动', '重命名', '文件夹', 'csv', 'excel', 'json', 'yaml', 'markdown', '表格', '附件']],
    ['search', ['搜索', '查找', '检索', '搜一下', '搜搜', '找一下', '找找', '查询', 'grep', '谷歌', '百度', '网上', '最新', '官网', '文档站']],
    ['write', ['写', '起草', '撰写', '文案', '文章', '邮件', '报告', '总结', '摘要', '周报', '日报', 'readme', '润色', '翻译', '改写', '扩写', '朋友圈', '通知', '公告']],
    ['analyze', ['分析', '评估', '对比', '比较', '为什么', '原因', '排查', '诊断', '复盘', '调研', '优缺点', '权衡', '原理', '趋势', '策略']],
];
/** “未验先称/结论无依据”命中词：绝对化断言。配合“本轮无工具调用”判定。 */
const OVERCLAIM_WORDS = [
    '毫无疑问', '毋庸置疑', '百分百', '百分之百', '肯定是', '一定是', '必然会', '必然',
    '绝对能', '绝对可以', '势必', '注定', '保证能', '保证可以', '铁定',
];
/** low 档错配的“纠正/追问”词表：命中任一即视为用户在下一条消息里纠偏。 */
const CORRECTION_WORDS = [
    '不对', '错了', '不是这样', '搞错', '理解错', '理解偏', '漏了', '少了', '缺了', '偏了',
    '为什么', '为何', '怎么回事', '什么意思', '啥意思', '你是说', '你确定', '有没有',
    '是否', '能不能', '可不可以', '重新', '再试', '再来一次', '再说', '仔细', '核实', '确认一下',
];
/** CJK 停用单字：含这些字的二元组不参与重合度计算（降噪）。只收功能词，不收读写/看想等内容动词。 */
const CJK_STOP_CHARS = new Set([...'的了在是我你他她它这那哪些个们把被让给对从向以为于之其此该各每又都还就也只不很太更别什么样么呀吧吗呢啊和跟与及或再最已经将正在会有着去来说']);
/** 中文数字（用于“三个方面”这类数量条件）。 */
const CN_NUMERALS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
/** ⚠️ 未覆盖行的总长度上限（码点）。 */
const WARN_LINE_MAX_CHARS = 80;
/** 连续降级上限：达到即自动关闭本会话插件。 */
const DEGRADATION_LIMIT = 3;
/** step-governor 探测的服务键候选（第三方插件若提供服务可被 ctx.get 发现）。 */
const STEP_GOVERNOR_SERVICE_KEYS = ['step-governor', 'stepGovernor', 'step_governor'];
/** FiberState.ACTIVE 的运行时镜像（FiberState 是跨包 const enum，type-only 引入）。 */
const FIBER_ACTIVE = 2;
/** FiberState.DISPOSED 的运行时镜像。 */
const FIBER_DISPOSED = 4;
// ---------------------------------------------------------------------------
// 纯函数工具
// ---------------------------------------------------------------------------
/** 取一条用户/助手消息的纯文本（拼接 text block）。 */
function textOfMessage(message) {
    return message.content
        .filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n');
}
/** 按码点截断（中文友好），超长时末位替换为省略号。 */
function truncateChars(text, max) {
    const points = [...text];
    if (points.length <= max)
        return text;
    return `${points.slice(0, max - 1).join('')}…`;
}
/** 错误消息归一化。 */
function errMsg(error) {
    return error instanceof Error ? error.message : String(error);
}
/** 任务类型分类：关键词打分，平手按词表顺序，无命中为 general。 */
function classifyTask(text) {
    const lower = text.toLowerCase();
    let best = 'general';
    let bestScore = 0;
    for (const [type, words] of TASK_TYPE_WORDS) {
        let score = 0;
        for (const word of words)
            if (lower.includes(word))
                score++;
        if (score > bestScore) {
            best = type;
            bestScore = score;
        }
    }
    return best;
}
/** 档位上调一档：low→high→max，max 封顶；off/未知落到 low。 */
function nextGear(current) {
    if (current === undefined)
        return 'low';
    const index = GEAR_LADDER.indexOf(current);
    if (index < 0)
        return 'low';
    return GEAR_LADDER[Math.min(index + 1, GEAR_LADDER.length - 1)];
}
/** 是否绝对化断言词命中（返回第一个命中词）。 */
function findOverclaim(text) {
    return OVERCLAIM_WORDS.find(word => text.includes(word));
}
/** 是否纠正/追问词命中（返回第一个命中词）。 */
function findCorrection(text) {
    return CORRECTION_WORDS.find(word => text.includes(word));
}
/**
 * 轻量分词：ASCII 标识符/路径（小写化）+ CJK 二元组（跳过停用字）。
 * 不依赖分词器，供“用户原话 vs 工具调用目标”重合度比对。
 */
function extractTokens(text) {
    const tokens = new Set();
    for (const match of text.matchAll(/[A-Za-z_][A-Za-z0-9_.\-/]{1,}/g)) {
        tokens.add(match[0].toLowerCase());
    }
    for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
        const run = match[0];
        for (let i = 0; i + 1 < run.length; i++) {
            const pair = run.slice(i, i + 2);
            if (!CJK_STOP_CHARS.has(pair[0]) && !CJK_STOP_CHARS.has(pair[1]))
                tokens.add(pair);
        }
    }
    return tokens;
}
/** 两个 token 集合的重合数量。 */
function overlapSize(a, b) {
    let n = 0;
    for (const token of a)
        if (b.has(token))
            n++;
    return n;
}
/** 统计回复中的枚举项数量（markdown 列表 / 编号行 / “第N条”行）。 */
function countEnumeratedItems(text) {
    let n = 0;
    for (const line of text.split('\n')) {
        if (/^\s*(?:\d+\s*[.、)）:]|[-*+•]\s|第[一二三四五六七八九十\d]+\s*[条点步个方面项]|[（(]\d+[)）])/.test(line))
            n++;
    }
    return n;
}
// ---------------------------------------------------------------------------
// 交付条件抽取（正则 + 词表，纯机械）
// ---------------------------------------------------------------------------
/** 数量条件·显式：“至少/不少于 N <量词>”。 */
const COUNT_EXPLICIT_PATTERN = /(?:至少|不少于)\s*(\d+|[一二两三四五六七八九十])\s*(?:个|条|点|项|种|方面|步骤|类|款|段)/g;
/** 数量条件·名词引导：“N <量词> 方案/建议/要点…”（枚举类名词，避免误伤“一个脚本”）。 */
const COUNT_NOUNED_PATTERN = /(\d+|[一二两三四五六七八九十])\s*(?:个|条|点|项|种|方面|类|款|段)\s*(方案|建议|要点|原因|问题|选项|候选|思路|方法|清单|理由|原则|要素|维度|策略|功能|场景|案例|区别|注意事项|事项|模块|章节|步骤)/g;
/** 数量条件·分步：“分 N 步”。 */
const COUNT_STEP_PATTERN = /分\s*(\d+|[一二两三四五六七八九十])\s*步/g;
/** 包含项条件·同句：动词引导、逗号/冒号之前的短枚举（“包含 A、B、C”）。 */
const INCLUDE_PATTERN = /(?:包含|包括|含有|涵盖|覆盖|必须提到|需要提到|要提到|应覆盖|至少覆盖|覆盖到|需包含|都要提到)[：:，,\s]*([^。；;\n！？!?，,：:]{2,100})/;
/** 包含项条件·冒号列表：动词 + 引导词 + 冒号 + 枚举（“覆盖以下三个方面：A、B、C”）。 */
const INCLUDE_COLON_PATTERN = /(?:包含|包括|含有|涵盖|覆盖|必须提到|需要提到|要提到|应覆盖|至少覆盖|覆盖到|需包含|都要提到)[^。；;\n！？!?]{0,12}[：:]\s*([^。；;\n！？!?]{2,100})/;
/** 包含项条件：枚举 + 结尾要求（“A、B、C 都不能少”）。 */
const INCLUDE_TAIL_PATTERN = /([^\s。；;\n！？!?，,、]{1,12}(?:[、，,][^\s。；;\n！？!?，,、]{1,12}){1,8})\s*(?:都要|都不能少|缺一不可|都必须|都得有|一样不能少)/;
/** 字数上限条件：“不超过 200 字 / 200 字以内 / 控制在 100 字内”。 */
const MAX_CHARS_PATTERNS = [
    /(?:不超过|不大于|少于|控制在|限制在|至多|最多|限制于)\s*(\d+)\s*(?:个)?字/,
    /(\d+)\s*(?:个)?字\s*(?:以内|之内|左右|上下)/,
];
/** 数量条件的最小可验证值：N<2 的“一个 X”没有枚举意义，跳过。 */
const COUNT_CONDITION_MIN_N = 2;
/** 从用户原话抽取可机械验证的验收条件；抽不到任何条件时返回空数组。 */
function extractDeliverConditions(userText) {
    const conditions = [];
    // 数量：取第一个命中（一句话里多个量词互相干扰时，保守只认一个）
    let n;
    for (const pattern of [COUNT_EXPLICIT_PATTERN, COUNT_NOUNED_PATTERN, COUNT_STEP_PATTERN]) {
        pattern.lastIndex = 0;
        const match = pattern.exec(userText);
        if (match !== null) {
            const raw = match[1];
            n = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : CN_NUMERALS[raw];
            if (n !== undefined)
                break;
        }
    }
    if (n !== undefined && n >= COUNT_CONDITION_MIN_N) {
        conditions.push({ kind: 'count', n, label: `数量≥${n}` });
    }
    // 包含项：先试冒号列表（“覆盖以下三个方面：A、B、C”），再试同句短枚举
    const items = new Set();
    const colonMatch = INCLUDE_COLON_PATTERN.exec(userText);
    if (colonMatch)
        collectIncludeItems(colonMatch[1], items);
    const includeMatch = INCLUDE_PATTERN.exec(userText);
    if (includeMatch)
        collectIncludeItems(includeMatch[1], items);
    const tailMatch = INCLUDE_TAIL_PATTERN.exec(userText);
    if (tailMatch)
        collectIncludeItems(tailMatch[1], items);
    if (items.size > 0) {
        const list = [...items].slice(0, 8);
        conditions.push({ kind: 'include', items: list, label: `包含 ${list.join('、')}` });
    }
    // 字数上限
    for (const pattern of MAX_CHARS_PATTERNS) {
        const match = pattern.exec(userText);
        if (match) {
            const n = Number.parseInt(match[1], 10);
            if (Number.isFinite(n) && n >= 1) {
                conditions.push({ kind: 'maxChars', n, label: `≤${n}字` });
                break;
            }
        }
    }
    return conditions;
}
/** 把“A、B、C 等方面”切成包含项，滤掉指示词/纯量词碎片与过短片段。 */
function collectIncludeItems(capture, into) {
    // 剥掉捕获尾部的“的X”名词短语（“A、B、C的报告”→“A、B、C”）
    let text = capture.trim().replace(/的[^。，,、；;\s]{1,8}$/u, '');
    text = text.replace(/(等方面|之类的?|等等|之类)$/u, '');
    // 无分隔符又带数字/百分号的单片段更像条件从句（“覆盖率要达到90%”），不是枚举
    if (!/[、，,和与及跟\s]/.test(text) && /[\d%％]/.test(text))
        return;
    for (const raw of text.split(/[、，,\s和以及与跟及]+/u)) {
        // 去掉指代前缀（“这三个方面”→“三个方面”），再由量词规则判垃圾
        const part = raw.trim().replace(/^(这|那|该|此|以下|下面|上述|每个|各个)/u, '');
        if (part.length < 2)
            continue;
        if (/^[的了及和与跟及\s\d]+$/u.test(part))
            continue;
        if (/^[一二两三四五六七八九十\d]*(个|条|点|项|种|方面|步骤|类|款|段)$/u.test(part))
            continue;
        // 条目级过滤：像条件从句的片段（“300字以内”）不是包含项
        if (/(不超过|不少于|至少|最多|以内|之内|控制在|限制在|左右|上下)/.test(part))
            continue;
        into.add(part);
    }
}
/** 用回复正文校验条件，返回未覆盖原因列表（空数组 = 全部满足）。 */
function validateConditions(conditions, replyText) {
    const missing = [];
    for (const condition of conditions) {
        if (condition.kind === 'count') {
            const actual = countEnumeratedItems(replyText);
            if (actual < condition.n)
                missing.push(`数量不足（需≥${condition.n}，实际${actual}）`);
        }
        else if (condition.kind === 'include') {
            for (const item of condition.items) {
                if (!replyText.includes(item))
                    missing.push(`缺少“${truncateChars(item, 12)}”`);
            }
        }
        else {
            const actual = [...replyText].length;
            if (actual > condition.n)
                missing.push(`超长（上限${condition.n}字，实际${actual}字）`);
        }
    }
    return missing;
}
// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------
/**
 * 安装插件监听。
 * @param ctx - 插件上下文；所有注册随 fiber 卸载自动撤销。
 * @param config - 经 schemastery 校验的配置；此处仍做防御性归一化。
 */
export function apply(ctx, config) {
    const opt = {
        gear: config.gear ?? true,
        drift: config.drift ?? true,
        deliver: config.deliver ?? true,
        debug: config.debug ?? false,
    };
    const log = ctx.logger('[dq]');
    const info = (message) => { log.info(message); };
    const warn = (message) => { log.warn(message); };
    const debug = (message) => { if (opt.debug)
        log.debug(message); };
    const global = { observedPlugins: new Set(), stepGovernorCache: undefined };
    const sessions = new Map();
    // -------------------------------------------------------------------------
    // 状态存取与降级计数
    // -------------------------------------------------------------------------
    function stateFor(id) {
        let state = sessions.get(id);
        if (state === undefined) {
            state = {
                id,
                features: { gear: opt.gear, drift: opt.drift, deliver: opt.deliver },
                autoDisabled: false,
                degradationStreak: 0,
                turn: undefined,
                lastCompleted: undefined,
                gear: { streaks: new Map(), pending: new Map(), recent: [] },
                drift: { zeroStreak: 0, calls: [], lastCheckedCall: undefined, pendingTag: undefined, tags: [] },
                deliver: { lastResult: '尚未校验' },
            };
            sessions.set(id, state);
        }
        return state;
    }
    /** 记录一次内部降级；连续 3 次自动关闭本会话插件。 */
    function recordDegradation(state, reason) {
        state.degradationStreak++;
        if (state.turn !== undefined)
            state.turn.hadDegradation = true;
        if (state.degradationStreak >= DEGRADATION_LIMIT) {
            state.autoDisabled = true;
            warn(`连续降级 ${state.degradationStreak} 次，本会话已自动关闭交付质量反馈插件（最后原因：${reason}）`);
        }
        else {
            warn(`降级 ${state.degradationStreak}/${DEGRADATION_LIMIT}：${reason}`);
        }
    }
    /** 包裹监听体：任何异常都被收敛为一次降级，绝不外溢影响宿主。 */
    function safe(state, label, body) {
        try {
            body();
        }
        catch (error) {
            const reason = `${label}: ${errMsg(error)}`;
            if (state !== undefined)
                recordDegradation(state, reason);
            else
                warn(reason);
        }
    }
    // -------------------------------------------------------------------------
    // step-governor 让位探测
    // -------------------------------------------------------------------------
    function isStepGovernorName(name) {
        return typeof name === 'string'
            && name.toLowerCase().replace(/[^a-z0-9]/g, '').includes('stepgovernor');
    }
    function probeStepGovernor() {
        for (const key of STEP_GOVERNOR_SERVICE_KEYS) {
            try {
                if (ctx.get(key) !== undefined)
                    return true;
            }
            catch { /* 服务不存在时 ctx.get 返回 undefined 或抛错，均视为未提供 */ }
        }
        try {
            const loader = ctx.get('loader');
            for (const entry of loader?.entries?.() ?? []) {
                if (entry.disabled === true)
                    continue;
                if (isStepGovernorName(entry.options?.name) && entry.fiber?.state === FIBER_ACTIVE)
                    return true;
            }
        }
        catch { /* 无 loader 的主机上跳过枚举 */ }
        for (const name of global.observedPlugins) {
            if (isStepGovernorName(name))
                return true;
        }
        return false;
    }
    /** 带 2s TTL 缓存的 step-governor 存在性探测。 */
    function stepGovernorPresent() {
        const now = Date.now();
        if (global.stepGovernorCache !== undefined && now - global.stepGovernorCache.at < 2000) {
            return global.stepGovernorCache.value;
        }
        const value = probeStepGovernor();
        global.stepGovernorCache = { at: now, value };
        return value;
    }
    // -------------------------------------------------------------------------
    // 特性一：推理档位结果反馈
    // -------------------------------------------------------------------------
    function resetStreak(state, taskType) {
        state.gear.streaks.set(taskType, 0);
    }
    /** 记录一次档位错配；同一任务类型连续 2 次时登记待生效升档。 */
    function recordMismatch(state, taskType, effort, detail) {
        const streak = (state.gear.streaks.get(taskType) ?? 0) + 1;
        state.gear.streaks.set(taskType, streak);
        state.gear.recent.unshift(detail);
        if (state.gear.recent.length > 5)
            state.gear.recent.length = 5;
        if (state.turn !== undefined)
            state.turn.mismatchRecorded = true;
        info(`档位错配 ${streak}/2（${taskType}）：${detail}`);
        if (streak >= 2) {
            const to = nextGear(effort);
            state.gear.pending.set(taskType, { from: effort, to });
            if (effort === 'max') {
                info(`同类任务连续 ${streak} 次错配，但档位已封顶（max），不再上调`);
            }
            else {
                info(`同类任务连续 ${streak} 次错配，下一轮 ${taskType} 请求将自动上调 ${effort}→${to}`);
            }
        }
    }
    /**
     * 回合结束时的 high/max 档“未验先称”评估。
     * 规则：档位为 high/max、本轮无任何工具调用、且回复含绝对化断言词。
     */
    function evaluateHighGearMismatch(state, turn, reason) {
        if (reason !== 'completed')
            return;
        if (turn.effort !== 'high' && turn.effort !== 'max')
            return;
        if (turn.assistantText.length === 0)
            return;
        if (turn.toolCalls > 0)
            return;
        const marker = findOverclaim(turn.assistantText);
        if (marker === undefined)
            return;
        recordMismatch(state, turn.taskType, turn.effort, `turn ${turn.number} ${turn.effort} 档未验先称（命中“${marker}”且本轮无工具调用）`);
    }
    /**
     * 用户下一条消息到达时，对上一个 low 档回合做“纠正/追问”评估。
     * 含纠正/追问 → 错配；否则该类型连错计数清零。
     */
    function evaluateLowGearMismatch(state, userText) {
        const previous = state.lastCompleted;
        if (previous === undefined || !previous.lowPending)
            return;
        previous.lowPending = false;
        if (!state.features.gear || state.autoDisabled)
            return;
        const hit = findCorrection(userText);
        if (hit !== undefined) {
            recordMismatch(state, previous.taskType, previous.effort ?? 'low', `turn ${previous.number} low 档后用户消息含纠正/追问（命中“${hit}”）`);
        }
        else {
            resetStreak(state, previous.taskType);
        }
    }
    /**
     * 应用待生效升档：新用户消息的任务类型命中 pending 时，经
     * agent.model.select() 把下一回合档位上调一档。
     * 时机选在 inbox 插入时——早于该回合的 model selection 快照，
     * 保证“下一轮同类请求”的第一步就用上新档位。
     */
    function applyPendingUpgrade(state, agent, userText) {
        if (!state.features.gear || state.autoDisabled)
            return;
        const taskType = classifyTask(userText);
        const pending = state.gear.pending.get(taskType);
        if (pending === undefined)
            return;
        const model = gearControlOf(agent);
        if (model === undefined)
            return; // 引擎不暴露档位控制面，保留待生效
        const current = model.current();
        if (current === undefined)
            return; // 无路由可改，保留待生效
        if (current.reasoningEffort === pending.to) {
            state.gear.pending.delete(taskType);
            resetStreak(state, taskType);
            return;
        }
        model.select({ ...current, reasoningEffort: pending.to });
        state.gear.pending.delete(taskType);
        resetStreak(state, taskType);
        info(`已为下一轮 ${taskType} 任务上调推理档位 ${pending.from}→${pending.to}`);
    }
    // -------------------------------------------------------------------------
    // 特性二：语义漂移轻量预警
    // -------------------------------------------------------------------------
    /**
     * 漂移判定：最近一次工具调用目标与用户原话的 token 重合度为 0 时累计，
     * 连续 2 次登记“偏离嫌疑”标（下一个 agent/pre-step 时打上）。
     * 每次调用只判定一次；无新调用不重复判定。
     */
    function checkDrift(state, trigger) {
        if (!state.features.drift || state.autoDisabled)
            return;
        if (stepGovernorPresent())
            return; // 检测到 step-governor，让位不重复打标
        const turn = state.turn;
        if (turn === undefined || turn.userTokens.size === 0)
            return;
        const latest = state.drift.calls[state.drift.calls.length - 1];
        if (latest === undefined)
            return;
        if (state.drift.lastCheckedCall === latest.key)
            return;
        state.drift.lastCheckedCall = latest.key;
        const overlap = overlapSize(latest.tokens, turn.userTokens);
        if (overlap === 0) {
            state.drift.zeroStreak++;
            debug(`drift 零重合 ${state.drift.zeroStreak}/2（${trigger}）：turn ${turn.number} step ${latest.step} ${latest.tool}`);
            if (state.drift.zeroStreak >= 2 && state.drift.pendingTag === undefined) {
                state.drift.pendingTag = {
                    turn: turn.number,
                    step: latest.step,
                    reason: `连续 ${state.drift.zeroStreak} 次调用目标与用户原话零重合（最近：${latest.tool}）`,
                };
                state.drift.zeroStreak = 0;
            }
        }
        else {
            state.drift.zeroStreak = 0;
        }
    }
    /** 在 agent/pre-step 消费待打标：只记录元数据 + 日志，不拒绝、不拦截。 */
    function consumeDriftTag(state, step) {
        const tag = state.drift.pendingTag;
        if (tag === undefined)
            return;
        state.drift.pendingTag = undefined;
        if (!state.features.drift || state.autoDisabled)
            return;
        state.drift.tags.unshift({ ...tag, at: Date.now() });
        if (state.drift.tags.length > 10)
            state.drift.tags.length = 10;
        info(`偏离嫌疑（turn ${tag.turn} step ${tag.step} → 于 step ${step} 打标）：${tag.reason}`);
    }
    // -------------------------------------------------------------------------
    // 特性三：交付条件校验
    // -------------------------------------------------------------------------
    /**
     * 交付前校验：turn-stopping 时用本回合回复正文校验抽取出的条件，
     * 缺项则 steer 一条“只输出 ⚠️ 行”的指令，把提示追加到回复末尾。
     * 不重写正文；每回合至多追加一次。
     */
    function validateDelivery(state, agent, turn) {
        if (!state.features.deliver || state.autoDisabled)
            return;
        if (!turn.conditionsExtracted || turn.conditions.length === 0)
            return;
        if (turn.steered)
            return;
        const missing = validateConditions(turn.conditions, turn.assistantText);
        if (missing.length === 0) {
            state.deliver.lastResult = `turn ${turn.number}：通过（${turn.conditions.map(c => c.label).join('；')}）`;
            debug(`deliver 通过：${state.deliver.lastResult}`);
            return;
        }
        const line = truncateChars(`⚠️ 未覆盖：${missing.join('；')}`, WARN_LINE_MAX_CHARS);
        state.deliver.lastResult = `turn ${turn.number}：${line}`;
        agent.steer(createUserMessage({
            content: [{
                    type: 'text',
                    text: `请严格只输出下面这一行，不要输出任何其他内容，不要调用任何工具：\n${line}`,
                }],
            source: { kind: 'delivery-quality', form: 'notice', summary: '交付条件未覆盖提醒' },
        }));
        turn.steered = true;
        info(`交付条件未覆盖，已在回复末尾追加：${line}`);
    }
    // -------------------------------------------------------------------------
    // 事件：session/event（ durable 事实）
    // -------------------------------------------------------------------------
    ctx.on('session/event', (session, event) => {
        const state = stateFor(session.id);
        safe(state, `session/event ${event.type}`, () => {
            switch (event.type) {
                case 'turn/start': {
                    state.turn = {
                        number: event.data.turn,
                        taskType: 'general',
                        effort: undefined,
                        toolCalls: 0,
                        steps: 0,
                        callSeq: 0,
                        assistantText: '',
                        userText: '',
                        userTokens: new Set(),
                        conditions: [],
                        conditionsExtracted: false,
                        steered: false,
                        hadDegradation: false,
                        mismatchRecorded: false,
                    };
                    state.drift.zeroStreak = 0;
                    state.drift.calls = [];
                    state.drift.lastCheckedCall = undefined;
                    break;
                }
                case 'step/start': {
                    const turn = state.turn;
                    if (turn === undefined)
                        return;
                    turn.steps++;
                    if (turn.steps % 3 === 0)
                        checkDrift(state, 'step');
                    break;
                }
                case 'assistant/message': {
                    const turn = state.turn;
                    if (turn === undefined)
                        return;
                    turn.assistantText += `${textOfMessage(event.data.message)}\n`;
                    break;
                }
                case 'tool/call': {
                    const turn = state.turn;
                    if (turn === undefined)
                        return;
                    const call = event.data;
                    turn.toolCalls++;
                    turn.callSeq++;
                    // 调用摘要：工具名 + 参数中的键与字符串值（路径/命令/参数）
                    const tokens = extractTokens(call.name);
                    let args;
                    try {
                        args = JSON.parse(call.arguments);
                    }
                    catch {
                        args = call.arguments;
                    }
                    for (const token of tokensFromValue(args))
                        tokens.add(token);
                    state.drift.calls.push({
                        key: `${turn.number}:${call.step}:${turn.callSeq}`,
                        step: call.step,
                        tool: call.name,
                        tokens,
                    });
                    if (state.drift.calls.length > 3)
                        state.drift.calls.shift();
                    checkDrift(state, 'tool');
                    break;
                }
                case 'turn/end': {
                    const turn = state.turn;
                    if (turn === undefined)
                        return;
                    const reason = event.data.reason?.kind;
                    if (state.features.gear && !state.autoDisabled && reason === 'completed') {
                        evaluateHighGearMismatch(state, turn, reason);
                        // low 档回合的“纠正/追问”判定要等下一用户消息，此处不重置；
                        // 其余档位（含 undefined/off）干净回合即重置该类型连错。
                        if (!turn.mismatchRecorded && turn.effort !== 'low')
                            resetStreak(state, turn.taskType);
                    }
                    state.lastCompleted = {
                        number: turn.number,
                        taskType: turn.taskType,
                        effort: turn.effort,
                        lowPending: turn.effort === 'low' && reason === 'completed' && state.features.gear && !state.autoDisabled,
                    };
                    if (reason === 'completed' && !turn.hadDegradation)
                        state.degradationStreak = 0;
                    debug(`turn ${turn.number} 结束（${reason}），类型 ${turn.taskType}，档位 ${turn.effort ?? '默认'}`);
                    state.turn = undefined;
                    break;
                }
                default:
                    break;
            }
        });
    });
    ctx.on('session/disposed', (session) => {
        sessions.delete(session.id);
    });
    // -------------------------------------------------------------------------
    // 事件：agent/pre-step（waterfall，只观察/记账，永远 next() 放行）
    // -------------------------------------------------------------------------
    ctx.on('agent/pre-step', (payload, next) => {
        const state = stateFor(payload.agent.id);
        // 记账先于放行：与下游决策无关，且 reject 的步骤也留下了事实。
        safe(state, 'agent/pre-step', () => {
            // 打标消费放在回合记录检查之前：标可能在上一回合末尾登记，
            // 跨回合边界也要能在下一个 pre-step 落上。
            consumeDriftTag(state, payload.step);
            const turn = state.turn;
            if (turn === undefined)
                return;
            if (turn.effort === undefined) {
                const effort = stepEffortOf(payload);
                if (effort !== undefined)
                    turn.effort = effort;
            }
            // 用户原话：认领批次里的 user source 消息（注入的上下文不计入）
            const userMessages = payload.messages.filter(message => message.source.kind === 'user');
            if (userMessages.length > 0) {
                const userText = userMessages.map(textOfMessage).join('\n');
                if (turn.userText.length === 0) {
                    turn.userText = userText;
                    turn.userTokens = extractTokens(userText);
                    turn.taskType = classifyTask(userText);
                    if (state.features.deliver && !state.autoDisabled && !turn.conditionsExtracted) {
                        turn.conditions = extractDeliverConditions(userText);
                        turn.conditionsExtracted = true;
                        if (turn.conditions.length > 0) {
                            debug(`deliver 抽条件（turn ${turn.number}）：${turn.conditions.map(c => c.label).join('；')}`);
                        }
                    }
                }
            }
        });
        return next();
    });
    // -------------------------------------------------------------------------
    // 事件：agent/inbox/inserted（新用户消息：low 档评估 + 升档生效）
    // -------------------------------------------------------------------------
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (message.source.kind !== 'user')
            return;
        const state = stateFor(agent.id);
        safe(state, 'agent/inbox/inserted', () => {
            const userText = textOfMessage(message);
            evaluateLowGearMismatch(state, userText);
            applyPendingUpgrade(state, agent, userText);
        });
    });
    // -------------------------------------------------------------------------
    // 事件：agent/turn-stopping（交付前钩子：条件校验 + ⚠️ 追加）
    // -------------------------------------------------------------------------
    ctx.on('agent/turn-stopping', ({ agent, turn }) => {
        const state = stateFor(agent.id);
        safe(state, 'agent/turn-stopping', () => {
            const record = state.turn;
            if (record === undefined || record.number !== turn)
                return;
            validateDelivery(state, agent, record);
        });
    });
    // -------------------------------------------------------------------------
    // 事件：internal/status（观察已加载插件名，服务 step-governor 让位判定）
    // -------------------------------------------------------------------------
    ctx.on('internal/status', (fiber) => {
        try {
            const name = fiber.name;
            if (typeof name !== 'string' || name.length === 0)
                return;
            if (fiber.state === FIBER_ACTIVE)
                global.observedPlugins.add(name);
            else if (fiber.state === FIBER_DISPOSED)
                global.observedPlugins.delete(name);
        }
        catch { /* 观察失败不影响主流程 */ }
    });
    // -------------------------------------------------------------------------
    // 命令：/gear /drift /deliver on|off|status
    // -------------------------------------------------------------------------
    const LABELS = {
        gear: '推理档位反馈',
        drift: '语义漂移预警',
        deliver: '交付条件校验',
    };
    function featureStatus(state, agent, kind) {
        const lines = [];
        const pluginLine = state.autoDisabled
            ? '插件：已自动关闭（连续降级 3 次；用 /gear on 重新启用）'
            : `插件：运行中（连续降级 ${state.degradationStreak}/3）`;
        if (kind === 'gear') {
            const current = gearControlOf(agent)?.current();
            lines.push(`[gear] 推理档位反馈：${state.features.gear ? '开' : '关'}`);
            lines.push(`当前档位：${current?.reasoningEffort ?? '适配器默认'}（${current ? `${current.provider}/${current.model}` : '无路由'}）`);
            const streaks = [...state.gear.streaks.entries()].filter(([, n]) => n > 0);
            lines.push(`连续错配：${streaks.length > 0 ? streaks.map(([t, n]) => `${t} ${n}/2`).join('，') : '无'}`);
            const pending = [...state.gear.pending.entries()];
            lines.push(`待生效上调：${pending.length > 0 ? pending.map(([t, p]) => `${t} ${p.from}→${p.to}`).join('，') : '无'}`);
            lines.push(`最近错配：${state.gear.recent.length > 0 ? state.gear.recent[0] : '无'}`);
        }
        else if (kind === 'drift') {
            const yielded = stepGovernorPresent();
            lines.push(`[drift] 语义漂移预警：${state.features.drift ? '开' : '关'}`);
            lines.push(yielded ? 'step-governor：已检测到，本插件让位不打标' : 'step-governor：未检测到，本插件正常打标');
            lines.push(`当前零重合步数：${state.drift.zeroStreak}/2`);
            lines.push(`最近嫌疑标：${state.drift.tags.length > 0
                ? state.drift.tags.slice(0, 3).map(t => `turn ${t.turn} step ${t.step}`).join('，')
                : '无'}`);
        }
        else {
            lines.push(`[deliver] 交付条件校验：${state.features.deliver ? '开' : '关'}`);
            const turn = state.turn;
            lines.push(`本回合条件：${turn !== undefined && turn.conditions.length > 0
                ? turn.conditions.map(c => c.label).join('；')
                : '无（未抽到可机械验证的条件）'}`);
            lines.push(`上回合校验：${state.deliver.lastResult}`);
        }
        lines.push(pluginLine);
        return lines.join('\n');
    }
    function makeToggle(kind) {
        return (invocation) => {
            const state = stateFor(invocation.agent.id);
            try {
                const arg = invocation.rawInput.trim().toLowerCase();
                if (arg === 'on' || arg === 'off') {
                    const on = arg === 'on';
                    state.features[kind] = on;
                    if (on && state.autoDisabled) {
                        state.autoDisabled = false;
                        state.degradationStreak = 0;
                        info('手动重新启用，已解除本会话自动关闭');
                    }
                    info(`/${kind} ${arg}（session ${state.id}）`);
                    return { kind: 'success', text: `${LABELS[kind]}已${on ? '开启' : '关闭'}` };
                }
                if (arg === '' || arg === 'status') {
                    return { kind: 'success', text: featureStatus(state, invocation.agent, kind) };
                }
                return { kind: 'error', text: `用法：/${kind} on|off|status` };
            }
            catch (error) {
                return { kind: 'error', text: `状态查询失败：${errMsg(error)}` };
            }
        };
    }
    const definitions = [
        { name: 'gear', description: '交付质量反馈·推理档位纠偏（on/off/status）', handler: makeToggle('gear') },
        { name: 'drift', description: '交付质量反馈·语义漂移预警（on/off/status）', handler: makeToggle('drift') },
        { name: 'deliver', description: '交付质量反馈·交付条件校验（on/off/status）', handler: makeToggle('deliver') },
    ];
    for (const definition of definitions)
        ctx.commands.register(definition);
}
/** 从一个（可能是深层嵌套的）JSON 值里收集 token 原料：键名 + 字符串值。 */
function tokensFromValue(value) {
    const tokens = new Set();
    const walk = (current, depth) => {
        if (depth > 4 || current === null || typeof current !== 'object') {
            if (typeof current === 'string') {
                for (const token of extractTokens(current))
                    tokens.add(token);
            }
            return;
        }
        if (Array.isArray(current)) {
            for (const item of current)
                walk(item, depth + 1);
            return;
        }
        for (const [key, item] of Object.entries(current)) {
            tokens.add(key.toLowerCase());
            walk(item, depth + 1);
        }
    };
    walk(value, 0);
    return tokens;
}
//# sourceMappingURL=index.js.map
