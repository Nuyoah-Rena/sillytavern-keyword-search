import { createPresetStore, replaceText } from "./safe-data.js";
import { createRegexStore, REGEX_SCOPES } from "./regex-data.js";

/* 关键词搜索 Keyword Search for SillyTavern
 * 搜索范围：当前预设 / 世界书 / 当前角色卡 / 当前聊天 / 全部角色卡 / 全部聊天
 * 数据访问统一走 SillyTavern.getContext()，跨版本相对稳定。
 */

const EXT_ID = 'keyword-search';
const ctx = () => SillyTavern.getContext();
const presetStore = createPresetStore({ getContext: ctx });
const regexStore = createRegexStore({ getContext: ctx, presetStore });

/* ============================================================
 * 持久化存储（历史记录 / 上次搜索状态，存进酒馆扩展设置）
 * ========================================================== */

const HISTORY_MAX = 10;

function getStore() {
    const c = ctx();
    const root = c.extensionSettings || c.extension_settings;
    if (!root) return null;
    if (!root[EXT_ID]) root[EXT_ID] = {};
    return root[EXT_ID];
}

function saveStore() {
    try {
        const save = ctx().saveSettingsDebounced;
        if (typeof save === 'function') save();
    } catch (e) { /* ignore */ }
}

function getHistory() {
    const s = getStore();
    return (s && Array.isArray(s.history)) ? s.history : [];
}

function addHistory(q) {
    const s = getStore();
    if (!s) return;
    let h = Array.isArray(s.history) ? s.history.filter(x => x !== q) : [];
    h.unshift(q);
    s.history = h.slice(0, HISTORY_MAX);
    saveStore();
}

function removeHistory(q) {
    const s = getStore();
    if (!s) return;
    s.history = (s.history || []).filter(x => x !== q);
    saveStore();
}

function clearHistory() {
    const s = getStore();
    if (!s) return;
    s.history = [];
    saveStore();
}

function saveLastState(query, scopes, opts) {
    const s = getStore();
    if (!s) return;
    s.last = { query, scopes, opts };
    saveStore();
}

function getLastState() {
    const s = getStore();
    return s ? s.last : null;
}

// 上次搜索结果（仅本会话内存，不持久化——结果可能过时且体积大）
let kwLastGroups = null;
let kwLastQuery = '';
let kwLastOpts = { caseSensitive: false, regex: false };

/* ============================================================
 * 数据访问层（多路探测 + 降级）
 * 字段名各版本偶有差异，跑不出来时按 F12 里 SillyTavern.getContext()
 * 看到的真实字段名微调下面几行即可。
 * ========================================================== */

// 当前对话补全预设的条目（Prompt Manager 的 prompts 数组）
function getPresetPrompts() {
    const c = ctx();
    const oai = c.chatCompletionSettings || (typeof window !== 'undefined' && window.oai_settings) || c.oai_settings;
    if (oai && Array.isArray(oai.prompts)) return oai.prompts;
    console.warn(`[${EXT_ID}] 没找到预设 prompts，请检查 getContext().chatCompletionSettings`);
    return [];
}

// 取对话补全预设管理器
function getOpenAIPresetManager() {
    const c = ctx();
    if (typeof c.getPresetManager !== 'function') return null;
    try { return c.getPresetManager('openai') || c.getPresetManager(); }
    catch (e) { try { return c.getPresetManager(); } catch (e2) { return null; } }
}

// 解析预设的 prompt_order，生成 identifier -> 是否开启 映射表
function buildPresetEnabledMap(presetObj, activeOrder) {
    let order = Array.isArray(activeOrder) ? activeOrder : null;
    if (!order && presetObj && Array.isArray(presetObj.prompt_order) && presetObj.prompt_order.length) {
        const list = presetObj.prompt_order;
        const pick = list.find(x => x && Number(x.character_id) === 100001 && Array.isArray(x.order))
            || list.find(x => x && Number(x.character_id) === 100000 && Array.isArray(x.order))
            || list.slice().reverse().find(x => x && Array.isArray(x.order));
        if (pick) order = pick.order;
    }
    if (!order || !order.length) return null;
    const map = new Map();
    for (const entry of order) {
        if (entry && entry.identifier != null) map.set(entry.identifier, Boolean(entry.enabled));
    }
    return map.size ? map : null;
}

async function getCurrentPresetEnabledMap() {
    const c = ctx();
    const oai = c.chatCompletionSettings || (typeof window !== 'undefined' && window.oai_settings) || c.oai_settings;
    try {
        const mod = await import('/scripts/openai.js');
        const pm = mod && mod.promptManager;
        if (pm && typeof pm.getPromptOrderForCharacter === 'function') {
            const order = pm.getPromptOrderForCharacter(pm.activeCharacter);
            const map = buildPresetEnabledMap(oai, order);
            if (map) return map;
        }
    } catch (e) { /* ignore */ }
    return buildPresetEnabledMap(oai, null);
}

function isPresetPromptDisabled(p, enabledMap) {
    if (!p) return false;
    if (enabledMap && p.identifier != null) {
        if (enabledMap.has(p.identifier)) return !enabledMap.get(p.identifier);
        return true;
    }
    return p.enabled === false;
}

// 全部预设的条目（只读，不切换预设）
function getAllPresetItems() {
    const pm = getOpenAIPresetManager();
    if (!pm || typeof pm.getAllPresets !== 'function' || typeof pm.getCompletionPresetByName !== 'function') {
        console.warn(`[${EXT_ID}] 预设管理器不可用，无法搜索全部预设`);
        return [];
    }
    const names = pm.getAllPresets() || [];
    const cur = (typeof pm.getSelectedPresetName === 'function') ? pm.getSelectedPresetName() : null;
    const out = [];
    for (const name of names) {
        let preset;
        try { preset = pm.getCompletionPresetByName(name); } catch (e) { preset = null; }
        const enabledMap = buildPresetEnabledMap(preset, null);
        const prompts = (preset && Array.isArray(preset.prompts)) ? preset.prompts : [];
        for (const p of prompts) {
            if (!p || p.marker || !p.content) continue;
            out.push({
                title: `${name} · ${p.name || p.identifier || '(未命名条目)'}`,
                content: `${p.content}`,
                disabled: isPresetPromptDisabled(p, enabledMap),
                jump: { type: 'presetAll', preset: name, identifier: p.identifier, name: p.name, isCurrent: name === cur },
            });
        }
    }
    return out;
}

// 全部世界书条目（遍历所有 lorebook）
async function getWorldInfoEntries() {
    const c = ctx();
    const names = getAllWorldNames();
    const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
    const out = [];
    if (!loader || !names.length) {
        if (!loader) console.warn(`[${EXT_ID}] 没找到 loadWorldInfo，世界书搜索不可用`);
        return out;
    }
    for (const name of names) {
        const items = await getWorldInfoEntriesForBook(name);
        out.push(...items);
    }
    return out;
}

function getAllWorldNames() {
    const c = ctx();
    return (typeof c.getWorldInfoNames === 'function' ? c.getWorldInfoNames() : null)
        || c.world_names || (typeof window !== 'undefined' && window.world_names) || [];
}

// 读取单本世界书的条目
async function getWorldInfoEntriesForBook(name) {
    const c = ctx();
    const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
    const out = [];
    if (!loader || !name) return out;
    try {
        const data = await loader(name);
        const entries = (data && data.entries) ? data.entries : {};
        for (const uid of Object.keys(entries)) {
            const e = entries[uid];
            const keys = [].concat(e.key || [], e.keysecondary || []);
            const title = e.comment || (keys.length ? keys.join(', ') : `#${uid}`);
            out.push({ title: `${name} · ${title}`, content: `${e.content || ''}`, keysText: keys.filter(Boolean).join(', '), disabled: Boolean(e.disable), jump: { type: 'wi', book: name, uid } });
        }
    } catch (err) {
        console.warn(`[${EXT_ID}] 世界书读取失败: ${name}`, err);
    }
    return out;
}

// 世界书编辑器里当前打开的书名（用作「指定世界书」的默认选项）
function getCurrentWorldBookName() {
    const sel = document.getElementById('world_editor_select');
    if (sel && sel.selectedIndex >= 0) {
        const opt = sel.options[sel.selectedIndex];
        const txt = opt ? `${opt.textContent}`.trim() : '';
        if (txt && !/^-{2,}|请选择|^none$/i.test(txt)) return txt;
    }
    return null;
}

// 把一个角色对象拆成可搜索的字段。withJump=true 时附带跳转信息（仅当前角色用）
function characterToItems(ch, withJump) {
    if (!ch) return [];
    const d = ch.data || {};
    const fields = [
        ['description', '描述 description', ch.description ?? d.description],
        ['personality', '性格 personality', ch.personality ?? d.personality],
        ['scenario', '场景 scenario', ch.scenario ?? d.scenario],
        ['first_mes', '开场白 first_mes', ch.first_mes ?? d.first_mes],
        ['mes_example', '对话示例 mes_example', ch.mes_example ?? d.mes_example],
        ['creator_notes', '创作笔记 creator_notes', d.creator_notes],
        ['system_prompt', '系统提示 system_prompt', d.system_prompt],
        ['post_history', '历史后指令 post_history', d.post_history_instructions],
    ];
    const out = fields
        .filter(([, , v]) => v && `${v}`.trim())
        .map(([key, label, v]) => {
            const item = { title: `${ch.name} · ${label}`, content: `${v}` };
            if (withJump) item.jump = { type: 'char', field: key };
            return item;
        });
    // 备用开场白（alternate greetings）
    const alts = Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [];
    alts.forEach((g, i) => {
        if (g && `${g}`.trim()) out.push({ title: `${ch.name} · 备用开场白 #${i + 1}`, content: `${g}` });
    });
    return out;
}

// 当前角色卡
function getCharacterFields() {
    const c = ctx();
    return characterToItems(c.characters && c.characters[c.characterId], true);
}

// 该角色绑定的世界书条目（内嵌 character_book + data.extensions.world + charLore 附加书）
async function getCharBoundWorldItems(ch) {
    if (!ch) return [];
    const c = ctx();
    const out = [];
    const bookNames = new Set();
    const d = ch.data || {};
    if (d.extensions && d.extensions.world) bookNames.add(d.extensions.world);
    try {
        const wiMod = await import('/scripts/world-info.js');
        const fileName = `${ch.avatar || ''}`.replace(/\.[^.]+$/, '');
        const lore = (wiMod && wiMod.world_info && Array.isArray(wiMod.world_info.charLore))
            ? wiMod.world_info.charLore.find(x => x.name === fileName) : null;
        if (lore && Array.isArray(lore.extraBooks)) lore.extraBooks.forEach(n => bookNames.add(n));
    } catch (e) { console.warn(`[${EXT_ID}] 读取 charLore 失败`, e); }
    // 命名世界书（可跳转）
    const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
    if (loader) {
        for (const name of bookNames) {
            try {
                const data = await loader(name);
                const entries = (data && data.entries) ? data.entries : {};
                for (const uid of Object.keys(entries)) {
                    const e = entries[uid];
                    const keys = [].concat(e.key || [], e.keysecondary || []);
                    const title = e.comment || (keys.length ? keys.join(', ') : `#${uid}`);
                    out.push({ title: `${name} · ${title}`, content: `${e.content || ''}`, keysText: keys.filter(Boolean).join(', '), disabled: Boolean(e.disable), jump: { type: 'wi', book: name, uid } });
                }
            } catch (e) { console.warn(`[${EXT_ID}] 角色世界书读取失败: ${name}`, e); }
        }
    }
    // 内嵌 character_book（无独立世界书可跳，仅展示）
    const emb = d.character_book && d.character_book.entries;
    if (emb) {
        const list = Array.isArray(emb) ? emb : Object.values(emb);
        for (const e of list) {
            if (!e) continue;
            const keys = [].concat(e.keys || e.key || []);
            const title = e.comment || (keys.length ? keys.join(', ') : '(内嵌条目)');
            out.push({ title: `内嵌 · ${title}`, content: `${e.content || ''}`, keysText: keys.filter(Boolean).join(', '), disabled: Boolean(e.disable || e.enabled === false) });
        }
    }
    return out;
}

/* ============================================================
 * 聊天标签提取 / 扫描 / 简繁转换辅助
 * ========================================================== */

const CHAT_HTML_TAGS = new Set([
    'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo', 'blockquote',
    'body', 'br', 'button', 'canvas', 'caption', 'cite', 'code', 'col', 'colgroup', 'data', 'datalist',
    'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed', 'fieldset', 'figcaption',
    'figure', 'font', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hr',
    'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label', 'legend', 'li', 'link', 'main', 'map',
    'mark', 'meta', 'meter', 'nav', 'noscript', 'object', 'ol', 'optgroup', 'option', 'output', 'p',
    'param', 'picture', 'pre', 'progress', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'script', 'section',
    'select', 'slot', 'small', 'source', 'span', 'strike', 'strong', 'style', 'sub', 'summary', 'sup',
    'svg', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'time', 'title',
    'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr', 'center',
]);

function normalizeChatTagName(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const text = raw.trim().replace(/^<\/?/, '').replace(/\/?\s*>$/, '').trim();
    const m = text.match(/^([\u4e00-\u9fa5a-zA-Z0-9_\-.]+)/);
    if (!m) return null;
    const tag = m[1].trim();
    if (!tag || CHAT_HTML_TAGS.has(tag.toLowerCase())) return null;
    return tag;
}

function parseChatTagRegex(str) {
    const m = `${str || ''}`.trim().match(/^\/(.+)\/([a-z]*)$/);
    if (!m) return null;
    try {
        const flags = m[2].includes('g') ? m[2] : (m[2] + 'g');
        return new RegExp(m[1], flags);
    } catch (e) { return null; }
}

function buildChatTagExtractor(tags) {
    const list = Array.isArray(tags) ? tags.map(t => `${t}`.trim()).filter(Boolean) : [];
    if (!list.length) return null;
    const safeTags = [];
    const customRegexes = [];
    for (const raw of list) {
        const rx = parseChatTagRegex(raw);
        if (rx) { customRegexes.push(rx); continue; }
        const clean = raw.replace(/^<\/?/, '').replace(/\/?\s*>$/, '').trim();
        if (clean) safeTags.push(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    }
    const tagRe = safeTags.length
        ? new RegExp(`<(${safeTags.join('|')})(?:\\s[^<>]*)?>([\\s\\S]*?)<\\/\\1>`, 'gi')
        : null;
    if (!tagRe && !customRegexes.length) return null;
    return (text, isUser) => {
        const raw = `${text || ''}`;
        let parts = [];
        if (tagRe) {
            tagRe.lastIndex = 0;
            let m;
            while ((m = tagRe.exec(raw)) !== null) {
                if (m[2]) parts.push(m[2]);
            }
        }
        for (const rx of customRegexes) {
            rx.lastIndex = 0;
            let m;
            while ((m = rx.exec(raw)) !== null) {
                const seg = m.length > 1 ? m[1] : m[0];
                if (seg) parts.push(seg);
                if (m.index === rx.lastIndex) rx.lastIndex++;
            }
        }
        if (parts.length) return parts.join('\n');
        // 勾选了「用户发言」时，用户楼层通常不带正文标签，兜底搜索用户原话
        return isUser ? raw : '';
    };
}

function scanCurrentChatTags() {
    const chat = (ctx().chat || []);
    const stats = {};
    const tokenRe = /<\/?([\u4e00-\u9fa5a-zA-Z0-9_\-.]+)(?:\s[^<>]*)?>/g;
    for (const m of chat) {
        const mes = m && m.mes ? `${m.mes}` : '';
        if (!mes) continue;
        tokenRe.lastIndex = 0;
        let hit;
        while ((hit = tokenRe.exec(mes)) !== null) {
            const name = normalizeChatTagName(hit[1]);
            if (!name) continue;
            const k = name.toLowerCase();
            if (!stats[k]) stats[k] = { name, count: 0 };
            stats[k].count++;
        }
    }
    return Object.values(stats)
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'))
        .map(x => x.name);
}

// 按需懒加载 OpenCC-js（仅当取消勾选「区分简繁体」时才加载一次）
let kwStConverter = null;
let kwStLoading = null;

function loadScriptWithTimeout(src, timeout = 7000) {
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        let done = false;
        const timer = setTimeout(() => {
            if (done) return;
            done = true; s.remove(); reject(new Error('timeout'));
        }, timeout);
        s.src = src;
        s.async = true;
        s.onload = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
        s.onerror = () => { if (!done) { done = true; clearTimeout(timer); s.remove(); reject(new Error('load error')); } };
        document.head.appendChild(s);
    });
}

async function ensureStConverter(onProgress) {
    if (kwStConverter) return kwStConverter;
    if (kwStLoading) return kwStLoading;
    kwStLoading = (async () => {
        if (typeof window.OpenCC === 'undefined') {
            onProgress && onProgress('首次加载简繁词库…');
            const urls = [
                'https://cdn.jsdelivr.net/npm/opencc-js@1.0.5/dist/umd/t2cn.js',
                'https://unpkg.com/opencc-js@1.0.5/dist/umd/t2cn.js',
                'https://cdn.jsdelivr.net/npm/opencc-js@1.0.5/dist/umd/full.js',
            ];
            let loaded = false;
            for (const url of urls) {
                try {
                    await loadScriptWithTimeout(url);
                    if (typeof window.OpenCC !== 'undefined') { loaded = true; break; }
                } catch (e) { /* try next */ }
            }
            if (!loaded) return null;
        }
        const fns = [];
        for (const from of ['hk', 'tw', 't']) {
            try {
                const fn = window.OpenCC.Converter({ from, to: 'cn' });
                if (typeof fn === 'function') fns.push(fn);
            } catch (e) { /* ignore */ }
        }
        if (!fns.length) return null;
        kwStConverter = (text) => {
            let out = `${text || ''}`;
            for (const fn of fns) out = fn(out);
            return out;
        };
        return kwStConverter;
    })();
    try { return await kwStLoading; }
    finally { kwStLoading = null; }
}

function filterChatMessageContent(mes, isUser, chatOpts, extractor) {
    if (!mes || !`${mes}`.trim()) return '';
    if (isUser && chatOpts && chatOpts.includeUser === false) return '';
    if (extractor) return extractor(mes, isUser);
    return `${mes}`;
}

// 提取某楼层中「除当前显示版本之外」的所有历史 Swipe
function getOtherSwipes(m, activeRaw) {
    if (!m || !Array.isArray(m.swipes) || m.swipes.length <= 1) return [];
    const total = m.swipes.length;
    const activeIdx = (typeof m.swipe_id === 'number' && m.swipe_id >= 0 && m.swipe_id < total)
        ? m.swipe_id
        : m.swipes.indexOf(activeRaw);
    const out = [];
    for (let sIdx = 0; sIdx < total; sIdx++) {
        if (sIdx === activeIdx) continue;
        const text = typeof m.swipes[sIdx] === 'string' ? m.swipes[sIdx] : '';
        if (text.trim()) out.push({ sIdx, total, text });
    }
    return out;
}

// 该角色的全部聊天存档（支持标签 / 用户发言 / 历史 Swipe）
async function getCharacterChatItems(ch, chatOpts = {}) {
    if (!ch || !ch.avatar) return [];
    const c = ctx();
    const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : {};
    const extractor = buildChatTagExtractor(chatOpts.tags);
    const out = [];
    try {
        const listResp = await fetch('/api/characters/chats', { method: 'POST', headers, body: JSON.stringify({ avatar_url: ch.avatar }) });
        if (listResp.ok) {
            const data = await listResp.json();
            const files = (data && data.error) ? [] : Object.values(data);
            await Promise.all(files.map(async (f) => {
                const fileName = `${f.file_name}`.replace(/\.jsonl$/, '');
                try {
                    const r = await fetch('/api/chats/get', { method: 'POST', headers, cache: 'no-cache', body: JSON.stringify({ ch_name: ch.name, file_name: fileName, avatar_url: ch.avatar }) });
                    if (r.ok) {
                        const arr = await r.json();
                        const list = Array.isArray(arr) ? arr.slice() : [];
                        if (list.length) list.shift();
                        list.forEach((m, i) => {
                            const isUser = Boolean(m && m.is_user);
                            const who = isUser ? (c.name1 || 'You') : (m.name || ch.name);
                            const rawMes = m && m.mes ? `${m.mes}` : '';
                            const mes = filterChatMessageContent(rawMes, isUser, chatOpts, extractor);
                            if (mes.trim()) {
                                out.push({
                                    title: `${fileName} · #${i} ${who}`,
                                    content: mes,
                                    chatGroup: fileName,
                                    jump: { type: 'chatfile', file: fileName, mesid: i },
                                });
                            }
                            if (chatOpts.includeSwipes) {
                                for (const sw of getOtherSwipes(m, rawMes)) {
                                    const swText = filterChatMessageContent(sw.text, isUser, chatOpts, extractor);
                                    if (!swText.trim()) continue;
                                    out.push({
                                        title: `${fileName} · #${i} ${who} [Swipe ${sw.sIdx + 1}/${sw.total}]`,
                                        content: swText,
                                        chatGroup: fileName,
                                        jump: {
                                            type: 'chatSwipe',
                                            file: fileName,
                                            mesid: i,
                                            swipeIdx: sw.sIdx,
                                            swipeTotal: sw.total,
                                            who,
                                            previewText: swText,
                                        },
                                    });
                                }
                            }
                        });
                    }
                } catch (e) { console.warn(`[${EXT_ID}] 取该角色聊天失败`, fileName, e); }
            }));
        }
    } catch (e) { console.warn(`[${EXT_ID}] 列该角色聊天失败`, e); }
    return out;
}

// 全部角色卡（浅加载的角色需先 unshallow 才有正文）
async function getAllCharacterFields(onProgress) {
    const c = ctx();
    const chars = c.characters || [];
    const out = [];
    for (let i = 0; i < chars.length; i++) {
        try {
            if (chars[i] && chars[i].shallow && typeof c.unshallowCharacter === 'function') {
                await c.unshallowCharacter(i);
            }
        } catch (e) {
            console.warn(`[${EXT_ID}] 角色卡加载失败 #${i}`, e);
        }
        out.push(...characterToItems(c.characters[i]));
        onProgress && onProgress(i + 1, chars.length);
    }
    return out;
}

// 当前聊天记录（支持标签筛选 + 用户发言过滤 + 历史 Swipe）
function getChatMessages(chatOpts = {}) {
    const c = ctx();
    const chat = c.chat || [];
    const extractor = buildChatTagExtractor(chatOpts.tags);
    const out = [];
    chat.forEach((m, i) => {
        const isUser = Boolean(m && m.is_user);
        const who = isUser ? (c.name1 || 'You') : (m.name || 'Char');
        const rawMes = m && m.mes ? `${m.mes}` : '';
        const mes = filterChatMessageContent(rawMes, isUser, chatOpts, extractor);
        if (mes.trim()) {
            out.push({
                title: `#${i} ${who}`,
                content: mes,
                jump: { type: 'chat', mesid: i },
            });
        }
        if (chatOpts.includeSwipes) {
            for (const sw of getOtherSwipes(m, rawMes)) {
                const swText = filterChatMessageContent(sw.text, isUser, chatOpts, extractor);
                if (!swText.trim()) continue;
                out.push({
                    title: `#${i} ${who} [Swipe ${sw.sIdx + 1}/${sw.total}]`,
                    content: swText,
                    jump: {
                        type: 'chatSwipe',
                        mesid: i,
                        swipeIdx: sw.sIdx,
                        swipeTotal: sw.total,
                        who,
                        previewText: swText,
                    },
                });
            }
        }
    });
    return out;
}

// 全部聊天记录（按角色/存档分楼层返回，支持历史 Swipe）
async function getAllChatItems(onProgress, chatOpts = {}) {
    const c = ctx();
    const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : {};
    const chars = c.characters || [];
    const groups = c.groups || [];
    const total = chars.length + groups.length;
    const extractor = buildChatTagExtractor(chatOpts.tags);
    let done = 0;
    const out = [];

    for (let chIndex = 0; chIndex < chars.length; chIndex++) {
        const ch = chars[chIndex];
        if (ch && ch.avatar) {
            try {
                const listResp = await fetch('/api/characters/chats', {
                    method: 'POST', headers,
                    body: JSON.stringify({ avatar_url: ch.avatar }),
                });
                if (listResp.ok) {
                    const data = await listResp.json();
                    const files = (data && data.error) ? [] : Object.values(data);
                    await Promise.all(files.map(async (f) => {
                        const fileName = `${f.file_name}`.replace(/\.jsonl$/, '');
                        try {
                            const r = await fetch('/api/chats/get', {
                                method: 'POST', headers, cache: 'no-cache',
                                body: JSON.stringify({ ch_name: ch.name, file_name: fileName, avatar_url: ch.avatar }),
                            });
                            if (r.ok) {
                                const arr = await r.json();
                                const list = Array.isArray(arr) ? arr.slice() : [];
                                if (list.length) list.shift();
                                const groupLabel = `${ch.name} · ${fileName}`;
                                list.forEach((m, i) => {
                                    const isUser = Boolean(m && m.is_user);
                                    const who = isUser ? (c.name1 || 'You') : (m.name || ch.name);
                                    const rawMes = m && m.mes ? `${m.mes}` : '';
                                    const mes = filterChatMessageContent(rawMes, isUser, chatOpts, extractor);
                                    if (mes.trim()) {
                                        out.push({
                                            title: `${groupLabel} · #${i} ${who}`,
                                            content: mes,
                                            chatGroup: groupLabel,
                                            jump: {
                                                type: 'chatAllFloor',
                                                isGroup: false,
                                                chIndex,
                                                avatar: ch.avatar,
                                                chName: ch.name,
                                                file: fileName,
                                                mesid: i,
                                                who,
                                                previewText: mes,
                                            },
                                        });
                                    }
                                    if (chatOpts.includeSwipes) {
                                        for (const sw of getOtherSwipes(m, rawMes)) {
                                            const swText = filterChatMessageContent(sw.text, isUser, chatOpts, extractor);
                                            if (!swText.trim()) continue;
                                            out.push({
                                                title: `${groupLabel} · #${i} ${who} [Swipe ${sw.sIdx + 1}/${sw.total}]`,
                                                content: swText,
                                                chatGroup: groupLabel,
                                                jump: {
                                                    type: 'chatAllFloor',
                                                    isGroup: false,
                                                    chIndex,
                                                    avatar: ch.avatar,
                                                    chName: ch.name,
                                                    file: fileName,
                                                    mesid: i,
                                                    swipeIdx: sw.sIdx,
                                                    swipeTotal: sw.total,
                                                    who,
                                                    previewText: swText,
                                                },
                                            });
                                        }
                                    }
                                });
                            }
                        } catch (e) { console.warn(`[${EXT_ID}] 取聊天失败`, ch.name, fileName, e); }
                    }));
                }
            } catch (e) { console.warn(`[${EXT_ID}] 列聊天失败`, ch.name, e); }
        }
        onProgress && onProgress(++done, total);
    }

    for (const g of groups) {
        const files = Array.isArray(g.chats) ? g.chats : [];
        await Promise.all(files.map(async (fileName) => {
            try {
                const r = await fetch('/api/chats/group/get', {
                    method: 'POST', headers, cache: 'no-cache',
                    body: JSON.stringify({ id: fileName }),
                });
                if (r.ok) {
                    const arr = await r.json();
                    const list = Array.isArray(arr) ? arr.slice() : [];
                    const groupLabel = `[群] ${g.name} · ${fileName}`;
                    list.forEach((m, i) => {
                        const isUser = Boolean(m && m.is_user);
                        const who = isUser ? (c.name1 || 'You') : (m.name || g.name);
                        const rawMes = m && m.mes ? `${m.mes}` : '';
                        const mes = filterChatMessageContent(rawMes, isUser, chatOpts, extractor);
                        if (mes.trim()) {
                            out.push({
                                title: `${groupLabel} · #${i} ${who}`,
                                content: mes,
                                chatGroup: groupLabel,
                                jump: {
                                    type: 'chatAllFloor',
                                    isGroup: true,
                                    groupId: g.id,
                                    groupName: g.name,
                                    file: fileName,
                                    mesid: i,
                                    who,
                                    previewText: mes,
                                },
                            });
                        }
                        if (chatOpts.includeSwipes) {
                            for (const sw of getOtherSwipes(m, rawMes)) {
                                const swText = filterChatMessageContent(sw.text, isUser, chatOpts, extractor);
                                if (!swText.trim()) continue;
                                out.push({
                                    title: `${groupLabel} · #${i} ${who} [Swipe ${sw.sIdx + 1}/${sw.total}]`,
                                    content: swText,
                                    chatGroup: groupLabel,
                                    jump: {
                                        type: 'chatAllFloor',
                                        isGroup: true,
                                        groupId: g.id,
                                        groupName: g.name,
                                        file: fileName,
                                        mesid: i,
                                        swipeIdx: sw.sIdx,
                                        swipeTotal: sw.total,
                                        who,
                                        previewText: swText,
                                    },
                                });
                            }
                        }
                    });
                }
            } catch (e) { console.warn(`[${EXT_ID}] 取群聊失败`, g.name, fileName, e); }
        }));
        onProgress && onProgress(++done, total);
    }
    return out;
}

/* ============================================================
 * 搜索引擎
 * ========================================================== */

function buildRegex(query, { caseSensitive, regex }) {
    const flags = caseSensitive ? 'g' : 'gi';
    if (regex) return new RegExp(query, flags);
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, flags);
}

function scan(items, query, opts) {
    const useSt = Boolean(opts && opts.stFold && typeof kwStConverter === 'function');
    const effQuery = useSt ? kwStConverter(query) : query;
    let re;
    try { re = buildRegex(effQuery, opts || {}); }
    catch (e) { throw new Error('正则表达式无效: ' + e.message); }

    const results = [];
    let total = 0;
    for (const item of items) {
        const rawText = item.content || '';
        const text = useSt ? kwStConverter(rawText) : rawText;
        const displayText = (useSt && text.length === rawText.length) ? rawText : text;
        re.lastIndex = 0;
        let m, count = 0;
        const snippets = [];
        while ((m = re.exec(text)) !== null) {
            count++;
            if (m.index === re.lastIndex) re.lastIndex++;
            if (snippets.length < 3) {
                const s = Math.max(0, m.index - 40);
                const e = Math.min(displayText.length, m.index + m[0].length + 40);
                snippets.push({
                    before: displayText.slice(s, m.index),
                    match: displayText.slice(m.index, m.index + m[0].length),
                    after: displayText.slice(m.index + m[0].length, e),
                    truncStart: s > 0,
                    truncEnd: e < displayText.length,
                });
            }
        }
        if (count > 0) {
            total += count;
            const jump = item.jump ? (useSt ? { ...item.jump, stFold: true } : item.jump) : undefined;
            results.push({ title: item.title, count, snippets, jump, chatGroup: item.chatGroup, disabled: Boolean(item.disabled), content: rawText, stFold: useSt });
        }
    }
    results.sort((a, b) => b.count - a.count);
    return { results, total };
}

async function runSearch(query, scopes, opts, onProgress) {
    const groups = [];
    const toKeyItems = (list) => list
        .filter(it => it && it.keysText)
        .map(it => ({
            title: it.title,
            content: it.keysText,
            disabled: Boolean(it.disabled),
            jump: it.jump ? { ...it.jump, focusKey: true } : undefined,
        }));

    const chatOpts = {
        tags: Array.isArray(opts && opts.chatTags) ? opts.chatTags : [],
        includeUser: !(opts && opts.chatIncludeUser === false),
        includeSwipes: Boolean(opts && opts.chatIncludeSwipes),
    };
    const needChatScope = Boolean(scopes.chat || scopes.chatAll || scopes.char);
    let chatScanOpts = opts;
    if (needChatScope && opts && opts.chatCaseST === false) {
        const conv = await ensureStConverter(onProgress);
        if (conv) chatScanOpts = { ...opts, stFold: true };
        else kwToast('简繁转换词库加载失败（网络受限），本次按原字搜索', 'warning');
    }

    if (scopes.preset) {
        const presetEnabledMap = await getCurrentPresetEnabledMap();
        const allPrompts = getPresetPrompts().map((p, i) => ({ p, i })).filter(({ p }) => p && !p.marker);
        const items = allPrompts
            .filter(({ p }) => p.content)
            .map(({ p, i }) => ({
                title: p.name || p.identifier || '(未命名条目)',
                content: `${p.content}`,
                disabled: isPresetPromptDisabled(p, presetEnabledMap),
                jump: { type: 'preset', identifier: p.identifier, name: p.name, idx: i },
            }));
        groups.push({ label: '当前预设', icon: 'fa-sliders', cat: 'preset', ...scan(items, query, opts) });
        const nameItems = allPrompts
            .filter(({ p }) => p.name)
            .map(({ p, i }) => ({
                title: `${p.name}`,
                content: `${p.name}`,
                disabled: isPresetPromptDisabled(p, presetEnabledMap),
                jump: { type: 'preset', identifier: p.identifier, name: p.name, idx: i },
            }));
        groups.push({ label: '当前预设 · 条目名', icon: 'fa-tag', cat: 'presetName', ...scan(nameItems, query, opts) });
    }
    const regexGroups = await regexStore.collect(scopes);
    for (const group of regexGroups) {
        const items = group.items.map(target => ({ title: target.title + (target.disabled ? ' · 已停用' : ''), content: target.text, jump: { type: 'regexReplacement', target } }));
        groups.push({ label: `${group.label} · ${group.ownerLabel} · 替换为`, icon: group.icon, cat: 'regex', ...scan(items, query, opts) });
    }
    if (scopes.world) {
        onProgress && onProgress('读取世界书…');
        const items = await getWorldInfoEntries();
        groups.push({ label: '世界书', icon: 'fa-book', cat: 'wi', ...scan(items, query, opts) });
        groups.push({ label: '世界书 · 触发词', icon: 'fa-key', cat: 'wiKey', ...scan(toKeyItems(items), query, opts) });
    }
    if (scopes.worldOne && scopes.worldOneBook) {
        onProgress && onProgress('读取指定世界书…');
        const items = await getWorldInfoEntriesForBook(scopes.worldOneBook);
        groups.push({ label: `指定世界书：${scopes.worldOneBook}`, icon: 'fa-book-bookmark', cat: 'wi', ...scan(items, query, opts) });
        groups.push({ label: `指定世界书：${scopes.worldOneBook} · 触发词`, icon: 'fa-key', cat: 'wiKey', ...scan(toKeyItems(items), query, opts) });
    }
    if (scopes.char) {
        const cc = ctx();
        const ch = (cc.characters || [])[cc.characterId];
        groups.push({ label: '当前角色卡', icon: 'fa-user', cat: 'char', ...scan(getCharacterFields(), query, opts) });
        onProgress && onProgress('读取角色世界书…');
        const wItems = await getCharBoundWorldItems(ch);
        if (wItems.length) {
            groups.push({ label: '角色世界书', icon: 'fa-book', cat: 'wi', ...scan(wItems, query, opts) });
            groups.push({ label: '角色世界书 · 触发词', icon: 'fa-key', cat: 'wiKey', ...scan(toKeyItems(wItems), query, opts) });
        }
        onProgress && onProgress('扫描该角色聊天…');
        const cItems = await getCharacterChatItems(ch, chatOpts);
        if (cItems.length) groups.push({ label: '该角色聊天', icon: 'fa-comments', cat: 'chat', groupByChat: true, ...scan(cItems, query, chatScanOpts) });
    }
    if (scopes.charAll) {
        const items = await getAllCharacterFields((d, t) => onProgress && onProgress(`加载角色卡 ${d}/${t}`));
        groups.push({ label: '全部角色卡', icon: 'fa-users', cat: 'char', ...scan(items, query, opts) });
    }
    if (scopes.chat) {
        groups.push({ label: '当前聊天', icon: 'fa-comment', cat: 'chat', ...scan(getChatMessages(chatOpts), query, chatScanOpts) });
    }
    if (scopes.chatAll) {
        const items = await getAllChatItems((d, t) => onProgress && onProgress(`扫描聊天 ${d}/${t}`), chatOpts);
        groups.push({ label: '全部聊天', icon: 'fa-comments', cat: 'chat', groupByChat: true, ...scan(items, query, chatScanOpts) });
    }
    if (scopes.presetAll) {
        onProgress && onProgress('读取全部预设…');
        groups.push({ label: '全部预设', icon: 'fa-layer-group', cat: 'preset', ...scan(getAllPresetItems(), query, opts) });
        const pm = getOpenAIPresetManager();
        if (pm && typeof pm.getAllPresets === 'function' && typeof pm.getCompletionPresetByName === 'function') {
            const names = pm.getAllPresets() || [];
            const cur = (typeof pm.getSelectedPresetName === 'function') ? pm.getSelectedPresetName() : null;
            const nameItems = [];
            for (const presetName of names) {
                let preset;
                try { preset = pm.getCompletionPresetByName(presetName); } catch (e) { preset = null; }
                const enabledMap = buildPresetEnabledMap(preset, null);
                const prompts = (preset && Array.isArray(preset.prompts)) ? preset.prompts : [];
                for (const p of prompts) {
                    if (!p || p.marker || !p.name) continue;
                    nameItems.push({
                        title: `${presetName} · ${p.name}`,
                        content: `${p.name}`,
                        disabled: isPresetPromptDisabled(p, enabledMap),
                        jump: { type: 'presetAll', preset: presetName, identifier: p.identifier, name: p.name, isCurrent: presetName === cur },
                    });
                }
            }
            groups.push({ label: '全部预设 · 条目名', icon: 'fa-tag', cat: 'presetName', ...scan(nameItems, query, opts) });
        }
    }
    return groups;
}

/* ============================================================
 * UI
 * ========================================================== */

function esc(s) {
    return `${s}`.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* ---------- UI（使用酒馆原生弹窗渲染，移动端更稳） ---------- */

// 可选配色：8 套色系 + 跟随酒馆主题 + 跟随时间
const KW_DEFAULT_THEME = 'mist';

const PANEL_HTML = `
<div class="kwsearch-panel" data-theme="mist">
 <div class="kwsearch-glass">
  <div class="kwsearch-head">
    <div class="kwsearch-title"><span class="kwsearch-ic"><i class="fa-solid fa-magnifying-glass"></i></span>关键词搜索</div>
    <div class="kwsearch-sw">
      <button class="kws-dot" data-t="gold" style="background:linear-gradient(160deg,#fbe6a8,#d4a73c)" title="黑金"></button>
      <button class="kws-dot" data-t="violet" style="background:linear-gradient(160deg,#ecc4ff,#a64dff)" title="粉紫"></button>
      <button class="kws-dot" data-t="crimson" style="background:linear-gradient(135deg,#6db4ff,#ff8aa3)" title="红蓝"></button>
      <button class="kws-dot" data-t="emerald" style="background:linear-gradient(160deg,#9bf0cf,#1fae7e)" title="祖母绿"></button>
      <button class="kws-dot" data-t="ocean" style="background:linear-gradient(160deg,#a6e6fa,#1f93c9)" title="深海"></button>
      <button class="kws-dot" data-t="mist" style="background:linear-gradient(160deg,#fbfcff,#aeb8e0)" title="月白"></button>
      <button class="kws-dot" data-t="sakura" style="background:linear-gradient(160deg,#ffe1ec,#f3a8c4)" title="樱粉"></button>
      <button class="kws-dot" data-t="sunset" style="background:linear-gradient(160deg,#ffd9b3,#f2884b)" title="落日"></button>
      <button class="kws-dot kws-special" data-t="follow" title="跟随酒馆主题"><i class="fa-solid fa-palette"></i></button>
      <button class="kws-dot kws-time" data-t="auto" title="跟随时间"><i class="fa-solid fa-sun"></i></button>
      <button class="kws-close" title="关闭"><i class="fa-solid fa-xmark"></i></button>
    </div>
  </div>
  <input type="text" class="kws-input" placeholder="输入关键词，例如：女性向" />
  <div class="kwsearch-history"></div>
  <div class="kwsearch-scopes">
    <label><input type="checkbox" data-scope="preset"> 当前预设</label>
    <label><input type="checkbox" data-scope="world"> 世界书</label>
    <label><input type="checkbox" data-scope="worldOne"> 指定世界书</label>
    <label><input type="checkbox" data-scope="char"> 当前角色卡</label>
    <label><input type="checkbox" data-scope="chat"> 当前聊天</label>
    <button type="button" class="kws-more-regex" aria-expanded="false" title="搜索正则脚本的替换为内容"><i class="fa-solid fa-code"></i> 正则脚本 <i class="fa-solid fa-chevron-down"></i></button>
    <button class="kws-more-scopes" title="全局范围（需扫描磁盘，较慢）">全局 <i class="fa-solid fa-chevron-down"></i></button>
  </div>
  <section class="kwsearch-regex-scopes" hidden aria-label="正则脚本搜索范围">
    <div class="kwregex-heading"><span><i class="fa-solid fa-code"></i> 正则脚本</span><span class="kwregex-caption">仅搜索「替换为」内容</span></div>
    <div class="kwregex-options">
      <label class="kwregex-option" data-region="global"><input type="checkbox" data-scope="regexGlobal"><span class="kwregex-icon"><i class="fa-solid fa-globe"></i></span><span><b>全局</b><small>全局脚本</small></span></label>
      <label class="kwregex-option" data-region="preset"><input type="checkbox" data-scope="regexPreset"><span class="kwregex-icon"><i class="fa-solid fa-sliders"></i></span><span><b>预设</b><small>当前预设绑定</small></span></label>
      <label class="kwregex-option" data-region="character"><input type="checkbox" data-scope="regexCharacter"><span class="kwregex-icon"><i class="fa-solid fa-user"></i></span><span><b>角色卡</b><small>当前角色绑定</small></span></label>
    </div>
    <p class="kwregex-note"><i class="fa-solid fa-shield-halved"></i> 三类来源独立保存，不改查找表达式、开关或执行顺序。已停用脚本也可搜索。</p>
  </section>
  <div class="kwsearch-worldpick" hidden>
    <i class="fa-solid fa-book"></i>
    <select class="kws-world-pick"></select>
  </div>
  <div class="kwsearch-scopes kwsearch-global" hidden>
    <label><input type="checkbox" data-scope="presetAll"> 全部预设</label>
    <label><input type="checkbox" data-scope="charAll"> 全部角色卡</label>
    <label><input type="checkbox" data-scope="chatAll"> 全部聊天</label>
    <span class="kwsearch-hint">扫描磁盘，较慢</span>
  </div>
  <div class="kwsearch-chatfilter" hidden>
    <div class="kwcf-head">
      <span class="kwcf-title"><i class="fa-solid fa-tags"></i> 聊天筛选</span>
      <div class="kwcf-checks">
        <label><input type="checkbox" class="kws-chat-user" checked> 用户发言</label>
        <label title="取消勾选后同时匹配简体与繁体"><input type="checkbox" class="kws-chat-st"> 区分简繁体</label>
        <label title="同时搜索每楼层的其他 Swipe 备选回复"><input type="checkbox" class="kws-chat-swipes"> 包含Swipe</label>
      </div>
    </div>
    <div class="kwcf-row">
      <input type="text" class="kws-chat-tag-inp" placeholder="限定标签(如 content) 或 /正则/，空格/回车添加" />
      <button type="button" class="kwcf-icon-btn kws-chat-tag-scan" title="扫描当前聊天中的标签"><i class="fa-solid fa-wand-magic-sparkles"></i></button>
      <button type="button" class="kwcf-icon-btn kws-chat-tag-del" title="橡皮擦模式（点击已选标签删除）"><i class="fa-solid fa-eraser"></i></button>
      <button type="button" class="kwcf-icon-btn kws-chat-tag-clear" title="清空已选标签"><i class="fa-solid fa-trash-can"></i></button>
    </div>
    <div class="kwcf-box kws-chat-tags-selected" hidden>
      <span class="kwcf-sub">已选：</span>
      <div class="kwcf-chips kws-chat-selected-list"></div>
    </div>
    <div class="kwcf-box kws-chat-tags-detected" hidden>
      <span class="kwcf-sub">扫描到：</span>
      <div class="kwcf-chips kws-chat-detected-list"></div>
    </div>
  </div>
  <div class="kwsearch-opts">
    <label><input type="checkbox" class="kws-case"> 区分大小写</label>
    <label><input type="checkbox" class="kws-regex"> 正则模式</label>
    <button class="kws-help" title="正则模式说明">?</button>
    <button class="kws-replace-toggle" title="查找替换"><i class="fa-solid fa-right-left"></i> 替换</button>
    <button class="kws-go"><i class="fa-solid fa-magnifying-glass"></i>搜索</button>
  </div>
  <div class="kwsearch-helpbox" hidden>正则模式：把关键词当成「正则表达式」来匹配，可用符号做高级/模糊搜索。例如 <code>女(性|权)</code> 同时匹配「女性」和「女权」，<code>\\d+</code> 匹配任意数字。不清楚就别勾，保持普通文字搜索即可。</div>
  <div class="kwsearch-replace" hidden>
    <input type="text" class="kws-replace" placeholder="替换为…（留空＝删除该词）" />
    <button class="kws-replace-go"><i class="fa-solid fa-list-check"></i> 查找可替换项</button>
    <div class="kws-replace-hint"><i class="fa-solid fa-triangle-exclamation"></i> 只修改勾选范围中的所选项。正则脚本仅修改「替换为」字段；保存前可备份原文。</div>
  </div>
  <div class="kwsearch-summary"></div>
  <div class="kwsearch-tabs"></div>
  <div class="kwsearch-results"></div>
 </div>
</div>`;

const KW_NIGHT_THEME = 'ocean';
const KW_DAY_THEME = 'mist';

function getTheme() {
    const s = getStore();
    return (s && s.theme) ? s.theme : KW_DEFAULT_THEME;
}

function setTheme(key) {
    const s = getStore();
    if (s) { s.theme = key; saveStore(); }
}

function isDaytime() {
    const h = new Date().getHours();
    return h >= 6 && h < 18;
}

function resolveTheme(key) {
    if (key === 'auto') return isDaytime() ? KW_DAY_THEME : KW_NIGHT_THEME;
    return key;
}

function applyTheme(panel, key) {
    panel.setAttribute('data-theme', resolveTheme(key));
    panel.querySelectorAll('.kws-dot').forEach(d => d.classList.toggle('on', d.dataset.t === key));
    const auto = panel.querySelector('.kws-dot[data-t="auto"]');
    if (auto) {
        const day = isDaytime();
        auto.classList.toggle('day', day);
        auto.classList.toggle('night', !day);
        auto.innerHTML = `<i class="fa-solid ${day ? 'fa-sun' : 'fa-moon'}"></i>`;
    }
}

const KW_CATS = [
    ['preset', '预设条目'],
    ['presetName', '预设条目名'],
    ['wi', '世界书'],
    ['wiKey', '世界书触发词'],
    ['char', '角色卡'],
    ['chat', '聊天记录'],
    ['regex', '正则替换内容'],
];

function applyTabsState(panel) {
    const present = panel._kwPresentCats || [];
    const selected = panel._kwSelectedCats || new Set(present);
    const allOn = present.length > 0 && present.every(k => selected.has(k));

    panel.classList.toggle('kw-only-wikey', selected.size === 1 && selected.has('wiKey'));

    panel.querySelectorAll('.kwsearch-group').forEach(g => {
        g.style.display = selected.has(g.dataset.cat) ? '' : 'none';
    });
    const allBtn = panel.querySelector('.kws-tab[data-cat="all"]');
    if (allBtn) allBtn.classList.toggle('on', allOn);

    panel.querySelectorAll('.kws-tab[data-cat]:not([data-cat="all"])').forEach(t => {
        const isOn = selected.has(t.dataset.cat);
        t.classList.toggle('on', isOn);
        t.classList.toggle('is-muted', !isOn);
    });

    const box = panel.querySelector('.kwsearch-results');
    if (box) {
        const oldEmpty = box.querySelector('.kwsearch-filter-empty');
        if (present.length > 0 && selected.size === 0) {
            if (!oldEmpty) {
                const div = document.createElement('div');
                div.className = 'kwsearch-empty kwsearch-filter-empty';
                div.textContent = '已隐藏所有分类，点击上方标签或「全部」恢复显示';
                box.appendChild(div);
            }
        } else if (oldEmpty) {
            oldEmpty.remove();
        }
    }
}

function renderResults(panel, groups, query) {
    const summary = panel.querySelector('.kwsearch-summary');
    const tabsBox = panel.querySelector('.kwsearch-tabs');
    const box = panel.querySelector('.kwsearch-results');
    const grand = groups.reduce((a, g) => a + g.total, 0);
    const hits = groups.reduce((a, g) => a + g.results.length, 0);
    summary.innerHTML = `关键词 “<b>${esc(query)}</b>” 共出现 <b>${grand}</b> 次，分布在 <b>${hits}</b> 个条目中。`;

    const shown = groups.filter(g => g.results.length > 0);

    const present = KW_CATS.filter(([k]) => shown.some(g => g.cat === k));
    panel._kwPresentCats = present.map(([k]) => k);
    panel._kwSelectedCats = new Set(panel._kwPresentCats);
    if (present.length > 0) {
        let th = `<button type="button" class="kws-tab on" data-cat="all">全部</button>`;
        for (const [k, name] of present) {
            const n = shown.filter(g => g.cat === k).reduce((a, g) => a + g.results.length, 0);
            th += `<button type="button" class="kws-tab on" data-cat="${k}"><span>${name}</span> <span class="kws-tab-n">${n}</span><span class="kws-tab-x" data-hide-cat="${k}" title="不显示此分类" role="button" aria-label="不显示${name}"><svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg></span></button>`;
        }
        tabsBox.innerHTML = th;
    } else {
        tabsBox.innerHTML = '';
    }

const jumps = [];
    const previewItems = [];
    const EXPAND_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L2.5 13.5"/></svg>';
    const renderItemCard = (r, dispTitle) => {
        let attr = '';
        if (r.jump) {
            attr = ` data-jump="${jumps.length}" title="点击跳转到该位置"`;
            jumps.push(r.jump);
        }
        const pIdx = previewItems.length;
        previewItems.push({
            title: r.title,
            dispTitle,
            count: r.count,
            content: r.content || '',
            stFold: Boolean(r.stFold),
            disabled: Boolean(r.disabled),
            jump: r.jump || null,
        });
        let titleHtml = esc(dispTitle);
        if (r.disabled) {
            if (r.jump && r.jump.type === 'presetAll' && dispTitle.includes(' · ')) {
                const sepIdx = dispTitle.indexOf(' · ');
                titleHtml = `${esc(dispTitle.slice(0, sepIdx + 3))}<del class="kwsearch-title-off" title="该条目未开启">${esc(dispTitle.slice(sepIdx + 3))}</del>`;
            } else {
                titleHtml = `<del class="kwsearch-title-off" title="该条目未开启">${esc(dispTitle)}</del>`;
            }
        }
        let itemHtml = `<div class="kwsearch-item${r.jump ? ' kwsearch-clickable' : ''}"${attr}>
          <div class="kwsearch-item-head">
            <span class="kwsearch-title">${titleHtml}${r.jump ? ' <i class="fa-solid fa-arrow-right-to-bracket kwsearch-jump-icon"></i>' : ''}</span>
            <span class="kwsearch-item-right">
              <span class="kwsearch-count">×${r.count}</span>
              <button type="button" class="kwsearch-expand-btn" data-preview="${pIdx}" title="展开预览全文" aria-label="展开预览全文">${EXPAND_SVG}</button>
            </span>
          </div>`;
        for (const s of r.snippets) {
            itemHtml += `<div class="kwsearch-snip">${s.truncStart ? '…' : ''}${esc(s.before)}<mark>${esc(s.match)}</mark>${esc(s.after)}${s.truncEnd ? '…' : ''}</div>`;
        }
        if (r.count > r.snippets.length) {
            itemHtml += `<div class="kwsearch-more">还有 ${r.count - r.snippets.length} 处未显示</div>`;
        }
        itemHtml += `</div>`;
        return itemHtml;
    };

    let html = '';
    for (const g of shown) {
        html += `<div class="kwsearch-group" data-cat="${g.cat}">
          <div class="kwsearch-group-head"><i class="fa-solid ${g.icon}"></i> ${g.label}
            <span class="kwsearch-badge">${g.total} 次 / ${g.results.length} 条</span></div>`;
        if (g.cat === 'wi' || g.cat === 'wiKey') {
            const bookMap = new Map();
            for (const r of g.results) {
                const bookName = (r.jump && r.jump.book)
                    || (r.title.includes(' · ') ? r.title.slice(0, r.title.indexOf(' · ')) : '未分组世界书');
                if (!bookMap.has(bookName)) bookMap.set(bookName, { book: bookName, total: 0, items: [] });
                const bk = bookMap.get(bookName);
                bk.total += r.count;
                bk.items.push(r);
            }
            const books = Array.from(bookMap.values()).sort((a, b) => b.total - a.total);
            for (const bk of books) {
                html += `<div class="kwsearch-wb-card">
                  <div class="kwsearch-wb-head" title="点击展开或收起该世界书">
                    <span class="kwsearch-wb-name"><i class="fa-solid fa-book"></i> ${esc(bk.book)}</span>
                    <span class="kwsearch-wb-meta">
                      <span class="kwsearch-wb-badge">${bk.total} 次 / ${bk.items.length} 条</span>
                      <i class="fa-solid fa-chevron-down kwsearch-wb-chev"></i>
                    </span>
                  </div>
                  <div class="kwsearch-wb-body">`;
                const prefix = `${bk.book} · `;
                for (const r of bk.items) {
                    const dispTitle = r.title.startsWith(prefix) ? r.title.slice(prefix.length) : r.title;
                    html += renderItemCard(r, dispTitle);
                }
                html += `</div></div>`;
            }
                } else if (g.groupByChat) {
            const chatMap = new Map();
            for (const r of g.results) {
                const gName = r.chatGroup
                    || (r.title.includes(' · #') ? r.title.slice(0, r.title.indexOf(' · #')) : '聊天记录');
                if (!chatMap.has(gName)) chatMap.set(gName, { name: gName, total: 0, items: [] });
                const cg = chatMap.get(gName);
                cg.total += r.count;
                cg.items.push(r);
            }
            const chatGroups = Array.from(chatMap.values()).sort((a, b) => b.total - a.total);
            for (const cg of chatGroups) {
                html += `<div class="kwsearch-wb-card">
                  <div class="kwsearch-wb-head" title="点击展开或收起该聊天存档">
                    <span class="kwsearch-wb-name"><i class="fa-solid fa-comments"></i> ${esc(cg.name)}</span>
                    <span class="kwsearch-wb-meta">
                      <span class="kwsearch-wb-badge">${cg.total} 次 / ${cg.items.length} 楼</span>
                      <i class="fa-solid fa-chevron-down kwsearch-wb-chev"></i>
                    </span>
                  </div>
                  <div class="kwsearch-wb-body">`;
                const prefix = `${cg.name} · `;
                for (const r of cg.items) {
                    const dispTitle = r.title.startsWith(prefix) ? r.title.slice(prefix.length) : r.title;
                    html += renderItemCard(r, dispTitle);
                }
                html += `</div></div>`;
            }
        } else {
            for (const r of g.results) {
                html += renderItemCard(r, r.title);
            }
        }
        html += `</div>`;
    }
    if (!shown.length) html = `<div class="kwsearch-empty">没有找到匹配的内容</div>`;
    box.innerHTML = html;
    panel._kwJumps = jumps;
    panel._kwPreviewItems = previewItems;
    applyTabsState(panel);
}

let kwSearching = false;

/* ---------- 查找替换（仅当前预设 / 当前聊天 / 当前角色卡，可勾选目标） ---------- */
function countMatches(text, query, opts) {
    try { return (`${text}`.match(buildRegex(query, opts)) || []).length; }
    catch (e) { return 0; }
}

// 角色卡可替换字段（普通字段写文本框触发保存；备用开场白走 merge-attributes）
function collectCharReplaceTargets(ch) {
    if (!ch) return [];
    const d = ch.data || {};
    const T = [];
    const addField = (label, selector, value, apply) => {
        if (value == null || value === '') return;
        T.push({ kind: 'field', label, selector, value: `${value}`, apply });
    };
    addField('角色描述', '#description_textarea', ch.description != null ? ch.description : d.description, v => { ch.description = v; if (ch.data) ch.data.description = v; });
    addField('开场白', '#firstmessage_textarea', ch.first_mes != null ? ch.first_mes : d.first_mes, v => { ch.first_mes = v; if (ch.data) ch.data.first_mes = v; });
    addField('性格', '#personality_textarea', ch.personality != null ? ch.personality : d.personality, v => { ch.personality = v; if (ch.data) ch.data.personality = v; });
    addField('场景', '#scenario_pole', ch.scenario != null ? ch.scenario : d.scenario, v => { ch.scenario = v; if (ch.data) ch.data.scenario = v; });
    addField('对话示例', '#mes_example_textarea', ch.mes_example != null ? ch.mes_example : d.mes_example, v => { ch.mes_example = v; if (ch.data) ch.data.mes_example = v; });
    addField('作者注释', '#creator_notes_textarea', d.creator_notes != null ? d.creator_notes : ch.creatorcomment, v => { if (ch.data) ch.data.creator_notes = v; ch.creatorcomment = v; });
    addField('主提示词', '#system_prompt_textarea', d.system_prompt, v => { if (ch.data) ch.data.system_prompt = v; });
    // 备用开场白
    const alts = Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [];
    alts.forEach((g, i) => {
        if (g == null || `${g}` === '') return;
        T.push({
            kind: 'altgreet', label: `备用开场白 #${i + 1}`, index: i, value: `${g}`,
            apply: v => { if (ch.data && Array.isArray(ch.data.alternate_greetings)) ch.data.alternate_greetings[i] = v; },
        });
    });
    return T;
}

// 取第一处匹配的高亮片段
function makeSnippet(text, query, opts) {
    const raw = `${text}`;
    try {
        const re = buildRegex(query, opts); re.lastIndex = 0;
        const m = re.exec(raw);
        if (!m) return esc(raw.slice(0, 90));
        const i = m.index, len = m[0].length || query.length;
        const s = Math.max(0, i - 30), e = Math.min(raw.length, i + len + 50);
        return (s > 0 ? '…' : '') + esc(raw.slice(s, i)) + '<mark>' + esc(m[0]) + '</mark>' + esc(raw.slice(i + len, e)) + (e < raw.length ? '…' : '');
    } catch (e) { return esc(raw.slice(0, 90)); }
}

// 主题化确认框（玻璃面板，跟随主面板配色）。buttons: [{text, value, primary, danger}]
let kwConfirmCounter = 0;
function kwThemedConfirm(htmlBody, buttons) {
    const c = ctx();
    return new Promise((resolve) => {
        let settled = false;
        const token = String(++kwConfirmCounter);
        const finish = (value) => {
            if (settled) return;
            settled = true;
            document.removeEventListener('click', onClick);
            resolve(value);
        };
        const onClick = (event) => {
            const button = event.target.closest?.('.kwc-btn');
            const wrap = button?.closest('.kwc-panel');
            if (!wrap || wrap.dataset.confirmToken !== token) return;
            const choice = buttons[Number(button.dataset.i)];
            if (!choice) return;
            event.preventDefault();
            finish(choice.value);
            const dialog = wrap.closest('dialog');
            const close = dialog?.querySelector('.popup-button-ok, .popup-button-close');
            if (close) close.click();
        };
        const theme = esc(resolveTheme(getTheme()));
        const btnHtml = buttons.map((b, i) => `<button type="button" class="kwc-btn${b.primary ? ' kwc-primary' : ''}${b.danger ? ' kwc-danger' : ''}" data-i="${i}">${esc(b.text)}</button>`).join('');
        const html = `<div class="kwsearch-panel kwc-panel" data-theme="${theme}" data-confirm-token="${token}"><div class="kwsearch-glass"><div class="kwc-body">${htmlBody}</div><div class="kwc-actions">${btnHtml}</div></div></div>`;
        // Bind before showing the popup: an immediate click must not get lost,
        // and a slowly mounted popup must not miss a one-shot 60ms timer.
        document.addEventListener('click', onClick);
        try {
            Promise.resolve(c.callGenericPopup(html, c.POPUP_TYPE.TEXT, '', { allowVerticalScrolling: true, okButton: '确定' }))
                .then(() => finish(undefined)).catch(() => finish(undefined));
        } catch (error) { finish(undefined); }
    });
}

// 收集可替换目标（每个预设条目 / 每条消息 / 每个角色卡字段为一项）
const REPLACE_SRC_LABEL = { preset: '预设', wi: '世界书', chat: '聊天', char: '角色卡', charbook: '角色内嵌世界书', regex: '正则' };
const REGEX_SRC_LABEL = { global: '全局正则', preset: '预设正则', character: '角色卡正则' };

// 角色绑定的世界书可替换目标：命名书（saveWorldInfo）+ 内嵌 character_book（merge-attributes）
async function collectCharBoundWorldTargets(ch) {
    const result = { wi: [], charbook: [] };
    if (!ch) return result;
    const c = ctx();
    const d = ch.data || {};
    const bookNames = new Set();
    if (d.extensions && d.extensions.world) bookNames.add(d.extensions.world);
    try {
        const wiMod = await import('/scripts/world-info.js');
        const fileName = `${ch.avatar || ''}`.replace(/\.[^.]+$/, '');
        const lore = (wiMod && wiMod.world_info && Array.isArray(wiMod.world_info.charLore))
            ? wiMod.world_info.charLore.find(x => x.name === fileName) : null;
        if (lore && Array.isArray(lore.extraBooks)) lore.extraBooks.forEach(n => bookNames.add(n));
    } catch (e) { /* ignore */ }
    const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
    if (loader) {
        for (const name of bookNames) {
            try {
                const data = await loader(name);
                const entries = (data && data.entries) ? data.entries : {};
                for (const uid of Object.keys(entries)) {
                    const e = entries[uid];
                    const keys = [].concat(e.key || [], e.keysecondary || []);
                    const title = e.comment || (keys.length ? keys.join(', ') : `#${uid}`);
                    result.wi.push({ book: name, uid, value: `${e.content || ''}`, title: `${name} · ${title}` });
                }
            } catch (e) { /* ignore */ }
        }
    }
    const emb = d.character_book && d.character_book.entries;
    if (emb) {
        const isArr = Array.isArray(emb);
        const keys = isArr ? emb.map((_, i) => i) : Object.keys(emb);
        for (const k of keys) {
            const e = emb[k];
            if (!e) continue;
            const kk = [].concat(e.keys || e.key || []);
            const title = e.comment || (kk.length ? kk.join(', ') : `内嵌#${k}`);
            result.charbook.push({ key: k, value: `${e.content || ''}`, title: `内嵌 · ${title}` });
        }
    }
    return result;
}

async function buildReplaceTargets(query, opts, scopes) {
    const c = ctx();
    const targets = [];
    if (scopes.preset) {
        const presetBinding = presetStore.capture();
        getPresetPrompts().forEach((p, presetIndex) => {
            if (!p || p.marker || !p.content) return;
            const cnt = countMatches(p.content, query, opts);
            if (cnt) targets.push({ source: 'preset', key: p.identifier, presetIndex, presetBinding, title: p.name || p.identifier || '(未命名条目)', count: cnt, text: `${p.content}` });
        });
    }
    if (scopes.world) {
        const items = await getWorldInfoEntries();
        items.forEach(it => {
            const cnt = countMatches(it.content, query, opts);
            if (cnt) targets.push({ source: 'wi', book: it.jump.book, uid: it.jump.uid, title: it.title, count: cnt, text: `${it.content}` });
        });
    }
    if (scopes.worldOne && scopes.worldOneBook) {
        const items = await getWorldInfoEntriesForBook(scopes.worldOneBook);
        items.forEach(it => {
            const cnt = countMatches(it.content, query, opts);
            if (cnt) targets.push({ source: 'wi', book: it.jump.book, uid: it.jump.uid, title: it.title, count: cnt, text: `${it.content}` });
        });
    }
    if (scopes.chat) {
        (c.chat || []).forEach((m, i) => {
            if (!m || typeof m.mes !== 'string') return;
            const cnt = countMatches(m.mes, query, opts);
            if (cnt) targets.push({ source: 'chat', key: i, title: `#${i} ${m.is_user ? (c.name1 || 'You') : (m.name || '')}`.trim(), count: cnt, text: m.mes });
        });
    }
    if (scopes.char) {
        const ch = (c.characters || [])[c.characterId];
        if (ch) {
            collectCharReplaceTargets(ch).forEach(t => {
                const cnt = countMatches(t.value, query, opts);
                if (cnt) targets.push({ source: 'char', key: t.label, title: t.label, count: cnt, text: t.value, _t: t });
            });
            // 角色绑定的世界书（命名书 + 内嵌 character_book）
            const bound = await collectCharBoundWorldTargets(ch);
            bound.wi.forEach(w => {
                const cnt = countMatches(w.value, query, opts);
                if (cnt) targets.push({ source: 'wi', book: w.book, uid: w.uid, title: w.title, count: cnt, text: w.value });
            });
            bound.charbook.forEach(b => {
                const cnt = countMatches(b.value, query, opts);
                if (cnt) targets.push({ source: 'charbook', cbkey: b.key, title: b.title, count: cnt, text: b.value });
            });
        }
    }
    for (const group of await regexStore.collect(scopes)) {
        for (const target of group.items) {
            const count = countMatches(target.text, query, opts);
            if (count) targets.push({ ...target, count });
        }
    }
    // 去重 wi（世界书范围与角色绑定书可能重叠）
    const seen = new Set();
    return targets.filter(t => {
        if (t.source !== 'wi') return true;
        const k = `${t.book}\u0000${t.uid}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

// 执行替换（按来源分组保存）
async function applyReplaceTargets(chosen, query, replacement, opts) {
    const c = ctx();
    let done = 0, charSkipped = 0, presetDirty = false, chatDirty = false, altDirty = false, charbookDirty = false;
    const worldEdits = {};
    const safeResult = await regexStore.replaceTargets(chosen.filter(t => t.source === 'regex'), chosen.filter(t => t.source === 'preset'), query, replacement, opts);
    done += safeResult.done;
    presetDirty = safeResult.presetDirty;
    for (const t of chosen) {
        if (t.source === 'preset' || t.source === 'regex') {
            continue; // Already staged and safely saved above.
        } else if (t.source === 'chat') {
            const m = (c.chat || [])[t.key];
            if (m && typeof m.mes === 'string') {
                const cnt = countMatches(m.mes, query, opts);
                if (cnt) {
                    m.mes = m.mes.replace(buildRegex(query, opts), replacement);
                    if (Array.isArray(m.swipes) && typeof m.swipe_id === 'number' && m.swipes[m.swipe_id] != null) m.swipes[m.swipe_id] = m.mes;
                    done += cnt; chatDirty = true;
                    if (typeof c.updateMessageBlock === 'function') { try { c.updateMessageBlock(t.key, m); } catch (e) { /* ignore */ } }
                }
            }
        } else if (t.source === 'wi') {
            if (!worldEdits[t.book]) worldEdits[t.book] = [];
            worldEdits[t.book].push(t.uid);
        } else if (t.source === 'charbook') {
            const ch = (c.characters || [])[c.characterId];
            const emb = ch && ch.data && ch.data.character_book && ch.data.character_book.entries;
            const e = emb ? emb[t.cbkey] : null;
            if (e && typeof e.content === 'string') {
                const cnt = countMatches(e.content, query, opts);
                if (cnt) { e.content = e.content.replace(buildRegex(query, opts), replacement); done += cnt; charbookDirty = true; }
            }
        } else if (t.source === 'char') {
            const ct = t._t;
            const cnt = countMatches(ct.value, query, opts);
            if (!cnt) continue;
            const nv = `${ct.value}`.replace(buildRegex(query, opts), replacement);
            if (ct.kind === 'altgreet') {
                if (typeof ct.apply === 'function') ct.apply(nv);
                altDirty = true;
                done += cnt;
            } else {
                const el = document.querySelector(ct.selector);
                if (!el) { charSkipped += cnt; continue; }
                if (typeof ct.apply === 'function') ct.apply(nv);
                el.value = nv;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                done += cnt;
            }
        }
    }
    if (presetDirty) {
        try { const oai = await import('/scripts/openai.js'); if (oai && oai.promptManager && typeof oai.promptManager.render === 'function') oai.promptManager.render(); } catch (e) { /* ignore */ }
    }
    if (chatDirty) { try { if (typeof c.saveChat === 'function') await c.saveChat(); } catch (e) { console.warn(`[${EXT_ID}] 保存聊天失败`, e); } }
    if (altDirty) {
        const ch = (c.characters || [])[c.characterId];
        try {
            const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : {};
            const arr = (ch && ch.data && Array.isArray(ch.data.alternate_greetings)) ? ch.data.alternate_greetings : [];
            const resp = await fetch('/api/characters/merge-attributes', {
                method: 'POST', headers,
                body: JSON.stringify({ avatar: ch.avatar, data: { alternate_greetings: arr } }),
            });
            if (!resp.ok) console.warn(`[${EXT_ID}] 保存备用开场白失败`, resp.status);
        } catch (e) { console.warn(`[${EXT_ID}] 保存备用开场白出错`, e); }
    }
    if (charbookDirty) {
        const ch = (c.characters || [])[c.characterId];
        try {
            const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : {};
            const resp = await fetch('/api/characters/merge-attributes', {
                method: 'POST', headers,
                body: JSON.stringify({ avatar: ch.avatar, data: { character_book: ch.data.character_book } }),
            });
            if (!resp.ok) console.warn(`[${EXT_ID}] 保存内嵌世界书失败`, resp.status);
        } catch (e) { console.warn(`[${EXT_ID}] 保存内嵌世界书出错`, e); }
    }
    // 世界书：逐本加载 → 替换选中条目 → 保存
    const books = Object.keys(worldEdits);
    if (books.length) {
        const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
        const saver = c.saveWorldInfo || (typeof window !== 'undefined' && window.saveWorldInfo);
        for (const book of books) {
            try {
                if (!loader || !saver) { console.warn(`[${EXT_ID}] 缺少 loadWorldInfo/saveWorldInfo，无法保存世界书`); break; }
                const data = await loader(book);
                const entries = (data && data.entries) ? data.entries : {};
                let changed = false;
                for (const uid of worldEdits[book]) {
                    const e = entries[uid];
                    if (!e || typeof e.content !== 'string') continue;
                    const cnt = countMatches(e.content, query, opts);
                    if (cnt) { e.content = e.content.replace(buildRegex(query, opts), replacement); done += cnt; changed = true; }
                }
                if (changed) await saver(book, data, true);
            } catch (e) { console.warn(`[${EXT_ID}] 保存世界书失败: ${book}`, e); }
        }
    }
    return { done, charSkipped };
}

// 点「查找可替换项」：收集目标并渲染勾选列表
async function startReplaceFlow(panel) {
    if (kwSearching) return;
    const query = panel.querySelector('.kws-input').value.trim();
    if (!query) { kwToast('请先在上方输入要替换的关键词', 'warning'); return; }
    const replacement = panel.querySelector('.kws-replace') ? panel.querySelector('.kws-replace').value : '';
    const opts = {
        caseSensitive: panel.querySelector('.kws-case').checked,
        regex: panel.querySelector('.kws-regex').checked,
    };
    const scopes = {};
    panel.querySelectorAll('[data-scope]').forEach(cb => { scopes[cb.dataset.scope] = cb.checked; });
    scopes.worldOneBook = panel.querySelector('.kws-world-pick') ? panel.querySelector('.kws-world-pick').value : '';
    if (!scopes.preset && !scopes.world && !(scopes.worldOne && scopes.worldOneBook) && !scopes.chat && !scopes.char && !REGEX_SCOPES.some(s => scopes[s.key])) {
        kwToast('请先勾选当前数据范围或正则脚本范围', 'info');
        return;
    }
    try { buildRegex(query, opts); } catch (error) { kwToast('正则表达式无效：' + error.message, 'warning'); return; }
    const btn = panel.querySelector('.kws-replace-go');
    if (btn) btn.disabled = true;
    let targets = [];
    try { targets = await buildReplaceTargets(query, opts, scopes); }
    catch (e) { console.warn(`[${EXT_ID}] 收集替换目标失败`, e); kwToast(e.message || '收集替换目标失败', 'warning'); return; }
    finally { if (btn) btn.disabled = false; }
    if (!targets.length) { kwToast('这些范围里没有可替换的匹配', 'info'); return; }
    panel._kwReplaceTargets = targets;
    panel._kwReplaceCtx = { query, replacement, opts };
    renderReplaceList(panel, targets);
}

function renderReplaceList(panel, targets) {
    const summary = panel.querySelector('.kwsearch-summary');
    const tabs = panel.querySelector('.kwsearch-tabs');
    const box = panel.querySelector('.kwsearch-results');
    const totalHits = targets.reduce((a, t) => a + t.count, 0);
    const { query, replacement, opts } = panel._kwReplaceCtx;
    summary.innerHTML = `替换预览：勾选要替换的目标，共 <b>${targets.length}</b> 项 / <b>${totalHits}</b> 处`;
    tabs.innerHTML = '';

    let html = `<div class="kwsearch-replist">
      <div class="kwrl-head">
        <label class="kwrl-all"><input type="checkbox" class="kwrl-allcb" checked> 全选</label>
        <button type="button" class="kwrl-backup" title="下载所选目标的原始内容备份"><i class="fa-solid fa-download"></i> 备份原文</button>
        <button class="kwrl-cancel" title="返回搜索结果"><i class="fa-solid fa-arrow-left"></i> 返回</button>
      </div>
      <div class="kwrl-items">`;
    targets.forEach((t, idx) => {
        const sourceLabel = t.source === 'regex' ? REGEX_SRC_LABEL[t.regexScope] : REPLACE_SRC_LABEL[t.source];
        const owner = t.source === 'regex' ? `<span class="kwrl-owner">${esc(t.ownerLabel)}${t.disabled ? ' · 已停用' : ''}</span>` : '';
        html += `<label class="kwrl-item" ${t.source === 'regex' ? `data-regex-region="${t.regexScope}"` : ''}>
          <input type="checkbox" class="kwrl-cb" data-idx="${idx}" checked>
          <span class="kwrl-body">
            <span class="kwrl-meta"><span class="kwrl-src kwrl-src-${t.source}">${sourceLabel}</span> <span class="kwrl-title">${esc(t.title)}</span> <span class="kwrl-cnt">×${t.count}</span></span>
            ${owner}
            <span class="kwrl-snip">${t.source === 'regex' ? '<span class="kwrl-preview-label">原内容</span>' : ''}${makeSnippet(t.text, query, opts)}</span>
            ${t.source === 'regex' ? `<span class="kwrl-after"><span class="kwrl-preview-label">替换后</span><span data-preview-idx="${idx}"></span></span>` : ''}
          </span>
        </label>`;
    });
    html += `</div>
      <button class="kwrl-go"><i class="fa-solid fa-right-left"></i> 替换所选（<span class="kwrl-n">${targets.length}</span>）</button>
    </div>`;
    box.innerHTML = html;

    const allcb = box.querySelector('.kwrl-allcb');
    const cbs = Array.from(box.querySelectorAll('.kwrl-cb'));
    const nSpan = box.querySelector('.kwrl-n');
    const upd = () => {
        const n = cbs.filter(c => c.checked).length;
        nSpan.textContent = n;
        allcb.checked = n === cbs.length;
        allcb.indeterminate = n > 0 && n < cbs.length;
    };
    allcb.addEventListener('change', () => { cbs.forEach(c => { c.checked = allcb.checked; }); upd(); });
    cbs.forEach(c => c.addEventListener('change', upd));
    box.querySelector('.kwrl-cancel').addEventListener('click', () => {
        if (kwLastGroups) renderResults(panel, kwLastGroups, kwLastQuery);
        else { box.innerHTML = ''; summary.innerHTML = ''; }
    });
    const replacementInput = panel.querySelector('.kws-replace');
    const updatePreviews = () => {
        const value = replacementInput ? replacementInput.value : replacement;
        box.querySelectorAll('[data-preview-idx]').forEach(element => {
            const target = targets[Number(element.dataset.previewIdx)];
            try {
                const next = replaceText(target.text, query, value, opts).value;
                const match = buildRegex(query, opts).exec(target.text);
                const start = Math.max(0, (match?.index || 0) - 30);
                const end = Math.min(next.length, start + 340);
                element.textContent = next ? (start ? '…' : '') + next.slice(start, end) + (end < next.length ? '…' : '') : '（替换后为空）';
            } catch (error) { element.textContent = error.message; }
        });
    };
    if (panel._kwPreviewInput && panel._kwPreviewHandler) panel._kwPreviewInput.removeEventListener('input', panel._kwPreviewHandler);
    panel._kwPreviewInput = replacementInput;
    panel._kwPreviewHandler = updatePreviews;
    replacementInput?.addEventListener('input', updatePreviews);
    updatePreviews();
    box.querySelector('.kwrl-backup').addEventListener('click', () => {
        const selected = cbs.filter(cb => cb.checked).map(cb => targets[Number(cb.dataset.idx)]);
        if (!selected.length) { kwToast('请先勾选需要备份的目标', 'info'); return; }
        const data = { format: 'keyword-search-original-content', version: 1, createdAt: new Date().toISOString(), items: selected.map(target => ({
            source: target.source, region: target.regexScope, owner: target.ownerLabel || target.presetBinding?.name,
            key: target.key, title: target.title, text: target.text, script: target.originalScript,
        })) };
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        const link = document.createElement('a');
        link.href = url; link.download = 'keyword-search-original-content-' + Date.now() + '.json';
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    box.querySelector('.kwrl-go').addEventListener('click', async () => {
        if (panel._kwReplacing) return;
        const chosen = cbs.filter(c => c.checked).map(c => targets[+c.dataset.idx]);
        if (!chosen.length) { kwToast('请至少勾选一项', 'info'); return; }
        if (panel.querySelector('.kws-input').value.trim() !== query ||
            panel.querySelector('.kws-case').checked !== opts.caseSensitive || panel.querySelector('.kws-regex').checked !== opts.regex) {
            kwToast('查找内容或匹配模式已变化，请重新查找可替换项。', 'warning'); return;
        }
        const liveRepl = replacementInput ? replacementInput.value : replacement;
        const hits = chosen.reduce((a, t) => a + t.count, 0);
        const regions = [...new Set(chosen.map(t => t.source === 'regex' ? REGEX_SRC_LABEL[t.regexScope] : REPLACE_SRC_LABEL[t.source]))];
        const msg = `将把「<b>${esc(query)}</b>」替换为「<b>${esc(liveRepl) || '（空，即删除该词）'}</b>」<br><br>`
            + `来源：<b>${regions.map(esc).join(' / ')}</b><br>所选 <b>${chosen.length}</b> 项，共 <b>${hits}</b> 处。<br><br>`
            + `<b>会直接修改并保存，无法自动撤销，建议先备份原文。</b><br>正则脚本仅修改「替换为」字段。确定替换？`;
        const button = box.querySelector('.kwrl-go');
        panel._kwReplacing = true; button.disabled = true;
        try {
            const ok = await kwThemedConfirm(msg, [
                { text: '取消', value: false },
                { text: '替换所选', value: true, primary: true, danger: true },
            ]);
            if (!ok) return;
            const r = await applyReplaceTargets(chosen, query, liveRepl, opts);
            let tip = `已替换 ${r.done} 处`;
            if (r.charSkipped) tip += `；角色卡 ${r.charSkipped} 处在未打开的高级定义里已跳过（先打开一次角色「高级定义」再替换）`;
            kwToast(tip, r.charSkipped ? 'warning' : 'success');
            doSearch(panel);
        } catch (e) {
            console.warn(`[${EXT_ID}] 替换保存失败`, e);
            const partial = e.completed ? `已有 ${e.completed} 处完成保存；其余来源未全部保存。` : '';
            kwToast(partial + (e.message || '替换保存失败，请保留预览并重新查找。'), 'warning');
        } finally {
            panel._kwReplacing = false; button.disabled = false;
        }
    });
    upd();
}


async function doSearch(panel) {
    if (kwSearching) return;
    const query = panel.querySelector('.kws-input').value.trim();
    if (!query) return;

    const scopes = {};
    panel.querySelectorAll('[data-scope]').forEach(cb => { scopes[cb.dataset.scope] = cb.checked; });
    scopes.worldOneBook = panel.querySelector('.kws-world-pick') ? panel.querySelector('.kws-world-pick').value : '';
    const hasAnyScope = Object.keys(scopes).some(k => k !== 'worldOneBook' && scopes[k]);
    if (!hasAnyScope) { kwToast('请先勾选至少一个搜索范围', 'info'); return; }
     const chatTagPending = panel.querySelector('.kws-chat-tag-inp')
     ? panel.querySelector('.kws-chat-tag-inp').value.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean)
     : [];
 const chatTags = [...new Set([...(panel._kwChatTags || []), ...chatTagPending])];
 const opts = {
     caseSensitive: panel.querySelector('.kws-case').checked,
     regex: panel.querySelector('.kws-regex').checked,
     chatTags,
     chatIncludeUser: panel.querySelector('.kws-chat-user') ? panel.querySelector('.kws-chat-user').checked : true,
     chatCaseST: panel.querySelector('.kws-chat-st') ? panel.querySelector('.kws-chat-st').checked : true,
     chatIncludeSwipes: panel.querySelector('.kws-chat-swipes') ? panel.querySelector('.kws-chat-swipes').checked : false,

 };

    const summary = panel.querySelector('.kwsearch-summary');
    const goBtn = panel.querySelector('.kws-go');
    panel.querySelector('.kwsearch-results').innerHTML = '';
    summary.textContent = '搜索中…';
    kwSearching = true;
    goBtn.disabled = true;
    try {
        const onProgress = (stage) => { summary.textContent = `搜索中… ${stage}`; };
        const groups = await runSearch(query, scopes, opts, onProgress);
        renderResults(panel, groups, query);
        // 记录历史 + 上次状态 + 缓存结果
        addHistory(query);
        saveLastState(query, scopes, opts);
        kwLastGroups = groups;
        kwLastQuery = query;
        kwLastOpts = opts;
        renderHistory(panel);
    } catch (e) {
        summary.innerHTML = `<span class="kwsearch-error">${esc(e.message)}</span>`;
    } finally {
        kwSearching = false;
        goBtn.disabled = false;
    }
}

// 渲染最近搜索记录
function renderHistory(panel) {
    const box = panel.querySelector('.kwsearch-history');
    if (!box) return;
    const h = getHistory();
    if (!h.length) { box.innerHTML = ''; return; }
    let html = '<span class="kws-hist-label">最近</span>';
    for (const q of h) {
        html += `<span class="kws-hist-chip" data-q="${esc(q)}"><span class="kws-hist-q">${esc(q)}</span><i class="fa-solid fa-xmark kws-hist-del" title="删除"></i></span>`;
    }
    html += '<span class="kws-hist-clear" title="清空全部">清空</span>';
    box.innerHTML = html;
}

// 恢复勾选状态
function applyScopes(panel, scopes, opts) {
    if (scopes) {
        panel.querySelectorAll('[data-scope]').forEach(cb => {
            if (cb.dataset.scope.startsWith('regex')) {
                cb.checked = false;
                return;
            }
            if (Object.prototype.hasOwnProperty.call(scopes, cb.dataset.scope)) cb.checked = !!scopes[cb.dataset.scope];
        });
    }
    if (opts) {
        const cs = panel.querySelector('.kws-case'); if (cs) cs.checked = !!opts.caseSensitive;
        const rg = panel.querySelector('.kws-regex'); if (rg) rg.checked = !!opts.regex;
        const cu = panel.querySelector('.kws-chat-user'); if (cu && opts.chatIncludeUser !== undefined) cu.checked = !!opts.chatIncludeUser;
        const cst = panel.querySelector('.kws-chat-st'); if (cst && opts.chatCaseST !== undefined) cst.checked = !!opts.chatCaseST;
        const csw = panel.querySelector('.kws-chat-swipes'); if (csw && opts.chatIncludeSwipes !== undefined) csw.checked = !!opts.chatIncludeSwipes;
    }
}

/* ---------- 跳转到关键词所在位置 ---------- */

function kwToast(msg, type) {
    try {
        if (typeof toastr !== 'undefined') (toastr[type] || toastr.info)(msg);
        else console.log(`[${EXT_ID}] ${msg}`);
    } catch (e) { /* ignore */ }
}

function waitFor(getter, timeout = 4000, interval = 80) {
    return new Promise((resolve) => {
        const start = Date.now();
        const tick = () => {
            let v;
            try { v = getter(); } catch (e) { v = null; }
            if (v) return resolve(v);
            if (Date.now() - start >= timeout) return resolve(null);
            setTimeout(tick, interval);
        };
        tick();
    });
}

function flash(el) {
    if (!el) return;
    el.classList.add('kwsearch-flash');
    setTimeout(() => el.classList.remove('kwsearch-flash'), 2000);
}

function resolvePresetHlMode(jump, panel) {
    const sel = panel && panel._kwSelectedCats;
    if (sel && sel.size > 0) {
        const hasContent = sel.has('preset');
        const hasName = sel.has('presetName');
        if (hasName && !hasContent) return 'name';
        if (hasName && hasContent) return 'both';
        if (hasContent && !hasName) return 'content';
    }
    return 'content';
}

function jumpTo(jump, panel) {
    const resolvedJump = { ...jump };
    if (resolvedJump.type === 'preset' || resolvedJump.type === 'presetAll') {
        resolvedJump.hlMode = resolvePresetHlMode(resolvedJump, panel);
    }
    // 先关闭搜索弹窗，露出目标
    try {
        const dlg = panel.closest('dialog');
        const ok = dlg && dlg.querySelector('.popup-button-ok');
        if (ok) ok.click();
        else if (panel.closest('.kwsearch-modal')) panel.closest('.kwsearch-modal').remove();
    } catch (e) { /* ignore */ }
    setTimeout(() => {
        Promise.resolve(doJump(resolvedJump)).catch(err => {
            console.warn(`[${EXT_ID}] 跳转失败`, resolvedJump, err);
            kwToast('未能自动定位，请手动查找该条目', 'warning');
        });
    }, 300);
}

async function doJump(jump) {
    switch (jump.type) {
        case 'chat': return jumpChat(jump.mesid);
        case 'chatfile': return jumpChatFile(jump.file, jump.mesid);
        case 'chatAllFloor': return jump.direct ? switchAndJumpChatFloor(jump) : jumpChatAllFloor(jump);
        case 'chatSwipe': return jump.direct ? (jump.file ? jumpChatFile(jump.file, jump.mesid) : jumpChat(jump.mesid)) : showChatFloorViewer(jump);
        case 'wi': return jumpWorldInfo(jump.book, jump.uid, Boolean(jump.focusKey));
        case 'preset': return jumpPreset(jump.identifier, jump.name, jump.idx, jump.hlMode);
        case 'presetAll': return jump.direct ? switchPresetThenJump(jump) : jumpPresetGlobal(jump);
        case 'regexReplacement': return showRegexReplacementViewer(jump.target);
        case 'char': return jumpChar(jump.field);
    }
}

const KW_EXP_FONT_MIN = 11;
const KW_EXP_FONT_MAX = 24;
const KW_EXP_FONT_DEFAULT = 14;
const KW_EXP_FONT_LS_KEY = 'kwsearch_preview_font_size';

function getPreviewFontSize() {
    const s = getStore();
    let v = s && Number(s.previewFontSize);
    if (!Number.isFinite(v)) {
        try { v = Number(localStorage.getItem(KW_EXP_FONT_LS_KEY)); } catch (e) { v = NaN; }
    }
    return (Number.isFinite(v) && v >= KW_EXP_FONT_MIN && v <= KW_EXP_FONT_MAX) ? v : KW_EXP_FONT_DEFAULT;
}

function setPreviewFontSize(size) {
    const clamped = Math.max(KW_EXP_FONT_MIN, Math.min(KW_EXP_FONT_MAX, Math.round(size)));
    const s = getStore();
    if (s) {
        s.previewFontSize = clamped;
        saveStore();
    }
    try { localStorage.setItem(KW_EXP_FONT_LS_KEY, String(clamped)); } catch (e) { /* ignore */ }
    return clamped;
}
function renderPreviewFontBtnsHtml() {
    return `<span class="kwexp-font-grp">
      <button type="button" class="kwexp-font-btn kwexp-font-inc" title="增大字号" aria-label="增大字号">A+</button>
      <button type="button" class="kwexp-font-btn kwexp-font-dec" title="减小字号" aria-label="减小字号">A-</button>
    </span>`;
}

function bindPreviewFontControls(rootEl, bodyEl) {
    if (!rootEl || !bodyEl) return;
    let size = getPreviewFontSize();
    const incBtn = rootEl.querySelector('.kwexp-font-inc');
    const decBtn = rootEl.querySelector('.kwexp-font-dec');
    const sync = () => {
        bodyEl.style.setProperty('font-size', `${size}px`, 'important');
        if (incBtn) incBtn.disabled = size >= KW_EXP_FONT_MAX;
        if (decBtn) decBtn.disabled = size <= KW_EXP_FONT_MIN;
    };
    sync();
    if (incBtn) incBtn.addEventListener('click', (e) => {
        e.preventDefault();
        size = setPreviewFontSize(size + 1);
        sync();
        incBtn.blur();
    });
    if (decBtn) decBtn.addEventListener('click', (e) => {
        e.preventDefault();
        size = setPreviewFontSize(size - 1);
        sync();
        decBtn.blur();
    });
}

// 点击卡片右上角展开按钮：新弹窗预览完整内容（带字号记忆、左「跳转」右「取消」）
function showResultExpandPopup(item, panel) {
    ensureWiEnhanceStyle();
    const c = ctx();
    const hlOpts = item.stFold ? { ...kwLastOpts, stFold: true } : kwLastOpts;
    const bodyHtml = item.content
        ? highlightHtml(item.content, kwLastQuery, hlOpts)
        : '<span class="kwv-empty">（无正文内容）</span>';
    const titleHtml = item.disabled
        ? `<del class="kwsearch-title-off">${esc(item.title)}</del>`
        : esc(item.title);
    const canJump = Boolean(item.jump && item.jump.type !== 'regexReplacement');
    let fontSize = getPreviewFontSize();

    // 打开预览前先记住结果列表的滚动位置，并取消当前焦点避免 Safari 关闭弹窗时把页面拉跳
    const scrollTargets = [
        panel && panel.querySelector('.kwsearch-results'),
        panel,
        panel && panel.querySelector('.kwsearch-glass'),
        panel && panel.closest('.popup-content'),
        panel && panel.closest('.popup-body'),
    ].filter(Boolean);
    const savedScrolls = scrollTargets.map(el => ({ el, top: el.scrollTop }));
    const savedWinY = window.scrollY;
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        try { document.activeElement.blur(); } catch (e) { /* ignore */ }
    }

    const restoreScrolls = () => {
        if (document.activeElement && panel && panel.contains(document.activeElement)) {
            try { document.activeElement.blur(); } catch (e) { /* ignore */ }
        }
        savedScrolls.forEach(({ el, top }) => {
            if (el && el.isConnected && el.scrollTop !== top) el.scrollTop = top;
        });
        if (Math.abs(window.scrollY - savedWinY) > 1) window.scrollTo(0, savedWinY);
    };
    const scheduleRestore = () => {
        restoreScrolls();
        requestAnimationFrame(restoreScrolls);
        setTimeout(restoreScrolls, 50);
        setTimeout(restoreScrolls, 140);
    };

    const PLUS_SVG = 'A+';
    const MINUS_SVG = 'A-';

    const tmp = document.createElement('div');
    tmp.innerHTML = `<div class="kwsearch-panel kwv-panel kwexp-panel" data-theme="${esc(resolveTheme(getTheme()))}">
      <div class="kwsearch-glass">
        <div class="kwexp-head">
          <span class="kwexp-title" title="${esc(item.title)}">${titleHtml}</span>
          <span class="kwexp-head-right">
            <span class="kwexp-font-grp">
              <button type="button" class="kwexp-font-btn kwexp-font-inc" title="增大字号" aria-label="增大字号">${PLUS_SVG}</button>
              <button type="button" class="kwexp-font-btn kwexp-font-dec" title="减小字号" aria-label="减小字号">${MINUS_SVG}</button>
            </span>
            <span class="kwexp-cnt">×${item.count}</span>
          </span>
        </div>
        <div class="kwexp-body" style="font-size:${fontSize}px">${bodyHtml}</div>
        <div class="kwexp-actions">
          ${canJump ? '<button type="button" class="kwexp-btn kwexp-primary kwexp-jump"><i class="fa-solid fa-arrow-right-to-bracket"></i> 跳转</button>' : ''}
          <button type="button" class="kwexp-btn kwexp-cancel">取消</button>
        </div>
      </div>
    </div>`;
    const wrap = tmp.firstElementChild;
    const bodyEl = wrap.querySelector('.kwexp-body');
    const incBtn = wrap.querySelector('.kwexp-font-inc');
    const decBtn = wrap.querySelector('.kwexp-font-dec');

    const syncFontUI = () => {
        bodyEl.style.fontSize = `${fontSize}px`;
        incBtn.disabled = fontSize >= KW_EXP_FONT_MAX;
        decBtn.disabled = fontSize <= KW_EXP_FONT_MIN;
    };
    syncFontUI();

    incBtn.addEventListener('click', (e) => {
        e.preventDefault();
        fontSize = setPreviewFontSize(fontSize + 1);
        syncFontUI();
        incBtn.blur();
    });
    decBtn.addEventListener('click', (e) => {
        e.preventDefault();
        fontSize = setPreviewFontSize(fontSize - 1);
        syncFontUI();
        decBtn.blur();
    });

    let isJumping = false;
    const closePreview = (shouldRestore = true) => {
        const dlg = wrap.closest('dialog');
        if (dlg) {
            const ok = dlg.querySelector('.popup-button-ok, .popup-button-close');
            if (ok) ok.click();
            else if (typeof dlg.close === 'function') dlg.close();
        } else {
            const fb = wrap.closest('.kwsearch-modal');
            if (fb) fb.remove();
        }
        if (shouldRestore) scheduleRestore();
    };

    wrap.querySelector('.kwexp-cancel').addEventListener('click', (e) => {
        e.preventDefault();
        closePreview(true);
    });
    const jumpBtn = wrap.querySelector('.kwexp-jump');
    if (jumpBtn && item.jump) {
        jumpBtn.addEventListener('click', (e) => {
            e.preventDefault();
            isJumping = true;
            closePreview(false);
            setTimeout(() => jumpTo({ ...item.jump, direct: true }, panel), 80);
        });
    }

    if (typeof c.callGenericPopup === 'function' && c.POPUP_TYPE) {
        c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', {
            wide: true,
            large: true,
            allowVerticalScrolling: true,
            okButton: '关闭',
            cancelButton: false,
        });
    } else {
        showFallback(wrap);
    }

    // 取消弹窗打开时的默认聚焦，同时监听任意方式关闭时恢复列表原位
    const clearFocus = () => {
        if (document.activeElement && wrap.contains(document.activeElement)) {
            try { document.activeElement.blur(); } catch (e) { /* ignore */ }
        }
    };
    requestAnimationFrame(() => {
        clearFocus();
        const dlg = wrap.closest('dialog');
        if (dlg) {
            dlg.addEventListener('close', () => {
                if (!isJumping) scheduleRestore();
            }, { once: true });
        }
    });
    setTimeout(() => {
        clearFocus();
        const firstMark = bodyEl && bodyEl.querySelector('mark');
        if (bodyEl && firstMark && bodyEl.clientHeight > 0) {
            const bRect = bodyEl.getBoundingClientRect();
            const mRect = firstMark.getBoundingClientRect();
            bodyEl.scrollTop = Math.max(0, bodyEl.scrollTop + (mRect.top - bRect.top) - bodyEl.clientHeight / 3);
        }
    }, 100);
}

// 确保目标楼层已渲染（懒加载/高处/隐藏楼层先补出来）
async function ensureMessageRendered(mesid) {
    const sel = `.mes[mesid="${mesid}"]`;
    let el = document.querySelector(sel);
    if (el) return el;
    // 一次性把更早的楼层全部补出来
    try {
        const m = await import('/script.js');
        if (typeof m.showMoreMessages === 'function') await m.showMoreMessages(Number.MAX_SAFE_INTEGER);
    } catch (e) { console.warn(`[${EXT_ID}] showMoreMessages 调用失败，改用按钮`, e); }
    el = document.querySelector(sel);
    if (el) return el;
    // 兜底：反复点「显示更多消息」按钮
    for (let i = 0; i < 40 && !el; i++) {
        const btn = document.getElementById('show_more_messages');
        if (!btn) break;
        btn.click();
        await waitFor(() => document.querySelector(sel) || !document.getElementById('show_more_messages'), 350);
        el = document.querySelector(sel);
    }
    return el;
}

async function runChatJumpCommand(mesid) {
    const c = ctx();
    const hasCmd = !c.SlashCommandParser || !c.SlashCommandParser.commands
        || Boolean(c.SlashCommandParser.commands['chat-jump']);
    if (!hasCmd) return false;
    const cmd = `/chat-jump ${mesid}`;
    try {
        if (typeof c.executeSlashCommandsWithOptions === 'function') {
            await c.executeSlashCommandsWithOptions(cmd, { handleExecutionErrors: false });
            return true;
        }
        if (typeof c.executeSlashCommands === 'function') {
            await c.executeSlashCommands(cmd);
            return true;
        }
        const sc = await import('/scripts/slash-commands.js');
        if (sc && typeof sc.executeSlashCommandsWithOptions === 'function') {
            await sc.executeSlashCommandsWithOptions(cmd, { handleExecutionErrors: false });
            return true;
        }
        if (sc && typeof sc.executeSlashCommands === 'function') {
            await sc.executeSlashCommands(cmd);
            return true;
        }
    } catch (e) {
        console.warn(`[${EXT_ID}] /chat-jump 执行失败，回退普通定位`, e);
    }
    return false;
}

let kwChatHitTimer = null;

function clearKwChatHitHighlight() {
    clearTimeout(kwChatHitTimer);
    kwChatHitTimer = null;
    try {
        if (typeof CSS !== 'undefined' && CSS.highlights) {
            CSS.highlights.delete('kwsearch-chat-hit');
        }
    } catch (e) { /* ignore */ }
}

function findChatScrollContainer(el) {
    const chat = document.getElementById('chat');
    if (chat && chat.contains(el) && chat.scrollHeight > chat.clientHeight + 2) return chat;
    for (let node = el && el.parentElement; node && node !== document.body; node = node.parentElement) {
        const oy = getComputedStyle(node).overflowY;
        if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && node.scrollHeight > node.clientHeight + 2) {
            return node;
        }
    }
    return null;
}

// 在目标楼层的渲染正文中定位第一个关键词并平滑居中滚动（不改动消息 DOM）
function locateFirstKeywordInChatMes(mesEl, query, opts) {
    if (!mesEl || !query) return false;
    const root = mesEl.querySelector('.mes_text') || mesEl;
    const useSt = Boolean(opts && opts.chatCaseST === false && typeof kwStConverter === 'function');
    const effQuery = useSt ? kwStConverter(query) : query;

    let re;
    try { re = buildRegex(effQuery, opts || {}); } catch (e) { return false; }

    const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'BR', 'BLOCKQUOTE', 'PRE', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'SUMMARY']);
    const getBlockAncestor = (node) => {
        for (let p = node.parentElement; p && p !== root; p = p.parentElement) {
            if (BLOCK_TAGS.has(p.tagName)) return p;
        }
        return root;
    };

    const segs = [];
    let buf = '', pos = 0, lastBlock = null;
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            const p = node.parentElement;
            if (!p) return NodeFilter.FILTER_REJECT;
            if (p.closest('script, style, noscript')) return NodeFilter.FILTER_REJECT;
            return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
    });
    let node;
    while ((node = tw.nextNode())) {
        const raw = node.nodeValue || '';
        if (!raw) continue;
        const blk = getBlockAncestor(node);
        if (lastBlock && blk !== lastBlock) { buf += '\n'; pos += 1; }
        lastBlock = blk;
        const val = useSt ? kwStConverter(raw) : raw;
        segs.push({ node, start: pos, end: pos + val.length, rawLen: raw.length, convLen: val.length });
        buf += val;
        pos += val.length;
    }
    if (!segs.length) return false;

    const locatePt = (offset) => {
        for (const s of segs) {
            if (offset >= s.start && offset <= s.end) {
                const rel = offset - s.start;
                const mapped = (s.convLen === s.rawLen)
                    ? rel
                    : Math.round((rel / Math.max(1, s.convLen)) * s.rawLen);
                return { node: s.node, offset: Math.max(0, Math.min(s.rawLen, mapped)) };
            }
        }
        return null;
    };

    re.lastIndex = 0;
    const hits = [];
    let m, guard = 0;
    while ((m = re.exec(buf)) !== null && hits.length < 25 && guard++ < 500) {
        if (m[0].length === 0) { re.lastIndex++; continue; }
        hits.push({ start: m.index, end: m.index + m[0].length });
    }
    if (!hits.length) return false;

    const buildRange = (hit) => {
        const a = locatePt(hit.start);
        const b = locatePt(hit.end);
        if (!a || !b) return null;
        try {
            const r = document.createRange();
            r.setStart(a.node, a.offset);
            r.setEnd(b.node, b.offset);
            return r.collapsed ? null : r;
        } catch (e) { return null; }
    };

    // 优先选已展开可见正文里的第一处；若全都在折叠的 <details> 内，则自动展开第一个
    let targetRange = null;
    let detailsFallback = null;
    for (const hit of hits) {
        const range = buildRange(hit);
        if (!range) continue;
        const p = range.startContainer.parentElement;
        const closedDetails = p ? p.closest('details:not([open])') : null;
        if (closedDetails) {
            if (!detailsFallback) detailsFallback = { range, p };
            continue;
        }
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) {
            targetRange = range;
            break;
        }
    }

    if (!targetRange && detailsFallback) {
        let d = detailsFallback.p && detailsFallback.p.closest('details');
        while (d && root.contains(d)) {
            d.open = true;
            d = d.parentElement && d.parentElement.closest('details');
        }
        targetRange = detailsFallback.range;
    }
    if (!targetRange) return false;

    const rect = targetRange.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;

    const scroller = findChatScrollContainer(mesEl);
    if (scroller) {
        const sRect = scroller.getBoundingClientRect();
        const targetTop = scroller.scrollTop + (rect.top - sRect.top) - (scroller.clientHeight / 2) + (rect.height / 2);
        scroller.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    } else {
        window.scrollBy({ top: rect.top - window.innerHeight / 2 + rect.height / 2, behavior: 'smooth' });
    }

    clearKwChatHitHighlight();
    if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
        try {
            const hl = new Highlight(targetRange);
            hl.priority = 3;
            CSS.highlights.set('kwsearch-chat-hit', hl);
            kwChatHitTimer = setTimeout(clearKwChatHitHighlight, 5000);
        } catch (e) { /* ignore */ }
    } else if (targetRange.startContainer.parentElement) {
        flash(targetRange.startContainer.parentElement);
    }
    return true;
}

async function jumpChat(mesid) {
    ensureWiEnhanceStyle();
    const jumped = await runChatJumpCommand(mesid);
    let el = null;
    if (jumped) {
        el = await waitFor(() => document.querySelector(`.mes[mesid="${mesid}"]`), 2500, 60);
    } else {
        // 兜底：旧版酒馆无 /chat-jump 时沿用原逻辑
        el = await ensureMessageRendered(mesid);
    }
    if (!el) {
        if (!jumped) kwToast('没找到这条消息（可能已不在当前聊天）', 'warning');
        return;
    }

    // 等 /chat-jump 自身滚动稳定后，再精准滚到该楼层的第一个关键词处
    setTimeout(() => {
        if (!el.isConnected) return;
        const located = locateFirstKeywordInChatMes(el, kwLastQuery, kwLastOpts);
        if (!located && el.offsetParent !== null) {
            const rect = el.getBoundingClientRect();
            if (!jumped || rect.bottom < 0 || rect.top > window.innerHeight) {
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        }
        flash(el);
    }, jumped ? 220 : 80);
}

// 跳到该角色某个聊天存档的具体楼层（非当前存档先打开，再通过 /chat-jump 定位楼层）
async function jumpChatFile(file, mesid) {
    const c = ctx();
    const cur = (typeof c.getCurrentChatId === 'function') ? c.getCurrentChatId() : null;
    if (cur !== file) {
        if (typeof c.openCharacterChat !== 'function') { kwToast('未能打开该聊天存档', 'warning'); return; }
        try { await c.openCharacterChat(file); }
        catch (e) { console.warn(`[${EXT_ID}] 打开聊天存档失败`, file, e); kwToast('未能打开该聊天存档', 'warning'); return; }
        await waitFor(() => (typeof c.getCurrentChatId === 'function' ? c.getCurrentChatId() === file : true), 5000);
        await waitFor(() => document.querySelector('.mes[mesid]'), 3000);
        await new Promise(r => setTimeout(r, 150));
    }
    if (typeof mesid === 'number') {
        return jumpChat(mesid);
    }
    kwToast('已打开该聊天存档（未定位到具体楼层）', 'info');
}
async function jumpChatAllFloor(jump) {
    const c = ctx();
    const curChar = (c.characters || [])[c.characterId];
    const curChat = (typeof c.getCurrentChatId === 'function') ? c.getCurrentChatId() : null;
    if (typeof jump.swipeIdx !== 'number' && !jump.isGroup && curChar && curChar.avatar === jump.avatar && curChat === jump.file) {
        return jumpChat(jump.mesid);
    }
    return showChatFloorViewer(jump);
}

function showChatFloorViewer(jump) {
    ensureWiEnhanceStyle();
    const c = ctx();
    const text = `${jump.previewText || ''}`;
    const hlOpts = jump.stFold ? { ...kwLastOpts, stFold: true } : kwLastOpts;
    const isSwipe = typeof jump.swipeIdx === 'number';
    const swipeTag = isSwipe ? ` · Swipe ${jump.swipeIdx + 1}/${jump.swipeTotal}` : '';
    const isLocalSwipe = jump.type === 'chatSwipe';
    const headTitle = isLocalSwipe
        ? (jump.file ? `${jump.file} · 历史 Swipe` : '当前聊天 · 历史 Swipe')
        : (jump.isGroup ? `[群] ${jump.groupName} · ${jump.file}` : `${jump.chName} · ${jump.file}`);
    const canSwitch = isLocalSwipe
        || (!jump.isGroup && typeof c.selectCharacterById === 'function')
        || (jump.isGroup && typeof c.openGroupById === 'function');
    const btnLabel = isLocalSwipe
        ? (jump.file ? `打开此存档并跳转至 #${jump.mesid} 楼` : `跳转到 #${jump.mesid} 楼`)
        : `切换到此聊天并跳转至 #${jump.mesid} 楼`;
    const fontSize = getPreviewFontSize();

    const html = `<div class="kwsearch-panel kwv-panel" data-theme="${esc(resolveTheme(getTheme()))}">
      <div class="kwsearch-glass">
        <div class="kwv-head">
          <span class="kwv-preset"><i class="fa-solid fa-comments"></i> ${esc(headTitle)}</span>
          <span class="kwv-name">#${jump.mesid} ${esc(jump.who || '')}${esc(swipeTag)}</span>
          <span class="kwv-head-right">
            ${renderPreviewFontBtnsHtml()}
            <button class="kwv-close" title="关闭"><i class="fa-solid fa-xmark"></i></button>
          </span>
        </div>
        <div class="kwv-body" style="font-size:${fontSize}px !important">${text ? highlightHtml(text, kwLastQuery, hlOpts) : '<span class="kwv-empty">（该楼层无正文内容）</span>'}</div>
        ${canSwitch ? `<div class="kwv-actions">
          <button class="kwv-switch"><i class="fa-solid fa-arrow-right-to-bracket"></i> ${esc(btnLabel)}</button>
        </div>` : ''}
      </div>
    </div>`;

    try {
        c.callGenericPopup(html, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: '关闭' });
    } catch (e) {
        console.warn(`[${EXT_ID}] 打开聊天楼层预览失败`, e);
        kwToast('打开楼层预览失败', 'warning');
        return;
    }
    setTimeout(() => {
        const panels = document.querySelectorAll('.kwv-panel:not(.kwexp-panel)');
        const curPanel = panels[panels.length - 1] || document;
        bindPreviewFontControls(curPanel, curPanel.querySelector('.kwv-body'));
        const sw = curPanel.querySelector('.kwv-switch');
        const cl = curPanel.querySelector('.kwv-close');
        const closePopup = (el) => {
            const dlg = el && el.closest('dialog');
            const ok = dlg && (dlg.querySelector('.popup-button-ok') || dlg.querySelector('.popup-button-close'));
            if (ok) ok.click();
        };
        if (cl) cl.addEventListener('click', () => closePopup(cl), { once: true });
        if (sw) sw.addEventListener('click', async () => {
            closePopup(sw);
            if (isLocalSwipe) {
                if (jump.file) await jumpChatFile(jump.file, jump.mesid);
                else await jumpChat(jump.mesid);
            } else {
                await switchAndJumpChatFloor(jump);
            }
        }, { once: true });
    }, 60);
}

async function switchAndJumpChatFloor(jump) {
    const c = ctx();
    try {
        if (jump.isGroup) {
            if (typeof c.openGroupById === 'function') {
                await c.openGroupById(jump.groupId);
                await waitFor(() => document.querySelector('.mes[mesid]'), 5000);
                await new Promise(r => setTimeout(r, 200));
                return jumpChat(jump.mesid);
            }
            kwToast('当前版本暂不支持自动切换群聊，请手动进入后使用 /chat-jump', 'info');
            return;
        }
        const chars = c.characters || [];
        let chIdx = (chars[jump.chIndex] && chars[jump.chIndex].avatar === jump.avatar)
            ? jump.chIndex
            : chars.findIndex(x => x && x.avatar === jump.avatar);
        if (chIdx < 0) { kwToast(`未找到角色：${jump.chName}`, 'warning'); return; }
        if (Number(c.characterId) !== chIdx) {
            await c.selectCharacterById(chIdx);
            await waitFor(() => Number(ctx().characterId) === chIdx, 5000);
            await new Promise(r => setTimeout(r, 250));
        }
        return jumpChatFile(jump.file, jump.mesid);
    } catch (e) {
        console.warn(`[${EXT_ID}] 切换并跳转聊天失败`, e);
        kwToast('切换聊天失败，请手动切换后跳转', 'warning');
    }
}

/* ---------- 世界书增强跳转：独立卡片 + 高亮脉冲 + 关键词标黄 ---------- */
let kwWiCleanup = null;

function ensureWiEnhanceStyle() {
    if (document.getElementById('kwsearch-wi-enhance-style')) return;
    const style = document.createElement('style');
    style.id = 'kwsearch-wi-enhance-style';
    style.textContent = `
        :root {
            --kw-wi-accent: var(--SmartThemeQuoteColor, var(--SmartThemeBorderColor, #d99b26));
        }
        /* 搜索框右侧灰色细线清空按钮 */
        .kwsearch-input-wrap {
            position: relative; width: 100%; display: block;
        }
        .kwsearch-input-wrap > .kws-input {
            width: 100% !important; padding-right: 34px !important; box-sizing: border-box !important;
        }
        .kws-input-clear {
            position: absolute; right: 6px; top: 50%; transform: translateY(-50%);
            width: 26px; height: 26px; padding: 0; margin: 0; border: none;
            background: transparent; color: #90949c;
            display: inline-flex; align-items: center; justify-content: center;
            cursor: pointer; border-radius: 50%; z-index: 2;
            transition: color 0.15s, background-color 0.15s;
        }
        .kws-input-clear[hidden] { display: none !important; }
        .kws-input-clear:hover, .kws-input-clear:active {
            color: #5c6068; background: rgba(144, 148, 156, 0.16);
        }
        /* 世界书独立定位栏与卡片呼吸灯 */
        .kwsearch-wi-isolated-hide { display: none !important; }
        .kwsearch-wi-iso-bar {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            padding: 8px 12px; margin: 6px 0 10px; border-radius: 10px;
            background: var(--SmartThemeBlurTintColor, rgba(28, 30, 40, 0.9));
            color: var(--SmartThemeBodyColor, inherit);
            border: 1.5px solid var(--kw-wi-accent);
            box-shadow: 0 3px 12px var(--SmartThemeShadowColor, rgba(0, 0, 0, 0.14));
            backdrop-filter: blur(var(--blurStrength, 8px));
            -webkit-backdrop-filter: blur(var(--blurStrength, 8px));
            font-size: 13px; flex-wrap: wrap;
        }
        .kwsearch-wi-iso-info { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
        .kwsearch-wi-iso-info i { color: var(--kw-wi-accent); flex-shrink: 0; }
        .kwsearch-wi-iso-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
        .kwsearch-wi-iso-btn {
            padding: 4px 10px; border-radius: 7px;
            border: 1px solid var(--kw-wi-accent);
            background: color-mix(in srgb, var(--kw-wi-accent) 18%, transparent);
            color: var(--SmartThemeBodyColor, inherit);
            font-size: 12px; cursor: pointer; flex-shrink: 0; font-weight: 600;
        }
        .kwsearch-wi-iso-btn:active { transform: scale(0.96); }
        @keyframes kwsearchWiPulse {
            0%, 100% {
                box-shadow: 0 0 0 2px color-mix(in srgb, var(--kw-wi-accent) 75%, transparent),
                            0 0 14px color-mix(in srgb, var(--kw-wi-accent) 40%, transparent);
            }
            50% {
                box-shadow: 0 0 0 4px var(--kw-wi-accent),
                            0 0 24px color-mix(in srgb, var(--kw-wi-accent) 68%, transparent);
            }
        }
        .kwsearch-wi-card-pinned {
            outline: 2px solid color-mix(in srgb, var(--kw-wi-accent) 82%, transparent) !important;
            border-radius: 8px !important;
        }
        .kwsearch-wi-card-flash {
            animation: kwsearchWiPulse 1.1s ease-in-out 4 !important;
        }
        /* 紧凑关键词导航条 */
        .kwsearch-wi-hlbox {
            margin: 6px 0 8px; border-radius: 9px; overflow: hidden;
            border: 1.5px solid var(--SmartThemeBorderColor, var(--kw-wi-accent));
            background: var(--SmartThemeBlurTintColor, rgba(28, 30, 40, 0.9));
            color: var(--SmartThemeBodyColor, inherit);
            box-shadow: 0 3px 12px var(--SmartThemeShadowColor, rgba(0, 0, 0, 0.12));
            backdrop-filter: blur(var(--blurStrength, 8px));
            -webkit-backdrop-filter: blur(var(--blurStrength, 8px));
        }
        .kwsearch-wi-hlhead {
            display: flex; align-items: center; justify-content: space-between; gap: 6px;
            padding: 6px 10px;
            background: color-mix(in srgb, var(--kw-wi-accent) 14%, transparent);
            font-size: 12px; flex-wrap: wrap;
        }
        .kwsearch-wi-hlmeta { color: var(--SmartThemeBodyColor, inherit); font-weight: 600; }
        .kwsearch-wi-hlmeta i { color: var(--kw-wi-accent); margin-right: 3px; }
        .kwsearch-wi-hlacts { display: flex; align-items: center; gap: 5px; }
        .kwsearch-wi-hlbtn {
            padding: 2px 9px; border-radius: 6px;
            border: 1px solid var(--SmartThemeBorderColor, rgba(128, 128, 128, 0.35));
            background: color-mix(in srgb, var(--SmartThemeBodyColor, #888) 8%, transparent);
            color: var(--SmartThemeBodyColor, inherit);
            font-size: 12px; cursor: pointer;
        }
        .kwsearch-wi-hlbtn:active { transform: scale(0.95); }
        /* 原生 textarea 透明同步高亮层（内层 translate3d 同步滚动，全 !important 防主题干扰） */
        .kwsearch-ta-hl-layer {
            position: absolute !important; pointer-events: none !important; overflow: hidden !important;
            box-sizing: border-box !important; border: 0 !important; margin: 0 !important; padding: 0 !important;
            background: transparent !important; box-shadow: none !important;
            user-select: none !important; -webkit-user-select: none !important;
            visibility: visible !important; opacity: 1 !important;
            min-width: 0 !important; min-height: 0 !important; max-width: none !important; max-height: none !important;
        }
        .kwsearch-ta-hl-inner {
            display: block !important; width: 100% !important; min-height: 100% !important;
            box-sizing: border-box !important; border: 0 !important; margin: 0 !important;
            background: transparent !important; color: transparent !important;
            -webkit-text-fill-color: transparent !important; text-shadow: none !important;
            white-space: pre-wrap !important; overflow-wrap: break-word !important;
            pointer-events: none !important; will-change: transform;
        }
        .kwsearch-ed-mark {
            display: inline !important; padding: 0 !important; margin: 0 !important; border: 0 !important;
            background-color: rgba(255, 212, 59, 0.52) !important; background-image: none !important;
            color: transparent !important; -webkit-text-fill-color: transparent !important;
            text-shadow: none !important; border-radius: 3px !important; font-weight: inherit !important;
            box-shadow: 0 0 0 1px rgba(230, 165, 0, 0.42) !important;
        }
        .kwsearch-ed-mark.is-active {
            background-color: rgba(255, 146, 43, 0.65) !important;
            box-shadow: 0 0 0 1.5px rgba(232, 89, 12, 0.95) !important;
        }
        /* CodeMirror 原生高亮（CSS Custom Highlight API + 降级遮罩层） */
        ::highlight(kwsearch-all) {
            background-color: #ffe066; color: #181818;
        }
        ::highlight(kwsearch-active) {
            background-color: #ff922b; color: #111111;
        }
        ::highlight(kwsearch-chat-hit) {
            background-color: #ffe066; color: #181818;
        }
        .kwsearch-cm-hl-layer {
            position: absolute !important; pointer-events: none !important; overflow: hidden !important; z-index: 99 !important;
        }
        .kwsearch-cm-rect {
            position: absolute !important; background: rgba(255, 212, 59, 0.48) !important; border-radius: 3px !important;
        }
        .kwsearch-cm-rect.is-active {
            background: rgba(255, 146, 43, 0.62) !important;
            box-shadow: 0 0 0 1.5px rgba(232, 89, 12, 0.95) !important;
        }
/* 分类标签多选 + 数字右侧灰色叉叉 */
        .kwsearch-tabs .kws-tab {
            display: inline-flex !important; align-items: center !important; gap: 4px !important;
        }
        .kwsearch-tabs .kws-tab.is-muted {
            opacity: 0.45 !important;
        }
        .kwsearch-tabs .kws-tab-x {
            display: inline-flex; align-items: center; justify-content: center;
            width: 16px; height: 16px; margin-left: 2px; border-radius: 50%;
            color: #8f959e; transition: color 0.15s, background-color 0.15s, opacity 0.15s;
        }
        .kwsearch-tabs .kws-tab.is-muted .kws-tab-x {
            opacity: 0.35;
        }
        .kwsearch-tabs .kws-tab-x:hover, .kwsearch-tabs .kws-tab-x:active {
            color: #50545c; background: rgba(143, 149, 158, 0.22);
        }
/* 只选中「世界书触发词」时卡片高度：约 1.5cm，想微调改 90px 即可 */
        .kwsearch-panel.kw-only-wikey .kwsearch-results .kwsearch-item {
            height: 90px !important;
            max-height: 90px !important;
        }
        /* 单行 <input>（如预设条目名）的透明同步高亮层 */
        .kwsearch-input-hl-inner {
            display: flex !important; align-items: center !important;
            height: 100% !important; min-height: 0 !important;
            width: max-content !important; min-width: 100% !important;
            white-space: pre !important; overflow-wrap: normal !important;
            padding-top: 0 !important; padding-bottom: 0 !important;
        }
        /* 世界书父级卡片 */
        .kwsearch-wb-card {
            margin: 8px 0 12px; padding: 8px; border-radius: 14px;
            border: 1.5px solid color-mix(in srgb, currentColor 18%, transparent);
            background: color-mix(in srgb, currentColor 4%, transparent);
        }
        .kwsearch-wb-head {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            padding: 3px 6px 8px; cursor: pointer; user-select: none; -webkit-user-select: none;
        }
        .kwsearch-wb-card.is-collapsed .kwsearch-wb-head {
            padding-bottom: 3px;
        }
        .kwsearch-wb-card.is-collapsed .kwsearch-wb-body {
            display: none !important;
        }
        .kwsearch-wb-name {
            display: inline-flex; align-items: center; gap: 6px;
            font-weight: 700; font-size: 13.5px; min-width: 0;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .kwsearch-wb-meta {
            display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; font-size: 12px;
        }
        .kwsearch-wb-badge {
            padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600;
            background: color-mix(in srgb, currentColor 10%, transparent);
        }
        .kwsearch-wb-chev {
            font-size: 11px; opacity: 0.7; transition: transform 0.18s ease;
        }
        .kwsearch-wb-card.is-collapsed .kwsearch-wb-chev {
            transform: rotate(-90deg);
        }
        .kwsearch-wb-body > .kwsearch-item:last-child {
            margin-bottom: 0 !important;
        }
        /* 预览卡片统一高度：iPhone 上约 2.5cm（锁死 flex 防止聊天/短卡片长短不一） */
        .kwsearch-results .kwsearch-item {
            height: 150px !important;
            min-height: 150px !important;
            max-height: 150px !important;
            flex: 0 0 150px !important;
            overflow-y: auto !important;
            box-sizing: border-box !important;
            overscroll-behavior: auto;
            -webkit-overflow-scrolling: touch;
        }
        /* 只选中「世界书触发词」时卡片高度：约 1.5cm */
        .kwsearch-panel.kw-only-wikey .kwsearch-results .kwsearch-item {
            height: 90px !important;
            min-height: 90px !important;
            max-height: 90px !important;
            flex: 0 0 90px !important;
        }
        /* 聊天按标签筛选区域 */
        .kwsearch-chatfilter {
            margin: 6px 0 8px; padding: 8px 10px; border-radius: 10px;
            border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
            background: color-mix(in srgb, currentColor 4%, transparent);
            display: flex; flex-direction: column; gap: 6px; font-size: 12.5px;
        }
        .kwsearch-chatfilter[hidden] { display: none !important; }
        .kwcf-head {
            display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        }
        .kwcf-title { font-weight: 600; display: inline-flex; align-items: center; gap: 5px; }
        .kwcf-checks { display: inline-flex; align-items: center; gap: 10px; flex-wrap: wrap; }
        .kwcf-checks label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; margin: 0; }
        .kwcf-row { display: flex; align-items: center; gap: 5px; }
        .kws-chat-tag-inp {
            flex: 1; min-width: 0; height: 30px; padding: 4px 8px; border-radius: 7px; font-size: 12px;
            border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
            background: color-mix(in srgb, currentColor 5%, transparent); color: inherit; box-sizing: border-box;
        }
        .kwcf-icon-btn {
            flex-shrink: 0; width: 30px; height: 30px; border-radius: 7px; cursor: pointer;
            border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
            background: color-mix(in srgb, currentColor 6%, transparent); color: inherit;
            display: inline-flex; align-items: center; justify-content: center; font-size: 12px;
        }
        .kwcf-icon-btn.on {
            background: color-mix(in srgb, var(--kw-wi-accent) 26%, transparent);
            border-color: var(--kw-wi-accent);
        }
        .kwcf-icon-btn.del-on {
            background: rgba(217, 83, 79, 0.24); border-color: rgba(217, 83, 79, 0.8); color: #d9534f;
        }
        .kwcf-box {
            display: flex; align-items: flex-start; gap: 6px; padding: 5px 7px; border-radius: 7px;
            border: 1px dashed color-mix(in srgb, currentColor 18%, transparent);
            background: color-mix(in srgb, currentColor 3%, transparent);
        }
        .kwcf-box[hidden] { display: none !important; }
        .kwcf-sub { flex-shrink: 0; font-size: 11.5px; opacity: 0.72; padding-top: 2px; }
        .kwcf-chips { display: flex; flex-wrap: wrap; gap: 4px; max-height: 84px; overflow-y: auto; flex: 1; }
        .kwcf-chip {
            padding: 2px 7px; border-radius: 5px; font-size: 11.5px; cursor: pointer;
            border: 1px solid color-mix(in srgb, var(--kw-wi-accent) 55%, transparent);
            background: color-mix(in srgb, var(--kw-wi-accent) 16%, transparent);
            user-select: none; -webkit-user-select: none;
        }
        .kwcf-chip.detected {
            border-color: color-mix(in srgb, currentColor 24%, transparent);
            background: color-mix(in srgb, currentColor 8%, transparent);
        }
        .kwcf-chip.del-mode {
            border-color: rgba(217, 83, 79, 0.72); background: rgba(217, 83, 79, 0.18);
        }
        /* 未开启的预设 / 世界书条目名：中间加删除线 */
        .kwsearch-title-off {
            text-decoration: line-through !important;
            text-decoration-thickness: 1.5px !important;
            opacity: 0.62 !important;
        }
/* 取消卡片内部滚动，防止滑屏时误滚卡片内容 */
        .kwsearch-results .kwsearch-item {
            overflow: hidden !important;
            overflow-y: hidden !important;
            touch-action: pan-y;
        }
        .kwsearch-item-head {
            display: flex !important; align-items: center !important;
            justify-content: space-between !important; gap: 6px !important;
        }
        .kwsearch-item-head .kwsearch-title {
            min-width: 0; flex: 1;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .kwsearch-item-right {
            display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
        }
        .kwsearch-expand-btn {
            display: inline-flex; align-items: center; justify-content: center;
            width: 24px; height: 24px; padding: 0; margin: 0; border-radius: 6px;
            border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
            background: color-mix(in srgb, currentColor 7%, transparent);
            color: inherit; opacity: 0.78; cursor: pointer; flex-shrink: 0;
            transition: opacity 0.15s, background-color 0.15s, transform 0.12s;
        }
        .kwsearch-expand-btn:hover, .kwsearch-expand-btn:active {
            opacity: 1; background: color-mix(in srgb, currentColor 16%, transparent);
            transform: scale(0.95);
        }
        /* 展开全文预览弹窗 */
        dialog:has(.kwexp-panel) .popup-controls { display: none !important; }
        .kwexp-head {
            display: flex; align-items: center; justify-content: space-between; gap: 8px;
            padding-bottom: 8px; margin-bottom: 8px;
            border-bottom: 1px solid color-mix(in srgb, currentColor 14%, transparent);
        }
        .kwexp-title {
            font-weight: 700; font-size: 14px; min-width: 0; flex: 1;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .kwexp-cnt {
            font-size: 12px; font-weight: 600; padding: 2px 7px; border-radius: 999px;
            background: color-mix(in srgb, currentColor 10%, transparent); flex-shrink: 0;
        }
        .kwexp-body {
            max-height: 56vh; overflow-y: auto; padding: 10px 12px; border-radius: 10px;
            border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
            background: color-mix(in srgb, currentColor 4%, transparent);
            white-space: pre-wrap; word-break: break-word; font-size: 13.5px; line-height: 1.6;
            -webkit-overflow-scrolling: touch;
        }
        .kwexp-body mark {
            background: #ffe066; color: #181818; border-radius: 3px; padding: 0 2px; font-weight: 600;
        }
        .kwexp-actions {
            display: flex; align-items: center; justify-content: flex-end; gap: 10px;
            margin-top: 12px;
        }
        .kwexp-btn {
            flex: 1; max-width: 150px; padding: 8px 14px; border-radius: 9px;
            font-size: 13.5px; font-weight: 600; cursor: pointer;
            border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
            background: color-mix(in srgb, currentColor 8%, transparent); color: inherit;
            display: inline-flex; align-items: center; justify-content: center; gap: 5px;
        }
        .kwexp-btn.kwexp-primary {
            border-color: var(--kw-wi-accent);
            background: color-mix(in srgb, var(--kw-wi-accent) 26%, transparent);
        }
        .kwexp-btn:active { transform: scale(0.97); }
/* 缩小卡片右上角展开按钮与标题齐平，同时保留舒适隐形触控区 */
        .kwsearch-item-right {
            gap: 6px !important;
        }
        .kwsearch-expand-btn {
            position: relative !important;
            width: 18px !important; height: 18px !important;
            border-radius: 5px !important; padding: 0 !important;
            line-height: 1 !important;
        }
        .kwsearch-expand-btn::after {
            content: ''; position: absolute; inset: -5px;
        }
        .kwsearch-expand-btn svg {
            width: 10px !important; height: 10px !important; display: block !important;
        }
        /* 展开大窗口：字号调节组 + 50dvh 高度 + 底部按钮居中 + 彻底去聚焦蓝框 */
        .kwexp-head-right {
            display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
        }
        .kwexp-font-grp {
            display: inline-flex; align-items: center; gap: 4px;
        }
        .kwexp-font-btn {
            display: inline-flex; align-items: center; justify-content: center;
            width: 22px; height: 22px; padding: 0; margin: 0; border-radius: 6px;
            border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
            background: color-mix(in srgb, currentColor 7%, transparent);
            color: inherit; cursor: pointer; flex-shrink: 0;
            transition: opacity 0.15s, background-color 0.15s, transform 0.12s;
        }
        .kwexp-font-btn:hover, .kwexp-font-btn:active {
            background: color-mix(in srgb, currentColor 16%, transparent);
            transform: scale(0.94);
        }
        .kwexp-font-btn:disabled {
            opacity: 0.32; cursor: default; transform: none;
        }
        .kwexp-body {
            max-height: 50vh !important;
            max-height: 50dvh !important;
        }
        .kwexp-actions {
            justify-content: center !important;
            width: 100% !important; gap: 12px !important;
            margin: 12px 0 0 !important; padding: 0 !important;
            box-sizing: border-box !important;
        }
        .kwexp-btn {
            flex: 1 1 0 !important; max-width: 150px !important;
            margin: 0 !important; box-sizing: border-box !important;
        }
        .kwexp-panel button,
        .kwexp-panel button:focus,
        .kwexp-panel button:focus-visible {
            outline: none !important;
            box-shadow: none !important;
            -webkit-tap-highlight-color: transparent;
        }
/* A+ / A- 按钮尺寸与三处预览窗统一样式 */
        .kwexp-font-btn {
            width: auto !important; min-width: 28px !important; height: 22px !important;
            padding: 0 5px !important; font-size: 11px !important; font-weight: 700 !important;
            line-height: 1 !important; letter-spacing: -0.3px !important; white-space: nowrap !important;
        }
        .kwv-head-right {
            margin-left: auto; display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
        }
        .kwv-head-right .kwv-close {
            margin-left: 0 !important;
        }
        .kwv-panel .kwexp-font-btn,
        .kwv-panel .kwexp-font-btn:focus,
        .kwv-panel .kwexp-font-btn:focus-visible {
            outline: none !important; box-shadow: none !important;
            -webkit-tap-highlight-color: transparent;
        }
/* 展开预览弹窗：自适应包裹内容并强制上下居中 */
        dialog:has(.kwexp-panel) {
            height: fit-content !important;
            min-height: 0 !important;
            max-height: 86dvh !important;
            top: 0 !important;
            bottom: 0 !important;
            margin: auto !important;
        }
        dialog:has(.kwexp-panel) .popup-body,
        dialog:has(.kwexp-panel) .popup-content,
        .kwexp-panel,
        .kwexp-panel .kwsearch-glass {
            height: auto !important;
            min-height: 0 !important;
        }
        .kwexp-body {
            max-height: 56vh !important;
            max-height: 56dvh !important;
        }
        /* 搜索主界面固定高度：iPhone 上最高约 12.8cm（768px），外层锁死仅结果列表滚动 */
        dialog:has(.kwsearch-panel:not(.kwv-panel)) {
            height: min(768px, 86dvh) !important;
            max-height: min(768px, 86dvh) !important;
            top: 0 !important;
            bottom: 0 !important;
            margin: auto !important;
            overflow: hidden !important;
            box-sizing: border-box !important;
        }
        dialog:has(.kwsearch-panel:not(.kwv-panel)) .popup-body {
            display: flex !important;
            flex-direction: column !important;
            height: 100% !important;
            min-height: 0 !important;
            overflow: hidden !important;
            box-sizing: border-box !important;
        }
        dialog:has(.kwsearch-panel:not(.kwv-panel)) .popup-content {
            display: flex !important;
            flex-direction: column !important;
            flex: 1 1 0 !important;
            height: auto !important;
            min-height: 0 !important;
            overflow: hidden !important;
            box-sizing: border-box !important;
        }
        dialog:has(.kwsearch-panel:not(.kwv-panel)) .popup-controls {
            flex-shrink: 0 !important;
        }
        .kwsearch-modal .kwsearch-panel:not(.kwv-panel) {
            height: min(768px, 86dvh) !important;
            max-height: min(768px, 86dvh) !important;
        }
        .kwsearch-panel:not(.kwv-panel),
        .kwsearch-panel:not(.kwv-panel) > .kwsearch-glass {
            display: flex !important;
            flex-direction: column !important;
            flex: 1 1 0 !important;
            height: 100% !important;
            min-height: 0 !important;
            max-height: none !important;
            overflow: hidden !important;
            box-sizing: border-box !important;
        }
        .kwsearch-panel:not(.kwv-panel) > .kwsearch-glass > * {
            flex-shrink: 0;
        }
        .kwsearch-panel:not(.kwv-panel) .kwsearch-collapsible {
            flex: 0 1 auto !important;
            min-height: 0 !important;
            max-height: 62% !important;
            overflow-y: auto !important;
            -webkit-overflow-scrolling: touch;
        }
        .kwsearch-panel:not(.kwv-panel) .kwsearch-collapsible.is-collapsed {
            display: none !important;
        }
        .kwsearch-panel:not(.kwv-panel) .kwsearch-tabs {
            flex-shrink: 0 !important;
            max-height: 92px;
            overflow-y: auto;
        }
        .kwsearch-panel:not(.kwv-panel) .kwsearch-results {
            flex: 1 1 0 !important;
            min-height: 0 !important;
            max-height: none !important;
            overflow-y: auto !important;
            -webkit-overflow-scrolling: touch;
            overscroll-behavior: contain;
        }
        /* 「搜索」左侧折叠/展开按钮 */
        .kwsearch-action-row {
            display: flex !important;
            align-items: center !important;
            gap: 8px !important;
            flex-shrink: 0 !important;
            margin: 4px 0 6px !important;
        }
        .kws-fold-btn {
            margin-left: auto !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            gap: 4px !important;
            padding: 5px 11px !important;
            border-radius: 999px !important;
            border: 1px solid color-mix(in srgb, currentColor 24%, transparent) !important;
            background: color-mix(in srgb, currentColor 7%, transparent) !important;
            color: inherit !important;
            font-size: 12.5px !important;
            font-weight: 600 !important;
            line-height: 1.2 !important;
            cursor: pointer !important;
            white-space: nowrap !important;
            flex-shrink: 0 !important;
            outline: none !important;
            box-shadow: none !important;
            -webkit-tap-highlight-color: transparent;
            transition: background-color 0.15s, transform 0.12s;
        }
        .kws-fold-btn:active {
            transform: scale(0.96);
        }
        .kws-fold-btn.is-collapsed {
            border-color: var(--kw-wi-accent) !important;
            background: color-mix(in srgb, var(--kw-wi-accent) 20%, transparent) !important;
        }
    `;
    document.head.appendChild(style);
}

function clearKwCssHighlights() {
    try {
        if (typeof CSS !== 'undefined' && CSS.highlights) {
            CSS.highlights.delete('kwsearch-all');
            CSS.highlights.delete('kwsearch-active');
        }
    } catch (e) { /* ignore */ }
}

function attachNativeEditorHighlightBar({ host, ta, cmEditor, initialText, query, opts, insertBeforeEl }) {
    if (!host) return;
    if (typeof host._kwHlCleanup === 'function') {
        host._kwHlCleanup();
        host._kwHlCleanup = null;
    }
    host.querySelectorAll('.kwsearch-wi-hlbox').forEach(n => n.remove());
    if (!query) return;

    const isCm = Boolean(cmEditor && (!ta || ta.offsetParent === null));
    if (!isCm && !ta) return;

    const cmScroller = isCm ? (cmEditor.querySelector('.cm-scroller, .CodeMirror-scroll') || cmEditor) : null;
    const cmContent = isCm ? (cmEditor.querySelector('.cm-content, .CodeMirror-code') || cmScroller) : null;
    const getCmView = () => (cmContent && cmContent.cmView && cmContent.cmView.view)
        || (cmEditor && cmEditor.cmView && cmEditor.cmView.view) || null;

    const getText = () => {
        if (isCm) {
            const view = getCmView();
            if (view && view.state && view.state.doc) return view.state.doc.toString();
            if (ta && ta.value) return ta.value;
            return `${initialText || (cmContent ? cmContent.innerText : '') || ''}`;
        }
        return ta.value || '';
    };

    const scanMatches = (text) => {
        let re;
        try { re = buildRegex(query, opts || {}); } catch (e) { return []; }
        re.lastIndex = 0;
        const out = [];
        let m, guard = 0;
        while ((m = re.exec(text)) !== null && guard++ < 5000) {
            if (m[0].length === 0) { re.lastIndex++; continue; }
            out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
        }
        return out;
    };

    let matches = scanMatches(getText());
    if (!matches.length) return;

    const EYE_OPEN_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
    const EYE_CLOSED_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M3 8.5Q12 17 21 8.5"/><path d="M6.5 11.2L4.5 14M9.8 12.5L8.9 15.8M14.2 12.5L15.1 15.8M17.5 11.2L19.5 14"/></svg>';

    const bar = document.createElement('div');
    bar.className = 'kwsearch-wi-hlbox';
    bar.innerHTML = `
        <div class="kwsearch-wi-hlhead">
            <span class="kwsearch-wi-hlmeta"><i class="fa-solid fa-highlighter"></i> 关键词匹配：<span class="kw-wi-idx">1</span>/<span class="kw-wi-total">${matches.length}</span></span>
            <div class="kwsearch-wi-hlacts">
                <button type="button" class="kwsearch-wi-hlbtn kw-wi-prev" title="上一处">◀</button>
                <button type="button" class="kwsearch-wi-hlbtn kw-wi-next" title="下一处">▶</button>
                <button type="button" class="kwsearch-wi-hlbtn kw-wi-toggle" title="隐藏高亮" aria-pressed="true" style="display:inline-flex;align-items:center;justify-content:center;padding:3px 8px;">${EYE_OPEN_SVG}</button>
            </div>
        </div>
    `;
    const anchor = insertBeforeEl || (isCm ? cmEditor : ta);
    if (anchor && anchor.parentElement) anchor.parentElement.insertBefore(bar, anchor);
    else host.prepend(bar);

    const idxSpan = bar.querySelector('.kw-wi-idx');
    const totalSpan = bar.querySelector('.kw-wi-total');
    const prevBtn = bar.querySelector('.kw-wi-prev');
    const nextBtn = bar.querySelector('.kw-wi-next');
    const toggleBtn = bar.querySelector('.kw-wi-toggle');
    let cur = 0;
    let alive = true;
    let hlVisible = true;
    const disposers = [];

    const updateBarState = () => {
        totalSpan.textContent = String(matches.length);
        idxSpan.textContent = matches.length ? String(cur + 1) : '0';
        const multi = matches.length > 1;
        prevBtn.hidden = !multi;
        nextBtn.hidden = !multi;
    };

    const syncToggleBtn = () => {
        toggleBtn.innerHTML = hlVisible ? EYE_OPEN_SVG : EYE_CLOSED_SVG;
        toggleBtn.title = hlVisible ? '隐藏高亮' : '显示高亮';
        toggleBtn.setAttribute('aria-pressed', String(hlVisible));
        toggleBtn.style.opacity = hlVisible ? '' : '0.68';
    };

    let paintAndScroll = () => {};
    let repaintOnly = () => {};
    let hideHl = () => {};
    let showHl = () => {};

    if (!isCm) {
        // ---- 分支 A：原生 <textarea> 透明同步高亮层 ----
        const setImp = (el, prop, val) => el.style.setProperty(prop, val, 'important');
        const parent = ta.parentElement;
        if (parent && getComputedStyle(parent).position === 'static') {
            parent.style.setProperty('position', 'relative', 'important');
        }
        const outer = document.createElement('div');
        outer.className = 'kwsearch-ta-hl-layer';
        const inner = document.createElement('div');
        inner.className = 'kwsearch-ta-hl-inner';
        outer.appendChild(inner);
        if (parent) parent.insertBefore(outer, ta.nextSibling);
        else host.appendChild(outer);

        const syncScroll = () => {
            if (!alive || !hlVisible) return;
            setImp(inner, 'transform', `translate3d(${-ta.scrollLeft}px, ${-ta.scrollTop}px, 0)`);
        };

        const syncLayout = () => {
            if (!alive || !hlVisible || !ta.isConnected) {
                setImp(outer, 'display', 'none');
                return false;
            }
            const taRect = ta.getBoundingClientRect();
            if (taRect.width < 2 || taRect.height < 2) {
                setImp(outer, 'display', 'none');
                return false;
            }
            setImp(outer, 'display', 'block');
            const cs = getComputedStyle(ta);
            const bl = parseFloat(cs.borderLeftWidth) || 0;
            const bt = parseFloat(cs.borderTopWidth) || 0;
            const taZ = parseInt(cs.zIndex, 10);
            const zIdx = Math.max(99, isNaN(taZ) ? 99 : taZ + 1);

            const op = outer.offsetParent;
            let left = ta.offsetLeft + bl;
            let top = ta.offsetTop + bt;
            if (op) {
                const opRect = op.getBoundingClientRect();
                const opCs = getComputedStyle(op);
                const opBl = parseFloat(opCs.borderLeftWidth) || 0;
                const opBt = parseFloat(opCs.borderTopWidth) || 0;
                left = taRect.left - opRect.left - opBl + op.scrollLeft + bl;
                top = taRect.top - opRect.top - opBt + op.scrollTop + bt;
            }

            setImp(outer, 'left', left + 'px');
            setImp(outer, 'top', top + 'px');
            setImp(outer, 'width', ta.clientWidth + 'px');
            setImp(outer, 'height', ta.clientHeight + 'px');
            setImp(outer, 'z-index', String(zIdx));
            setImp(outer, 'border-radius', cs.borderRadius);

            setImp(inner, 'padding-top', cs.paddingTop);
            setImp(inner, 'padding-right', cs.paddingRight);
            setImp(inner, 'padding-bottom', cs.paddingBottom);
            setImp(inner, 'padding-left', cs.paddingLeft);
            setImp(inner, 'font-family', cs.fontFamily);
            setImp(inner, 'font-size', cs.fontSize);
            setImp(inner, 'font-weight', cs.fontWeight);
            setImp(inner, 'font-style', cs.fontStyle);
            setImp(inner, 'font-variant', cs.fontVariant);
            setImp(inner, 'letter-spacing', cs.letterSpacing);
            setImp(inner, 'word-spacing', cs.wordSpacing);
            setImp(inner, 'line-height', cs.lineHeight);
            setImp(inner, 'text-indent', cs.textIndent);
            setImp(inner, 'text-transform', cs.textTransform);
            setImp(inner, 'text-align', cs.textAlign);
            setImp(inner, 'direction', cs.direction);
            setImp(inner, 'tab-size', cs.tabSize);
            setImp(inner, 'word-break', cs.wordBreak);
            syncScroll();
            return true;
        };

        const renderMarks = () => {
            if (!hlVisible) {
                setImp(outer, 'display', 'none');
                return false;
            }
            const text = getText();
            let html = '', last = 0;
            matches.forEach((it, i) => {
                html += esc(text.slice(last, it.start))
                    + `<span class="kwsearch-ed-mark${i === cur ? ' is-active' : ''}" data-mi="${i}">${esc(it.text)}</span>`;
                last = it.end;
            });
            html += esc(text.slice(last));
            if (text.endsWith('\n')) html += ' ';
            inner.innerHTML = html;
            return syncLayout();
        };

        hideHl = () => { setImp(outer, 'display', 'none'); };
        showHl = () => { renderMarks(); };
        repaintOnly = () => { if (hlVisible) renderMarks(); };
        paintAndScroll = () => {
            if (!hlVisible || !renderMarks()) return;
            const mk = inner.querySelector('.kwsearch-ed-mark.is-active');
            if (mk && ta.clientHeight > 0) {
                const inRect = inner.getBoundingClientRect();
                const mkRect = mk.getBoundingClientRect();
                const mkTop = mkRect.top - inRect.top;
                ta.scrollTop = Math.max(0, mkTop - ta.clientHeight / 2 + mkRect.height / 2);
                syncScroll();
                requestAnimationFrame(() => { if (alive && hlVisible) { syncLayout(); syncScroll(); } });
            }
        };

        let scrollRaf = null;
        const onScroll = () => {
            if (!hlVisible || scrollRaf) return;
            scrollRaf = requestAnimationFrame(() => { scrollRaf = null; syncScroll(); });
        };
        const onInput = () => {
            matches = scanMatches(getText());
            if (cur >= matches.length) cur = Math.max(0, matches.length - 1);
            updateBarState();
            if (hlVisible) renderMarks();
        };
        const onLayoutKick = () => { if (!alive) return; if (!host.isConnected || !ta.isConnected) { cleanup(); return; } if (hlVisible) syncLayout(); };

        ta.addEventListener('scroll', onScroll, { passive: true });
        ta.addEventListener('input', onInput);
        ta.addEventListener('focus', onLayoutKick);
        window.addEventListener('resize', onLayoutKick);

        let waitTries = 0;
        const waitTimer = setInterval(() => {
            if (!alive || ++waitTries > 25) { clearInterval(waitTimer); return; }
            if (ta.getBoundingClientRect().height > 10) {
                clearInterval(waitTimer);
                if (hlVisible) paintAndScroll();
            }
        }, 80);

        disposers.push(() => {
            clearInterval(waitTimer);
            if (scrollRaf) cancelAnimationFrame(scrollRaf);
            ta.removeEventListener('scroll', onScroll);
            ta.removeEventListener('input', onInput);
            ta.removeEventListener('focus', onLayoutKick);
            window.removeEventListener('resize', onLayoutKick);
            outer.remove();
        });
        if (typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(() => { if (alive && hlVisible) syncLayout(); });
            ro.observe(ta);
            disposers.push(() => ro.disconnect());
        }
    } else {
        // ---- 分支 B：CodeMirror 原生高亮 ----
        const canCssHl = typeof CSS !== 'undefined' && Boolean(CSS.highlights) && typeof Highlight === 'function';
        let rectLayer = null;
        if (!canCssHl) {
            const p = cmEditor.parentElement || host;
            if (getComputedStyle(p).position === 'static') p.style.position = 'relative';
            rectLayer = document.createElement('div');
            rectLayer.className = 'kwsearch-cm-hl-layer';
            p.appendChild(rectLayer);
            disposers.push(() => rectLayer && rectLayer.remove());
        }

        const collectDomRanges = () => {
            const allRanges = [], activeRanges = [];
            const view = getCmView();
            const fullText = getText();

            if (view && typeof view.domAtPos === 'function') {
                const vis = Array.isArray(view.visibleRanges) ? view.visibleRanges : null;
                for (let i = 0; i < matches.length; i++) {
                    const hit = matches[i];
                    if (vis && !vis.some(r => hit.start >= r.from && hit.end <= r.to)) continue;
                    try {
                        const a = view.domAtPos(hit.start);
                        const b = view.domAtPos(hit.end);
                        if (!a || !b || !a.node || !b.node) continue;
                        const range = document.createRange();
                        range.setStart(a.node, a.offset);
                        range.setEnd(b.node, b.offset);
                        if (!range.collapsed) {
                            if (i === cur) activeRanges.push(range);
                            else allRanges.push(range);
                        }
                    } catch (e) { /* ignore */ }
                }
                if (allRanges.length || activeRanges.length) return { allRanges, activeRanges };
            }

            if (!cmContent) return { allRanges, activeRanges };
            const lines = Array.from(cmContent.querySelectorAll('.cm-line, .CodeMirror-line'));
            const segs = [];
            let buf = '', pos = 0;
            const walkLine = (root) => {
                const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                let node;
                while ((node = tw.nextNode())) {
                    const v = node.nodeValue || '';
                    if (!v) continue;
                    segs.push({ node, start: pos, end: pos + v.length });
                    buf += v;
                    pos += v.length;
                }
            };
            if (lines.length) {
                lines.forEach((ln, idx) => {
                    walkLine(ln);
                    if (idx < lines.length - 1) { buf += '\n'; pos += 1; }
                });
            } else {
                walkLine(cmContent);
            }

            const visMatches = scanMatches(buf);
            const locatePt = (offset) => {
                for (const s of segs) {
                    if (offset >= s.start && offset <= s.end) return { node: s.node, offset: offset - s.start };
                }
                return null;
            };
            const targetHit = matches[cur];
            const targetCtx = targetHit ? fullText.slice(Math.max(0, targetHit.start - 10), Math.min(fullText.length, targetHit.end + 10)) : '';
            let activeFound = false;

            visMatches.forEach((vm, idx) => {
                const a = locatePt(vm.start);
                const b = locatePt(vm.end);
                if (!a || !b) return;
                try {
                    const range = document.createRange();
                    range.setStart(a.node, a.offset);
                    range.setEnd(b.node, b.offset);
                    if (range.collapsed) return;
                    let isAct = false;
                    if (visMatches.length === matches.length) {
                        isAct = idx === cur;
                    } else if (!activeFound && targetCtx) {
                        const ctxSlice = buf.slice(Math.max(0, vm.start - 10), Math.min(buf.length, vm.end + 10));
                        if (ctxSlice === targetCtx) { isAct = true; activeFound = true; }
                    }
                    if (isAct) activeRanges.push(range);
                    else allRanges.push(range);
                } catch (e) { /* ignore */ }
            });
            return { allRanges, activeRanges };
        };

        hideHl = () => {
            clearKwCssHighlights();
            if (rectLayer) {
                rectLayer.innerHTML = '';
                rectLayer.style.display = 'none';
            }
        };

        const renderCm = () => {
            if (!alive || !hlVisible) {
                hideHl();
                return { allRanges: [], activeRanges: [] };
            }
            if (rectLayer) rectLayer.style.display = '';
            const res = collectDomRanges();
            if (canCssHl) {
                try {
                    if (res.allRanges.length) {
                        const hAll = new Highlight(...res.allRanges);
                        hAll.priority = 1;
                        CSS.highlights.set('kwsearch-all', hAll);
                    } else CSS.highlights.delete('kwsearch-all');
                    if (res.activeRanges.length) {
                        const hAct = new Highlight(...res.activeRanges);
                        hAct.priority = 2;
                        CSS.highlights.set('kwsearch-active', hAct);
                    } else CSS.highlights.delete('kwsearch-active');
                } catch (e) { /* ignore */ }
            } else if (rectLayer && cmScroller) {
                const p = rectLayer.parentElement;
                const pRect = p.getBoundingClientRect();
                const sRect = cmScroller.getBoundingClientRect();
                rectLayer.style.left = (sRect.left - pRect.left) + 'px';
                rectLayer.style.top = (sRect.top - pRect.top) + 'px';
                rectLayer.style.width = sRect.width + 'px';
                rectLayer.style.height = sRect.height + 'px';
                rectLayer.innerHTML = '';
                const draw = (ranges, active) => {
                    ranges.forEach(rg => {
                        Array.from(rg.getClientRects()).forEach(rc => {
                            if (!rc.width || !rc.height) return;
                            const d = document.createElement('div');
                            d.className = 'kwsearch-cm-rect' + (active ? ' is-active' : '');
                            d.style.left = (rc.left - sRect.left) + 'px';
                            d.style.top = (rc.top - sRect.top) + 'px';
                            d.style.width = rc.width + 'px';
                            d.style.height = rc.height + 'px';
                            rectLayer.appendChild(d);
                        });
                    });
                };
                draw(res.allRanges, false);
                draw(res.activeRanges, true);
            }
            return res;
        };

        showHl = () => { renderCm(); };
        repaintOnly = () => { if (hlVisible) renderCm(); };
        paintAndScroll = () => {
            if (!alive || !hlVisible || !matches.length || !cmScroller) return;
            const hit = matches[cur];
            const view = getCmView();
            const fullLen = getText().length || 1;
            if (view && typeof view.lineBlockAt === 'function') {
                try {
                    const block = view.lineBlockAt(hit.start);
                    cmScroller.scrollTop = Math.max(0, block.top - cmScroller.clientHeight / 2 + block.height / 2);
                } catch (e) { /* ignore */ }
            } else {
                const pre = renderCm();
                if (pre.activeRanges[0]) {
                    const rRect = pre.activeRanges[0].getBoundingClientRect();
                    const sRect = cmScroller.getBoundingClientRect();
                    cmScroller.scrollTop = Math.max(0, cmScroller.scrollTop + (rRect.top - sRect.top) - sRect.height / 2 + rRect.height / 2);
                } else {
                    cmScroller.scrollTop = Math.max(0, (hit.start / fullLen) * cmScroller.scrollHeight - cmScroller.clientHeight / 2);
                }
            }
            requestAnimationFrame(() => {
                if (!alive || !hlVisible) return;
                const after = renderCm();
                if (after.activeRanges[0]) {
                    const rRect = after.activeRanges[0].getBoundingClientRect();
                    const sRect = cmScroller.getBoundingClientRect();
                    if (rRect.top < sRect.top + 16 || rRect.bottom > sRect.bottom - 16) {
                        cmScroller.scrollTop = Math.max(0, cmScroller.scrollTop + (rRect.top - sRect.top) - sRect.height / 2 + rRect.height / 2);
                        requestAnimationFrame(() => { if (alive && hlVisible) renderCm(); });
                    }
                }
            });
        };

        let scrollRaf = null;
        const onCmScroll = () => {
            if (!hlVisible || scrollRaf) return;
            scrollRaf = requestAnimationFrame(() => { scrollRaf = null; renderCm(); });
        };
        let editTimer = null;
        const onCmInput = () => {
            clearTimeout(editTimer);
            editTimer = setTimeout(() => {
                if (!alive) return;
                matches = scanMatches(getText());
                if (cur >= matches.length) cur = Math.max(0, matches.length - 1);
                updateBarState();
                if (hlVisible) renderCm();
            }, 140);
        };
        if (cmScroller) cmScroller.addEventListener('scroll', onCmScroll, { passive: true });
        if (cmContent) cmContent.addEventListener('input', onCmInput);
        disposers.push(() => {
            if (cmScroller) cmScroller.removeEventListener('scroll', onCmScroll);
            if (cmContent) cmContent.removeEventListener('input', onCmInput);
            if (scrollRaf) cancelAnimationFrame(scrollRaf);
            clearTimeout(editTimer);
            clearKwCssHighlights();
        });
    }

    const cleanup = () => {
        if (!alive) return;
        alive = false;
        disposers.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } });
        bar.remove();
        if (host._kwHlCleanup === cleanup) host._kwHlCleanup = null;
    };
    host._kwHlCleanup = cleanup;

    const activate = (idx) => {
        if (!matches.length) return;
        if (!hlVisible) {
            hlVisible = true;
            syncToggleBtn();
        }
        cur = (idx + matches.length) % matches.length;
        updateBarState();
        paintAndScroll();
    };

    prevBtn.addEventListener('click', () => activate(cur - 1));
    nextBtn.addEventListener('click', () => activate(cur + 1));
    toggleBtn.addEventListener('click', () => {
        hlVisible = !hlVisible;
        syncToggleBtn();
        if (hlVisible) showHl();
        else hideHl();
    });

    updateBarState();
    syncToggleBtn();
    activate(0);
    setTimeout(() => { if (alive && hlVisible) paintAndScroll(); }, 280);
    setTimeout(() => { if (alive && hlVisible) repaintOnly(); }, 600);
}

function attachWiHighlightBox(cardEl, query, opts, focusKey = false) {
    if (!cardEl) return;
    const contentTa = cardEl.querySelector('textarea[name="content"]');
    const keyTa = cardEl.querySelector('textarea[name="key"]');
    const secKeyTa = cardEl.querySelector('textarea[name="keysecondary"]');
    const hasMatch = (taEl) => {
        if (!taEl || !taEl.value || !query) return false;
        try {
            const re = buildRegex(query, opts || {});
            re.lastIndex = 0;
            return re.test(taEl.value);
        } catch (e) { return false; }
    };

    let ta = contentTa;
    let cmEditor = (contentTa && contentTa.parentElement && contentTa.parentElement.querySelector('.cm-editor, .CodeMirror'))
        || cardEl.querySelector('.cm-editor, .CodeMirror');

    if (focusKey) {
        if (hasMatch(keyTa)) { ta = keyTa; cmEditor = null; }
        else if (hasMatch(secKeyTa)) { ta = secKeyTa; cmEditor = null; }
    } else if (!cmEditor && !hasMatch(contentTa)) {
        if (hasMatch(keyTa)) { ta = keyTa; cmEditor = null; }
        else if (hasMatch(secKeyTa)) { ta = secKeyTa; cmEditor = null; }
    }

    attachNativeEditorHighlightBar({ host: cardEl, ta, cmEditor, query, opts });
}

async function jumpWorldInfo(book, uid, focusKey = false) {
    const $ = window.jQuery;
    if (!$) return;
    ensureWiEnhanceStyle();

    if (typeof kwWiCleanup === 'function') { kwWiCleanup(false); kwWiCleanup = null; }

    // 1. 打开世界书抽屉
    if (!$('#WorldInfo').is(':visible')) $('#WIDrawerIcon').trigger('click');
    const selEl = await waitFor(() => document.getElementById('world_editor_select'), 4000);
    if (!selEl) { kwToast('未能打开世界书界面', 'warning'); return; }

    // 2. 精确匹配目标世界书选项
    let targetVal = null;
    const matchedOpt = Array.from(selEl.options).find(o => o.textContent.trim() === book);
    if (matchedOpt) targetVal = matchedOpt.value;
    if (targetVal === null) {
        const names = ctx().getWorldInfoNames ? ctx().getWorldInfoNames() : (window.world_names || []);
        const index = names.indexOf(book);
        if (index >= 0) targetVal = String(index);
    }
    if (targetVal === null) { kwToast(`没找到世界书：${book}`, 'warning'); return; }

    const searchInput = document.getElementById('world_info_search');
    const listEl = document.getElementById('world_popup_entries_list');
    const entrySel = `#world_popup_entries_list .world_entry[uid="${uid}"]`;
    const needSwitch = String(selEl.value) !== String(targetVal);

    // 3. 切换世界书并等待新 DOM 渲染完成
    if (needSwitch) {
        const oldFirst = listEl ? listEl.firstElementChild : null;
        if (searchInput && searchInput.value) searchInput.value = '';
        $('#world_editor_select').val(targetVal).trigger('change');
        if (oldFirst) await waitFor(() => !oldFirst.isConnected, 3000, 50);
        await waitFor(() => document.querySelector('#world_popup_entries_list .world_entry'), 5000, 60);
    } else if (searchInput && searchInput.value && !document.querySelector(entrySel)) {
        searchInput.value = '';
        $(searchInput).trigger('input');
        await waitFor(() => document.querySelector('#world_popup_entries_list .world_entry'), 3000, 60);
    }

    // 4. 查找词条卡片；若因分页不在当前页，借用原生搜索调出来
    let el = document.querySelector(entrySel);
    let usedNativeSearch = false;
    let entryTitle = `#${uid}`;
    try {
        const loader = ctx().loadWorldInfo || window.loadWorldInfo;
        const data = loader ? await loader(book) : null;
        const entry = data && data.entries ? data.entries[uid] : null;
        if (entry) {
            const keys = [].concat(entry.key || [], entry.keysecondary || []);
            entryTitle = entry.comment || (keys.length ? keys.join(', ') : `#${uid}`);
            if (!el && searchInput) {
                const cands = [];
                if (entry.comment && `${entry.comment}`.trim().length >= 2) cands.push(`${entry.comment}`.trim());
                if (entry.content && kwLastQuery) {
                    try {
                        const re = buildRegex(kwLastQuery, kwLastOpts || {});
                        re.lastIndex = 0;
                        const hit = re.exec(`${entry.content}`);
                        if (hit) {
                            const lineStart = `${entry.content}`.lastIndexOf('\n', hit.index) + 1;
                            const lineEndRaw = `${entry.content}`.indexOf('\n', hit.index + hit[0].length);
                            const lineEnd = lineEndRaw < 0 ? `${entry.content}`.length : lineEndRaw;
                            const s = Math.max(lineStart, hit.index - 8);
                            const e = Math.min(lineEnd, hit.index + hit[0].length + 14);
                            const piece = `${entry.content}`.slice(s, e).trim();
                            if (piece) cands.push(piece);
                        }
                    } catch (e) { /* ignore */ }
                }
                if (kwLastQuery && !(kwLastOpts && kwLastOpts.regex)) cands.push(kwLastQuery);
                if (keys.length) cands.push(`${keys[0]}`.trim());

                for (const cand of [...new Set(cands.filter(Boolean))]) {
                    searchInput.value = cand;
                    $(searchInput).trigger('input');
                    el = await waitFor(() => document.querySelector(entrySel), 1800, 60);
                    if (el) { usedNativeSearch = true; break; }
                }
            }
        }
    } catch (e) { console.warn(`[${EXT_ID}] 世界书辅助定位失败`, e); }

    if (!el) el = await waitFor(() => document.querySelector(entrySel), 1500, 60);
    if (!el) { kwToast('已打开世界书，但未能自动定位到该词条', 'info'); return; }

    // 5. 独立显示目标卡片 + 顶部还原栏
    const curList = document.getElementById('world_popup_entries_list');
    if (curList) {
        curList.querySelectorAll('.kwsearch-wi-iso-bar').forEach(n => n.remove());
        curList.querySelectorAll('.world_entry').forEach(card => {
            if (card !== el) card.classList.add('kwsearch-wi-isolated-hide');
            else card.classList.remove('kwsearch-wi-isolated-hide');
        });
    }

    const isoBar = document.createElement('div');
    isoBar.className = 'kwsearch-wi-iso-bar';
    isoBar.innerHTML = `
        <div class="kwsearch-wi-iso-info">
            <i class="fa-solid fa-crosshairs"></i>
            <span class="kwsearch-wi-iso-title">已独立定位：${esc(entryTitle)}</span>
        </div>
        <button type="button" class="kwsearch-wi-iso-btn">显示全部词条</button>
    `;
    if (curList) curList.insertBefore(isoBar, curList.firstChild);

    let disposed = false;
    const onUserSearch = (e) => { if (e && e.isTrusted && kwWiCleanup) { kwWiCleanup(false); kwWiCleanup = null; } };
    const onBookChange = () => { if (kwWiCleanup) { kwWiCleanup(false); kwWiCleanup = null; } };

    kwWiCleanup = (restoreSearch) => {
        disposed = true;
        if (el && typeof el._kwHlCleanup === 'function') el._kwHlCleanup();
        document.querySelectorAll('#world_popup_entries_list .world_entry').forEach(card => {
            if (typeof card._kwHlCleanup === 'function') card._kwHlCleanup();
            card.querySelectorAll('.kwsearch-wi-hlbox, .kwsearch-ta-hl-layer').forEach(n => n.remove());
        });
        clearKwCssHighlights();
        isoBar.remove();
        document.querySelectorAll('#world_popup_entries_list .kwsearch-wi-isolated-hide')
            .forEach(card => card.classList.remove('kwsearch-wi-isolated-hide'));
        document.querySelectorAll('#world_popup_entries_list .kwsearch-wi-card-pinned, #world_popup_entries_list .kwsearch-wi-card-flash')
            .forEach(card => card.classList.remove('kwsearch-wi-card-pinned', 'kwsearch-wi-card-flash'));
        if (searchInput) searchInput.removeEventListener('input', onUserSearch);
        if (selEl) selEl.removeEventListener('change', onBookChange);
        if (restoreSearch && usedNativeSearch && searchInput) {
            searchInput.value = '';
            $(searchInput).trigger('input');
        }
    };

    isoBar.querySelector('.kwsearch-wi-iso-btn').addEventListener('click', () => {
        if (kwWiCleanup) { kwWiCleanup(true); kwWiCleanup = null; }
    });
    if (searchInput) searchInput.addEventListener('input', onUserSearch);
    if (selEl) selEl.addEventListener('change', onBookChange);

    // 6. 自动展开词条卡片
    const mainDrawer = el.querySelector(':scope > .inline-drawer') || el.querySelector('.inline-drawer');
    if (mainDrawer) {
        const contentDiv = mainDrawer.querySelector(':scope > .inline-drawer-content');
        const toggleEl = mainDrawer.querySelector(':scope > .inline-drawer-header .inline-drawer-toggle, :scope > .inline-drawer-toggle, .inline-drawer-toggle');
        const isHidden = contentDiv && ($(contentDiv).is(':hidden') || getComputedStyle(contentDiv).display === 'none');
        if (isHidden && toggleEl) $(toggleEl).trigger('click');
    }

    // 7. 等待展开动画后，执行卡片高亮脉冲 + 正文/触发词高亮定位
    setTimeout(() => {
        if (disposed || !el.isConnected) return;
        el.classList.add('kwsearch-wi-card-pinned', 'kwsearch-wi-card-flash');
        setTimeout(() => el.classList.remove('kwsearch-wi-card-flash'), 4500);
        attachWiHighlightBox(el, kwLastQuery, kwLastOpts, focusKey);
        (isoBar.isConnected ? isoBar : el).scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 180);
}

/* ---------- 预设增强跳转：联动柏宝箱分组筛选 + 退出编辑框精准高亮 + 编辑框关键词定位 ---------- */
let kwPresetPopupWatcher = null;

function ensurePresetEnhanceStyle() {
    ensureWiEnhanceStyle();
    if (document.getElementById('kwsearch-preset-enhance-style')) return;
    const style = document.createElement('style');
    style.id = 'kwsearch-preset-enhance-style';
    style.textContent = `
        @keyframes kwsearchPresetPulse {
            0%, 100% {
                box-shadow: inset 0 0 0 2px var(--kw-wi-accent),
                            0 0 12px color-mix(in srgb, var(--kw-wi-accent) 45%, transparent);
            }
            50% {
                box-shadow: inset 0 0 0 3px var(--kw-wi-accent),
                            0 0 22px color-mix(in srgb, var(--kw-wi-accent) 78%, transparent);
            }
        }
        .kwsearch-preset-pinned {
            box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--kw-wi-accent) 85%, transparent) !important;
            background-color: color-mix(in srgb, var(--kw-wi-accent) 16%, transparent) !important;
            border-radius: 8px !important;
        }
        .kwsearch-preset-flash {
            animation: kwsearchPresetPulse 1.05s ease-in-out 4 !important;
        }
    `;
    document.head.appendChild(style);
}

// 在提示词管理器列表里按 identifier 精确找条目（优先避开柏宝箱顶部的收藏镜像）
function findPresetItem(identifier) {
    const list = document.getElementById('completion_prompt_manager_list');
    if (!list || identifier == null) return null;
    const matches = Array.from(list.querySelectorAll('[data-pm-identifier]'))
        .filter(el => el.getAttribute('data-pm-identifier') === identifier);
    return matches.find(el => !el.hasAttribute('data-preset-favorite-mirror')) || matches[0] || null;
}

// 计算填入柏宝箱搜索框的筛选词（优先条目名，确保精准筛出该条目及所在分组）
function getPresetFilterText(target, fallbackName) {
    const nm = `${(target && target.name) || fallbackName || ''}`.trim();
    if (nm) return nm;
    if (kwLastQuery && !(kwLastOpts && kwLastOpts.regex)) return kwLastQuery.trim();
    const content = `${(target && target.content) || ''}`;
    if (!content) return '';
    try {
        if (kwLastQuery) {
            const re = buildRegex(kwLastQuery, kwLastOpts || {});
            re.lastIndex = 0;
            const hit = re.exec(content);
            if (hit) {
                const piece = content.slice(Math.max(0, hit.index - 6), Math.min(content.length, hit.index + hit[0].length + 12))
                    .replace(/\s+/g, ' ').trim();
                if (piece) return piece;
            }
        }
    } catch (e) { /* ignore */ }
    return content.replace(/\s+/g, ' ').trim().slice(0, 20);
}

// 自动调用柏宝箱的预设搜索栏筛选出目标条目与所在分组（不写回折叠状态，可一键还原）
async function applyBaibaiPresetFilter(filterText) {
    if (!filterText) return false;
    const toggle = document.querySelector('#completion_prompt_manager_list .bai-bai-preset-search-toggle')
        || document.querySelector('.bai-bai-preset-search-toggle');
    if (!toggle) return false;

    if (!toggle.classList.contains('bai-bai-preset-search-toggle-active')
        && !document.querySelector('.bai-bai-preset-search-input')) {
        toggle.click();
    }
    const input = await waitFor(() => document.querySelector('.bai-bai-preset-search-input'), 2000, 40);
    if (!input) return false;

    // 若与上次筛选词相同，先轻清再设，确保临时收起过的分组自动重新展开
    if (input.value.trim() === filterText) {
        input.value = '';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }
    input.value = filterText;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    try { input.blur(); } catch (e) { /* ignore */ }
    return true;
}

// 给预设列表里的目标行加上跟随主题的居中滚动 + 呼吸灯高亮
function highlightPresetRow(identifier) {
    const list = document.getElementById('completion_prompt_manager_list');
    if (list) {
        list.querySelectorAll('.kwsearch-preset-pinned, .kwsearch-preset-flash').forEach(el => {
            el.classList.remove('kwsearch-preset-pinned', 'kwsearch-preset-flash');
        });
    }
    const item = findPresetItem(identifier);
    if (!item) return false;
    item.scrollIntoView({ behavior: 'smooth', block: 'center' });
    item.classList.add('kwsearch-preset-pinned', 'kwsearch-preset-flash');
    setTimeout(() => item.classList.remove('kwsearch-preset-flash'), 4500);
    return true;
}

// 给预设编辑弹窗的「条目名」单行输入框挂载同步透明高亮（支持独立导航条或联动正文眼睛开关）
function attachPresetNameHighlight(form, nameInput, query, opts, withBar) {
    if (!form || !nameInput || !query) return null;
    const getText = () => `${nameInput.value || ''}`;
    const scanMatches = (text) => {
        let re;
        try { re = buildRegex(query, opts || {}); } catch (e) { return []; }
        re.lastIndex = 0;
        const out = [];
        let m, guard = 0;
        while ((m = re.exec(text)) !== null && guard++ < 500) {
            if (m[0].length === 0) { re.lastIndex++; continue; }
            out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
        }
        return out;
    };

    let matches = scanMatches(getText());
    if (!matches.length) return null;

    const setImp = (el, prop, val) => el.style.setProperty(prop, val, 'important');
    const parent = nameInput.parentElement;
    if (parent && getComputedStyle(parent).position === 'static') {
        parent.style.setProperty('position', 'relative', 'important');
    }

    const outer = document.createElement('div');
    outer.className = 'kwsearch-ta-hl-layer kwsearch-input-hl-layer';
    const inner = document.createElement('div');
    inner.className = 'kwsearch-ta-hl-inner kwsearch-input-hl-inner';
    outer.appendChild(inner);
    if (parent) parent.insertBefore(outer, nameInput.nextSibling);
    else form.appendChild(outer);

    let bar = null, idxSpan = null, totalSpan = null, prevBtn = null, nextBtn = null, toggleBtn = null;
    const EYE_OPEN_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
    const EYE_CLOSED_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M3 8.5Q12 17 21 8.5"/><path d="M6.5 11.2L4.5 14M9.8 12.5L8.9 15.8M14.2 12.5L15.1 15.8M17.5 11.2L19.5 14"/></svg>';

    if (withBar) {
        bar = document.createElement('div');
        bar.className = 'kwsearch-wi-hlbox kwsearch-name-hlbox';
        bar.innerHTML = `
            <div class="kwsearch-wi-hlhead">
                <span class="kwsearch-wi-hlmeta"><i class="fa-solid fa-highlighter"></i> 条目名匹配：<span class="kw-wi-idx">1</span>/<span class="kw-wi-total">${matches.length}</span></span>
                <div class="kwsearch-wi-hlacts">
                    <button type="button" class="kwsearch-wi-hlbtn kw-wi-prev" title="上一处">◀</button>
                    <button type="button" class="kwsearch-wi-hlbtn kw-wi-next" title="下一处">▶</button>
                    <button type="button" class="kwsearch-wi-hlbtn kw-wi-toggle" title="隐藏高亮" aria-pressed="true" style="display:inline-flex;align-items:center;justify-content:center;padding:3px 8px;">${EYE_OPEN_SVG}</button>
                </div>
            </div>
        `;
        const isRowFlex = parent && getComputedStyle(parent).display.includes('flex')
            && getComputedStyle(parent).flexDirection.startsWith('row');
        if (isRowFlex && parent.parentElement) parent.parentElement.insertBefore(bar, parent);
        else if (parent) parent.insertBefore(bar, nameInput);
        else form.prepend(bar);
        idxSpan = bar.querySelector('.kw-wi-idx');
        totalSpan = bar.querySelector('.kw-wi-total');
        prevBtn = bar.querySelector('.kw-wi-prev');
        nextBtn = bar.querySelector('.kw-wi-next');
        toggleBtn = bar.querySelector('.kw-wi-toggle');
    }

    let cur = 0;
    let alive = true;
    let hlVisible = true;
    const disposers = [];

    const updateBarState = () => {
        if (!bar) return;
        totalSpan.textContent = String(matches.length);
        idxSpan.textContent = matches.length ? String(cur + 1) : '0';
        const multi = matches.length > 1;
        prevBtn.hidden = !multi;
        nextBtn.hidden = !multi;
    };

    const syncToggleBtn = () => {
        if (!toggleBtn) return;
        toggleBtn.innerHTML = hlVisible ? EYE_OPEN_SVG : EYE_CLOSED_SVG;
        toggleBtn.title = hlVisible ? '隐藏高亮' : '显示高亮';
        toggleBtn.setAttribute('aria-pressed', String(hlVisible));
        toggleBtn.style.opacity = hlVisible ? '' : '0.68';
    };

    const syncScroll = () => {
        if (!alive || !hlVisible) return;
        setImp(inner, 'transform', `translate3d(${-nameInput.scrollLeft}px, 0, 0)`);
    };

    const syncLayout = () => {
        if (!alive || !hlVisible || !nameInput.isConnected) {
            setImp(outer, 'display', 'none');
            return false;
        }
        const rect = nameInput.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) {
            setImp(outer, 'display', 'none');
            return false;
        }
        setImp(outer, 'display', 'block');
        const cs = getComputedStyle(nameInput);
        const bl = parseFloat(cs.borderLeftWidth) || 0;
        const bt = parseFloat(cs.borderTopWidth) || 0;
        const z = parseInt(cs.zIndex, 10);
        const zIdx = Math.max(99, isNaN(z) ? 99 : z + 1);

        const op = outer.offsetParent;
        let left = nameInput.offsetLeft + bl;
        let top = nameInput.offsetTop + bt;
        if (op) {
            const opRect = op.getBoundingClientRect();
            const opCs = getComputedStyle(op);
            const opBl = parseFloat(opCs.borderLeftWidth) || 0;
            const opBt = parseFloat(opCs.borderTopWidth) || 0;
            left = rect.left - opRect.left - opBl + op.scrollLeft + bl;
            top = rect.top - opRect.top - opBt + op.scrollTop + bt;
        }

        setImp(outer, 'left', left + 'px');
        setImp(outer, 'top', top + 'px');
        setImp(outer, 'width', nameInput.clientWidth + 'px');
        setImp(outer, 'height', nameInput.clientHeight + 'px');
        setImp(outer, 'z-index', String(zIdx));
        setImp(outer, 'border-radius', cs.borderRadius);

        setImp(inner, 'padding-left', cs.paddingLeft);
        setImp(inner, 'padding-right', cs.paddingRight);
        setImp(inner, 'font-family', cs.fontFamily);
        setImp(inner, 'font-size', cs.fontSize);
        setImp(inner, 'font-weight', cs.fontWeight);
        setImp(inner, 'font-style', cs.fontStyle);
        setImp(inner, 'font-variant', cs.fontVariant);
        setImp(inner, 'letter-spacing', cs.letterSpacing);
        setImp(inner, 'word-spacing', cs.wordSpacing);
        setImp(inner, 'text-transform', cs.textTransform);
        setImp(inner, 'direction', cs.direction);
        const taAlign = cs.textAlign;
        const jc = taAlign === 'center' ? 'center' : ((taAlign === 'right' || taAlign === 'end') ? 'flex-end' : 'flex-start');
        setImp(inner, 'justify-content', jc);
        syncScroll();
        return true;
    };

    const renderMarks = () => {
        if (!hlVisible) {
            setImp(outer, 'display', 'none');
            nameInput.classList.remove('kwsearch-wi-card-pinned');
            return false;
        }
        nameInput.classList.add('kwsearch-wi-card-pinned');
        const text = getText();
        let html = '', last = 0;
        matches.forEach((it, i) => {
            html += esc(text.slice(last, it.start))
                + `<span class="kwsearch-ed-mark${i === cur ? ' is-active' : ''}">${esc(it.text)}</span>`;
            last = it.end;
        });
        html += esc(text.slice(last));
        inner.innerHTML = html;
        return syncLayout();
    };

    const scrollActiveIntoView = () => {
        if (!renderMarks()) return;
        const mk = inner.querySelector('.kwsearch-ed-mark.is-active');
        if (mk && nameInput.clientWidth > 0) {
            const inRect = inner.getBoundingClientRect();
            const mkRect = mk.getBoundingClientRect();
            const mkLeft = mkRect.left - inRect.left;
            nameInput.scrollLeft = Math.max(0, mkLeft - nameInput.clientWidth / 2 + mkRect.width / 2);
            syncScroll();
        }
    };

    const setVisible = (v) => {
        hlVisible = Boolean(v);
        syncToggleBtn();
        if (hlVisible) renderMarks();
        else {
            setImp(outer, 'display', 'none');
            nameInput.classList.remove('kwsearch-wi-card-pinned');
        }
    };

    const cleanup = () => {
        if (!alive) return;
        alive = false;
        disposers.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } });
        nameInput.classList.remove('kwsearch-wi-card-pinned');
        outer.remove();
        if (bar) bar.remove();
        if (form._kwNameHlCleanup === cleanup) form._kwNameHlCleanup = null;
    };

    const onInput = () => {
        matches = scanMatches(getText());
        if (cur >= matches.length) cur = Math.max(0, matches.length - 1);
        updateBarState();
        if (hlVisible) renderMarks();
    };
    const onKick = () => {
        if (!alive) return;
        if (!form.isConnected || !nameInput.isConnected) { cleanup(); return; }
        if (hlVisible) syncLayout();
    };

    nameInput.addEventListener('scroll', syncScroll, { passive: true });
    nameInput.addEventListener('input', onInput);
    nameInput.addEventListener('focus', onKick);
    nameInput.addEventListener('keyup', syncScroll);
    window.addEventListener('resize', onKick);

    let waitTries = 0;
    const waitTimer = setInterval(() => {
        if (!alive || ++waitTries > 20) { clearInterval(waitTimer); return; }
        if (nameInput.getBoundingClientRect().width > 10) {
            clearInterval(waitTimer);
            if (hlVisible) scrollActiveIntoView();
        }
    }, 80);

    disposers.push(() => {
        clearInterval(waitTimer);
        nameInput.removeEventListener('scroll', syncScroll);
        nameInput.removeEventListener('input', onInput);
        nameInput.removeEventListener('focus', onKick);
        nameInput.removeEventListener('keyup', syncScroll);
        window.removeEventListener('resize', onKick);
    });
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(onKick);
        ro.observe(nameInput);
        disposers.push(() => ro.disconnect());
    }

    if (bar) {
        const activate = (idx) => {
            if (!matches.length) return;
            if (!hlVisible) { hlVisible = true; syncToggleBtn(); }
            cur = (idx + matches.length) % matches.length;
            updateBarState();
            scrollActiveIntoView();
        };
        prevBtn.addEventListener('click', () => activate(cur - 1));
        nextBtn.addEventListener('click', () => activate(cur + 1));
        toggleBtn.addEventListener('click', () => setVisible(!hlVisible));
        updateBarState();
        syncToggleBtn();
    }

    form._kwNameHlCleanup = cleanup;
    scrollActiveIntoView();
    setTimeout(() => { if (alive && hlVisible) scrollActiveIntoView(); }, 260);
    return { cleanup, setVisible };
}

// 按 hlMode（name / content / both）决定在条目名还是正文里高亮
function attachPresetHighlightBox(contentText, query, opts, hlMode = 'content') {
    const form = document.getElementById('completion_prompt_manager_popup_entry_form')
        || document.getElementById('completion_prompt_manager_popup');
    if (!form) return;
    if (typeof form._kwHlCleanup === 'function') { form._kwHlCleanup(); form._kwHlCleanup = null; }
    if (typeof form._kwNameHlCleanup === 'function') { form._kwNameHlCleanup(); form._kwNameHlCleanup = null; }
    form.querySelectorAll('.kwsearch-wi-hlbox').forEach(n => n.remove());
    if (!query) return;

    const wantName = hlMode === 'name' || hlMode === 'both';
    const wantContent = hlMode === 'content' || hlMode === 'both';

    let hasContentBar = false;
    if (wantContent) {
        const ta = form.querySelector('#completion_prompt_manager_popup_entry_form_prompt')
            || form.querySelector('textarea');
        const cmEditor = (ta && ta.parentElement && ta.parentElement.querySelector('.cm-editor, .CodeMirror'))
            || form.querySelector('.cm-editor, .CodeMirror');
        attachNativeEditorHighlightBar({
            host: form,
            ta,
            cmEditor,
            initialText: contentText,
            query,
            opts,
            insertBeforeEl: cmEditor || ta,
        });
        hasContentBar = Boolean(form.querySelector('.kwsearch-wi-hlbox:not(.kwsearch-name-hlbox)'));
    }

    if (wantName) {
        const nameInput = form.querySelector('#completion_prompt_manager_popup_entry_form_name, input[name="name"], input[type="text"]');
        const nameHl = attachPresetNameHighlight(form, nameInput, query, opts, !hasContentBar);
        if (nameHl && hasContentBar) {
            const contentBar = form.querySelector('.kwsearch-wi-hlbox:not(.kwsearch-name-hlbox)');
            const toggleBtn = contentBar && contentBar.querySelector('.kw-wi-toggle');
            if (toggleBtn) {
                toggleBtn.addEventListener('click', () => {
                    nameHl.setVisible(toggleBtn.getAttribute('aria-pressed') === 'true');
                });
            }
            contentBar && contentBar.querySelectorAll('.kw-wi-prev, .kw-wi-next').forEach(btn => {
                btn.addEventListener('click', () => nameHl.setVisible(true));
            });
        }
    }
}

function isPresetEditPopupOpen() {
    const popup = document.getElementById('completion_prompt_manager_popup');
    if (popup && popup.offsetParent !== null && getComputedStyle(popup).display !== 'none') return true;
    const form = document.getElementById('completion_prompt_manager_popup_entry_form');
    return Boolean(form && form.offsetParent !== null && getComputedStyle(form).display !== 'none');
}

// 监听编辑弹窗关闭（点左下角 ❌ / 保存）：关闭后清理高亮，并立刻定位高亮该条目
function watchPresetPopupClose(target, targetId, initialName) {
    if (kwPresetPopupWatcher) { clearInterval(kwPresetPopupWatcher); kwPresetPopupWatcher = null; }
    let sawOpen = false;
    const startTime = Date.now();

    kwPresetPopupWatcher = setInterval(() => {
        const open = isPresetEditPopupOpen();
        if (open) { sawOpen = true; return; }
        if (!sawOpen && Date.now() - startTime < 2500) return;
        clearInterval(kwPresetPopupWatcher);
        kwPresetPopupWatcher = null;
        if (!sawOpen) return;

        const form = document.getElementById('completion_prompt_manager_popup_entry_form')
            || document.getElementById('completion_prompt_manager_popup');
        if (form && typeof form._kwHlCleanup === 'function') form._kwHlCleanup();
        if (form && typeof form._kwNameHlCleanup === 'function') form._kwNameHlCleanup();
        clearKwCssHighlights();

        setTimeout(async () => {
            const latestName = (target && target.name) || initialName;
            if (!findPresetItem(targetId)) {
                const filterText = getPresetFilterText(target, latestName);
                await applyBaibaiPresetFilter(filterText);
                await waitFor(() => findPresetItem(targetId), 1500, 50);
            }
            highlightPresetRow(targetId);
        }, 120);
    }, 150);
}

async function jumpPreset(identifier, name, idx, hlMode = 'content') {
    ensurePresetEnhanceStyle();
    const prompts = getPresetPrompts();

    let target = null;
    if (typeof idx === 'number' && prompts[idx] && (prompts[idx].identifier === identifier || identifier == null)) {
        target = prompts[idx];
    }
    if (!target) {
        const cands = prompts.filter(p => p && p.identifier === identifier);
        if (!cands.length) {
            kwToast(`「${name || identifier}」已不在当前预设里（可能预设已切换），请重新搜索后再跳转`, 'warning');
            return;
        }
        let re = null;
        try { if (kwLastQuery) re = buildRegex(kwLastQuery, kwLastOpts); } catch (e) { re = null; }
        target = (re && cands.find(p => p.content && (re.lastIndex = 0, re.test(`${p.content}`))))
            || cands.find(p => p.content)
            || cands[0];
    }

    const icon = document.getElementById('leftNavDrawerIcon');
    if (icon && icon.classList.contains('closedIcon')) icon.click();
    await waitFor(() => document.getElementById('completion_prompt_manager_list'), 4000);

    const targetId = target.identifier || identifier;

    const filterText = getPresetFilterText(target, name);
    const filtered = await applyBaibaiPresetFilter(filterText);
    if (filtered) {
        await waitFor(() => findPresetItem(targetId), 1500, 50);
    }
    highlightPresetRow(targetId);

    let opened = false;
    try {
        const mod = await import('/scripts/openai.js');
        const pm = mod && mod.promptManager;
        if (pm && typeof pm.loadPromptIntoEditForm === 'function') {
            if (typeof pm.clearEditForm === 'function') pm.clearEditForm();
            if (typeof pm.clearInspectForm === 'function') pm.clearInspectForm();
            pm.loadPromptIntoEditForm(target);
            pm.showPopup();
            opened = true;
        }
    } catch (e) {
        console.warn(`[${EXT_ID}] 打开预设编辑表单失败`, e);
    }

    if (!opened) {
        const item = findPresetItem(targetId);
        const edit = item && item.querySelector('.prompt-manager-edit-action');
        if (edit) { edit.click(); opened = true; }
    }

    if (opened) {
        setTimeout(() => attachPresetHighlightBox(target.content, kwLastQuery, kwLastOpts, hlMode), 160);
        watchPresetPopupClose(target, targetId, name);
        return;
    }

    kwToast(`请在「AI 响应配置 → 提示词管理器」中查看：${name || identifier}`, 'info');
}

// 把文本里的匹配高亮（转义安全）
function highlightHtml(text, query, opts) {
    if (!query) return esc(text);
    const useSt = Boolean(opts && opts.stFold && typeof kwStConverter === 'function');
    const effQuery = useSt ? kwStConverter(query) : query;
    const raw = `${text || ''}`;
    const scanText = useSt ? kwStConverter(raw) : raw;
    const dispText = (useSt && scanText.length === raw.length) ? raw : scanText;
    let re;
    try { re = buildRegex(effQuery, opts || {}); } catch (e) { return esc(raw); }
    re.lastIndex = 0;
    let out = '', last = 0, m, guard = 0;
    while ((m = re.exec(scanText)) !== null && guard++ < 8000) {
        if (m.index < last) { re.lastIndex = last + 1; continue; }
        out += esc(dispText.slice(last, m.index)) + '<mark>' + esc(dispText.slice(m.index, m.index + m[0].length)) + '</mark>';
        last = m.index + (m[0].length || 0);
        if (m[0].length === 0) re.lastIndex++;
    }
    out += esc(dispText.slice(last));
    return out;
}

// 跳转到「全部预设」里的条目
async function jumpPresetGlobal(jump) {
    const pm = getOpenAIPresetManager();
    if (!pm) { kwToast('未找到预设管理器，无法跳转', 'warning'); return; }
    const curName = (typeof pm.getSelectedPresetName === 'function') ? pm.getSelectedPresetName() : null;
    if (jump.preset === curName) { return jumpPreset(jump.identifier, jump.name, jump.idx, jump.hlMode); }
    return showPresetEntryViewer(jump);
}

// 只读查看其它预设的某条条目内容（不切换预设）
function showPresetEntryViewer(jump) {
    ensureWiEnhanceStyle();
    const c = ctx();
    const pm = getOpenAIPresetManager();
    let content = '', role = '';
    try {
        const preset = pm && pm.getCompletionPresetByName(jump.preset);
        const p = (preset && Array.isArray(preset.prompts)) ? preset.prompts.find(x => x.identifier === jump.identifier) : null;
        if (p) { content = `${p.content || ''}`; role = p.role || ''; }
    } catch (e) { console.warn(`[${EXT_ID}] 读取预设条目失败`, e); }

    const hlMode = jump.hlMode || 'content';
    const nameHtml = (hlMode === 'name' || hlMode === 'both')
        ? highlightHtml(jump.name || jump.identifier, kwLastQuery, kwLastOpts)
        : esc(jump.name || jump.identifier);
    const bodyHtml = content
        ? ((hlMode === 'content' || hlMode === 'both') ? highlightHtml(content, kwLastQuery, kwLastOpts) : esc(content))
        : '<span class="kwv-empty">（该条目无内容或未找到）</span>';
    const fontSize = getPreviewFontSize();

    const html = `<div class="kwsearch-panel kwv-panel" data-theme="${esc(resolveTheme(getTheme()))}">
      <div class="kwsearch-glass">
        <div class="kwv-head">
          <span class="kwv-preset"><i class="fa-solid fa-layer-group"></i> ${esc(jump.preset)}</span>
          <span class="kwv-name">${nameHtml}</span>
          ${role ? `<span class="kwv-role">${esc(role)}</span>` : ''}
          <span class="kwv-head-right">
            ${renderPreviewFontBtnsHtml()}
            <button class="kwv-close" title="关闭"><i class="fa-solid fa-xmark"></i></button>
          </span>
        </div>
        <div class="kwv-body" style="font-size:${fontSize}px !important">${bodyHtml}</div>
        <div class="kwv-actions">
          <button class="kwv-switch"><i class="fa-solid fa-arrow-right-arrow-left"></i> 切换到此预设并编辑</button>
        </div>
      </div>
    </div>`;

    try {
        c.callGenericPopup(html, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: '关闭' });
    } catch (e) {
        console.warn(`[${EXT_ID}] 打开查看器失败`, e);
        kwToast('打开查看器失败', 'warning');
        return;
    }
    setTimeout(() => {
        const panels = document.querySelectorAll('.kwv-panel:not(.kwexp-panel)');
        const curPanel = panels[panels.length - 1] || document;
        bindPreviewFontControls(curPanel, curPanel.querySelector('.kwv-body'));
        const sw = curPanel.querySelector('.kwv-switch');
        const cl = curPanel.querySelector('.kwv-close');
        const closePopup = (el) => {
            const dlg = el && el.closest('dialog');
            const ok = dlg && (dlg.querySelector('.popup-button-ok') || dlg.querySelector('.popup-button-close'));
            if (ok) ok.click();
        };
        if (cl) cl.addEventListener('click', () => closePopup(cl), { once: true });
        if (sw) sw.addEventListener('click', async () => { closePopup(sw); await switchPresetThenJump(jump); }, { once: true });
    }, 60);
}

// 询问是否保存当前预设 → 切换 → 定位
async function switchPresetThenJump(jump) {
    const c = ctx();
    const pm = getOpenAIPresetManager();
    if (!pm) { kwToast('未找到预设管理器', 'warning'); return; }
    const curName = (typeof pm.getSelectedPresetName === 'function') ? pm.getSelectedPresetName() : null;
    if (jump.preset === curName) { return jumpPreset(jump.identifier, jump.name, jump.idx, jump.hlMode); }

    let choice = null;
    try {
        const msg = `切换到预设「<b>${esc(jump.preset)}</b>」才能在编辑器中打开这条。<br><br>`
            + `当前预设「<b>${esc(curName || '未知')}</b>」<b>未保存的修改将会丢失</b>。要先保存吗？`;
        choice = await kwThemedConfirm(msg, [
            { text: '取消', value: 0 },
            { text: '不保存，直接切换', value: 1 },
            { text: '保存当前并切换', value: 2, primary: true },
        ]);
    } catch (e) { console.warn(`[${EXT_ID}] 预设切换确认弹窗失败`, e); return; }
    if (!choice) return;
    if (choice === 2) {
        try { await presetStore.saveCurrent(); }
        catch (e) { console.warn(`[${EXT_ID}] 保存当前预设失败`, e); kwToast('保存当前预设失败，已取消切换', 'warning'); return; }
    }
    try {
        const val = pm.findPreset(jump.preset);
        if (val === undefined || val === null) { kwToast('未找到目标预设', 'warning'); return; }
        await pm.selectPreset(val);
    } catch (e) { console.warn(`[${EXT_ID}] 切换预设失败`, e); kwToast('切换预设失败', 'warning'); return; }
    await waitFor(() => (typeof pm.getSelectedPresetName === 'function' && pm.getSelectedPresetName() === jump.preset), 6000);
    await new Promise(r => setTimeout(r, 300));
    return jumpPreset(jump.identifier, jump.name, jump.idx, jump.hlMode);
}

const CHAR_MAIN_FIELDS = { description: '#description_textarea', first_mes: '#firstmessage_textarea' };
const CHAR_ADV_FIELDS = {
    personality: '#personality_textarea',
    scenario: '#scenario_pole, #scenario',
    mes_example: '#mes_example_textarea',
    creator_notes: '#creator_notes_textarea',
    system_prompt: '#system_prompt_textarea',
    post_history: '#post_history_instructions_textarea, #post_history_instructions',
};

// 在文本框内定位到第一处匹配：选中并滚动到那一行
function locateInField(el, query, opts) {
    if (!el || !query) return;
    try {
        const text = (el.value != null) ? el.value : '';
        let idx = -1, len = query.length;
        try {
            const re = buildRegex(query, opts || {});
            re.lastIndex = 0;
            const m = re.exec(text);
            if (m) { idx = m.index; len = m[0].length || query.length; }
        } catch (e) { idx = -1; }
        if (idx < 0) {
            const cs = opts && opts.caseSensitive;
            const hay = cs ? text : text.toLowerCase();
            const needle = cs ? query : query.toLowerCase();
            idx = hay.indexOf(needle);
            len = query.length;
        }
        if (idx < 0) return;
        el.focus();
        try { el.setSelectionRange(idx, idx + len); } catch (e) { /* ignore */ }
        const line = text.slice(0, idx).split('\n').length - 1;
        const style = getComputedStyle(el);
        let lh = parseFloat(style.lineHeight);
        if (!lh || isNaN(lh)) lh = (parseFloat(style.fontSize) || 14) * 1.4;
        el.scrollTop = Math.max(0, line * lh - el.clientHeight / 2);
    } catch (e) { console.warn(`[${EXT_ID}] 字段内定位失败`, e); }
}

async function jumpChar(field) {
    const $ = window.jQuery;
    // 主面板字段（描述 / 开场白）——必要时先打开右侧角色面板
    if (CHAR_MAIN_FIELDS[field]) {
        let el = document.querySelector(CHAR_MAIN_FIELDS[field]);
        if (!el || el.offsetParent === null) {
            const icon = document.getElementById('rightNavDrawerIcon');
            if (icon && $ && !$('#right-nav-panel').is(':visible')) icon.click();
            el = await waitFor(() => {
                const e = document.querySelector(CHAR_MAIN_FIELDS[field]);
                return (e && e.offsetParent !== null) ? e : null;
            }, 3000);
        }
        if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            flash(el);
            locateInField(el, kwLastQuery, kwLastOpts);
            return;
        }
        kwToast('请在角色面板中查看该字段', 'info');
        return;
    }
    // 高级定义弹窗字段
    const selector = CHAR_ADV_FIELDS[field];
    if (!selector) { kwToast('请在角色卡中查看该字段', 'info'); return; }
    if ($ && !$('#character_popup').hasClass('open')) $('#advanced_div').trigger('click');
    const el = await waitFor(() => {
        const e = document.querySelector(selector);
        return (e && e.offsetParent !== null) ? e : null;
    }, 3000);
    if (!el) { kwToast('已打开角色高级定义，请查找该字段', 'info'); return; }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flash(el);
    locateInField(el, kwLastQuery, kwLastOpts);
}

async function showRegexReplacementViewer(target) {
    try {
        const script = regexStore.readTarget(target);
        const title = `${REGEX_SRC_LABEL[target.regexScope]} · ${target.ownerLabel} · ${target.title}`;
        await kwThemedConfirm(`<div class="kwregex-view-title">${esc(title)}</div><pre class="kwregex-view-content">${esc(script.replaceString) || '（空内容）'}</pre><small>只读查看。请在搜索面板中使用「查找可替换项」批量修改。</small>`, [{ text: '关闭', value: false }]);
    } catch (error) { kwToast(error.message || '正则来源已变化，请重新搜索。', 'warning'); }
}

function buildPanel(prefill) {
    const tmp = document.createElement('div');
    tmp.innerHTML = PANEL_HTML.trim();
    const panel = tmp.firstElementChild;
    const input = panel.querySelector('.kws-input');

    ensureWiEnhanceStyle();
    const inputWrap = document.createElement('div');
    inputWrap.className = 'kwsearch-input-wrap';
    input.parentNode.insertBefore(inputWrap, input);
    inputWrap.appendChild(input);
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'kws-input-clear';
    clearBtn.title = '清空搜索框';
    clearBtn.setAttribute('aria-label', '清空搜索框');
    clearBtn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
    inputWrap.appendChild(clearBtn);
    const syncClearBtn = () => {
        clearBtn.hidden = !input.value;
        if (input.offsetHeight) clearBtn.style.top = (input.offsetTop + input.offsetHeight / 2) + 'px';
    };
    input.addEventListener('input', syncClearBtn);
    panel.addEventListener('click', () => setTimeout(syncClearBtn, 0));
    clearBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        input.value = '';
        syncClearBtn();
        input.focus();
    });
    setTimeout(syncClearBtn, 80);

    panel.querySelector('.kws-go').addEventListener('click', () => doSearch(panel));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSearch(panel); } });
    // 结果点击跳转（事件委托）
    panel.querySelector('.kwsearch-results').addEventListener('click', (e) => {
        const wbHead = e.target.closest('.kwsearch-wb-head');
        if (wbHead) {
            const card = wbHead.closest('.kwsearch-wb-card');
            if (card) card.classList.toggle('is-collapsed');
            return;
        }
const expBtn = e.target.closest('.kwsearch-expand-btn[data-preview]');
        if (expBtn) {
            e.preventDefault();
            e.stopPropagation();
            const list = panel._kwPreviewItems || [];
            const data = list[Number(expBtn.dataset.preview)];
            if (data) showResultExpandPopup(data, panel);
            return;
        }
        const item = e.target.closest('.kwsearch-item[data-jump]');
        if (!item) return;
        const jumps = panel._kwJumps || [];
        const jump = jumps[Number(item.dataset.jump)];
        if (jump) jumpTo(jump, panel);
    });
    // 历史记录点击（事件委托）
    panel.querySelector('.kwsearch-history').addEventListener('click', (e) => {
        const del = e.target.closest('.kws-hist-del');
        if (del) {
            e.stopPropagation();
            const chip = del.closest('.kws-hist-chip');
            if (chip) { removeHistory(chip.dataset.q); renderHistory(panel); }
            return;
        }
        if (e.target.closest('.kws-hist-clear')) { clearHistory(); renderHistory(panel); return; }
        const chip = e.target.closest('.kws-hist-chip');
        if (chip) { input.value = chip.dataset.q; doSearch(panel); }
    });

    // 每次打开重置为默认界面（只保留「最近」搜索历史供手动清理）
    const regexRow = panel.querySelector('.kwsearch-regex-scopes');
    const regexToggle = panel.querySelector('.kws-more-regex');
    const syncRegexToggle = () => {
        regexToggle.classList.toggle('on', !regexRow.hidden);
        regexToggle.setAttribute('aria-expanded', String(!regexRow.hidden));
    };
    regexRow.querySelectorAll('[data-scope]').forEach(cb => { cb.checked = false; });
    regexRow.hidden = true;
    regexToggle.addEventListener('click', () => { regexRow.hidden = !regexRow.hidden; syncRegexToggle(); });
    syncRegexToggle();
    regexStore.availability().then(available => {
        for (const definition of REGEX_SCOPES) {
            const cb = regexRow.querySelector(`[data-scope="${definition.key}"]`);
            if (!available[definition.key]) {
                cb.checked = false; cb.disabled = true;
                cb.closest('label').title = '此酒馆版本缺少该来源的安全读写接口';
            }
        }
    }).catch(() => {});
    input.value = prefill || '';
    renderHistory(panel);

    // 配色色卡切换
    panel.querySelectorAll('.kws-dot').forEach(d => {
        d.addEventListener('click', () => { setTheme(d.dataset.t); applyTheme(panel, d.dataset.t); });
    });
    applyTheme(panel, getTheme());

    // 关闭按钮
    panel.querySelector('.kws-close').addEventListener('click', () => {
        const dlg = panel.closest('dialog');
        const btn = dlg && (dlg.querySelector('.popup-button-ok') || dlg.querySelector('.popup-button-close'));
        if (btn) btn.click();
        else if (panel.closest('.kwsearch-modal')) panel.closest('.kwsearch-modal').remove();
    });

    // 正则说明 ? 开关
    const help = panel.querySelector('.kws-help');
    const helpbox = panel.querySelector('.kwsearch-helpbox');
    help.addEventListener('click', () => { helpbox.hidden = !helpbox.hidden; });

    // 查找替换
    const repToggle = panel.querySelector('.kws-replace-toggle');
    const repRow = panel.querySelector('.kwsearch-replace');
    repToggle.addEventListener('click', () => {
        repRow.hidden = !repRow.hidden;
        repToggle.classList.toggle('on', !repRow.hidden);
        if (!repRow.hidden) { const r = panel.querySelector('.kws-replace'); if (r) r.focus(); }
    });
    panel.querySelector('.kws-replace-go').addEventListener('click', () => startReplaceFlow(panel));

    // 全局范围展开/收起
    const moreScopes = panel.querySelector('.kws-more-scopes');
    const globalRow = panel.querySelector('.kwsearch-global');
    if (moreScopes && globalRow) {
        moreScopes.addEventListener('click', () => {
            globalRow.hidden = !globalRow.hidden;
            moreScopes.classList.toggle('on', !globalRow.hidden);
        });
    }

    // 指定世界书：勾选后显示下拉、填充书名
    const worldOneCb = panel.querySelector('[data-scope="worldOne"]');
    const worldPickRow = panel.querySelector('.kwsearch-worldpick');
    const worldPick = panel.querySelector('.kws-world-pick');
    const populateWorldPick = () => {
        if (!worldPick) return;
        const names = getAllWorldNames();
        const prev = worldPick.value;
        worldPick.innerHTML = names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
        const cur = getCurrentWorldBookName();
        if (prev && names.includes(prev)) worldPick.value = prev;
        else if (cur && names.includes(cur)) worldPick.value = cur;
    };
    if (worldOneCb && worldPickRow) {
        const syncWorldPick = () => {
            worldPickRow.hidden = !worldOneCb.checked;
            if (worldOneCb.checked) populateWorldPick();
        };
        worldOneCb.addEventListener('change', syncWorldPick);
        syncWorldPick();
    }

    // 聊天按标签筛选 + 用户发言 + 区分简繁体（勾选当前聊天 / 全部聊天 / 当前角色卡时自动显示）
    const chatFilterRow = panel.querySelector('.kwsearch-chatfilter');
    if (chatFilterRow) {
        panel._kwChatTags = [];
        let chatDelMode = false;
        const tagInp = chatFilterRow.querySelector('.kws-chat-tag-inp');
        const scanBtn = chatFilterRow.querySelector('.kws-chat-tag-scan');
        const delBtn = chatFilterRow.querySelector('.kws-chat-tag-del');
        const clrBtn = chatFilterRow.querySelector('.kws-chat-tag-clear');
        const selBox = chatFilterRow.querySelector('.kws-chat-tags-selected');
        const selList = chatFilterRow.querySelector('.kws-chat-selected-list');
        const detBox = chatFilterRow.querySelector('.kws-chat-tags-detected');
        const detList = chatFilterRow.querySelector('.kws-chat-detected-list');

        const renderChatTags = () => {
            selBox.hidden = panel._kwChatTags.length === 0;
            selList.innerHTML = panel._kwChatTags.map((t, i) =>
                `<span class="kwcf-chip${chatDelMode ? ' del-mode' : ''}" data-ti="${i}">${esc(t)}</span>`
            ).join('');
        };
        const addChatTags = (raw) => {
            const parts = `${raw || ''}`.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
            let changed = false;
            for (const p of parts) {
                if (!panel._kwChatTags.includes(p)) { panel._kwChatTags.push(p); changed = true; }
            }
            if (changed) renderChatTags();
        };
        const syncChatFilterVis = () => {
            const show = ['chat', 'chatAll', 'char'].some(k => {
                const cb = panel.querySelector(`[data-scope="${k}"]`);
                return cb && cb.checked;
            });
            chatFilterRow.hidden = !show;
        };

        ['chat', 'chatAll', 'char'].forEach(k => {
            const cb = panel.querySelector(`[data-scope="${k}"]`);
            if (cb) cb.addEventListener('change', syncChatFilterVis);
        });
        tagInp.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === ',' || e.key === '，') {
                e.preventDefault();
                if (tagInp.value.trim()) { addChatTags(tagInp.value); tagInp.value = ''; }
            }
        });
        delBtn.addEventListener('click', () => {
            chatDelMode = !chatDelMode;
            delBtn.classList.toggle('del-on', chatDelMode);
            renderChatTags();
        });
        clrBtn.addEventListener('click', () => {
            panel._kwChatTags = [];
            tagInp.value = '';
            renderChatTags();
        });
        selList.addEventListener('click', (e) => {
            const chip = e.target.closest('.kwcf-chip[data-ti]');
            if (!chip || !chatDelMode) return;
            panel._kwChatTags.splice(Number(chip.dataset.ti), 1);
            renderChatTags();
        });
        scanBtn.addEventListener('click', () => {
            if (!detBox.hidden) {
                detBox.hidden = true;
                scanBtn.classList.remove('on');
                return;
            }
            const tags = scanCurrentChatTags();
            detList.innerHTML = tags.length
                ? tags.map(t => `<span class="kwcf-chip detected" data-dt="${esc(t)}">${esc(t)}</span>`).join('')
                : '<span style="opacity:.6;font-size:11.5px;">当前聊天未检测到自定义标签</span>';
            detBox.hidden = false;
            scanBtn.classList.add('on');
        });
        detList.addEventListener('click', (e) => {
            const chip = e.target.closest('.kwcf-chip[data-dt]');
            if (chip) addChatTags(chip.dataset.dt);
        });

        renderChatTags();
        syncChatFilterVis();
    }
// 在「搜索」按钮左侧加入「收起 / 展开」按钮，一键折叠输入框至选项行
    const glassEl = panel.querySelector('.kwsearch-glass') || panel;
    const topChildOf = (el) => {
        let cur = el;
        while (cur && cur.parentElement && cur.parentElement !== glassEl) cur = cur.parentElement;
        return (cur && cur.parentElement === glassEl) ? cur : null;
    };
    const searchBtn = glassEl.querySelector('.kws-go, .kws-search, .kwsearch-go, .kwsearch-run')
        || Array.from(glassEl.querySelectorAll('button')).find(b => {
            if (b.closest('.kwsearch-results, .kwsearch-tabs, .kwsearch-history, .kwsearch-chatfilter')) return false;
            return b.textContent.replace(/\s+/g, '') === '搜索';
        });
    const inputBlock = topChildOf(input);
    const optsBlock = topChildOf(glassEl.querySelector('.kwsearch-opts') || glassEl.querySelector('.kws-case'));
    if (searchBtn && inputBlock && optsBlock) {
        let actionRow = topChildOf(searchBtn);
        if (!actionRow || actionRow === optsBlock || actionRow === inputBlock) {
            actionRow = document.createElement('div');
            actionRow.className = 'kwsearch-action-row';
            optsBlock.parentElement.insertBefore(actionRow, optsBlock.nextSibling);
            actionRow.appendChild(searchBtn);
        } else {
            actionRow.classList.add('kwsearch-action-row');
        }
        searchBtn.style.setProperty('margin-left', '0', 'important');

        const kids = Array.from(glassEl.children);
        const startIdx = kids.indexOf(inputBlock);
        const endIdx = kids.indexOf(optsBlock);
        const actionIdx = kids.indexOf(actionRow);
        const lastToWrap = (actionIdx > endIdx) ? (actionIdx - 1) : endIdx;
        if (startIdx >= 0 && lastToWrap >= startIdx) {
            const foldBox = document.createElement('div');
            foldBox.className = 'kwsearch-collapsible';
            glassEl.insertBefore(foldBox, kids[startIdx]);
            for (let i = startIdx; i <= lastToWrap; i++) {
                if (kids[i] !== actionRow) foldBox.appendChild(kids[i]);
            }

            const CHEV_UP = '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M2.5 7.5L6 4l3.5 3.5"/></svg>';
            const CHEV_DOWN = '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="display:block"><path d="M2.5 4.5L6 8l3.5-3.5"/></svg>';
            const foldBtn = document.createElement('button');
            foldBtn.type = 'button';
            foldBtn.className = 'kws-fold-btn';
            const setFolded = (folded) => {
                foldBox.classList.toggle('is-collapsed', folded);
                foldBtn.classList.toggle('is-collapsed', folded);
                foldBtn.setAttribute('aria-expanded', String(!folded));
                foldBtn.title = folded ? '展开搜索条件' : '折叠搜索条件';
                foldBtn.innerHTML = folded
                    ? `${CHEV_DOWN}<span>展开</span>`
                    : `${CHEV_UP}<span>收起</span>`;
            };
            setFolded(false);
            foldBtn.addEventListener('click', (e) => {
                e.preventDefault();
                setFolded(!foldBox.classList.contains('is-collapsed'));
                foldBtn.blur();
            });
            actionRow.insertBefore(foldBtn, searchBtn);
        }
    }
 // 分类标签卡筛选（支持多选叠加 + 点击数字右侧灰色叉叉隐藏该分类）
 panel.querySelector('.kwsearch-tabs').addEventListener('click', (e) => {
     const present = panel._kwPresentCats || [];
     if (!present.length) return;
     if (!panel._kwSelectedCats) panel._kwSelectedCats = new Set(present);
     const selected = panel._kwSelectedCats;

     const closeX = e.target.closest('.kws-tab-x');
     if (closeX) {
         e.preventDefault();
         e.stopPropagation();
         const cat = closeX.dataset.hideCat;
         if (cat && selected.has(cat)) selected.delete(cat);
         else if (cat) selected.add(cat);
         applyTabsState(panel);
         return;
     }

     const t = e.target.closest('.kws-tab');
     if (!t) return;
     const cat = t.dataset.cat;
     if (cat === 'all') {
         panel._kwSelectedCats = new Set(present);
         applyTabsState(panel);
         return;
     }

     const allOn = present.length > 1 && present.every(k => selected.has(k));
     if (allOn) {
         panel._kwSelectedCats = new Set([cat]);
     } else if (selected.has(cat)) {
         selected.delete(cat);
     } else {
         selected.add(cat);
     }
     applyTabsState(panel);
 });

    return panel;
}

// 兜底浮层（仅当酒馆没有原生弹窗 API 时使用）
function showFallback(panel) {
    const overlay = document.createElement('div');
    overlay.className = 'kwsearch-modal';
    overlay.style.display = 'flex';
    const box = document.createElement('div');
    box.className = 'kwsearch-box';
    box.appendChild(panel);
    overlay.appendChild(box);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
    document.body.appendChild(overlay);
}

async function openModal(prefill) {
    const c = ctx();
    const panel = buildPanel(prefill);
    if (typeof c.callGenericPopup === 'function' && c.POPUP_TYPE) {
        const promise = c.callGenericPopup(panel, c.POPUP_TYPE.TEXT, '', {
            large: true,
            wide: true,
            allowVerticalScrolling: true,
            okButton: '关闭',
            cancelButton: false,
        });
        setTimeout(() => {
            try { panel.querySelector('.kws-input').focus(); } catch (e) { /* ignore */ }
            if (prefill) doSearch(panel);
        }, 50);
     try {
         await promise;
     } finally {
         const inp = panel.querySelector('.kws-input');
         if (inp) inp.value = '';
         kwLastGroups = null;
     }
    } else {
        showFallback(panel);
        if (prefill) doSearch(panel);
    }
}

// 在魔棒（扩展）菜单里加一个入口
function addLauncher() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('kwsearch-launcher')) return;
    const item = document.createElement('div');
    item.id = 'kwsearch-launcher';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.innerHTML = `<div class="fa-fw fa-solid fa-magnifying-glass extensionsMenuExtensionButton"></div><span>关键词搜索</span>`;
    item.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openModal(); });
    menu.appendChild(item);
}

// 斜杠命令 /kwsearch [关键词]
function registerSlash() {
    const c = ctx();
    // 新版 API
    try {
        if (c.SlashCommandParser && c.SlashCommand && typeof c.SlashCommand.fromProps === 'function') {
            c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({
                name: 'kwsearch',
                callback: (_args, value) => { openModal(value ? `${value}`.trim() : ''); return ''; },
                helpString: '打开关键词搜索面板，可附带关键词',
            }));
            return;
        }
    } catch (e) {
        console.warn(`[${EXT_ID}] 新版斜杠命令注册失败`, e);
    }
    // 旧版兜底
    try {
        if (typeof c.registerSlashCommand === 'function') {
            c.registerSlashCommand('kwsearch', (_, value) => { openModal(value ? `${value}`.trim() : ''); return ''; }, [], '打开关键词搜索面板', true, true);
        }
    } catch (e) {
        console.warn(`[${EXT_ID}] 旧版斜杠命令注册失败`, e);
    }
}

function init() {
    registerSlash();
    // 魔棒菜单可能晚于扩展加载，轮询挂入口
    let n = 0;
    const t = setInterval(() => {
        addLauncher();
        if (document.getElementById('kwsearch-launcher') || ++n > 60) clearInterval(t);
    }, 500);
}

jQuery(() => init());
