// ============================================================================
// ИНИЦИАЛИЗАЦИЯ TELEGRAM MINI APP SDK И СБОР ТЕЛЕМЕТРИИ
// ============================================================================
let tgId = 'default_user'; 
if (window.Telegram && window.Telegram.WebApp) {
    try {
        const tg = window.Telegram.WebApp;
        if (typeof tg.ready === 'function') tg.ready(); 
        if (typeof tg.expand === 'function') tg.expand(); 
        if (typeof tg.disableVerticalSwipes === 'function') {
            try { tg.disableVerticalSwipes(); } catch (_) {}
        }
        
        if (typeof tg.requestFullscreen === 'function') {
            try { 
                const p = tg.requestFullscreen(); 
                if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch (_) {}
        }
        
        try {
            if (typeof tg.setHeaderColor === 'function') tg.setHeaderColor('#fbfbfb'); 
            if (typeof tg.setBackgroundColor === 'function') tg.setBackgroundColor('#fbfbfb');
        } catch (_) {}
        
        if (tg.initDataUnsafe && tg.initDataUnsafe.user) {
            tgId = tg.initDataUnsafe.user.id.toString();
        }

        const updateSafeArea = () => {
            try {
                const safeArea = tg.safeAreaInset || { top: 0, bottom: 0 };
                const contentSafeArea = tg.contentSafeAreaInset || { top: 0, bottom: 0 };
                
                const safeTop = Math.max(safeArea.top || 0, contentSafeArea.top || 0, 0);
                const safeBottom = Math.max(safeArea.bottom || 0, contentSafeArea.bottom || 0, 0);
                
                document.documentElement.style.setProperty('--tg-safe-top', `${safeTop}px`);
                document.documentElement.style.setProperty('--tg-safe-bottom', `${safeBottom}px`);
            } catch (_) {}
        };
        
        updateSafeArea();
        
        if (typeof tg.onEvent === 'function') {
            tg.onEvent('safeAreaChanged', updateSafeArea);
            tg.onEvent('contentSafeAreaChanged', updateSafeArea);
        }
    } catch (tgInitErr) {
        console.warn('[Telegram WebApp Init Warning]', tgInitErr);
    }
}

// Динамическое получение активного ID пользователя (Telegram SDK или URL параметр)
function getActiveUserId() {
    if (window.Telegram && window.Telegram.WebApp) {
        if (window.Telegram.WebApp.initDataUnsafe && window.Telegram.WebApp.initDataUnsafe.user) {
            const uid = window.Telegram.WebApp.initDataUnsafe.user.id;
            if (uid) {
                tgId = uid.toString();
                return tgId;
            }
        }
        if (window.Telegram.WebApp.initData) {
            try {
                const params = new URLSearchParams(window.Telegram.WebApp.initData);
                const userRaw = params.get('user');
                if (userRaw) {
                    const uObj = JSON.parse(userRaw);
                    if (uObj && uObj.id) {
                        tgId = uObj.id.toString();
                        return tgId;
                    }
                }
            } catch (_) {}
        }
    }
    try {
        const urlParams = new URLSearchParams(window.location.search);
        const queryTgId = urlParams.get('tg_id') || urlParams.get('user_id');
        if (queryTgId) {
            tgId = queryTgId.trim();
            return tgId;
        }
    } catch (_) {}
    return tgId || 'default_user';
}

// Универсальная обертка для HTTP-запросов с передачей авторизации Telegram
async function apiFetch(url, options = {}) {
    const opts = { ...options };
    opts.headers = { ...(opts.headers || {}) };
    
    if (window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData) {
        const initDataTrimmed = window.Telegram.WebApp.initData.trim();
        if (initDataTrimmed) {
            opts.headers['Authorization'] = `tma ${initDataTrimmed}`;
            opts.headers['X-Telegram-Init-Data'] = initDataTrimmed;
        }
    }
    opts.headers['X-User-Id'] = getActiveUserId();

    // Защита от вечного зависания сети на смартфонах (12 секунд таймаут)
    if (!opts.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        opts.signal = AbortSignal.timeout(12000);
    }

    const method = String(opts.method || 'GET').toUpperCase();
    let res;
    try {
        res = await fetch(url, opts);
    } catch (e) {
        // Сети нет или она не ответила: показываем тихую отметку вместо ошибок, ответы лежат в очереди
        if (e && (e.name === 'TypeError' || e.name === 'TimeoutError')) setNetworkState(false);
        throw e;
    }
    setNetworkState(true);
    // Любая успешная запись меняет состояние на сервере: ранее прочитанное (план, счётчики, следующий шаг) устарело
    if (method !== 'GET' && method !== 'HEAD' && res.ok) apiInvalidate();
    return res;
}

// ============================================================================
// СЕТЬ: отметка «нет сети» и короткая память для повторяющихся чтений (смена экранов не должна перезапрашивать одно и то же)
// ============================================================================
let networkOnline = true;
function setNetworkState(online) {
    if (networkOnline === online) return;
    networkOnline = online;
    if (typeof renderAnswerSyncBadge === 'function') renderAnswerSyncBadge();
    if (online && typeof flushAnswerQueue === 'function' && answerQueue.length && !answerFlushing) flushAnswerQueue(true);
}

const apiCache = new Map();      // url -> { t, data }
const apiLastGood = new Map();   // url -> data: на случай обрыва связи показываем последнее известное
const apiInflight = new Map();   // url -> Promise: одинаковые запросы подряд идут одним
let apiCacheGen = 0;

function apiInvalidate() {
    apiCacheGen++;
    apiCache.clear();
    apiInflight.clear();
}
window.apiInvalidate = apiInvalidate;

// JSON по GET с короткой памятью (ttl, мс). Сбой сети при stale=true отдаёт последнее известное значение;
// ответ сервера с ошибкой (4xx/5xx) всегда бросает исключение со status.
window.apiGetJson = async function(url, { ttl = 15000, stale = true } = {}) {
    const hit = apiCache.get(url);
    if (hit && Date.now() - hit.t < ttl) return hit.data;
    if (apiInflight.has(url)) return apiInflight.get(url);
    const gen = apiCacheGen;
    const p = (async () => {
        let res;
        try {
            res = await apiFetch(url);
        } catch (e) {
            if (stale && apiLastGood.has(url)) return apiLastGood.get(url);
            throw e;
        }
        if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            err.status = res.status;
            throw err;
        }
        const data = await res.json();
        apiLastGood.set(url, data);
        if (gen === apiCacheGen) apiCache.set(url, { t: Date.now(), data });
        return data;
    })();
    apiInflight.set(url, p);
    try { return await p; } finally { if (apiInflight.get(url) === p) apiInflight.delete(url); }
};

// ============================================================================
// УВЕДОМЛЕНИЯ: неблокирующие тосты вместо системных alert() (в Telegram WebView они выглядят как сбой)
// confirm() остаётся системным: там нужен ответ пользователя.
// ============================================================================
// Название предмета в канонической форме, как на сервере (graph_service.canonical_subject_text): «/» и «\\» → «-», «?» и «#» убираются,
// пробелы схлопываются. Источник истины — сервер; это лишь чтобы адрес запроса не ломался.
window.normalizeSubjectName = function(value) {
    return String(value == null ? '' : value).normalize('NFC')
        .replace(/\s*[\/\\]\s*/g, '-').replace(/[?#]/g, '')
        .replace(/\s+/g, ' ').trim().toLowerCase();
};
window.nativeAlert = window.alert.bind(window);
window.showToast = function(message, kind = 'info') {
    try {
        const text = String(message == null ? '' : message);
        if (!text.trim() || !document.body) return;
        let host = document.getElementById('toast-host');
        if (!host) {
            host = document.createElement('div');
            host.id = 'toast-host';
            host.setAttribute('role', 'status');
            host.setAttribute('aria-live', 'polite');
            host.style.cssText = 'position:fixed;left:0;right:0;top:calc(var(--tg-safe-top,0px) + 12px);z-index:10000;' +
                'display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none;padding:0 16px;';
            document.body.appendChild(host);
        }
        const colors = { info: '#e5e7eb', error: '#fecaca', success: '#bbf7d0' };
        const borders = { info: '#525252', error: '#ef4444', success: '#22c55e' };
        const el = document.createElement('button');
        el.type = 'button';
        el.textContent = text;
        el.style.cssText = 'pointer-events:auto;max-width:520px;text-align:left;padding:10px 14px;border-radius:14px;cursor:pointer;' +
            `background:#171717;color:${colors[kind] || colors.info};border:1px solid ${borders[kind] || borders.info};` +
            'font:500 13px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35);white-space:pre-line;';
        const close = () => { try { el.remove(); } catch (_) {} };
        el.onclick = close;
        host.appendChild(el);
        setTimeout(close, Math.min(12000, 3500 + text.length * 45));
    } catch (_) {}
};
// Все существующие alert(...) в приложении становятся тостами; ошибки подсвечиваются по тексту
window.alert = function(message) {
    const text = String(message == null ? '' : message);
    window.showToast(text, /ошибк|не удалось|сбой|нет связи|запрещ|слишком/i.test(text) ? 'error' : 'info');
};

// ============================================================================
// НАДЁЖНАЯ ОТПРАВКА ОТВЕТОВ: очередь в localStorage, повторы, идемпотентность (client_id)
// Ответ ставится в очередь сразу, уходит на сервер по порядку; при сбое сети остаётся и уходит позже.
// В очереди — ответы на карточки (/api/answer) и записи урока (предтест, прохождение, события): у записи есть url.
// Сервер по client_id узнаёт повтор и не записывает его второй раз.
// ============================================================================
const ANSWER_QUEUE_KEY = 'dg_answer_queue_v1';
const ANSWER_QUEUE_MAX = 500;
let answerQueue = [];
let answerFlushing = false;
let answerRetryTimer = null;
let answerRetryDelay = 4000;
let answerLastFailed = false;
const answerWaiters = new Map();   // client_id -> resolve: кто ждёт исхода конкретной записи ('sent' | 'queued' | 'rejected')

function newClientId() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (_) {}
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function persistAnswerQueue() {
    try { localStorage.setItem(ANSWER_QUEUE_KEY, JSON.stringify(answerQueue)); } catch (_) {}
}

function restoreAnswerQueue() {
    try {
        const raw = localStorage.getItem(ANSWER_QUEUE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) answerQueue = parsed.filter(x => x && x.client_id && (x.card_id || x.url)).slice(-ANSWER_QUEUE_MAX);
    } catch (_) { answerQueue = []; }
}

function settleWaiter(clientId, outcome) {
    const w = answerWaiters.get(clientId);
    if (w) { answerWaiters.delete(clientId); w(outcome); }
}

// Тихая отметка вверху (внизу перекрывала кнопки ответа): нет сети — ответы лежат в очереди и уйдут сами. Не ошибка и не тревога.
function renderAnswerSyncBadge() {
    let el = document.getElementById('answer-sync-badge');
    const pending = answerQueue.length;
    if (networkOnline && (!pending || !answerLastFailed)) {
        if (el) el.remove();
        return;
    }
    if (!document.body) return;
    if (!el) {
        el = document.createElement('button');
        el.id = 'answer-sync-badge';
        el.type = 'button';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:calc(var(--tg-safe-top,0px) + 10px);z-index:9999;' +
            'width:max-content;max-width:calc(100vw - 32px);text-align:center;padding:5px 12px;border-radius:14px;border:1px solid #525252;' +
            'background:#171717;color:#d4d4d4;font:500 11px/1.3 system-ui,sans-serif;cursor:pointer;opacity:.92;';
        el.onclick = () => flushAnswerQueue(true);
        document.body.appendChild(el);
    }
    el.textContent = pending
        ? `Нет сети, ответы сохранятся (${pending})`
        : 'Нет сети, ответы сохранятся';
}

function scheduleAnswerRetry() {
    answerLastFailed = true;
    renderAnswerSyncBadge();
    answerQueue.forEach(it => settleWaiter(it.client_id, 'queued'));
    if (answerRetryTimer) return;
    answerRetryTimer = setTimeout(() => {
        answerRetryTimer = null;
        flushAnswerQueue();
    }, answerRetryDelay);
    answerRetryDelay = Math.min(answerRetryDelay * 2, 60000);
}

async function flushAnswerQueue(manual = false) {
    if (answerFlushing) return;
    if (manual && answerRetryTimer) { clearTimeout(answerRetryTimer); answerRetryTimer = null; }
    answerFlushing = true;
    let sentAny = false;
    try {
        while (answerQueue.length) {
            const item = answerQueue[0];
            const url = item.url || '/api/answer';
            const opts = {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(item.url ? { ...(item.body || {}), client_id: item.client_id } : item)
            };
            let res;
            try {
                res = item.url ? await apiFetch(item.url, opts) : await apiFetch('/api/answer', opts);
            } catch (_) {
                scheduleAnswerRetry();
                return;
            }
            if (res.ok) {
                answerQueue.shift();
                persistAnswerQueue();
                sentAny = true;
                answerRetryDelay = 4000;
                settleWaiter(item.client_id, 'sent');
            } else if (res.status >= 400 && res.status < 500 && ![401, 408, 429].includes(res.status)) {
                // Запись невозможно принять (карточка удалена и т.п.) — повторять бессмысленно
                console.warn('[Data Grinder] Запись отклонена сервером, пропускаю:', res.status, url);
                answerQueue.shift();
                persistAnswerQueue();
                settleWaiter(item.client_id, 'rejected');
            } else {
                scheduleAnswerRetry();
                return;
            }
        }
        answerLastFailed = false;
    } finally {
        answerFlushing = false;
        renderAnswerSyncBadge();
        if (sentAny && typeof updateGlobalBadges === 'function') {
            try { updateGlobalBadges(); } catch (_) {}
        }
    }
}

function pushQueueItem(item) {
    answerQueue.push(item);
    if (answerQueue.length > ANSWER_QUEUE_MAX) answerQueue.shift();
    persistAnswerQueue();
    apiInvalidate();   // состояние на сервере вот-вот изменится: прочитанное раньше (счётчики, следующий шаг) устарело
}

// Единая точка отправки ответа на карточку: ставит в очередь и запускает отправку
window.queueAnswer = function(payload) {
    pushQueueItem({ ...payload, client_id: newClientId(), answered_at: Date.now() });
    return flushAnswerQueue();
};

// Запись урока и т.п. через ту же очередь: { url, body }. Возвращает 'sent' (дошла), 'queued' (нет сети: сохранена,
// уйдёт сама) или 'rejected' (сервер не принял). Тот же client_id при повторе: сервер не запишет дважды.
window.queueRequest = function(url, body) {
    const clientId = newClientId();
    const outcome = new Promise(resolve => answerWaiters.set(clientId, resolve));
    pushQueueItem({ url, body: body || {}, client_id: clientId, queued_at: Date.now() });
    flushAnswerQueue();
    return outcome;
};

restoreAnswerQueue();

// Часовой пояс пользователя: сервер считает по нему «сегодня», лимит новых карточек и время уведомлений
async function syncUserTimezone() {
    try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (!tz || localStorage.getItem('dg_tz_sent') === tz) return;
        const res = await apiFetch('/api/config/timezone', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timezone: tz })
        });
        if (res.ok) localStorage.setItem('dg_tz_sent', tz);
    } catch (_) {}
}
window.addEventListener('load', () => { setTimeout(syncUserTimezone, 1500); });
window.addEventListener('online', () => { setNetworkState(true); flushAnswerQueue(true); });
window.addEventListener('offline', () => setNetworkState(false));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') flushAnswerQueue(); });
window.addEventListener('load', () => { if (answerQueue.length) flushAnswerQueue(); });

// ============================================================================
// ВСТРОЕННАЯ МОБИЛЬНАЯ КОНСОЛЬ ОТЛАДКИ (Eruda DevTools)
// ============================================================================
window.enableEruda = function() {
    if (window.eruda) {
        try { window.eruda.show(); } catch (_) {}
        return;
    }
    const script = document.createElement('script');
    script.src = '/vendor/eruda.min.js';
    script.onload = () => {
        try {
            if (window.eruda) {
                window.eruda.init();
                window.eruda.show();
            }
        } catch (e) {
            console.warn('[Eruda Init Warning]', e);
        }
    };
    document.head.appendChild(script);
};

try {
    const debugParam = new URLSearchParams(window.location.search);
    if (debugParam.get('debug') === '1' || debugParam.get('eruda') === '1') {
        window.enableEruda();
    }
} catch (_) {}

let debugTapCount = 0;
document.addEventListener('click', (e) => {
    if (e.target && (e.target.id === 'session-timer' || e.target.closest('#session-timer-container'))) {
        debugTapCount++;
        if (debugTapCount >= 5) {
            debugTapCount = 0;
            window.enableEruda();
            if (typeof window.showNotification === 'function') {
                window.showNotification("Консоль отладки Eruda активирована", "info");
            }
        }
    }
});

// Global Application State
let cardsQueue = []; let currentIndex = 0; let isFlipped = false; let currentTab = 'train';
let localCardsArchive = []; let currentDataFilter = 'all';
let currentSubject = localStorage.getItem('selected_subject') || 'all';
let currentSessionMode = 'mixed';
let pomodoroInterval = null; let timeRemaining = 52 * 60; let isRestPhase = false; let isTimerRunning = false;  
let currentSessionCounters = { new: 0, learning: 0, review: 0 };
let cardShowTimestamp = 0;
let isSelectionMode = false;
let pressTimer = null;

// Экранирование HTML для защиты от XSS
function escapeHTML(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

// Название предмета для людей: предмет хранится строкой в нижнем регистре («гражданское право», «chinese_hsk3»).
// Показываем с заглавной буквы, без скобок и капса; служебные коды вида «biology_101» — с пробелами вместо «_».
function subjectLabel(slug) {
    const s = String(slug || '').trim();
    if (!s || s === 'all') return 'Все предметы';
    const words = /^[a-z0-9_\-]+$/i.test(s) ? s.replace(/[_\-]+/g, ' ') : s;
    return words.charAt(0).toUpperCase() + words.slice(1);
}
window.subjectLabel = subjectLabel;

// Служебные пункты списка предметов (например «+ Добавить материал…») — не предметы
const ADD_MATERIAL_OPTION = '__add_material__';
function isServiceSubjectOption(value) {
    return typeof value === 'string' && value.startsWith('__');
}
window.isServiceSubjectOption = isServiceSubjectOption;

// Проценты из API приходят то числом (42), то строкой ("42%"): знак «%» ровно один
function percentText(value) {
    const raw = String(value ?? 0).trim().replace(/%+$/, '');
    return `${raw || 0}%`;
}
window.percentText = percentText;

// Затухание у края прокручиваемой карточки — только когда за краем правда есть текст.
// Постоянное затухание выглядело как обрезанный ответ.
function refreshScrollFade(el) {
    if (!el) return;
    const more = el.scrollHeight - el.clientHeight - el.scrollTop > 2;
    el.classList.toggle('fade-bottom', more);
    el.classList.toggle('fade-top', el.scrollTop > 2);
}
window.refreshScrollFades = function() {
    document.querySelectorAll('.card-scroll-masked').forEach(refreshScrollFade);
};
document.addEventListener('scroll', (e) => {
    if (e.target && e.target.classList && e.target.classList.contains('card-scroll-masked')) refreshScrollFade(e.target);
}, true);
(function watchCardContent() {
    let queued = false;
    const schedule = () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; window.refreshScrollFades(); });
    };
    const start = () => {
        const card = document.getElementById('flashcard');
        if (card) new MutationObserver(schedule).observe(card, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
        window.addEventListener('resize', schedule);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})();

// Тактильный отклик (Haptic Feedback) для Telegram WebApp SDK и Web Vibration API
function triggerHaptic(type = 'light') {
    try {
        const haptic = window.Telegram?.WebApp?.HapticFeedback;
        if (haptic) {
            if (['light', 'medium', 'heavy', 'rigid', 'soft'].includes(type)) {
                haptic.impactOccurred(type);
                return;
            } else if (['error', 'success', 'warning'].includes(type)) {
                haptic.notificationOccurred(type);
                return;
            }
        }
        // Fallback для мобильных браузеров (Safari / Chrome на смартфонах)
        if (typeof navigator !== 'undefined' && navigator.vibrate) {
            if (type === 'light') {
                navigator.vibrate(12);
            } else if (type === 'medium') {
                navigator.vibrate(24);
            } else if (type === 'heavy' || type === 'error') {
                navigator.vibrate([30, 40, 30]);
            } else if (type === 'warning') {
                navigator.vibrate([20, 30, 20]);
            } else if (type === 'success') {
                navigator.vibrate([15, 30, 25]);
            }
        }
    } catch (e) {
        // Игнорируем в браузерах без поддержки вибрации
    }
}

// Всплывающие уведомления (Toast Notifications)
window.showNotification = function(message, type = 'info') {
    console.log(`[Notification ${type}]`, message);
    try {
        let container = document.getElementById('toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'toast-container';
            container.className = 'fixed top-4 right-4 z-[9999] flex flex-col gap-2 pointer-events-none max-w-sm w-full px-3';
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        const colorClasses = {
            success: 'bg-emerald-950/95 border-emerald-500/60 text-emerald-200 shadow-emerald-950/40',
            error: 'bg-rose-950/95 border-rose-500/60 text-rose-200 shadow-rose-950/40',
            warning: 'bg-amber-950/95 border-amber-500/60 text-amber-200 shadow-amber-950/40',
            info: 'bg-neutral-900/95 border-cyan-500/60 text-cyan-200 shadow-cyan-950/40'
        }[type] || 'bg-neutral-900/95 border-neutral-700 text-neutral-200 shadow-black/40';

        const iconName = {
            success: 'check_circle',
            error: 'error',
            warning: 'warning',
            info: 'info'
        }[type] || 'info';

        toast.className = `flex items-center gap-2.5 px-4 py-3 rounded-2xl border backdrop-blur-md shadow-2xl text-xs font-mono transition-all duration-300 transform translate-y-[-10px] opacity-0 pointer-events-auto ${colorClasses}`;
        toast.innerHTML = `
            <span class="material-symbols-outlined text-lg shrink-0">${iconName}</span>
            <span class="flex-1 leading-snug">${escapeHTML(message)}</span>
        `;

        container.appendChild(toast);

        // Плавное появление
        requestAnimationFrame(() => {
            toast.classList.remove('translate-y-[-10px]', 'opacity-0');
            toast.classList.add('translate-y-0', 'opacity-100');
        });

        // Плавное автоисчезновение
        setTimeout(() => {
            toast.classList.add('opacity-0', 'translate-y-[-10px]');
            setTimeout(() => {
                if (toast.parentNode) toast.parentNode.removeChild(toast);
            }, 300);
        }, 3500);
    } catch (err) {
        alert(message);
    }
};

// Форматирование карточки с пропусками (Cloze Deletion)
// Синтаксис: {{c1::ответ::подсказка}} или {{c1::ответ}}
function formatClozeHTML(rawText, isRevealed = false) {
    if (!rawText) return '';
    const regex = /\{\{c\d+::(.*?)(?:::([^}]*))?\}\}/g;
    if (!regex.test(rawText)) {
        return escapeHTML(rawText);
    }
    let result = '';
    let lastIndex = 0;
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(rawText)) !== null) {
        result += escapeHTML(rawText.slice(lastIndex, match.index));
        const answer = match[1] || '';
        const hint = match[2];
        if (isRevealed) {
            result += `<span class="cloze-revealed font-bold">${escapeHTML(answer)}</span>`;
        } else {
            const label = hint ? `[${hint.trim()}]` : '[...]';
            result += `<span class="cloze-blank">${escapeHTML(label)}</span>`;
        }
        lastIndex = regex.lastIndex;
    }
    result += escapeHTML(rawText.slice(lastIndex));
    return result;
}

// Плоский текст без тегов для превью в списках/таблицах
function formatClozePlain(rawText, showAnswer = false) {
    if (!rawText) return '';
    return rawText.replace(/\{\{c\d+::(.*?)(?:::([^}]*))?\}\}/g, (match, answer, hint) => {
        if (showAnswer) return answer;
        return hint ? `[${hint.trim()}]` : '[...]';
    });
}

// ============================================================================
// ГЛОБАЛЬНАЯ НАВИГАЦИЯ С КЛАВИАТУРЫ (Accessibility & Keyboard Hotkeys - Phase 11)
// ============================================================================
window.isAnswerRevealed = false;

window.addEventListener('keydown', (e) => {
    // Check if input element is focused
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (document.activeElement?.isContentEditable) return;

    // Escape key
    if (e.key === 'Escape' || e.code === 'Escape') {
        const dayOverlay = document.getElementById('day-celebration');
        if (dayOverlay && !dayOverlay.classList.contains('hidden')) {
            if (typeof window.closeDayCelebration === 'function') window.closeDayCelebration();
            return;
        }
        const practiceModal = document.getElementById('practice-modal');
        if (practiceModal && !practiceModal.classList.contains('hidden')) {
            if (typeof window.closePracticeModal === 'function') window.closePracticeModal();
            return;
        }
        const kgModal = document.getElementById('kg-modal') || document.getElementById('knowledge-graph-modal');
        if (kgModal && !kgModal.classList.contains('hidden')) {
            if (typeof window.closeKnowledgeGraphModal === 'function') window.closeKnowledgeGraphModal();
            return;
        }
        const cardEditorModal = document.getElementById('card-editor-modal');
        if (cardEditorModal && !cardEditorModal.classList.contains('hidden')) {
            if (typeof window.closeCardEditorModal === 'function') window.closeCardEditorModal();
            return;
        }
        const subjectsModal = document.getElementById('subjects-modal') || document.getElementById('subjects-manager-modal');
        if (subjectsModal && !subjectsModal.classList.contains('hidden')) {
            if (typeof window.closeSubjectsManagerModal === 'function') window.closeSubjectsManagerModal();
            return;
        }
        const filterModal = document.getElementById('filter-modal') || document.getElementById('cards-filter-modal');
        if (filterModal && !filterModal.classList.contains('hidden')) {
            if (typeof window.closeFilterModal === 'function') window.closeFilterModal();
            return;
        }
        const bulkActionBar = document.getElementById('bulk-action-bar');
        if (bulkActionBar && !bulkActionBar.classList.contains('hidden')) {
            if (typeof window.exitBulkMode === 'function') window.exitBulkMode();
            return;
        }
        return;
    }

    // Space or Enter key
    if (e.code === 'Space' || e.key === ' ' || e.key === 'Enter' || e.code === 'Enter') {
        const screenTrain = document.getElementById('screen-train');
        const isTrainActive = screenTrain && !screenTrain.classList.contains('hidden') && (typeof currentTab === 'undefined' || currentTab === 'train');
        if (isTrainActive) {
            const isAnswerHidden = (document.getElementById('train-answer')?.classList.contains('hidden')) ?? (!window.isAnswerRevealed);
            if (isAnswerHidden) {
                e.preventDefault();
                if (typeof window.flipCard === 'function') {
                    window.flipCard();
                } else if (typeof window.showAnswer === 'function') {
                    window.showAnswer();
                }
            }
        }
        return;
    }

    // Number keys ('1', '2', '3', '4')
    if (['1', '2', '3', '4'].includes(e.key) || ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4'].includes(e.code)) {
        const keyNum = parseInt(e.key, 10) || parseInt(e.code.replace('Digit', '').replace('Numpad', ''), 10);
        
        const practiceModal = document.getElementById('practice-modal');
        if (practiceModal && !practiceModal.classList.contains('hidden')) {
            const optionBtns = document.querySelectorAll('#practice-container button.practice-option-btn, #practice-container button, #practice-options-list button');
            const targetBtn = optionBtns[keyNum - 1];
            if (targetBtn && !targetBtn.disabled) {
                e.preventDefault();
                targetBtn.click();
            }
            return;
        }

        const screenTrain = document.getElementById('screen-train');
        const isTrainActive = screenTrain && !screenTrain.classList.contains('hidden') && (typeof currentTab === 'undefined' || currentTab === 'train');
        if (isTrainActive) {
            const isAnswerVisible = (window.isAnswerRevealed === true) 
                || (document.getElementById('flashcard')?.classList.contains('rotate-y-180'))
                || (document.getElementById('action-buttons') && !document.getElementById('action-buttons').classList.contains('hidden'));
            
            if (isAnswerVisible) {
                e.preventDefault();
                if (typeof window.rateCard === 'function') {
                    window.rateCard(keyNum);
                } else if (typeof window.submitCardRating === 'function') {
                    window.submitCardRating(keyNum);
                }
            }
        }
    }
});

if (typeof window.closeFilterModal !== 'function') {
    window.closeFilterModal = function() {
        const fm = document.getElementById('filter-modal');
        if (fm) fm.classList.add('hidden');
    };
}
if (typeof window.exitBulkMode !== 'function') {
    window.exitBulkMode = function() {
        if (typeof deactivateSelectionMode === 'function') {
            deactivateSelectionMode();
        } else {
            const bar = document.getElementById('bulk-action-bar');
            if (bar) bar.classList.add('hidden');
        }
    };
}

// ============================================================================
// ASCII-ЛОАДЕР: маленький кот над полосой прогресса вместо крутящейся иконки.
// Один общий таймер на все [data-ascii-spinner]; скрытые лоадеры кадры не отнимают.
// ============================================================================
const ASCII_SPINNER_BAR_WIDTH = 11;
let asciiSpinnerTimer = null;

function asciiSpinnerText(step) {
    const cat = (typeof LESSON_CAT !== 'undefined' && LESSON_CAT.idle) ? LESSON_CAT.idle : null;
    const phase = step % 20;
    const catLines = cat ? ((phase === 5 || phase === 16) ? cat.blink : cat.frames[0]) : null;
    const pos = step % ASCII_SPINNER_BAR_WIDTH;
    const bar = `[${'='.repeat(pos)}>${' '.repeat(ASCII_SPINNER_BAR_WIDTH - pos)}]`;
    return catLines ? `${catLines.join('\n')}\n${bar}` : bar;
}

function asciiSpinnerTick() {
    const reduced = typeof prefersReducedMotion === 'function' && prefersReducedMotion();
    let visible = 0;
    document.querySelectorAll('[data-ascii-spinner]').forEach(el => {
        if (!el.getClientRects().length) return; // скрыт — не тратим кадры
        visible += 1;
        const step = reduced ? 0 : (el._dgAsciiStep || 0);
        el.textContent = asciiSpinnerText(step);
        if (!reduced) el._dgAsciiStep = (step + 1) % 40;
    });
    asciiSpinnerTimer = setTimeout(asciiSpinnerTick, visible ? 150 : 500);
}

function startAsciiSpinners() {
    if (asciiSpinnerTimer) return;
    asciiSpinnerTick();
}
window.startAsciiSpinners = startAsciiSpinners;

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startAsciiSpinners);
} else {
    setTimeout(startAsciiSpinners, 0);
}

// ============================================================================
// АДАПТИВНАЯ ОЦЕНКА ДОМЕНА КАРТОЧКИ, PARTIAL BLUR И УНИВЕРСАЛЬНЫЙ TTS
// ============================================================================
window.detectCardDomain = function(card) {
    const c = card || {};
    const subRaw = String(c.subject || c.subject_title || (typeof currentSubject !== 'undefined' ? currentSubject : '') || '').trim();
    const sub = subRaw.toLowerCase();
    const q = String(c.text || '');
    const trans = String(c.translation || '');
    const sec = String(c.secondary_text || '');
    const ex = String(c.example || '');
    const joinedLang = q + ' ' + ex;

    const hasHanzi = /[\u4e00-\u9fa5]/.test(joinedLang);
    const hasKana = /[\u3040-\u30ff]/.test(joinedLang);
    const hasHangul = /[\uac00-\ud7af]/.test(joinedLang);
    const langSubMatch = /(chinese|hsk|mandarin|pinyin|english|eng_|german|de_|spanish|es_|french|fr_|italian|it_|japanese|jp_|korean|ko_|vocab|lang|язык|китай|англ|немец|испан|франц|япон|корей|иероглиф)/i.test(sub);
    const hasPinyinCue = /(пиньин|pinyin|тон|tone|hsk)/i.test(sec);
    const isLanguage = hasHanzi || hasKana || hasHangul || langSubMatch || hasPinyinCue;

    const isQuestionDeckCard = /^(?:вопрос|билет)\s+\d+$/i.test(sec.trim());   // карточки колоды вопросов: свои подписи, без «НОРМА»
    const isLaw = !isLanguage && !isQuestionDeckCard && (
        /(law|право|гк\b|ук\b|апк\b|гпк\b|упк\b|коап|конст|суд|юрис|арбитраж|кодекс)/i.test(sub)
        || /(?:^|[\s(])(ст\.|ч\.\s*\d+|п\.\s*\d+|гк\s*рф|ук\s*рф|апк\s*рф|гпк\s*рф|фз\s*№|конституц|правовая\s+норма|законодатель)/i.test(q + ' ' + sec + ' ' + trans)
    );
    const isStem = !isLanguage && !isLaw && !isQuestionDeckCard && (
        /(phys|math|chem|bio|info|code|alg|calc|geom|mech|физ|хим|мат|инф|програм|алг|геом|механ)/i.test(sub)
        || /[=≈≤≥∑∫÷±→↔]/.test(sec)
        || /(формула|единица|СИ:|Дж|Вт|кг\/м|м\/с|моль|Ом)/i.test(sec + ' ' + trans)
    );

    const key = isLanguage ? 'language' : (isLaw ? 'law' : (isStem ? 'stem' : 'general'));
    const langCode = window.detectSpeechLang(q || ex, c);
    const isChinese = key === 'language' && (langCode === 'zh-CN' || hasHanzi || /chinese|hsk|mandarin|китай/.test(sub));

    const labels = key === 'language'
        ? { main: 'ПЕРЕВОД И ЗНАЧЕНИЕ', sec: isChinese ? 'ЧТЕНИЕ (ПИНЬИНЬ)' : 'ЧТЕНИЕ / ФОРМА', ex: 'ПРИМЕР В КОНТЕКСТЕ', frontAction: 'Озвучить' }
        : key === 'law'
            ? { main: 'ПРАВОВОЕ ПРАВИЛО', sec: 'НОРМА И УСЛОВИЕ', ex: 'ПРИМЕР ИЗ ПРАКТИКИ', frontAction: null }
            : key === 'stem'
                ? { main: 'СУТЬ И ЗАКОН', sec: 'ФОРМУЛА / СИ', ex: 'ПРИМЕР ПРИМЕНЕНИЯ', frontAction: null }
                : { main: 'ОТВЕТ / СУТЬ', sec: 'КОНТЕКСТ И ДЕТАЛИ', ex: 'ПРИМЕР', frontAction: null };

    return { key, isLanguage, isChinese, langCode, labels };
};

window.detectSpeechLang = function(text, cardOrSub) {
    const t = String(text || '');
    if (/[\u4e00-\u9fa5]/.test(t)) return 'zh-CN';
    if (/[\u3040-\u30ff]/.test(t)) return 'ja-JP';
    if (/[\uac00-\ud7af]/.test(t)) return 'ko-KR';

    let sub = '';
    if (typeof cardOrSub === 'string') sub = cardOrSub;
    else if (cardOrSub && typeof cardOrSub === 'object') sub = cardOrSub.subject || cardOrSub.subject_title || '';
    if (!sub && typeof currentSubject !== 'undefined' && currentSubject !== 'all') sub = currentSubject;
    const s = String(sub || '').toLowerCase();

    if (/chinese|hsk|mandarin|китай/.test(s)) return 'zh-CN';
    if (/japanese|jp_|япон/.test(s)) return 'ja-JP';
    if (/korean|ko_|корей/.test(s)) return 'ko-KR';
    if (/english|eng_|англ/.test(s)) return 'en-US';
    if (/german|de_|немец/.test(s)) return 'de-DE';
    if (/spanish|es_|испан/.test(s)) return 'es-ES';
    if (/french|fr_|франц/.test(s)) return 'fr-FR';
    if (/italian|it_|итал/.test(s)) return 'it-IT';
    if (/vocab|lang|язык/.test(s) && /[A-Za-zÀ-ÿ]{2,}/.test(t)) return 'en-US';
    return null;
};

function _extractSpeakableSegment(text, lang) {
    if (!text || text === '---' || !lang) return '';
    let clean = typeof formatClozePlain === 'function' ? formatClozePlain(String(text)) : String(text);
    clean = clean.replace(/\s*\([А-Яа-яЁё][^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return '';

    if (lang === 'zh-CN' || lang === 'ja-JP' || lang === 'ko-KR') {
        const scriptRe = lang === 'zh-CN' ? /[\u4e00-\u9fa5]/ : (lang === 'ja-JP' ? /[\u3040-\u30ff\u4e00-\u9fa5]/ : /[\uac00-\ud7af]/);
        if (!scriptRe.test(clean)) return '';
        const parts = clean.split(/\s*(?:—|–|\|)\s*|\s+\/\s+/);
        let target = parts.find(p => scriptRe.test(p) && !/[А-Яа-яЁё]{3,}/.test(p));
        if (!target) {
            const lead = clean.replace(/[\s—–|/:-]*[А-Яа-яЁё].*$/, '').trim();
            if (scriptRe.test(lead)) target = lead;
        }
        return (target && scriptRe.test(target)) ? target.replace(/[\s—–|/:]+$/, '').trim() : '';
    }

    if (/[A-Za-zÀ-ÿ]/.test(clean)) {
        const parts = clean.split(/\s*(?:—|–|\|)\s*|\s+\/\s+/);
        let target = parts.find(p => /[A-Za-zÀ-ÿ]/.test(p) && !/[А-Яа-яЁё]{3,}/.test(p));
        if (!target) {
            const lead = clean.replace(/[\s—–|/:-]*[А-Яа-яЁё].*$/, '').trim();
            if (/[A-Za-zÀ-ÿ]{2,}/.test(lead)) target = lead;
        }
        return (target && /[A-Za-zÀ-ÿ]{2,}/.test(target)) ? target.replace(/[\s—–|/:]+$/, '').trim() : '';
    }
    return '';
}

window.isSpeakable = function(text, cardOrSub) {
    if (!text || text === '---') return false;
    const lang = window.detectSpeechLang(text, cardOrSub);
    return Boolean(lang && _extractSpeakableSegment(text, lang));
};

window.isLanguageCard = function(card) {
    if (!card) return false;
    const d = window.detectCardDomain(card);
    if (!d.isLanguage) return false;
    return window.isSpeakable(card.text, card) || window.isSpeakable(card.example, card);
};

window.executeVoiceSynthesis = function(textToSpeak, cardOrSub) {
    if (!window.speechSynthesis || !textToSpeak) return false;
    const lang = window.detectSpeechLang(textToSpeak, cardOrSub);
    const speakable = _extractSpeakableSegment(textToSpeak, lang);
    if (!lang || !speakable) return false;

    try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(speakable);
        utterance.rate = 0.85;
        utterance.lang = lang;
        window.currentUtterance = utterance;
        window.speechSynthesis.speak(utterance);
        return true;
    } catch (e) {
        console.error("Сбой аудио-канала:", e);
        return false;
    }
};

window.replayAudioForText = function(text, cardOrSub) {
    return window.executeVoiceSynthesis(text, cardOrSub);
};

window.makeScaffoldHint = function(val, domainKey) {
    const raw = String(val || '').trim();
    if (!raw) return '';
    if (raw.includes('=') && domainKey === 'stem') {
        const idx = raw.indexOf('=');
        const lhs = raw.slice(0, idx).trim();
        const rhs = raw.slice(idx + 1).trim();
        const maskedRhs = rhs.replace(/[A-Za-zА-Яа-яЁё0-9]+/g, m => '_'.repeat(Math.min(2, m.length)));
        return `${lhs} = ${maskedRhs}`;
    }
    const legalKeepRe = /^(п\.|ч\.|ст\.|гл\.|разд\.|ГК|УК|АПК|ГПК|УПК|РФ|НК|КоАП|ФЗ|и|в|на|от|по)$/i;
    return raw.split(/\s+/).map(tok => {
        if (domainKey === 'law' && legalKeepRe.test(tok)) return tok;
        if (/^\d+[а-яa-z0-9.,-]*$/i.test(tok)) return '_'.repeat(Math.min(3, tok.replace(/[.,]/g, '').length || 1));
        if (tok.length <= 1) return tok;
        const first = tok[0];
        const tailLen = tok.replace(/[.,;:!?()\[\]]+$/, '').length - 1;
        if (tailLen <= 0) return tok;
        return first + '_'.repeat(Math.min(2, tailLen));
    }).join(' ');
};

window.splitSecondaryParts = function(secondary, domainInfo) {
    const raw = String(secondary || '').trim();
    if (!raw || raw === '---') return [];
    const d = domainInfo || { key: 'general', isChinese: false };
    const chunks = raw.split(/\s*(?:\||;|\n)\s*/).map(s => s.trim()).filter(Boolean).slice(0, 4);
    return chunks.map((chunk, idx) => {
        const colonIdx = chunk.indexOf(':');
        let label = '';
        let value = chunk;
        if (colonIdx > 0 && colonIdx <= 22) {
            label = chunk.slice(0, colonIdx).trim();
            value = chunk.slice(colonIdx + 1).trim() || chunk;
        } else if (/^Билет\s+\d+$/i.test(chunk)) {
            label = '';                                   // номер билета из готовой колоды — не норма
        } else if (idx === 0) {
            label = d.key === 'language'
                ? (d.isChinese ? 'Пиньинь' : 'Чтение')
                : (d.key === 'law' ? 'Норма' : (d.key === 'stem' ? 'Формула' : ''));
        }
        return {
            label,
            value,
            scaffold: window.makeScaffoldHint(value, d.key)
        };
    });
};

window.renderPartialBlurChipsHTML = function(secondary, domainInfo, opts = {}) {
    const parts = window.splitSecondaryParts(secondary, domainInfo);
    if (!parts.length) return '';
    const masked = opts.masked !== false;
    const searchTerms = Array.isArray(opts.searchTerms) && opts.searchTerms.length > 0 ? opts.searchTerms : null;
    return parts.map(p => {
        const valHtml = (searchTerms && typeof highlightMatches === 'function')
            ? highlightMatches(p.value, searchTerms)
            : escapeHTML(p.value);
        const cls = masked ? 'blur-chip blur-chip-masked' : 'blur-chip blur-chip-open';
        return `
            <button type="button" data-no-swipe class="${cls}" onclick="event.stopPropagation(); window.toggleBlurChip(this);" aria-label="Показать или скрыть подсказку">
                ${p.label ? `<span class="blur-chip-key">${escapeHTML(p.label)}</span>` : ''}
                <span class="blur-chip-scaffold" aria-hidden="true">${escapeHTML(p.scaffold)}</span>
                <span class="blur-chip-val">${valHtml}</span>
            </button>`;
    }).join('');
};

window.renderExampleTokensHTML = function(example, card, opts = {}) {
    const rawEx = String(example || '').trim();
    if (!rawEx || rawEx === '---') return '';
    const wrapped = /^[«"'].*[»"']$/.test(rawEx) ? rawEx : `«${rawEx}»`;
    const searchTerms = Array.isArray(opts.searchTerms) && opts.searchTerms.length > 0 ? opts.searchTerms : null;
    if (searchTerms && typeof highlightMatches === 'function') {
        return highlightMatches(wrapped, searchTerms);
    }

    const rawTerm = (typeof formatClozePlain === 'function' ? formatClozePlain(String(card?.text || '')) : String(card?.text || '')).trim();
    const masked = opts.masked !== false;
    if (!rawTerm || rawTerm.includes('?')) return escapeHTML(wrapped);

    const hasCjk = /[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/.test(rawTerm);
    const wordCount = rawTerm.split(/\s+/).filter(Boolean).length;
    const eligible = (hasCjk && rawTerm.length >= 1 && rawTerm.length <= 12)
        || (!hasCjk && rawTerm.length >= 3 && rawTerm.length <= 28 && wordCount <= 3);
    if (!eligible) return escapeHTML(wrapped);

    const tokenCls = `blur-token ${masked ? 'is-masked' : 'is-revealed'}`;
    const makeBtn = (matched) => `<button type="button" data-no-swipe class="${tokenCls}" onclick="event.stopPropagation(); window.toggleBlurToken(this);" aria-label="Показать слово в примере"><span class="blur-token-txt">${escapeHTML(matched)}</span></button>`;

    if (hasCjk) {
        const idx = wrapped.indexOf(rawTerm);
        if (idx === -1) return escapeHTML(wrapped);
        return escapeHTML(wrapped.slice(0, idx)) + makeBtn(wrapped.slice(idx, idx + rawTerm.length)) + escapeHTML(wrapped.slice(idx + rawTerm.length));
    }

    const letterRe = /[A-Za-zА-Яа-яЁё0-9]/;
    const lowerWrapped = wrapped.toLowerCase();
    const lowerTerm = rawTerm.toLowerCase();
    let searchPos = 0;
    while (searchPos < lowerWrapped.length) {
        const idx = lowerWrapped.indexOf(lowerTerm, searchPos);
        if (idx === -1) break;
        const prevCh = idx > 0 ? wrapped[idx - 1] : '';
        const nextCh = idx + rawTerm.length < wrapped.length ? wrapped[idx + rawTerm.length] : '';
        if (!letterRe.test(prevCh) && !letterRe.test(nextCh)) {
            return escapeHTML(wrapped.slice(0, idx))
                + makeBtn(wrapped.slice(idx, idx + rawTerm.length))
                + escapeHTML(wrapped.slice(idx + rawTerm.length));
        }
        searchPos = idx + lowerTerm.length;
    }
    return escapeHTML(wrapped);
};

window.toggleBlurChip = function(btn) {
    if (!btn) return;
    const nowMasked = btn.classList.contains('blur-chip-masked');
    btn.classList.toggle('blur-chip-masked', !nowMasked);
    btn.classList.toggle('blur-chip-open', nowMasked);
    if (typeof triggerHaptic === 'function') triggerHaptic('light');
};

window.toggleBlurToken = function(btn) {
    if (!btn) return;
    const nowMasked = btn.classList.contains('is-masked');
    btn.classList.toggle('is-masked', !nowMasked);
    btn.classList.toggle('is-revealed', nowMasked);
    if (typeof triggerHaptic === 'function') triggerHaptic('light');
};

// ---------- Размытие ключевых слов определения ----------
// Разметка в ответе карточки: [[слово]] или **слово**. Без разметки слова выбираются автоматически и одинаково каждый раз.
window.BLUR_MARK_RE = /\[\[(.+?)\]\]|\*\*(.+?)\*\*/gs;

window.stripBlurMarkup = function(text) {
    return String(text == null ? '' : text).replace(window.BLUR_MARK_RE, (m, a, b) => (a != null ? a : b));
};

window.BLUR_STOP_WORDS = new Set(`
и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня еще нет о из ему
теперь когда даже ну вдруг ли если уже или ни быть был него до вас нибудь опять уж вам ведь там потом себя ничего ей может они тут
где есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе под будет ж тогда кто этот того потому этого какой совсем
ним здесь этом один почти мой тем чтобы нее сейчас были куда зачем всех никогда можно при наконец два об другой хоть после над больше
тот через эти нас про всего них какая много разве три эту моя впрочем свою этой перед иногда чуть том нельзя такой им более
всегда конечно всю между это этих этим этими которые который которая которое которых которого которому которой которым которыми котором
являются является являться осуществляется осуществляются осуществляет осуществляют также либо лишь именно иной иные иных
других другие своих свои своей свой своего своим могут должен должны должна должно будут любой любые каждый каждая
каждое вся весь такие таких такое такая такого таким ими
`.split(/\s+/).filter(Boolean));

window.isDefinitionBlurEnabled = function() {
    try { return localStorage.getItem('dg_def_blur') !== 'off'; } catch (_) { return true; }
};

window.BLUR_WORD_SRC = '[\\p{L}\\p{N}]+(?:[-\\u2011][\\p{L}\\p{N}]+)*';

// Основа слова для грубого сравнения (первые 5 букв): «судоустройство» ~ «судоустройства»
window.blurStem = function(w) {
    return String(w || '').toLowerCase().replace(/ё/g, 'е').slice(0, 5);
};

// Диапазоны [start, end) в строке без разметки, которые надо размыть (детерминированно).
window.pickBlurRanges = function(plain, question, count) {
    const words = [];
    const re = new RegExp(window.BLUR_WORD_SRC, 'gu');
    let m;
    while ((m = re.exec(plain)) !== null) words.push({ w: m[0], s: m.index, e: m.index + m[0].length });
    const n = words.length;
    if (n < 2) return [];
    const k = Math.min(count != null ? count : Math.max(1, Math.min(3, Math.round(n / 12))), 3, n - 1);
    if (k <= 0) return [];
    const qStems = new Set();
    const qRe = new RegExp(window.BLUR_WORD_SRC, 'gu');
    let qm;
    const qText = String(question || '');
    while ((qm = qRe.exec(qText)) !== null) qStems.add(window.blurStem(qm[0]));
    const freq = {};
    words.forEach(x => { const st = window.blurStem(x.w); freq[st] = (freq[st] || 0) + 1; });
    const cands = [];
    words.forEach((x, i) => {
        const low = x.w.toLowerCase().replace(/ё/g, 'е');
        const hasDigit = /\p{N}/u.test(x.w);
        if (window.BLUR_STOP_WORDS.has(low)) return;
        if (!hasDigit && x.w.length < 4) return;
        const st = window.blurStem(x.w);
        let score = 0;
        if (hasDigit) score += 6;
        score += qStems.has(st) ? -6 : 4;
        score += x.w.length >= 10 ? 4 : x.w.length >= 7 ? 3 : x.w.length >= 5 ? 2 : 1;
        if (freq[st] > 1) score -= 2;
        cands.push({ i, x, score, st });
    });
    cands.sort((a, b) => (b.score - a.score) || (a.i - b.i));
    const picked = [];
    const usedStem = new Set();
    const take = (allowAdjacent) => {
        for (const c of cands) {
            if (picked.length >= k) break;
            if (picked.includes(c) || usedStem.has(c.st)) continue;
            if (!allowAdjacent && picked.some(p => Math.abs(p.i - c.i) === 1)) continue;
            picked.push(c);
            usedStem.add(c.st);
        }
    };
    take(false);
    take(true);
    return picked.sort((a, b) => a.i - b.i).map(c => [c.x.s, c.x.e]);
};

window.countBlurWords = function(s) {
    return (String(s || '').match(new RegExp(window.BLUR_WORD_SRC, 'gu')) || []).length;
};

// HTML определения: ключевые слова скрыты нажимаемыми метками. Возвращает { html, count }.
window.renderDefinitionHTML = function(card, opts = {}) {
    const c = card || {};
    const raw = String(c.translation || '');
    const masked = opts.masked !== false;
    const plain = window.stripBlurMarkup(raw);
    const plainOut = { html: escapeHTML(plain), count: 0 };
    if (!window.isDefinitionBlurEnabled()) return plainOut;
    const qText = typeof formatClozePlain === 'function' ? formatClozePlain(String(c.text || '')) : String(c.text || '');
    const isCloze = c.content_type === 'cloze' || /\{\{c\d+::/.test(String(c.text || ''));
    const domain = window.detectCardDomain ? window.detectCardDomain(c) : null;
    if (isCloze || (domain && domain.key === 'language')) return plainOut;

    let ranges = [];
    const re = new RegExp(window.BLUR_MARK_RE.source, 'gs');
    let m, shift = 0;
    while ((m = re.exec(raw)) !== null) {
        const inner = m[1] != null ? m[1] : m[2];
        const start = m.index - shift;
        ranges.push([start, start + inner.length]);
        shift += m[0].length - inner.length;
    }
    if (ranges.length) {
        const marked = ranges.reduce((sum, r) => sum + window.countBlurWords(plain.slice(r[0], r[1])), 0);
        if (marked >= window.countBlurWords(plain)) ranges = [];   // размечено всё — это не ключевые слова
    }
    if (!ranges.length) ranges = window.pickBlurRanges(plain, qText);
    if (!ranges.length) return plainOut;

    const cls = `blur-token ${masked ? 'is-masked' : 'is-revealed'}`;
    let html = '', pos = 0;
    ranges.forEach(([s, e]) => {
        html += escapeHTML(plain.slice(pos, s));
        html += `<button type="button" data-no-swipe class="${cls}" onclick="event.stopPropagation(); window.toggleBlurToken(this);" aria-label="Показать слово"><span class="blur-token-txt">${escapeHTML(plain.slice(s, e))}</span></button>`;
        pos = e;
    });
    html += escapeHTML(plain.slice(pos));
    return { html, count: ranges.length };
};

window.toggleCardScaffold = function(containerOrId, triggerBtn) {
    const container = typeof containerOrId === 'string'
        ? document.getElementById(containerOrId)
        : (triggerBtn ? triggerBtn.closest('[data-blur-sec]') : null);
    if (!container) return;
    const chips = container.querySelectorAll('.blur-chip');
    const anyMasked = Array.from(chips).some(c => c.classList.contains('blur-chip-masked'));
    if (!anyMasked) {
        chips.forEach(c => {
            c.classList.add('blur-chip-masked');
            c.classList.remove('blur-chip-open');
        });
        container.classList.add('blur-container-scaffold');
    } else {
        container.classList.toggle('blur-container-scaffold');
    }
    if (triggerBtn) {
        triggerBtn.classList.toggle('is-active', container.classList.contains('blur-container-scaffold'));
    }
    if (typeof triggerHaptic === 'function') triggerHaptic('light');
};

window.toggleCardBlurScope = function(scopeOrId, triggerBtn) {
    const scope = typeof scopeOrId === 'string'
        ? document.getElementById(scopeOrId)
        : scopeOrId;
    if (!scope) return;
    const chips = scope.querySelectorAll('.blur-chip');
    const tokens = scope.querySelectorAll('.blur-token');
    const hasMasked = Array.from(chips).some(c => c.classList.contains('blur-chip-masked'))
        || Array.from(tokens).some(t => t.classList.contains('is-masked'));

    chips.forEach(c => {
        c.classList.toggle('blur-chip-masked', !hasMasked);
        c.classList.toggle('blur-chip-open', hasMasked);
    });
    tokens.forEach(t => {
        t.classList.toggle('is-masked', !hasMasked);
        t.classList.toggle('is-revealed', hasMasked);
    });
    if (triggerBtn) {
        triggerBtn.textContent = hasMasked ? 'Скрыть' : 'Открыть все';
        triggerBtn.classList.toggle('is-active', hasMasked);
    }
    if (typeof triggerHaptic === 'function') triggerHaptic('light');
};



// --- Пометки «изменилось» и «важно»: один компонент везде (значок Material Symbols внутри пилюли) ---
const MARK_META = {
    flash: { icon: 'bolt', label: 'изменилось' },
    star: { icon: 'star', label: 'важно' },
};
window.MARK_META = MARK_META;

// Пилюля пометки. opts: label (true — с подписью), on (включена), tag ('span' | 'button'), attrs (строка атрибутов)
function markPillHTML(k, opts) {
    const o = opts || {};
    const m = MARK_META[k];
    if (!m) return '';
    const tag = o.tag || 'span';
    const cls = `mark-pill mark-pill--${k}${o.on ? ' is-on' : ''}${o.label ? '' : ' mark-pill--icon'}`;
    const btn = tag === 'button' ? ` type="button" aria-pressed="${o.on ? 'true' : 'false'}"` : '';
    const title = o.label ? '' : ` title="${m.label}" aria-label="${m.label}"`;
    return `<${tag} class="${cls}"${btn}${title}${o.attrs ? ' ' + o.attrs : ''}><span class="material-symbols-outlined" aria-hidden="true">${m.icon}</span>${o.label ? `<span class="mark-pill-text">${m.label}</span>` : ''}</${tag}>`;
}
window.markPillHTML = markPillHTML;

function markPillEl(k, opts) {
    const t = document.createElement('template');
    t.innerHTML = markPillHTML(k, opts);
    return t.content.firstElementChild;
}
window.markPillEl = markPillEl;
// ============================================================================
// НАСТРОЙКА АДАПТИВНЫХ ПОДСКАЗОК FSRS
// ============================================================================
const FSRS_LABELS = {
    'default': {
        1: { label: 'Забыл', hint: 'Не вспомнил' },
        2: { label: 'Трудно', hint: 'С трудом' },
        3: { label: 'Помню', hint: 'Вспомнил' },
        4: { label: 'Легко', hint: 'Без усилий' }
    }
};

function renderFSRSButtons(cardSubject) {
    const labels = FSRS_LABELS['default'];
    const container = document.getElementById('action-buttons');
    if (!container) return;

    // Палитра оценок: красный — забыл, нейтральный — трудно, зелёный — помню, фиолетовый — легко
    container.innerHTML = [1, 2, 3, 4].map(rating => {
        const config = labels[rating];
        return `
            <button data-rating="${rating}" class="rate-btn rate-${rating}">
                <span class="rate-btn-label">${escapeHTML(config.label)}</span>
                <span class="rate-btn-hint">${escapeHTML(config.hint)}</span>
            </button>
        `;
    }).join('');
}

const COGNITIVE_ASCII_ARTS = [
    `    (  )
     )
  .----------.
  |  COFFEE  |#
  |  RECOVERY|#
  \`----------'
   \`--------'`,
    `     ______   ______
    /      \\ /      \\
   |  LEARN |  DATA  |
   |  MORE  |  DEEPER|
   |_______/ \\_______|`,
    `   |\\=======/|
   | \\     / |
   |  \\   /  |
   |   \\ /   |
   |    X    |
   |   / \\   |
   |  /   \\  |
   | /     \\ |
   |/=======\\|`,
    `      +---------+
     /         /|
    /         / |
   +---------+  +
   |         | /
   |  FOCUS  |/
   +---------+`,
    `  _________________
 [ >_  GRINDING... ]
  |               |
  |  LOG: RUNNING |
  |  SYS: OK      |
  |_______________|`
];

let flashcard, actionButtons, focusToggle, subjectSelector, body, cardText, cardSecondaryText, cardMainText, cardMnemonic, cardMnemonicContainer, cardCounter, progressFill;

/**
 * Динамическая адаптивная типографика для карточек (Zero Overflow Architecture).
 * Классифицирует объем текста на корзины ('short', 'medium', 'long', 'vignette'),
 * Обеспечивает стабильный, комфортный для глаз размер шрифта (17px) без скачков
 * и сброс позиции скролла для длинных ситуационных вопросов.
 */
function applyDynamicCardTypography(element, text) {
    if (!element) return;
    element.removeAttribute('data-text-length');
    element.style.fontSize = '';
    element.style.lineHeight = '';
    
    // Сброс прокрутки наверх при показе новой карточки
    const scrollContainer = element.closest('.card-scroll-clean') || element.closest('.overflow-y-auto') || element.parentElement;
    if (scrollContainer) {
        scrollContainer.scrollTop = 0;
    }

    const clean = (text || '').trim();
    if (/[\u4e00-\u9fa5]/.test(clean) && clean.length <= 6) {
        element.style.fontSize = clean.length <= 2 ? '2.85rem' : '2.15rem';
        element.style.lineHeight = '1.25';
        element.style.fontWeight = '600';
        element.style.letterSpacing = '0.05em';
    }
}

const STAGING_CARD_TEMPLATE = `
    <!-- Значки-индикаторы свайпа (штампы APPROVED / DISCARDED) -->
    <div id="staging-badge-accept" class="absolute top-4 right-4 border-2 border-emerald-600 text-emerald-700 dark:text-emerald-400 px-3 py-1 font-bold text-xs uppercase tracking-wider rotate-12 opacity-0 pointer-events-none transition-opacity rounded-xl bg-surface-container-lowest/95 shadow-md flex items-center gap-1 z-30">
        <span class="material-symbols-outlined text-sm">check_circle</span>
        <span>ОДОБРЕНО</span>
    </div>
    <div id="staging-badge-reject" class="absolute top-4 left-4 border-2 border-secondary text-secondary px-3 py-1 font-bold text-xs uppercase tracking-wider -rotate-12 opacity-0 pointer-events-none transition-opacity rounded-xl bg-surface-container-lowest/95 shadow-md flex items-center gap-1 z-30">
        <span class="material-symbols-outlined text-sm">cancel</span>
        <span>ОТКЛОНЕНО</span>
    </div>

    <!-- Шапка карточки -->
    <div class="w-full shrink-0 flex justify-between items-center text-[10px] text-outline border-b border-outline-variant/30 pb-2 mb-2 select-none">
        <div class="flex items-center gap-1.5 min-w-0">
            <span id="staging-card-number" class="font-mono font-medium shrink-0">Карточка 1 из 1</span>
            <span id="staging-card-chapter-badge" class="hidden inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 font-mono text-[9px] truncate max-w-[180px]">
                <span class="material-symbols-outlined text-[11px]">menu_book</span>
                <span id="staging-card-chapter-text" class="truncate"></span>
            </span>
        </div>
        <span id="staging-card-tier" class="uppercase font-bold text-primary font-mono px-2 py-0.5 rounded-md bg-surface-container shrink-0">medium</span>
    </div>

    <!-- Скроллируемое тело карточки: адаптивные структурированные блоки -->
    <div class="flex-1 min-h-0 flex flex-col items-stretch gap-2.5 card-scroll-clean overflow-y-auto py-1 px-1 select-text" style="touch-action: pan-y; -webkit-overflow-scrolling: touch;">
        <!-- Блок Вопроса / Термина -->
        <div class="flex flex-col gap-1 text-left select-text">
            <div class="flex items-center justify-between gap-2">
                <span class="text-[9px] font-mono font-bold uppercase tracking-wider text-outline flex items-center gap-1">
                    <span class="material-symbols-outlined text-[12px]">help</span>
                    <span>ВОПРОС</span>
                </span>
                <button type="button" id="staging-card-speak-btn" data-no-swipe class="dg-speak-pill hidden" style="padding:3px 9px;font-size:10px;" aria-label="Озвучить">
                    <span class="material-symbols-outlined" style="font-size:13px;">volume_up</span>
                    <span>Озвучить</span>
                </button>
            </div>
            <div id="staging-card-text" class="dynamic-card-text font-bold text-neutral-900 dark:text-neutral-100 leading-snug break-words">...</div>
        </div>

        <!-- Разделитель -->
        <div class="w-full h-px bg-outline-variant/30 my-0.5 shrink-0"></div>

        <!-- Блок Ответа с домен-адаптивным заголовком и интерактивными чипами контекста -->
        <div class="bg-surface-container/40 dark:bg-neutral-900/50 p-3 rounded-xl border border-outline-variant/30 text-left select-text">
            <span class="text-[9px] font-mono font-bold uppercase tracking-wider text-outline flex items-center gap-1 mb-1">
                <span class="material-symbols-outlined text-[12px]">task_alt</span>
                <span id="staging-card-answer-label">ОТВЕТ</span>
            </span>
            <div id="staging-card-translation" class="text-xs sm:text-sm text-on-surface leading-relaxed break-words font-medium">...</div>
            <div id="staging-card-secondary-wrap" data-blur-sec class="hidden mt-2 pt-2 border-t border-outline-variant/30">
                <div class="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
                    <span id="staging-card-sec-label" class="text-[9px] font-mono font-bold uppercase tracking-wider text-outline">КОНТЕКСТ</span>
                    <button type="button" id="staging-card-blur-btn" data-no-swipe onclick="event.stopPropagation(); window.toggleCardBlurScope('staging-card', this);" class="blur-action-btn" title="Проверить с размытием">Скрыть</button>
                </div>
                <div id="staging-card-secondary" class="blur-chips-row" data-no-swipe></div>
            </div>
        </div>

        <!-- Пример (если есть) -->
        <div id="staging-card-example-box" class="hidden dg-example-box text-left">
            <div class="flex items-center justify-between gap-2 mb-1">
                <span id="staging-card-example-label" class="text-[9px] font-mono font-bold uppercase tracking-wider text-outline">ПРИМЕР</span>
                <button type="button" id="staging-card-example-speak-btn" data-no-swipe class="blur-action-btn hidden" aria-label="Озвучить пример">
                    <span class="material-symbols-outlined" style="font-size:12px;">volume_up</span>
                    <span>Пример</span>
                </button>
            </div>
            <div id="staging-card-example" class="text-[11px] text-neutral-700 dark:text-neutral-300 italic leading-relaxed break-words">...</div>
        </div>

        <!-- Мнемоника / Ассоциация (единая фиолетовая палитра) -->
        <div id="staging-card-mnemonic-box" class="mnemonic-box w-full p-2.5 rounded-xl text-[10px] text-left hidden shadow-xs">
            <span class="mnemonic-label font-bold uppercase flex items-center gap-1 mb-0.5 font-mono">
                <span class="material-symbols-outlined text-[12px]">psychology</span>
                <span>АССОЦИАЦИЯ:</span>
            </span>
            <span id="staging-card-mnemonic" class="text-neutral-800 dark:text-neutral-200"></span>
        </div>
    </div>

    <!-- Кнопки управления карточкой внутри песочницы -->
    <div class="w-full grid grid-cols-2 gap-2 pt-2 border-t border-outline-variant/30 shrink-0">
        <button onclick="openStagingEditor()" class="border border-outline-variant hover:border-primary text-primary text-[10px] py-2 uppercase font-bold rounded-xl hover:bg-surface-container transition-all flex items-center justify-center gap-1">
            <span class="material-symbols-outlined text-[14px]">edit</span>
            <span>ПРАВИТЬ</span>
        </button>
        <button onclick="regenerateStagingMnemonic()" class="border border-outline-variant hover:border-primary text-primary text-[10px] py-2 uppercase font-bold rounded-xl hover:bg-surface-container transition-all flex items-center justify-center gap-1">
            <span class="material-symbols-outlined text-[14px]">psychology</span>
            <span>МНЕМОНИКА</span>
        </button>
    </div>
`;

let trainDrag = { isDragging: false, hasMoved: false, startX: 0, startY: 0, currentX: 0, currentY: 0 };

function initTrainGestures() {
    const card = document.getElementById('flashcard');
    if (!card || card._train_gestures_bound) return;
    card._train_gestures_bound = true;

    const TAP_SLOP = 14;       // палец всегда чуть «плывёт»: до 14 px — это тап, а не свайп
    let tapStart = null;       // касание, которое ещё может оказаться тапом

    const onStart = (clientX, clientY) => {
        const currentCard = cardsQueue[currentIndex];
        if (!currentCard) return;
        if (cardsQueue.length === 0 || currentIndex >= cardsQueue.length) return;

        trainDrag.isDragging = true;
        trainDrag.hasMoved = false;
        trainDrag.startX = clientX;
        trainDrag.startY = clientY;
        trainDrag.currentX = clientX;
        trainDrag.currentY = clientY;
        card.style.transition = 'none';
        cardEnter3D(card);
    };

    const onMove = (clientX, clientY) => {
        if (!trainDrag.isDragging) return;
        trainDrag.currentX = clientX;
        trainDrag.currentY = clientY;
        const deltaX = clientX - trainDrag.startX;
        const deltaY = clientY - trainDrag.startY;

        if (Math.abs(deltaX) > TAP_SLOP || Math.abs(deltaY) > TAP_SLOP) {
            trainDrag.hasMoved = true;
        }
        if (!trainDrag.hasMoved) return;   // пока это может быть тап — карточку не двигаем

        const rotate = deltaX * 0.05;
        const baseFlip = isFlipped ? 'rotateY(180deg) ' : '';
        card.style.transform = `translate(${deltaX}px, ${deltaY * 0.2}px) ${baseFlip}rotate(${rotate}deg)`;

        const badgeGood = document.getElementById('train-badge-good');
        const badgeAgain = document.getElementById('train-badge-again');

        if (deltaX > 20) {
            if (badgeGood) badgeGood.style.opacity = Math.min(1, (deltaX - 20) / 60).toString();
            if (badgeAgain) badgeAgain.style.opacity = '0';
        } else if (deltaX < -20) {
            if (badgeAgain) badgeAgain.style.opacity = Math.min(1, (-deltaX - 20) / 60).toString();
            if (badgeGood) badgeGood.style.opacity = '0';
        } else {
            if (badgeGood) badgeGood.style.opacity = '0';
            if (badgeAgain) badgeAgain.style.opacity = '0';
        }
    };

    const onEnd = () => {
        if (!trainDrag.isDragging) return;
        trainDrag.isDragging = false;
        // Все анимации свайпа укладываются в 0.25 с — потом карточка снова плоская и чёткая
        cardSettle(card, 300);
        const deltaX = trainDrag.currentX - trainDrag.startX;
        const badgeGood = document.getElementById('train-badge-good');
        const badgeAgain = document.getElementById('train-badge-again');
        const currentCard = cardsQueue[currentIndex];

        // Обработка жестов для карт в режиме знакомства
        if (currentCard && currentCard.state === 0 && !currentCard.has_seen_intro) {
            if (deltaX > 75) {
                // Свайп вправо: «Вспомнил» — только когда ответ уже открыт. Раньше свайп на закрытой карточке
                // засчитывал «Знаю наизусть» (интервал в днях) и карточка не возвращалась в тот же день.
                if (!(currentCard.intro_phase === 1 && currentCard._recall_checked)) {
                    card.style.transition = 'transform 0.2s ease';
                    card.style.transform = '';
                    if (badgeGood) badgeGood.style.opacity = '0';
                    if (badgeAgain) badgeAgain.style.opacity = '0';
                    return;
                }
                card.style.transition = 'transform 0.25s ease, opacity 0.25s ease';
                card.style.transform = 'translate(120%, 20px) rotate(15deg)';
                card.style.opacity = '0';
                if (badgeGood) badgeGood.style.opacity = '1';
                setTimeout(() => {
                    card.style.transition = 'none';
                    card.style.transform = '';
                    card.style.opacity = '1';
                    if (badgeGood) badgeGood.style.opacity = '0';
                    if (currentCard.intro_phase === 1 && currentCard._recall_checked) completeIntroduction();
                    else window.fastTrackIntroduction();
                }, 200);
            } else if (deltaX < -75) {
                // Свайп влево: Переход к следующему шагу знакомства
                card.style.transition = 'transform 0.25s ease, opacity 0.25s ease';
                card.style.transform = 'translate(-120%, 20px) rotate(-15deg)';
                card.style.opacity = '0';
                if (badgeAgain) badgeAgain.style.opacity = '1';
                setTimeout(() => {
                    card.style.transition = 'none';
                    card.style.transform = '';
                    card.style.opacity = '1';
                    if (badgeAgain) badgeAgain.style.opacity = '0';
                    const phase = currentCard.intro_phase || 0;
                    if (phase === 0) {
                        advanceIntroduction();
                    } else if (!currentCard._recall_checked) {
                        window.toggleIntroRecall();
                    } else {
                        window.failIntroduction();
                    }
                }, 200);
            } else {
                card.style.transition = 'transform 0.2s ease';
                card.style.transform = '';
                if (badgeGood) badgeGood.style.opacity = '0';
                if (badgeAgain) badgeAgain.style.opacity = '0';
            }
            return;
        }

        // Обычный режим повторения
        if (deltaX > 75) {
            card.style.transition = 'transform 0.25s ease, opacity 0.25s ease';
            const baseFlip = isFlipped ? 'rotateY(180deg) ' : '';
            card.style.transform = `translate(120%, 20px) ${baseFlip}rotate(15deg)`;
            card.style.opacity = '0';
            if (badgeGood) badgeGood.style.opacity = '1';

            setTimeout(() => {
                card.style.transition = 'none';
                card.style.transform = '';
                card.style.opacity = '1';
                if (badgeGood) badgeGood.style.opacity = '0';
                submitCardRating(3);
            }, 200);
        } else if (deltaX < -75) {
            card.style.transition = 'transform 0.25s ease, opacity 0.25s ease';
            const baseFlip = isFlipped ? 'rotateY(180deg) ' : '';
            card.style.transform = `translate(-120%, 20px) ${baseFlip}rotate(-15deg)`;
            card.style.opacity = '0';
            if (badgeAgain) badgeAgain.style.opacity = '1';

            setTimeout(() => {
                card.style.transition = 'none';
                card.style.transform = '';
                card.style.opacity = '1';
                if (badgeAgain) badgeAgain.style.opacity = '0';
                submitCardRating(1);
            }, 200);
        } else {
            card.style.transition = 'transform 0.2s ease';
            card.style.transform = '';
            if (badgeGood) badgeGood.style.opacity = '0';
            if (badgeAgain) badgeAgain.style.opacity = '0';
        }
    };

    card.addEventListener('touchstart', (e) => {
        tapStart = null;
        if (e.target.closest('button, select, input, textarea, a, [data-no-swipe]')) return;
        const touch = e.touches[0];
        tapStart = { x: touch.clientX, y: touch.clientY, t: Date.now() };
        onStart(touch.clientX, touch.clientY);
    }, { passive: true });

    card.addEventListener('touchmove', (e) => {
        if (!trainDrag.isDragging) return;
        const touch = e.touches[0];
        const dx = Math.abs(touch.clientX - trainDrag.startX);
        const dy = Math.abs(touch.clientY - trainDrag.startY);
        if (dx > dy && dx > TAP_SLOP && e.cancelable) {
            e.preventDefault();
        }
        onMove(touch.clientX, touch.clientY);
    }, { passive: false });

    card.addEventListener('touchend', (e) => {
        const tap = tapStart && !trainDrag.hasMoved && Date.now() - tapStart.t < 600;
        tapStart = null;
        onEnd();
        // Тап обрабатываем сами и гасим синтетический click: так переворот не зависит от того,
        // дошёл ли до карточки «родной» click (на iOS он пропадал после лёгкого сдвига пальца)
        if (tap && e.cancelable && !e.target.closest('button, select, input, textarea, a, [data-no-swipe]')) {
            e.preventDefault();
            if (!cardsQueue[currentIndex]) return;
            if (typeof window.flipCard === 'function') window.flipCard();
        }
    });
    card.addEventListener('touchcancel', () => onEnd());

    card.addEventListener('mousedown', (e) => {
        if (e.target.closest('button, select, input, textarea, a, [data-no-swipe]')) return;
        onStart(e.clientX, e.clientY);
    });

    window.addEventListener('mousemove', (e) => onMove(e.clientX, e.clientY));
    window.addEventListener('mouseup', () => onEnd());
}

function bindDOMPointers() {
    flashcard = document.getElementById('flashcard');
    actionButtons = document.getElementById('action-buttons');
    focusToggle = document.getElementById('focus-toggle');
    subjectSelector = document.getElementById('subject-selector');
    cardText = document.getElementById('card-text');
    cardSecondaryText = document.getElementById('card-secondary-text');
    cardMainText = document.getElementById('card-main-text');
    cardMnemonic = document.getElementById('card-mnemonic');
    cardMnemonicContainer = document.getElementById('card-mnemonic-container');
    cardCounter = document.getElementById('card-counter');
    progressFill = document.getElementById('progress-fill');
    body = document.body;

    if (subjectSelector) {
        subjectSelector.onchange = (e) => {
            // «+ Добавить материал…» — не предмет: возвращаем выбор и открываем загрузку
            if (isServiceSubjectOption(e.target.value)) {
                e.target.value = currentSubject;
                if (typeof openMaterialUpload === 'function') openMaterialUpload();
                return;
            }
            currentSubject = e.target.value; localStorage.setItem('selected_subject', currentSubject);
            cardsQueue = []; currentIndex = 0; fetchActiveSession(); updateGlobalBadges();
            renderFSRSButtons(currentSubject);
            if (typeof checkTodayPracticeStats === 'function') checkTodayPracticeStats(currentSubject);
            if (currentTab === 'data') loadDataTab();
            if (currentTab === 'stats') loadStatsTab();
            if (currentTab === 'config' || currentTab === 'upload') loadConfigTab();
        };
    }
    
    // Переключение класса фокуса на body. Скрытие элементов контролирует main.css
    if (focusToggle) {
        focusToggle.onclick = () => {
            body.classList.toggle('focus-active');
        };
    }

    const cardFront = document.getElementById('card-front');
    const cardBack = document.getElementById('card-back');

    if (cardFront) {
        cardFront.onclick = (e) => {
            if (e && e.target && e.target.closest('button, select, input, textarea, a, [data-no-swipe]')) return;
            if (trainDrag && trainDrag.hasMoved) return;
            const card = cardsQueue[currentIndex];
            if (!card) return;
            
            // В режиме знакомства клик по телу карточки плавно продвигает этап обучения
            window.flipCard();
        };
    }

    if (cardBack) {
        cardBack.onclick = (e) => {
            if (e.target.closest('button, select, input, textarea, a, [data-no-swipe]')) return; 
            if (trainDrag && trainDrag.hasMoved) return;
            if (cardsQueue.length === 0 || !isFlipped) return;
            window.flipCard();
        };
    }

    initTrainGestures();
}

let isAppLifecycleInitialized = false;

async function syncActiveAppState() {
    try {
        await loadDynamicSubjects(); 
        if (subjectSelector) subjectSelector.value = currentSubject;
        updateGlobalBadges();
        if (typeof updateTariffBanner === 'function') { updateTariffBanner(); }
        if (typeof checkNightQueueStatus === 'function') { checkNightQueueStatus(); }
        if (typeof window.syncTimerWithServer === 'function') { await window.syncTimerWithServer(); }
        try {
            const cfgRes = await apiFetch(`/api/config?subject=${currentSubject}`);
            if (cfgRes.ok) {
                const cfgData = await cfgRes.json();
                window.isExperimentPhase1 = Boolean(cfgData && cfgData.is_experiment_locked);
            }
        } catch (_) {}
    } catch (err) {
        console.warn("[App State Sync Error]", err);
    }
}

async function initApplicationLifecycle() {
    if (isAppLifecycleInitialized) {
        return syncActiveAppState();
    }
    isAppLifecycleInitialized = true;

    // 1. Немедленная синхронная привязка интерфейса и навигации (не ждёт сеть!)
    try {
        bindDOMPointers();
        initNavigation();
        showSessionStarter();
        initPomodoroEngine();
        initArchiveFilters();
    } catch (uiSyncErr) {
        console.error("[UI Sync Init Warning]", uiSyncErr);
    }

    // 2. Инициализация обработчиков кнопок
    try {
        const btnNew = document.getElementById('btn-session-new');
        if (btnNew) {
            btnNew.onclick = (e) => { 
                if (e) { e.preventDefault(); e.stopPropagation(); } 
                startSession('new'); 
            };
        }
        const btnRev = document.getElementById('btn-session-review');
        if (btnRev) {
            btnRev.onclick = (e) => { 
                if (e) { e.preventDefault(); e.stopPropagation(); } 
                startSession('review'); 
            };
        }
        const btnCram = document.getElementById('btn-session-cram');
        if (btnCram) {
            btnCram.onclick = (e) => { 
                if (e) { e.preventDefault(); e.stopPropagation(); } 
                startSession('cram'); 
            };
        }

        const toggleBtn = document.getElementById('bulk-select-toggle');
        if (toggleBtn) {
            toggleBtn.onclick = () => {
                if (isSelectionMode) {
                    deactivateSelectionMode();
                } else {
                    activateSelectionMode();
                }
            };
        }
        
        const surveySubmitBtn = document.getElementById('survey-submit-btn');
        if (surveySubmitBtn) {
            surveySubmitBtn.onclick = (e) => {
                e.stopPropagation();
                submitDailySessionSurvey();
            };
        }
        
        if (currentTab !== 'train' && focusToggle) {
            focusToggle.classList.add('hidden');
        }
    } catch (btnErr) {
        console.warn("[Button Init Warning]", btnErr);
    }

    // 3. Фоновая асинхронная загрузка данных (не блокирует переключение вкладок!)
    try {
        await syncActiveAppState();
        
        if (typeof updateImportExplanation === 'function') { updateImportExplanation(); }
        if (typeof updateTariffBanner === 'function') { setInterval(updateTariffBanner, 60000); }
        if (typeof checkNightQueueStatus === 'function') { setInterval(checkNightQueueStatus, 30000); }
        if (typeof checkDeepLinkOrHash === 'function') { await checkDeepLinkOrHash(); }
        window.addEventListener('hashchange', () => {
            if (typeof checkDeepLinkOrHash === 'function') checkDeepLinkOrHash();
        });
        if (typeof updateAssocPreferenceUI === 'function') {
            updateAssocPreferenceUI(localStorage.getItem('assoc_preference') || 'acoustic');
        }
    } catch (lifecycleErr) {
        console.error("Ошибка при фоновой загрузке данных:", lifecycleErr);
    }
}

window.flipCard = function() {
    const starter = document.getElementById('session-starter');
    if (starter && !starter.classList.contains('hidden')) return;
    if (cardsQueue.length === 0 || currentIndex >= cardsQueue.length) return;
    const card = cardsQueue[currentIndex];
    if (!card) return;

    if (card.state === 0 && !card.has_seen_intro) {
        const phase = card.intro_phase || 0;
        if (phase === 0) {
            advanceIntroduction();
        } else if (!card._recall_checked) {
            window.toggleIntroRecall();
        } else {
            return; // ответ открыт — оценку ставят кнопками «Вспомнил» / «Не вспомнил»
        }
        triggerHaptic('light');
        return;
    }

    triggerHaptic('light');
    if (!isFlipped) {
        isFlipped = true;
        window.isAnswerRevealed = true;
        if (flashcard) {
            cardEnter3D(flashcard);
            flashcard.classList.add('rotate-y-180');
            cardSettle(flashcard, 550);
        }
        if (actionButtons) { actionButtons.classList.remove('hidden'); actionButtons.classList.add('flex'); }
        const trainAns = document.getElementById('train-answer');
        if (trainAns) trainAns.classList.remove('hidden');
        executeVoiceSynthesis(card.text);
        if (typeof window.startGlobalPomodoro === 'function') { window.startGlobalPomodoro(); }
    } else {
        isFlipped = false;
        window.isAnswerRevealed = false;
        if (flashcard) {
            cardEnter3D(flashcard);
            flashcard.classList.remove('rotate-y-180');
            cardSettle(flashcard, 550);
        }
        if (actionButtons) { actionButtons.classList.add('hidden'); actionButtons.classList.remove('flex'); }
        const trainAns = document.getElementById('train-answer');
        if (trainAns) trainAns.classList.add('hidden');
    }
};

// Чёткость текста: 3D (перспектива, поворот) включено, только пока карточка переворачивается
// или её тянут свайпом. В покое карточка плоская — браузер рисует текст по пикселям,
// а не растягивает размытый 3D-слой (на ПК в фокус-режиме это было заметно сильнее всего).
function cardEnter3D(card) {
    if (!card) return;
    clearTimeout(card._settleTimer);
    if (card.classList.contains('card-3d')) return;
    // Без анимации: переход «плоская → 3D» должен выглядеть одинаково, а не проворачиваться
    const prev = card.style.transition;
    card.style.transition = 'none';
    card.classList.add('card-3d');
    void card.offsetWidth;
    card.style.transition = prev;
}

function cardSettle(card, delay = 0) {
    if (!card) return;
    clearTimeout(card._settleTimer);
    card._settleTimer = setTimeout(() => {
        const prev = card.style.transition;
        card.style.transition = 'none';
        card.classList.remove('card-3d');
        void card.offsetWidth;
        card.style.transition = prev;
    }, delay);
}
window.showAnswer = window.flipCard;

window.rateCard = function(rating) {
    if (typeof window.submitCardRating === 'function') {
        return window.submitCardRating(rating);
    } else if (typeof submitCardRating === 'function') {
        return submitCardRating(rating);
    }
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApplicationLifecycle);
} else {
    initApplicationLifecycle();
}

// Восстановление из BFCache при повторном запуске через другую кнопку в Telegram
window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
        if (window.Telegram && window.Telegram.WebApp && typeof window.Telegram.WebApp.expand === 'function') {
            try { window.Telegram.WebApp.expand(); } catch (_) {}
        }
        initApplicationLifecycle();
    }
});

// Автоматическое расширение окна при возврате на экран
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        if (window.Telegram && window.Telegram.WebApp && typeof window.Telegram.WebApp.expand === 'function') {
            try { window.Telegram.WebApp.expand(); } catch (_) {}
        }
    }
});

window.replayAudio = function() {
    if (cardsQueue.length === 0 || currentIndex >= cardsQueue.length) return;
    const currentCard = cardsQueue[currentIndex];
    if (currentCard && typeof window.executeVoiceSynthesis === 'function') {
        window.executeVoiceSynthesis(currentCard.text, currentCard);
    }
};

window.replayCurrentExampleAudio = function() {
    if (cardsQueue.length === 0 || currentIndex >= cardsQueue.length) return;
    const currentCard = cardsQueue[currentIndex];
    if (currentCard && currentCard.example && typeof window.executeVoiceSynthesis === 'function') {
        window.executeVoiceSynthesis(currentCard.example, currentCard);
    }
};

function renderTopCounters() {
    const dueCount = cardsQueue.length - currentIndex;
    document.querySelectorAll('.data-cnt-queue').forEach(el => el.innerText = Math.max(0, dueCount));
}

function shuffleArray(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
}


function setAssocPreference(pref) {
    localStorage.setItem('assoc_preference', pref);
    updateAssocPreferenceUI(pref);
}
window.setAssocPreference = setAssocPreference;

function updateAssocPreferenceUI(pref) {
    const btnVis = document.getElementById('btn-assoc-visual');
    const btnAc = document.getElementById('btn-assoc-acoustic');
    if (btnVis) btnVis.classList.toggle('cfg-option-on', pref === 'visual');
    if (btnAc) btnAc.classList.toggle('cfg-option-on', pref !== 'visual');
}
window.updateAssocPreferenceUI = updateAssocPreferenceUI;

window.showSurveyDirectly = function() {
    resetCardDOM();
    if (window.surveyCompletedToday) {
        const surveyContainer = document.getElementById('survey-container');
        if (surveyContainer) surveyContainer.classList.add('hidden');
        if (typeof window.showSessionDebrief === 'function') {
            window.showSessionDebrief();
        } else {
            if (cardText) {
                cardText.classList.remove('hidden');
                cardText.textContent = "Очередь пуста";
            }
            if (cardCounter) cardCounter.textContent = "";
            if (progressFill) progressFill.style.width = "100%";
            if (actionButtons) {
                actionButtons.classList.add('hidden');
                actionButtons.classList.remove('flex');
            }
            if (cardSecondaryText) cardSecondaryText.textContent = "";
            if (cardMainText) cardMainText.textContent = "Все задачи решены. Опрос завершен.";
        }
        return;
    }
    const surveyContainer = document.getElementById('survey-container');
    const cardTextEl = document.getElementById('card-text');
    const cardCounterEl = document.getElementById('card-counter');
    if (surveyContainer) {
        surveyContainer.classList.remove('hidden');
        if (cardTextEl) cardTextEl.classList.add('hidden');
        if (cardCounterEl) cardCounterEl.classList.add('hidden');
    }
    if (actionButtons) {
        actionButtons.classList.add('hidden');
        actionButtons.classList.remove('flex');
    }
    if (cardSecondaryText) cardSecondaryText.textContent = "";
    if (cardMainText) cardMainText.textContent = "Сессия завершена. Оцените параметры сессии:";
};

let currentSessionStats = {
    totalAnswered: 0,
    correctCount: 0,
    lapsedCount: 0,
    newCount: 0,
    startTime: null,
    reviewedCards: []
};

function resetCardDOM() {
    isFlipped = false;
    if (typeof window.teardownOpenPanel === 'function') window.teardownOpenPanel();
    const flashcardEl = document.getElementById('flashcard');
    if (flashcardEl) {
        flashcardEl.style.transform = '';
        flashcardEl.classList.remove('rotate-y-180');
    }
    const debriefContainer = document.getElementById('session-debrief-container');
    const surveyContainer = document.getElementById('survey-container');
    if (debriefContainer) debriefContainer.classList.add('hidden');
    if (surveyContainer) surveyContainer.classList.add('hidden');
    const normalFront = document.getElementById('card-front-normal');
    const introFront = document.getElementById('card-front-intro');
    const front = document.getElementById('card-front');
    const actionBtns = document.getElementById('action-buttons');
    if (normalFront) normalFront.classList.remove('hidden');
    if (introFront) {
        introFront.classList.add('hidden');
        introFront.classList.remove('flex');
        const bodyEl = document.getElementById('card-intro-body');
        if (bodyEl) bodyEl.innerHTML = '';
        const footerEl = document.getElementById('card-intro-footer');
        if (footerEl) footerEl.innerHTML = '';
    }
    if (front) front.classList.remove('introduction-mode');
    if (actionBtns) {
        actionBtns.classList.add('hidden');
        actionBtns.classList.remove('flex');
    }
    const hintEl = document.getElementById('card-front-hint');
    if (hintEl) {
        hintEl.classList.add('hidden');
        hintEl.innerHTML = '';
        hintEl.className = 'card-context hidden';
    }
    ['card-front-speak-pill', 'voice-btn-front', 'voice-btn-back'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.add('hidden');
    });
}

window.showSessionDebrief = async function() {
    // «Продолжить путь»: вместо итогов сессии — следующий шаг занятия
    if (window.pathRun && window.pathRun.active) {
        triggerHaptic('success');
        resetCardDOM();
        window.pathRun.trainFinished(currentSessionStats);
        return;
    }
    triggerHaptic('success');
    resetCardDOM();
    if (typeof checkDayGoal === 'function') checkDayGoal();
    
    const debriefContainer = document.getElementById('session-debrief-container');
    const normalFront = document.getElementById('card-front-normal');
    const introFront = document.getElementById('card-front-intro');
    const actionBtns = document.getElementById('action-buttons');
    const cardCounterEl = document.getElementById('card-counter');
    
    if (normalFront) normalFront.classList.add('hidden');
    if (introFront) {
        introFront.classList.add('hidden');
        introFront.classList.remove('flex');
    }
    if (actionBtns) {
        actionBtns.classList.add('hidden');
        actionBtns.classList.remove('flex');
    }
    if (cardCounterEl) cardCounterEl.textContent = 'Готово';

    if (debriefContainer) {
        debriefContainer.classList.remove('hidden');
    }

    const reviewed = currentSessionStats.totalAnswered || cardsQueue.length || 0;
    const correct = currentSessionStats.correctCount || Math.max(0, reviewed - (currentSessionStats.lapsedCount || 0));
    const accuracy = reviewed > 0 ? Math.max(0, Math.min(100, Math.round((correct / reviewed) * 100))) : 100;

    const elReviewed = document.getElementById('debrief-stat-reviewed');
    const elAcc = document.getElementById('debrief-stat-accuracy');
    const elSub = document.getElementById('debrief-subject-text');
    const elBtnNextText = document.getElementById('debrief-btn-next-text');

    if (elReviewed) {
        elReviewed.textContent = reviewed;
        const lbl = elReviewed.nextElementSibling;
        if (lbl) lbl.textContent = reviewed % 10 === 1 && reviewed % 100 !== 11 ? 'карточка'
            : (reviewed % 10 >= 2 && reviewed % 10 <= 4 && (reviewed % 100 < 12 || reviewed % 100 > 14) ? 'карточки' : 'карточек');
    }
    if (elAcc) elAcc.textContent = `${accuracy}%`;
    const surveyLink = document.getElementById('debrief-survey-link');
    if (surveyLink) surveyLink.classList.toggle('hidden', !window.isExperimentParticipant);
    const elTitle = document.getElementById('debrief-title');
    if (elTitle) elTitle.textContent = accuracy >= 85 ? 'Отлично, блок пройден' : (accuracy >= 60 ? 'Блок пройден' : 'Блок пройден — трудные вернутся');
    
    let subDisplay = subjectLabel(currentSubject);
    if (cardsQueue.length > 0 && cardsQueue[0].subject_title) {
        subDisplay = cardsQueue[0].subject_title;
    }
    if (elSub) elSub.textContent = subDisplay;

    if (elBtnNextText) {
        if (currentSessionMode === 'new') {
            elBtnNextText.textContent = 'Учить дальше';
        } else if (currentSessionMode === 'cram') {
            elBtnNextText.textContent = 'Ещё раунд штурма';
        } else {
            elBtnNextText.textContent = 'Продолжить повторение';
        }
    }

    try {
        const res = await apiFetch(`/api/stats/dashboard?subject=${currentSubject}`);
        if (res.ok) {
            const data = await res.json();
            const total = (data.cards_new || 0) + (data.cards_learning || 0) + (data.cards_review || 0);
            const mastered = data.cards_review || 0;
            const progress = total > 0 ? Math.round((mastered / total) * 100) : 0;
            
            const elProgPercent = document.getElementById('debrief-progress-percent');
            const elProgBar = document.getElementById('debrief-progress-bar');
            if (elProgPercent) elProgPercent.textContent = `${progress}%`;
            if (elProgBar) elProgBar.style.width = `${progress}%`;
        }
    } catch (e) {
        console.error("Ошибка обновления прогресса в debrief:", e);
    }
};

window.continueWithNextChunk = function() {
    triggerHaptic('medium');
    startSession(currentSessionMode || 'new');
};

window.openPracticeFromDebrief = function() {
    triggerHaptic('medium');
    const sub = (currentSubject && currentSubject !== 'all') ? currentSubject : getActiveDeckSubject();
    openPracticeModal(sub);
};

window.openGraphFromDebrief = function() {
    triggerHaptic('medium');
    const sub = (currentSubject && currentSubject !== 'all') ? currentSubject : getActiveDeckSubject();
    openKnowledgeGraphModal(sub);
    switchKgView('graph');

    const reviewed = (currentSessionStats.reviewedCards && currentSessionStats.reviewedCards.length > 0)
        ? currentSessionStats.reviewedCards
        : cardsQueue.slice(0, currentIndex || 10);

    const tryHighlight = () => {
        if (!currentKgGraphData || !currentKgGraphData.nodes || currentKgGraphData.nodes.length === 0) return false;
        if (typeof window.highlightSessionInGraph === 'function') {
            window.highlightSessionInGraph(reviewed);
            return true;
        }
        return false;
    };

    if (!tryHighlight()) {
        let attempts = 0;
        const iv = setInterval(() => {
            attempts++;
            if (tryHighlight() || attempts > 15) {
                clearInterval(iv);
            }
        }, 200);
    }
};

window.teleportCurrentCardToGraph = function() {
    if (cardsQueue.length === 0 || currentIndex >= cardsQueue.length) return;
    const card = cardsQueue[currentIndex];
    if (!card) return;

    triggerHaptic('medium');
    const sub = card.subject || (currentSubject !== 'all' ? currentSubject : getActiveDeckSubject());

    openKnowledgeGraphModal(sub);
    switchKgView('graph');

    const tryFocus = () => {
        if (!currentKgGraphData || !currentKgGraphData.nodes || currentKgGraphData.nodes.length === 0) return false;
        const nodes = currentKgGraphData.nodes;
        
        let target = null;
        if (card.id) {
            target = nodes.find(n => n.card_id === card.id || (n.card_ids && n.card_ids.includes(card.id)));
        }
        if (!target && card.organ_slug) {
            target = nodes.find(n => String(n.id) === String(card.organ_slug));
        }
        if (!target && card.translation) {
            const tLower = window.stripBlurMarkup(card.translation).toLowerCase().trim();
            target = nodes.find(n => n.name && n.name.toLowerCase().trim() === tLower);
            if (!target) {
                target = nodes.find(n => n.name && (tLower.includes(n.name.toLowerCase()) || n.name.toLowerCase().includes(tLower)));
            }
        }
        if (!target && card.text) {
            const qLower = card.text.toLowerCase().trim();
            target = nodes.find(n => n.name && qLower.includes(n.name.toLowerCase().trim()));
            if (!target) {
                const words = qLower.match(/[a-zа-яё0-9]{4,}/g) || [];
                for (const w of words) {
                    const stem = w.slice(0, 5);
                    target = nodes.find(n => n.name && n.name.toLowerCase().includes(stem));
                    if (target) break;
                }
            }
        }

        if (target) {
            focusNodeInGraph(target.id);
            return true;
        }
        return false;
    };

    if (!tryFocus()) {
        let attempts = 0;
        const iv = setInterval(() => {
            attempts++;
            if (tryFocus() || attempts > 15) {
                clearInterval(iv);
            }
        }, 200);
    }
};

// Обычная учёба карточек как занятие: шапка, меню и счётчики уходят, остаётся строка «× шаг ▬▬ 1/3».
// Внутри «Пути знаний» режимом управляет pathRun (path-run-mode), здесь — только ручные сессии.
const CARD_SESSION_KIND = { new: 'Новое', review: 'Повторение', cram: 'Штурм', mixed: 'Учёба' };
function setCardSessionMode(on, mode) {
    const inPath = window.pathRun && window.pathRun.active;
    document.body.classList.toggle('card-session-mode', !!on && !inPath);
    if (!on || inPath) return;
    const kind = document.getElementById('run-bar-kind');
    if (kind) kind.textContent = CARD_SESSION_KIND[mode] || 'Учёба';
    if (typeof window.updateRunBar === 'function') window.updateRunBar(0, 0);
}
window.setCardSessionMode = setCardSessionMode;

function showSessionStarter() {
    setCardSessionMode(false);
    resetCardDOM();
    const starter = document.getElementById('session-starter');
    const flashcard = document.getElementById('flashcard');
    const progressBar = document.getElementById('progress-bar');
    const sessionCounters = document.getElementById('train-session-counters');
    if (starter) starter.classList.remove('hidden');
    if (flashcard) flashcard.classList.add('hidden');
    if (progressBar) progressBar.classList.add('hidden');
    if (sessionCounters) sessionCounters.classList.add('hidden');
    updateGlobalBadges();
    if (typeof checkTodayPracticeStats === 'function') checkTodayPracticeStats(currentSubject);
}
window.showSessionStarter = showSessionStarter;

window.exitToSessionMenu = function() {
    if (window.pathRun && window.pathRun.active) window.pathRun.trainInterrupted();
    cardsQueue = [];
    currentIndex = 0;
    isFlipped = false;
    if (flashcard) flashcard.classList.remove('rotate-y-180');
    const surveyContainer = document.getElementById('survey-container');
    if (surveyContainer) surveyContainer.classList.add('hidden');
    showSessionStarter();
    renderTopCounters();
    updateGlobalBadges();
};

window.startSession = startSession;
window.fetchActiveSession = fetchActiveSession;

async function startSession(mode) {
    try {
        currentSessionMode = mode;
        currentSessionStats = {
            totalAnswered: 0,
            correctCount: 0,
            lapsedCount: 0,
            newCount: 0,
            startTime: Date.now(),
            reviewedCards: []
        };
        resetCardDOM();
        const starter = document.getElementById('session-starter');
        const flashcard = document.getElementById('flashcard');
        const progressBar = document.getElementById('progress-bar');
        const sessionCounters = document.getElementById('train-session-counters');
        
        if (starter) starter.classList.add('hidden');
        if (flashcard) flashcard.classList.remove('hidden');
        if (progressBar) progressBar.classList.remove('hidden');
        if (sessionCounters) sessionCounters.classList.remove('hidden');
        setCardSessionMode(true, mode);
        
        await fetchActiveSession(mode);
    } catch (e) {
        console.error("[startSession Error]", e);
    }
}

// Ошибка загрузки очереди: понятный текст и кнопки повтора (status 0 — сеть/таймаут)
function renderSessionError(mode, status) {
    cardsQueue = [];
    resetCardDOM();
    if (cardText) {
        cardText.classList.remove('hidden');
        cardText.textContent = status === 401 ? "Требуется авторизация" : "Ошибка сессии";
    }
    const frontHint = document.getElementById('card-front-hint');
    if (frontHint) {
        frontHint.classList.remove('hidden');
        frontHint.className = "mt-4 flex flex-col items-center gap-2";
        frontHint.innerHTML = `
            <p class="text-xs text-neutral-500 dark:text-neutral-400 font-sans max-w-[280px] leading-relaxed text-center mb-1">
                ${status === 401 ? "Пожалуйста, откройте приложение через Telegram-бота для доступа к учебному процессу." : (status === 0 ? "Нет связи с сервером. Проверьте интернет и повторите." : "Не удалось загрузить карточки. Проверьте подключение к серверу.")}
            </p>
            <div class="flex gap-2">
                <button type="button" onclick="event.stopPropagation(); window.fetchActiveSession('${mode}');" class="px-4 py-2 border border-primary text-primary font-bold font-mono text-xs uppercase rounded-xl hover:bg-primary/10 transition-colors">
                    Повторить
                </button>
                <button type="button" onclick="event.stopPropagation(); window.exitToSessionMenu();" class="px-4 py-2 bg-primary text-on-primary font-bold font-mono text-xs uppercase rounded-xl hover:opacity-90 transition-opacity">
                    На главную
                </button>
            </div>
        `;
    }
    currentSessionCounters = { new: 0, learning: 0, review: 0 };
    renderTopCounters();
    updateGlobalBadges();
}

async function fetchActiveSession(mode = 'mixed') {
    try {
        currentSessionMode = mode;
        const run = (window.pathRun && window.pathRun.active) ? window.pathRun.sessionQuery() : null;
        const targetSub = run ? run.subject : currentSubject;
        const runParams = (run ? run.params : '') + (typeof examMarksParam === 'function' ? examMarksParam(targetSub) : '');
        const response = await apiFetch(`/api/session?subject=${encodeURIComponent(targetSub)}&mode=${mode}${runParams}`);
        if (!response.ok) {
            console.error("[Data Grinder] Сбой ответа сессии:", response.status);
            renderSessionError(mode, response.status);
            return;
        }
        const data = await response.json();
        cardsQueue = Array.isArray(data) ? data : [];
        
        // ВНИМАНИЕ: Для 'new' и 'review' не перемешиваем!
        // Сохраняется дидактический порядок: слой (layer) -> topological_rank -> phrase_id
        if (mode === 'cram') {
            shuffleArray(cardsQueue);
        }
        const surveyContainer = document.getElementById('survey-container');
        if (cardsQueue.length === 0 && run) {
            // Шаг пути оказался пустым (всё уже сделано) — сразу к следующему
            resetCardDOM();
            window.pathRun.trainFinished(null);
            return;
        }
        if (cardsQueue.length === 0) {
            resetCardDOM();
            if (surveyContainer) surveyContainer.classList.add('hidden');
            if (cardText) {
                cardText.classList.remove('hidden');
                cardText.textContent = mode === 'review' ? "Все повторено" : (mode === 'new' ? "Все новые изучены" : (mode === 'cram' ? "Штурм недоступен" : "Очередь пуста"));
            }
            const frontHint = document.getElementById('card-front-hint');
            if (frontHint) {
                frontHint.classList.remove('hidden');
                frontHint.className = "mt-4 flex flex-col items-center gap-2";
                const emptyMsg = mode === 'review' 
                    ? "На данный момент нет карточек, требующих повторения." 
                    : (mode === 'new' 
                        ? "Все новые карточки в текущей колоде уже находятся в процессе изучения." 
                        : (mode === 'cram'
                            ? "В режиме штурма повторяются только пройденные карточки. Сначала изучите новые карточки в режиме «Учить новое»."
                            : "Все задачи решены."));
                frontHint.innerHTML = `
                    <p class="text-xs text-neutral-500 dark:text-neutral-400 font-sans max-w-[280px] leading-relaxed text-center mb-1">
                        ${emptyMsg}
                    </p>
                    <button type="button" onclick="event.stopPropagation(); window.exitToSessionMenu();" class="px-4 py-2 bg-primary text-on-primary font-bold font-mono text-xs uppercase rounded-xl hover:opacity-90 active:scale-95 transition-all shadow-sm flex items-center gap-1.5 cursor-pointer">
                        <span class="material-symbols-outlined text-sm">arrow_back</span>
                        <span>В меню сессий</span>
                    </button>
                `;
            }
            if (cardCounter) cardCounter.textContent = "";
            if (progressFill) progressFill.style.width = "100%"; 
            currentSessionCounters = { new: 0, learning: 0, review: 0 };
            renderTopCounters(); 
            updateGlobalBadges(); 
            return;
        }
        
        if (surveyContainer) {
            surveyContainer.classList.add('hidden');
            if (cardText) cardText.classList.remove('hidden');
            if (cardCounter) cardCounter.classList.remove('hidden');
        }
        
        currentIndex = 0; recalculateQueueCounters(); renderCurrentCard(); updateGlobalBadges();
    } catch (error) {
        console.error("[Data Grinder] Ошибка загрузки сессии:", error);
        renderSessionError(mode, 0);
    }
}

function recalculateQueueCounters() {
    const remainingCards = cardsQueue.slice(currentIndex);
    currentSessionCounters.new = remainingCards.filter(c => c.state === 0).length;
    currentSessionCounters.learning = remainingCards.filter(c => c.state === 1 || c.state === 3).length;
    currentSessionCounters.review = remainingCards.filter(c => c.state === 2).length;
    renderTopCounters();
}

function renderCurrentCard() {
    const inRun = window.pathRun && window.pathRun.active;
    const inCardSession = document.body.classList.contains('card-session-mode');
    if ((inRun || inCardSession) && typeof window.updateRunBar === 'function') window.updateRunBar(currentIndex, cardsQueue.length);
    if (currentIndex >= cardsQueue.length) {
        if (cardsQueue.length > 0) {
            // В занятии без анкеты FSRS: кот сразу ведёт к следующему шагу
            if (!window.surveyCompletedToday && !inRun) {
                window.showSurveyDirectly();
            } else {
                showSessionDebrief();
            }
        } else {
            resetCardDOM();
            showSessionStarter();
        }
        return;
    }
    
    const card = cardsQueue[currentIndex];
    const isNewCard = (card.state === 0) && !card.has_seen_intro;

    // Вопрос с открытым ответом: своя панель (написать ответ → разбор по тезисам → оценка)
    // Копия после «Снова» показывается обычно: сразу после провала вспомнить письменно труднее, успех важнее формата
    if ((card.content_type === 'open' || (card.presentation === 'open' && !card._intra_relearn)) && typeof window.renderOpenCard === 'function') {
        window.renderOpenCard(card);
        return;
    }
    if (typeof window.teardownOpenPanel === 'function') window.teardownOpenPanel();

    if (isNewCard) {
        renderIntroductionCard(card);
    } else {
        renderReviewCard(card);
    }
}

// Кот на карточке знакомства: реплика по фазе + реакция на прошлый ответ
// Кот — реакция в 1–6 слов, не инструкция: что делать, говорят кнопки
const TRAIN_CAT_LINES = {
    preview: 'Новое понятие.',
    askPath: 'Было в уроке.',
    ask: 'Сначала вспомнить.',
    retry: 'Второй заход.',
    revealed: 'Ну как, вспомнилось?'
};
let trainCatPending = null;

// Маленький кот с репликой (карточки, практика): эмоция, моргание, реакция на ответ.
// Кадры и таймеры — в общем движке маскота (09_lesson.js), чтобы все коты жили одинаково.
function setCatWidget(catId, sayId, emotion, text, reaction) {
    const el = document.getElementById(catId);
    const say = document.getElementById(sayId);
    if (say && say.textContent !== text) {
        say.textContent = text;
        if (!prefersReducedMotion()) restartCssAnimation(say, 'bubble-swap');
    }
    if (!el || typeof LESSON_CAT === 'undefined') return;
    const enter = !el.textContent.trim();
    startMascot(el, emotion, { baseClass: 'lesson-cat intro-cat font-mono text-primary', reaction, enter });
}
window.setCatWidget = setCatWidget;

function setTrainCat(emotion, text, reaction) {
    setCatWidget('train-cat', 'train-cat-say', emotion, text, reaction);
}

// ---------------------------------------------------------------------------
// Карточка из понимания: метка «ошибка / удивило на уроке», своя аналогия на обороте,
// «переписать своими словами» и «не нужна» при первом знакомстве и первом повторении
// ---------------------------------------------------------------------------
const CARD_FLAG_TEXT = { erred: 'Ошибка на уроке', surprised: 'Удивило на уроке' };

function cardFlagHTML(card) {
    const text = card && CARD_FLAG_TEXT[card.lesson_flag];
    return text ? `<span class="card-flag"><span class="material-symbols-outlined">bolt</span>${escapeHTML(text)}</span>` : '';
}

function cardAnalogyHTML(card, opts) {
    const a = card && card.user_analogy;
    if (!a || !a.text) return '';
    const tools = card.id && !(opts && opts.readonly) ? `
            <div class="card-analogy-tools" data-no-swipe>
                <button type="button" data-no-swipe onclick="event.stopPropagation(); window.analogyAction(${Number(card.id)}, 'edit', this)">Изменить</button>
                <button type="button" data-no-swipe onclick="event.stopPropagation(); window.analogyAction(${Number(card.id)}, 'ask-delete', this)">Удалить</button>
            </div>` : '';
    return `
        <div class="card-analogy animate-fade-in" data-analogy-card="${Number(card.id) || 0}" data-no-swipe>
            <span class="card-analogy-label">Ваша аналогия</span>
            <div>${escapeHTML(a.text)}</div>
            ${a.breaks ? `<div class="card-analogy-breaks">Где ломается: ${escapeHTML(a.breaks)}</div>` : ''}${tools}
        </div>`;
}

// Аналогия лежит на всех карточках темы: правка и удаление идут через очередь с client_id (при обрыве связи уйдут сами)
// и сразу применяются ко всем загруженным карточкам с тем же текстом. Подтверждение и ввод — прямо в блоке.
function analogyHolders() {
    return [...(typeof cardsQueue !== 'undefined' && Array.isArray(cardsQueue) ? cardsQueue : []),
            ...(typeof localCardsArchive !== 'undefined' && Array.isArray(localCardsArchive) ? localCardsArchive : [])];
}

function analogyFindCard(cardId) {
    return analogyHolders().find(c => c && c.id === cardId) || null;
}

function analogyRerender(cardId) {
    const card = analogyFindCard(cardId);
    document.querySelectorAll(`.card-analogy[data-analogy-card="${cardId}"]`).forEach(el => {
        const html = cardAnalogyHTML(card, { readonly: el.dataset.readonly === '1' });
        if (html.trim()) el.outerHTML = html; else el.remove();
    });
    const under = document.getElementById('card-understanding');
    if (under) under.classList.toggle('hidden', !under.innerHTML.trim());
}

function analogyStop(e) { e.stopPropagation(); }

window.analogyAction = async function(cardId, act, btn) {
    const block = btn && btn.closest ? btn.closest('.card-analogy') : null;
    const card = analogyFindCard(cardId);
    if (!block || !card) return;
    const done = () => analogyRerender(cardId);
    if (act === 'cancel') return done();
    if (act === 'ask-delete') {
        const tools = block.querySelector('.card-analogy-tools');
        if (tools) tools.innerHTML = `
            <span class="card-analogy-ask">Удалить аналогию со всех карточек темы?</span>
            <button type="button" data-no-swipe onclick="event.stopPropagation(); window.analogyAction(${cardId}, 'delete', this)">Да, удалить</button>
            <button type="button" data-no-swipe onclick="event.stopPropagation(); window.analogyAction(${cardId}, 'cancel', this)">Отмена</button>`;
        return;
    }
    if (act === 'edit') {
        const tools = block.querySelector('.card-analogy-tools');
        const textEl = block.children[1];
        if (!tools || !textEl) return;
        textEl.outerHTML = `<textarea class="card-analogy-input" rows="3" maxlength="500" data-no-swipe aria-label="Ваша аналогия">${escapeHTML(card.user_analogy.text)}</textarea>`;
        const ta = block.querySelector('textarea');
        ['click', 'keydown', 'keyup', 'keypress', 'touchstart', 'pointerdown'].forEach(ev => ta.addEventListener(ev, analogyStop));
        tools.innerHTML = `
            <button type="button" data-no-swipe onclick="event.stopPropagation(); window.analogyAction(${cardId}, 'save', this)">Сохранить</button>
            <button type="button" data-no-swipe onclick="event.stopPropagation(); window.analogyAction(${cardId}, 'cancel', this)">Отмена</button>`;
        ta.focus();
        return;
    }
    const old = card.user_analogy;
    let text = '';
    if (act === 'save') {
        const ta = block.querySelector('textarea');
        text = ta ? ta.value.split(/\s+/).filter(Boolean).join(' ') : '';
        if (text.length < 3) { if (typeof showNotification === 'function') showNotification('Аналогия слишком короткая', 'error'); return; }
        if (text === old.text) return done();
    }
    const holders = analogyHolders().filter(c => c && c.user_analogy && c.user_analogy.text === old.text);
    holders.forEach(c => { c.user_analogy = text ? { text, breaks: null, checked: false, at: old.at } : null; });
    analogyRerender(cardId);
    holders.forEach(c => analogyRerender(c.id));
    if (typeof triggerHaptic === 'function') triggerHaptic('light');
    const outcome = await queueRequest(`/api/cards/${cardId}/analogy`, { text });
    if (outcome === 'rejected') {
        holders.forEach(c => { c.user_analogy = old; });
        analogyRerender(cardId);
        if (typeof showNotification === 'function') showNotification('Не удалось сохранить изменение аналогии', 'error');
    }
};

function cardOwnToolsHTML(card) {
    if (!card || !card.id) return '';
    return `
        <div class="card-own-tools" data-no-swipe>
            <button type="button" data-no-swipe onclick="event.stopPropagation(); window.startCardRewrite(${Number(card.id)})">Переписать своими словами</button>
            <button type="button" data-no-swipe onclick="event.stopPropagation(); window.rejectCurrentCard(${Number(card.id)})">Не нужна</button>
        </div>`;
}

// Первое знакомство и первое повторение: здесь карточку ещё не жалко переписать или убрать
function cardIsFresh(card) {
    return !!card && (card.state === 0 || card.state === 1) && !(card.lapses > 0) && card.content_type !== 'open';
}

// Пометки карточки («изменилось» и «важно») ставятся в списке карточек; на самой карточке только значок, без кнопок
function cardMarksHTML(card) {
    const marks = (card && card.marks) || [];
    if (!card || !card.id || !marks.length) return '';
    return `<div class="card-marks card-marks--ro" aria-hidden="false">${['flash', 'star'].filter(k => marks.includes(k)).map(k => markPillHTML(k)).join('')}</div>`;
}

// Поставить или снять пометку: через очередь с client_id; card — объект из очереди обучения или из списка карточек
window.setCardMark = function(cardId, mark, on) {
    const card = analogyFindCard(cardId);
    if (card) card.marks = on ? [...new Set([...(card.marks || []), mark])] : (card.marks || []).filter(m => m !== mark);
    return queueRequest(`/api/card/${cardId}/mark`, { mark, on });
};

function renderCardUnderstanding(card) {
    const el = document.getElementById('card-understanding');
    if (!el) return;
    const html = `${cardMarksHTML(card)}${cardAnalogyHTML(card)}${cardIsFresh(card) ? cardOwnToolsHTML(card) : ''}`;
    el.innerHTML = html;
    el.classList.toggle('hidden', !html.trim());
}

window.startCardRewrite = function(cardId) {
    const card = cardsQueue[currentIndex];
    if (!card || card.id !== cardId) return;
    const introBody = document.getElementById('card-intro-body');
    const introVisible = introBody && !document.getElementById('card-front-intro')?.classList.contains('hidden');
    const target = introVisible ? introBody : document.getElementById('card-understanding');
    if (!target) return;
    target.classList.remove('hidden');
    target.innerHTML = `
        <form class="card-rewrite" data-no-swipe onclick="event.stopPropagation()" ontouchstart="event.stopPropagation()">
            <label class="card-analogy-label" for="card-rewrite-front">Вопрос своими словами</label>
            <textarea id="card-rewrite-front" rows="2" maxlength="500" data-no-swipe></textarea>
            <label class="card-analogy-label" for="card-rewrite-back">Ответ своими словами</label>
            <textarea id="card-rewrite-back" rows="3" maxlength="1000" data-no-swipe></textarea>
            <div class="card-rewrite-actions">
                <button type="button" data-no-swipe onclick="event.stopPropagation(); renderCurrentCard()">Отмена</button>
                <button type="submit" data-no-swipe class="is-primary">Сохранить</button>
            </div>
        </form>`;
    const front = document.getElementById('card-rewrite-front');
    const back = document.getElementById('card-rewrite-back');
    if (front) front.value = card.text || '';
    if (back) back.value = card.translation || '';
    const form = target.querySelector('form');
    form.onsubmit = async (e) => {
        e.preventDefault();
        const text = (front.value || '').trim();
        const translation = (back.value || '').trim();
        if (text.length < 2 || !translation) return;
        const btn = form.querySelector('.is-primary');
        if (btn) { btn.disabled = true; btn.textContent = '…'; }
        try {
            const res = await apiFetch(`/api/cards/${cardId}/rewrite`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text, translation })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
            cardsQueue.forEach(c => { if (c.id === cardId) { c.text = data.text; c.translation = data.translation; } });
            trainCatPending = { emo: 'happy', text: 'Своими словами — крепче.', reaction: 'bounce' };
            renderCurrentCard();
        } catch (err) {
            console.error('Карточка не переписалась:', err);
            if (btn) { btn.disabled = false; btn.textContent = 'Сохранить'; }
            alert(String(err.message || 'Не получилось сохранить. Проверьте связь.'));
        }
    };
    if (front) front.focus();
};

// «Не нужна»: карточка откладывается (не удаляется) и уходит из очереди этого подхода
window.rejectCurrentCard = async function(cardId) {
    const card = cardsQueue[currentIndex];
    if (!card || card.id !== cardId) return;
    try {
        const res = await apiFetch(`/api/cards/${cardId}/reject`, { method: 'POST' });
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.detail || `HTTP ${res.status}`);
        }
    } catch (err) {
        console.error('Карточка не отклонилась:', err);
        alert(String(err.message || 'Не получилось. Проверьте связь.'));
        return;
    }
    triggerHaptic('light');
    for (let i = cardsQueue.length - 1; i >= currentIndex; i--) {
        if (cardsQueue[i].id === cardId) cardsQueue.splice(i, 1);
    }
    trainCatPending = { emo: 'idle', text: 'Убрали.', reaction: null };
    recalculateQueueCounters();
    renderCurrentCard();
};

function introAnswerHTML(card, mnemonicFormatted, opts = {}) {
    const domain = window.detectCardDomain(card);
    const masked = opts.masked === true;
    const secRaw = (card.secondary_text && card.secondary_text !== '---') ? card.secondary_text.trim() : '';
    // Норма и прочие подсказки — открыты: прячутся только ключевые слова определения
    const chipsHTML = secRaw ? window.renderPartialBlurChipsHTML(secRaw, domain, { masked: false }) : '';
    const example = (card.example && card.example !== '---') ? card.example.trim() : '';
    const canSpeakEx = example && window.isSpeakable(example, card);
    const scopeId = 'card-intro-body';
    const def = masked ? window.renderDefinitionHTML(card, { masked: true }) : { html: escapeHTML(window.stripBlurMarkup(card.translation || '')), count: 0 };
    const exampleHTML = example ? window.renderExampleTokensHTML(example, card, { masked }) : '';
    const hasTokens = def.count > 0 || exampleHTML.includes('blur-token');
    return `
        <div class="intro-answer animate-fade-in">
            <span class="intro-answer-label">${escapeHTML(domain.labels.main)}</span>
            <div class="intro-answer-text">${def.html}</div>
            ${masked && hasTokens ? `
                <div class="blur-def-actions" data-no-swipe>
                    <button type="button" data-no-swipe onclick="event.stopPropagation(); window.toggleCardBlurScope('${scopeId}', this);" class="blur-action-btn" title="Открыть или скрыть слова">Открыть все</button>
                </div>` : ''}
            ${chipsHTML ? `
                <div id="intro-sec-box" data-blur-sec class="mt-2.5 pt-2 border-t border-neutral-200/70 dark:border-neutral-800">
                    ${!chipsHTML.includes('blur-chip-key') ? `
                    <div class="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
                        <span class="text-[9px] font-mono font-bold uppercase tracking-wider text-neutral-400 dark:text-neutral-500">${escapeHTML(/^Билет\s+\d+$/i.test(secRaw) ? 'Источник' : domain.labels.sec)}</span>
                    </div>` : ''}
                    <div class="blur-chips-row" data-no-swipe>${chipsHTML}</div>
                </div>
            ` : ''}
        </div>
        ${example ? `
            <div class="dg-example-box animate-fade-in">
                <div class="flex items-center justify-between gap-2 mb-1">
                    <span class="text-[9px] font-mono font-bold uppercase tracking-wider text-neutral-400 dark:text-neutral-500">${escapeHTML(domain.labels.ex)}</span>
                    ${canSpeakEx ? `<button type="button" data-no-swipe onclick="event.stopPropagation(); window.replayCurrentExampleAudio();" class="blur-action-btn" aria-label="Озвучить пример"><span class="material-symbols-outlined" style="font-size:14px;">volume_up</span></button>` : ''}
                </div>
                <div class="text-xs text-neutral-700 dark:text-neutral-300 italic leading-relaxed break-words">${exampleHTML}</div>
            </div>
        ` : ''}
        ${mnemonicFormatted ? `
            <div class="intro-mnemonic animate-fade-in">
                <span class="intro-answer-label"><span class="material-symbols-outlined">psychology</span> Ассоциация</span>
                <div class="text-xs sm:text-sm leading-snug break-words">${mnemonicFormatted}</div>
            </div>
        ` : ''}
    `;
}

function renderIntroductionCard(card) {
    isFlipped = false;
    if (flashcard) {
        flashcard.style.transform = '';
        flashcard.classList.remove('rotate-y-180');
    }
    if (actionButtons) {
        actionButtons.classList.add('hidden');
        actionButtons.classList.remove('flex');
    }

    const normalFront = document.getElementById('card-front-normal');
    const introFront = document.getElementById('card-front-intro');
    const front = document.getElementById('card-front');
    if (normalFront) normalFront.classList.add('hidden');
    if (introFront) {
        introFront.classList.remove('hidden');
        introFront.classList.add('flex', 'flex-col', 'justify-between');
    }
    if (front) front.classList.add('introduction-mode');

    // Путь знаний: урок уже был — начинаем сразу с вспоминания (retrieval first)
    if (!card._intro_init) {
        card._intro_init = true;
        card.intro_phase = card.node_id ? 1 : (card.intro_phase || 0);
    }
    const phase = card.intro_phase;
    const revealed = phase === 1 && card._recall_checked;

    const setChip = (badgeId, textId, value) => {
        const badge = document.getElementById(badgeId);
        const text = document.getElementById(textId);
        if (!badge || !text) return;
        text.textContent = value || '';
        badge.classList.toggle('hidden', !value);
        badge.classList.toggle('inline-flex', !!value);
    };
    const chapterText = (card.chapter || card.phrase_text || '').trim();
    const subjectText = (card.subject_title || '').trim();
    setChip('card-intro-chapter-badge', 'card-intro-chapter-text', chapterText);
    // Название предмета часто совпадает с названием темы — один и тот же значок дважды только путает
    setChip('card-intro-subject-badge', 'card-intro-subject-text',
        subjectText && subjectText.toLowerCase() !== chapterText.toLowerCase() ? subjectText : '');

    const isIntroCloze = card.content_type === 'cloze' || /\{\{c\d+::/.test(card.text);
    const termEl = document.getElementById('card-intro-term');
    const secEl = document.getElementById('card-intro-secondary');
    if (termEl) {
        if (isIntroCloze) termEl.innerHTML = formatClozeHTML(card.text, !(phase === 1 && !revealed));
        else termEl.textContent = card.text;
        applyDynamicCardTypography(termEl, card.text);
    }
    const canSpeakTerm = window.isLanguageCard(card) && window.isSpeakable(card.text, card);
    if (secEl) {
        if (canSpeakTerm) {
            secEl.innerHTML = `<button type="button" data-no-swipe onclick="event.stopPropagation(); window.replayAudio();" class="dg-speak-pill" aria-label="Озвучить"><span class="material-symbols-outlined">volume_up</span><span>Озвучить</span></button>`;
            secEl.classList.remove('hidden');
        } else {
            secEl.innerHTML = '';
            secEl.classList.add('hidden');
        }
    }

    let mnemonicFormatted = '';
    if (card.mnemonic) {
        const m = card.mnemonic;
        mnemonicFormatted = typeof m === 'object' ? `<strong class="font-bold mnemonic-key">${escapeHTML(m.keyword)}</strong>: ${escapeHTML(m.verbal_cue)}` : escapeHTML(m);
    }

    const bodyEl = document.getElementById('card-intro-body');
    const footerEl = document.getElementById('card-intro-footer');
    const knowLink = `
        <button onclick="event.stopPropagation(); window.fastTrackIntroduction()" class="intro-link">
            <span class="material-symbols-outlined">verified</span><span>Знаю наизусть</span>
        </button>`;

    let catEmo = 'idle', catText = '';
    if (phase === 0) {
        if (bodyEl) bodyEl.innerHTML = cardFlagHTML(card) + introAnswerHTML(card, mnemonicFormatted, { masked: false }) + cardAnalogyHTML(card) + cardOwnToolsHTML(card) + cardMarksHTML(card);
        if (footerEl) footerEl.innerHTML = `
            <button onclick="event.stopPropagation(); advanceIntroduction()" class="intro-btn intro-btn-primary">
                <span class="material-symbols-outlined">quiz</span><span>Проверить себя</span>
            </button>${knowLink}`;
        catEmo = 'talk'; catText = TRAIN_CAT_LINES.preview;
    } else if (!revealed) {
        // Место ответа — подсказка, а не вторая кнопка: «Показать ответ» внизу одна. Нажатие сюда тоже открывает ответ
        if (bodyEl) bodyEl.innerHTML = cardFlagHTML(card) + `
            <div onclick="event.stopPropagation(); window.toggleIntroRecall()" class="intro-reveal animate-fade-in" aria-hidden="true">
                <span class="material-symbols-outlined">visibility_off</span>
                <span class="intro-reveal-hint">Ответ скрыт</span>
            </div>`;
        if (footerEl) footerEl.innerHTML = `
            <button onclick="event.stopPropagation(); window.toggleIntroRecall()" class="intro-btn intro-btn-primary">
                <span class="material-symbols-outlined">visibility</span><span>Показать ответ</span>
            </button>${card._retry ? '' : knowLink}`;
        catEmo = 'think';
        catText = card._retry ? TRAIN_CAT_LINES.retry : (card.node_id ? TRAIN_CAT_LINES.askPath : TRAIN_CAT_LINES.ask);
    } else {
        if (bodyEl) bodyEl.innerHTML = cardFlagHTML(card) + introAnswerHTML(card, mnemonicFormatted, { masked: true }) + cardAnalogyHTML(card) + cardOwnToolsHTML(card) + cardMarksHTML(card);
        if (footerEl) footerEl.innerHTML = `
            <div class="intro-grade">
                <button onclick="event.stopPropagation(); window.failIntroduction()" class="intro-btn intro-btn-again">
                    <span class="material-symbols-outlined">close</span><span>Не вспомнил</span>
                </button>
                <button onclick="event.stopPropagation(); completeIntroduction()" class="intro-btn intro-btn-good">
                    <span class="material-symbols-outlined">check</span><span>Вспомнил</span>
                </button>
            </div>`;
        catEmo = 'surprised'; catText = TRAIN_CAT_LINES.revealed;
    }

    // Реакция на ответ по предыдущей карточке
    if (trainCatPending) {
        const p = trainCatPending;
        trainCatPending = null;
        setTrainCat(p.emo, `${p.text} ${catText}`, p.reaction);
    } else {
        setTrainCat(catEmo, catText);
    }

    if (cardCounter) cardCounter.textContent = `${currentIndex + 1} / ${cardsQueue.length}`;
    if (progressFill) progressFill.style.width = `${(currentIndex / cardsQueue.length) * 100}%`;
    cardShowTimestamp = Date.now();
}

window.stepBackIntroduction = function() {
    const card = cardsQueue[currentIndex];
    if (card) {
        card.intro_phase = 0;
        card._recall_checked = false;
        renderIntroductionCard(card);
    }
};

window.toggleIntroRecall = function() {
    const card = cardsQueue[currentIndex];
    if (card) {
        card._recall_checked = true;
        renderIntroductionCard(card);
    }
};

function advanceIntroduction() {
    const card = cardsQueue[currentIndex];
    if (card) {
        triggerHaptic('light');
        card.intro_phase = 1;
        card._recall_checked = false;
        renderIntroductionCard(card);
    }
}
window.advanceIntroduction = advanceIntroduction;

function completeIntroduction() {
    const card = cardsQueue[currentIndex];
    if (!card) return;
    triggerHaptic('success');
    trainCatPending = { emo: 'happy', text: card._retry ? 'Вот, получилось!' : 'Есть!', reaction: 'bounce' };
    card.has_seen_intro = true;
    card.state = 1; // Learning
    
    currentSessionStats.totalAnswered = (currentSessionStats.totalAnswered || 0) + 1;
    currentSessionStats.correctCount = (currentSessionStats.correctCount || 0) + 1;
    currentSessionStats.newCount = (currentSessionStats.newCount || 0) + 1;
    if (!currentSessionStats.reviewedCards) currentSessionStats.reviewedCards = [];
    currentSessionStats.reviewedCards.push(card);

    const responseTimeMs = cardShowTimestamp ? (Date.now() - cardShowTimestamp) : 0;
    window.queueAnswer({ card_id: card.id, rating: 3 /* Good */, response_time: responseTimeMs, is_introduction: true });
    
    currentIndex++;
    recalculateQueueCounters();
    renderCurrentCard();
}
window.completeIntroduction = completeIntroduction;

// «Не вспомнил»: честная ошибка (FSRS «Снова»), карточка вернётся в конце подхода (до двух раз)
window.failIntroduction = function() {
    const card = cardsQueue[currentIndex];
    if (!card) return;
    triggerHaptic('warning');
    currentSessionStats.totalAnswered = (currentSessionStats.totalAnswered || 0) + 1;
    currentSessionStats.lapsedCount = (currentSessionStats.lapsedCount || 0) + 1;
    if (!card._retry) currentSessionStats.newCount = (currentSessionStats.newCount || 0) + 1;

    const responseTimeMs = cardShowTimestamp ? (Date.now() - cardShowTimestamp) : 0;
    window.queueAnswer({ card_id: card.id, rating: 1, response_time: responseTimeMs, is_introduction: true });

    const retry = (card._retry || 0) + 1;
    if (retry <= 2) {
        cardsQueue.push({ ...card, intro_phase: 1, _recall_checked: false, _retry: retry });
        trainCatPending = { emo: 'confused', text: 'Ничего, покажу её ещё раз в конце.', reaction: 'shake' };
    } else {
        trainCatPending = { emo: 'confused', text: 'Хорошо, закрепим её позже.', reaction: 'shake' };
    }
    currentIndex++;
    recalculateQueueCounters();
    renderCurrentCard();
};

window.fastTrackIntroduction = function() {
    const card = cardsQueue[currentIndex];
    if (!card) return;
    triggerHaptic('success');
    trainCatPending = { emo: 'wink', text: 'Лёгкая!', reaction: 'bounce' };
    card.has_seen_intro = true;
    card.state = 2; // Сразу в Review
    
    currentSessionStats.totalAnswered = (currentSessionStats.totalAnswered || 0) + 1;
    currentSessionStats.correctCount = (currentSessionStats.correctCount || 0) + 1;
    currentSessionStats.newCount = (currentSessionStats.newCount || 0) + 1;
    if (!currentSessionStats.reviewedCards) currentSessionStats.reviewedCards = [];
    currentSessionStats.reviewedCards.push(card);

    const responseTimeMs = cardShowTimestamp ? (Date.now() - cardShowTimestamp) : 0;
    window.queueAnswer({ card_id: card.id, rating: 4 /* Easy */, response_time: responseTimeMs, is_introduction: true, is_fast_track: true });
    
    currentIndex++;
    recalculateQueueCounters();
    renderCurrentCard();
};

function renderReviewCard(card) {
    isFlipped = false;
    // Штурм не влияет на FSRS: достаточно «Забыл / Помню» (+ свайпы). В повторении остаются все четыре оценки
    if (actionButtons) actionButtons.classList.toggle('cram-two', currentSessionMode === 'cram');
    if (flashcard) {
        flashcard.style.transform = '';
        flashcard.classList.remove('rotate-y-180');
    }
    if (actionButtons) { actionButtons.classList.add('hidden'); actionButtons.classList.remove('flex'); }
    
    // Показываем/скрываем нужные контейнеры на лицевой стороне
    const normalFront = document.getElementById('card-front-normal');
    const introFront = document.getElementById('card-front-intro');
    const front = document.getElementById('card-front');
    
    if (normalFront) normalFront.classList.remove('hidden');
    if (introFront) {
        introFront.classList.add('hidden');
        introFront.classList.remove('flex');
    }
    if (front) front.classList.remove('introduction-mode');
    
    const isCloze = card.content_type === 'cloze' || /\{\{c\d+::/.test(card.text);

    // Хлебные крошки: предмет карточки на лицевой стороне показываем только в общем режиме ("Все предметы")
    const subTitle = card.subject_title || (card.subject ? subjectLabel(card.subject) : '');
    const frontSubBadge = document.getElementById('card-front-subject-badge');
    const frontSubText = document.getElementById('card-front-subject-text');
    if (frontSubBadge && frontSubText) {
        if (subTitle && currentSubject === 'all') {
            frontSubText.textContent = subTitle;
            frontSubBadge.classList.remove('hidden');
            frontSubBadge.classList.add('inline-flex');
        } else {
            frontSubBadge.classList.add('hidden');
            frontSubBadge.classList.remove('inline-flex');
        }
    }

    // Динамический бейдж режима и причины выдачи на лицевой стороне
    const modeBadge = document.getElementById('card-front-mode-badge');
    const modeText = document.getElementById('card-front-mode-text');
    const modeIcon = document.getElementById('card-front-mode-icon');
    if (modeIcon) {
        modeIcon.textContent = card.reason_icon || (isCloze ? 'edit_note' : (currentSessionMode === 'cram' ? 'local_fire_department' : (currentSessionMode === 'new' ? 'school' : 'history')));
    }
    if (modeText) {
        if (card.reason_label) {
            modeText.textContent = card.reason_label;
            if (modeBadge) {
                if (card.reason_type === 'new') {
                    modeBadge.className = 'mode-badge mode-violet';
                } else if (card.reason_type === 'intra_relearn') {
                    modeBadge.className = 'mode-badge mode-red';
                } else if (card.reason_type === 'intra_learn') {
                    modeBadge.className = 'mode-badge mode-neutral';
                } else if (card.reason_type === 'cram') {
                    modeBadge.className = 'mode-badge mode-neutral';
                } else {
                    modeBadge.className = 'mode-badge mode-neutral';
                }
            }
        } else if (isCloze) {
            modeText.textContent = 'ПРОПУСК (CLOZE)';
            if (modeBadge) {
                modeBadge.className = 'mode-badge mode-violet';
            }
        } else if (currentSessionMode === 'cram') {
            modeText.textContent = 'РЕЖИМ ШТУРМА';
            if (modeBadge) {
                modeBadge.className = 'mode-badge mode-red';
            }
        } else if (currentSessionMode === 'new') {
            modeText.textContent = 'ИЗУЧЕНИЕ НОВОГО';
            if (modeBadge) {
                modeBadge.className = 'mode-badge mode-violet';
            }
        } else {
            modeText.textContent = 'ПОВТОРЕНИЕ';
            if (modeBadge) {
                modeBadge.className = 'mode-badge mode-neutral';
            }
        }
    }

    const frontChapterBadge = document.getElementById('card-front-chapter-badge');
    const frontChapterText = document.getElementById('card-front-chapter-text');
    let chapterName = (card.chapter || card.phrase_text || '').trim();

    const qLower = (card.text || '').toLowerCase();
    const ansLower = window.stripBlurMarkup(card.translation || '').toLowerCase();
    const isDefQuery = /\b(какое понятие|какой термин|назовите понятие|назовите термин|что обозначает|what concept|what term|which term)\b/i.test(qLower);

    // Проверка названия главы на спойлер ответа на лицевой стороне
    if (chapterName && ansLower) {
        const chWords = chapterName.toLowerCase().match(/[a-zа-яё0-9]{4,}/g) || [];
        const ansWords = ansLower.match(/[a-zа-яё0-9]{4,}/g) || [];
        const stopWords = new Set(["суда", "суду", "суде", "дело", "дела", "орган", "закон", "право", "кодекс", "понятие", "термин", "case", "term", "rule"]);
        for (const w of chWords) {
            if (stopWords.has(w)) continue;
            const stem = w.slice(0, 5);
            if (ansWords.some(aw => aw.startsWith(stem) || stem.startsWith(aw.slice(0, 5)))) {
                chapterName = '';
                break;
            }
        }
    }
    if (isDefQuery) {
        chapterName = '';
    }

    if (frontChapterBadge && frontChapterText) {
        if (chapterName) {
            frontChapterText.textContent = chapterName;
            frontChapterBadge.classList.remove('hidden');
            frontChapterBadge.classList.add('inline-flex');
        } else {
            frontChapterBadge.classList.add('hidden');
            frontChapterBadge.classList.remove('inline-flex');
        }
    }
    
    if (cardText) {
        if (isCloze) {
            cardText.innerHTML = formatClozeHTML(card.text, false);
        } else {
            cardText.textContent = card.text;
        }
        applyDynamicCardTypography(cardText, card.text);
    }
    
    const hintEl = document.getElementById('card-front-hint');
    if (hintEl) {
        hintEl.classList.add('hidden');
        hintEl.innerHTML = '';
        hintEl.className = 'card-context hidden';
    }

    const cardDomain = window.detectCardDomain(card);
    const showTermVoice = cardDomain.isLanguage && window.isSpeakable(card.text, card);
    const btnFront = document.getElementById('voice-btn-front');
    const pillFront = document.getElementById('card-front-speak-pill');
    const btnBack = document.getElementById('voice-btn-back');
    if (btnFront) btnFront.classList.add('hidden');
    if (pillFront) pillFront.classList.toggle('hidden', !showTermVoice);
    if (btnBack) btnBack.classList.toggle('hidden', !showTermVoice);

    // Обновляем подсказки FSRS под текущий предмет
    renderFSRSButtons(card.subject);

    if (flashcard) {
        flashcard.classList.remove('template-chinese', 'template-law');
    }

    setTimeout(() => {
        // Заполняем оборотную сторону
        const backSubBadge = document.getElementById('card-back-subject-badge');
        const backSubText = document.getElementById('card-back-subject-text');
        if (backSubBadge && backSubText) {
            if (subTitle) {
                backSubText.textContent = subTitle;
                backSubBadge.classList.remove('hidden');
                backSubBadge.classList.add('inline-flex');
            } else {
                backSubBadge.classList.add('hidden');
                backSubBadge.classList.remove('inline-flex');
            }
        }

        const rawChapter = (card.chapter || card.phrase_text || '').trim();
        const backChapterBadge = document.getElementById('card-back-chapter-badge');
        const backChapterText = document.getElementById('card-back-chapter-text');
        if (backChapterBadge && backChapterText) {
            if (rawChapter) {
                backChapterText.textContent = rawChapter;
                backChapterBadge.classList.remove('hidden');
                backChapterBadge.classList.add('inline-flex');
            } else {
                backChapterBadge.classList.add('hidden');
                backChapterBadge.classList.remove('inline-flex');
            }
        }

        // «Из: материал» — только когда в предмете несколько материалов (сервер присылает source_name только тогда)
        const backSourceBadge = document.getElementById('card-back-source-badge');
        const backSourceText = document.getElementById('card-back-source-text');
        if (backSourceBadge && backSourceText) {
            const srcName = (card.source_name || '').trim();
            backSourceText.textContent = srcName ? ('Из: ' + srcName) : '';
            backSourceBadge.classList.toggle('hidden', !srcName);
            backSourceBadge.classList.toggle('inline-flex', Boolean(srcName));
        }

        const backTerm = document.getElementById('card-back-term-text');
        if (backTerm) {
            if (isCloze) {
                backTerm.innerHTML = formatClozeHTML(card.text, true);
                backTerm.classList.remove('text-2xl', 'text-3xl');
                backTerm.classList.add('text-base', 'sm:text-lg', 'text-left', 'leading-relaxed');
            } else {
                backTerm.textContent = card.text;
                backTerm.classList.remove('text-base', 'sm:text-lg', 'text-left', 'leading-relaxed');
                if (/[\u4e00-\u9fa5]/.test(card.text || '') && (card.text || '').trim().length <= 6) {
                    backTerm.style.fontSize = (card.text || '').trim().length <= 2 ? '2.3rem' : '1.8rem';
                    backTerm.style.fontWeight = '600';
                } else {
                    backTerm.style.fontSize = '';
                    backTerm.style.fontWeight = '';
                }
            }
        }

        const mainLabel = document.getElementById('card-main-label');
        const secLabel = document.getElementById('card-sec-label');
        const exampleLabel = document.getElementById('card-example-label');
        if (mainLabel) mainLabel.textContent = cardDomain.labels.main;
        if (secLabel) secLabel.textContent = /^Билет\s+\d+$/i.test(String(card.secondary_text || '').trim()) ? 'Источник' : cardDomain.labels.sec;
        if (exampleLabel) exampleLabel.textContent = cardDomain.labels.ex;

        const secContainer = document.getElementById('card-secondary-container');
        const scaffoldBtn = document.getElementById('card-sec-scaffold-btn');
        const revealBtn = document.getElementById('card-sec-reveal-btn');
        const hasSec = Boolean(card.secondary_text && card.secondary_text !== '---' && card.secondary_text.trim());
        if (secContainer && cardSecondaryText) {
            secContainer.classList.remove('blur-container-scaffold');
            if (scaffoldBtn) scaffoldBtn.classList.remove('is-active');
            if (revealBtn) {
                revealBtn.textContent = 'Открыть все';
                revealBtn.classList.remove('is-active');
            }
            if (hasSec) {
                cardSecondaryText.innerHTML = window.renderPartialBlurChipsHTML(card.secondary_text, cardDomain, { masked: false });
                secContainer.classList.remove('hidden');
            } else {
                cardSecondaryText.innerHTML = '';
                secContainer.classList.add('hidden');
            }
        }

        const defView = window.renderDefinitionHTML(card, { masked: true });
        if (cardMainText) cardMainText.innerHTML = defView.html;

        const exampleContainer = document.getElementById('card-example-container');
        const exampleText = document.getElementById('card-example-text');
        const exampleSpeakBtn = document.getElementById('card-example-speak-btn');
        const hasEx = Boolean(card.example && card.example.trim() && card.example !== '---');
        let hasBlurExample = false;
        if (exampleContainer && exampleText) {
            if (hasEx) {
                exampleText.innerHTML = window.renderExampleTokensHTML(card.example, card, { masked: true });
                hasBlurExample = exampleText.innerHTML.includes('blur-token');
                exampleContainer.classList.remove('hidden');
                if (exampleSpeakBtn) {
                    const canSpeakEx = window.isSpeakable(card.example, card);
                    exampleSpeakBtn.classList.toggle('hidden', !canSpeakEx);
                    exampleSpeakBtn.onclick = canSpeakEx
                        ? (ev) => { ev.stopPropagation(); window.replayAudioForText(card.example, card); }
                        : null;
                }
            } else {
                exampleText.innerHTML = '';
                exampleContainer.classList.add('hidden');
                if (exampleSpeakBtn) exampleSpeakBtn.classList.add('hidden');
            }
        }

        if (revealBtn) {
            const showAll = defView.count > 0 || hasBlurExample;
            revealBtn.classList.toggle('hidden', !showAll);
            revealBtn.parentElement?.classList.toggle('hidden', !showAll);
        }

        renderCardUnderstanding(card);

        if (cardMnemonicContainer && cardMnemonic) {
            if (card.mnemonic) {
                let m = card.mnemonic;
                if (typeof m === 'object') {
                    cardMnemonic.innerHTML = `<strong class="font-bold mnemonic-key">${escapeHTML(m.keyword)}</strong>: ${escapeHTML(m.verbal_cue)}`;
                } else {
                    cardMnemonic.textContent = m;
                }
                cardMnemonicContainer.classList.remove('hidden');
            } else { 
                cardMnemonicContainer.classList.add('hidden'); 
            }
        }

        // Показываем/скрываем бейдж проблемной карты (Leech)
        const leechBadge = document.getElementById('card-leech-badge');
        const leechText = document.getElementById('card-leech-text');
        const isLeech = card.is_leech || (card.lapses && card.lapses >= 4);
        if (leechBadge) {
            if (isLeech) {
                if (leechText) leechText.innerHTML = `<span class="material-symbols-outlined text-[13px] mr-1">warning</span>СЛОЖНАЯ КАРТА (СБОЕВ: ${card.lapses || 4})`;
                leechBadge.classList.remove('hidden');
                leechBadge.classList.add('flex');
            } else {
                leechBadge.classList.add('hidden');
                leechBadge.classList.remove('flex');
            }
        }
    }, 150);

    if (cardCounter) cardCounter.textContent = `${currentIndex + 1} / ${cardsQueue.length}`;
    if (progressFill) progressFill.style.width = `${(currentIndex / cardsQueue.length) * 100}%`;
    
    cardShowTimestamp = Date.now();
}

window.regenerateMnemonic = async function(e) {
    if (e) e.stopPropagation();
    const currentCard = cardsQueue[currentIndex];
    if (!currentCard) return;
    
    const pref = localStorage.getItem('assoc_preference') || 'acoustic';
    const leechBtn = e ? e.target : null;
    const oldBtnText = leechBtn ? leechBtn.textContent : '';
    if (leechBtn) leechBtn.textContent = '...';
    
    try {
        const res = await apiFetch(`/api/management/cards/${currentCard.id}/regenerate_mnemonic`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ preference: pref })
        });
        if (res.ok) {
            const data = await res.json();
            if (data.mnemonic) {
                currentCard.mnemonic = data.mnemonic;
                const m = data.mnemonic;
                if (cardMnemonicContainer && cardMnemonic) {
                    cardMnemonic.textContent = typeof m === 'object' ? `${m.keyword}: ${m.verbal_cue}` : m;
                    cardMnemonicContainer.classList.remove('hidden');
                }
            }
        } else {
            const err = await res.json().catch(() => ({}));
            alert(err.detail || "Ошибка перегенерации мнемоники");
        }
    } catch (err) {
        console.error("Ошибка мнемоники:", err);
        alert("Ошибка сети при генерации мнемоники");
    } finally {
        if (leechBtn) leechBtn.textContent = oldBtnText;
    }
};



window.submitCardRating = function(rating) {
    if (cardsQueue.length === 0 || currentIndex >= cardsQueue.length) return;
    const currentCard = cardsQueue[currentIndex];
    if (!currentCard) return;

    if (rating === 1) {
        triggerHaptic('error');
    } else if (rating === 2) {
        triggerHaptic('medium');
    } else if (rating === 3) {
        triggerHaptic('light');
    } else if (rating === 4) {
        triggerHaptic('success');
    }

    const payloadCardId = currentCard.id;
    const responseTimeMs = cardShowTimestamp ? (Date.now() - cardShowTimestamp) : 0;
    const hasAssoc = currentCard.mnemonic ? true : false;

    currentSessionStats.totalAnswered = (currentSessionStats.totalAnswered || 0) + 1;
    if (rating >= 3) {
        currentSessionStats.correctCount = (currentSessionStats.correctCount || 0) + 1;
    } else if (rating === 1) {
        currentSessionStats.lapsedCount = (currentSessionStats.lapsedCount || 0) + 1;
    }
    if (!currentSessionStats.reviewedCards) currentSessionStats.reviewedCards = [];
    currentSessionStats.reviewedCards.push(currentCard);

    if (rating === 1) { 
        if (currentCard.state === 2) {
            currentCard.state = 3; 
            currentCard.is_anchored = true;
        }
        currentCard.lapses = (currentCard.lapses || 0) + 1;
        if (currentCard.lapses >= 4) {
            currentCard.is_leech = true;
        }
        const copy = { ...currentCard, _intra_relearn: true };
        const remainingCount = cardsQueue.length - (currentIndex + 1);
        if (remainingCount >= 4) {
            // Вставляем через 3-4 карточки внутри сессии
            const offset = 3 + Math.floor(Math.random() * 2);
            const insertIndex = currentIndex + 1 + offset;
            cardsQueue.splice(insertIndex, 0, copy);
        } else {
            cardsQueue.push(copy);
        }
    }

    currentIndex++;
    recalculateQueueCounters(); 
    renderCurrentCard();

    // Письменный ответ: сообщаем формат и оценку проверяющего (для подстройки доли и сверки самооценки)
    const openMeta = window.__openMeta || {};
    window.__openMeta = null;
    window.queueAnswer({
        card_id: payloadCardId,
        rating: rating,
        response_time: responseTimeMs,
        has_association: hasAssoc,
        is_cram: currentSessionMode === 'cram',
        answer_format: openMeta.answer_format || 'flip',
        ...(openMeta.auto_score != null ? { auto_score: openMeta.auto_score } : {})
    });
};

function submitCardRating(rating) {
    return window.submitCardRating(rating);
}

if (document.getElementById('action-buttons')) {
    document.getElementById('action-buttons').addEventListener('click', (e) => {
        const targetButton = e.target.closest('button'); 
        if (!targetButton) return;
        e.stopPropagation(); 
        const rating = parseInt(targetButton.getAttribute('data-rating'));
        if (rating && typeof window.submitCardRating === 'function') {
            window.submitCardRating(rating);
        }
    });
}

async function updateGlobalBadges() {
    try {
        const data = await apiGetJson(`/api/stats/dashboard?subject=${encodeURIComponent(currentSubject)}`, { ttl: 10000 });
        if (!data || typeof data !== 'object') return;
        window.surveyCompletedToday = data.survey_completed || false;
        window.isExperimentParticipant = !!data.is_experiment_participant;
        
        const totalCards = (data.cards_new || 0) + (data.cards_learning || 0) + (data.cards_review || 0);
        const dueCount = (Array.isArray(cardsQueue) ? cardsQueue.length : 0) - currentIndex;
        
        // Если опрос сегодня пройден, и очредь пуста/завершена, скрываем его
        if (window.surveyCompletedToday && (cardsQueue.length === 0 || currentIndex >= cardsQueue.length)) {
            const surveyContainer = document.getElementById('survey-container');
            if (surveyContainer) surveyContainer.classList.add('hidden');
            if (cardText) {
                cardText.classList.remove('hidden');
                cardText.textContent = "Очередь пуста";
            }
            if (cardSecondaryText) cardSecondaryText.textContent = "";
            if (cardMainText) cardMainText.textContent = "Все задачи решены. Опрос завершен.";
            if (cardCounter) cardCounter.textContent = "";
            if (progressFill) progressFill.style.width = "100%";
        }
        
        renderTopCounters();
        renderSessionStarterButtons(data);
        if (typeof refreshPathRunButton === 'function') refreshPathRunButton();
        
        // Меню: число только там, где оно зовёт к действию — повторения, которые пора сделать
        const learnBadge = document.getElementById('nav-badge-train');
        if (learnBadge) learnBadge.textContent = dueCount > 0 ? (dueCount > 99 ? '99+' : String(dueCount)) : '';
    } catch (e) { console.error("Ошибка расчета бэйджей:", e); }
}

// Ручные режимы на стартовом экране — мелкие плитки под главной кнопкой. Цвет только у сигнала
// «есть долги по повторению»; у предметов «Пути знаний» нет «Учить новое» — новое приходит уроками.
function setStarterTile(btn, badge, value, { hot = false, dim = false } = {}) {
    if (!btn || !badge) return;
    badge.textContent = value ? String(value) : '';
    badge.className = `starter-tile-badge${hot ? ' starter-tile-badge-hot' : ''}`;
    // Недоступная плитка не висит серой: её просто нет, пока ей нечем заняться
    btn.classList.toggle('hidden', dim);
}

function renderSessionStarterButtons(data) {
    if (!data) return;
    const btnNew = document.getElementById('btn-session-new');
    const btnNewText = document.getElementById('btn-session-new-text');

    // 1. Повторение (due_reviews_now: REV просроченные + LRN)
    const dueCount = data.due_reviews_now !== undefined ? data.due_reviews_now : (data.cards_learning + data.cards_review);
    setStarterTile(document.getElementById('btn-session-review'), document.getElementById('btn-session-review-badge'),
        dueCount, { hot: dueCount > 0, dim: dueCount <= 0 });

    // 2. Учить новое — только для колод без «Пути знаний»
    window.pathDayPlan = data.path_day || null;
    if (!window.pathDayPlan && currentSubject === 'all' && typeof getActiveDeckSubject === 'function') {
        loadTopicButtonPlan(getActiveDeckSubject());
    }
    if (btnNew) btnNew.classList.toggle('hidden', !!window.pathDayPlan);
    if (btnNew && !window.pathDayPlan) {
        btnNew.classList.remove('hidden');
        const newRemaining = data.new_remaining_today !== undefined ? data.new_remaining_today : (data.cards_new || 0);
        const totalNew = (data.cards_new !== undefined) ? data.cards_new : (data.unlearned_in_deck || 0);
        if (btnNewText) btnNewText.textContent = newRemaining > 0 || !totalNew ? 'Учить новое' : 'Учить ещё';
        setStarterTile(btnNew, document.getElementById('btn-session-new-badge'),
            newRemaining > 0 ? newRemaining : (totalNew ? `+${totalNew}` : ''), { dim: !totalNew });
    }

    // 3. Штурм (сложные карточки со всех предметов без влияния на fsrs)
    const cramAvailable = data.cards_cram_available !== undefined
        ? data.cards_cram_available
        : (data.cards_learning + data.cards_review);
    setStarterTile(document.getElementById('btn-session-cram'), document.getElementById('btn-session-cram-badge'),
        cramAvailable, { dim: cramAvailable <= 0 });

    // 4. Практика собирается только из выученного: пока выученного нет, плитки нет
    const practiceTile = document.getElementById('starter-practice-tile');
    if (practiceTile) practiceTile.classList.toggle('hidden', cramAvailable <= 0 && !practiceTile.querySelector('.starter-tile-badge-ok'));
    if (typeof syncStarterTiles === 'function') syncStarterTiles();
}

// «Все предметы»: путь берём из активной колоды — как и главная кнопка
async function loadTopicButtonPlan(subject) {
    if (!subject || subject === 'all') return;
    try {
        const res = await apiFetch(`/api/path/${encodeURIComponent(subject)}/day`);
        if (!res.ok) return;
        const plan = await res.json();
        if (!plan.is_path || currentSubject !== 'all') return;
        window.pathDayPlan = plan;
        const btn = document.getElementById('btn-session-new');
        if (btn) btn.classList.add('hidden');
    } catch (_) { /* останется обычная плитка */ }
}

window.switchTab = function(targetTab) {
    if (!targetTab) return;
    currentTab = targetTab;
    // Ушли с экрана учёбы (например, кнопкой загрузки) — шапка и меню должны вернуться
    if (targetTab !== 'train') setCardSessionMode(false);
    
    if (typeof body !== 'undefined' && body) {
        if (targetTab !== 'train') {
            body.classList.remove('focus-active');
        }
    }

    const focusToggleBtn = document.getElementById('focus-toggle');
    if (focusToggleBtn) {
        if (targetTab === 'train') {
            focusToggleBtn.classList.remove('hidden');
        } else {
            focusToggleBtn.classList.add('hidden');
        }
    }
    
    const navButtons = document.querySelectorAll('.nav-link');
    navButtons.forEach(b => { 
        if (b.getAttribute('data-tab') === targetTab) {
            b.classList.remove('text-outline'); 
            b.classList.add('text-primary'); 
        } else {
            b.classList.remove('text-primary'); 
            b.classList.add('text-outline'); 
        }
    });
    
    document.querySelectorAll('.app-screen').forEach(screen => { 
        screen.classList.add('hidden'); 
        screen.classList.remove('flex-1', 'flex', 'flex-col'); 
    });
    
    const targetScreen = document.getElementById(`screen-${targetTab}`);
    if (targetScreen) {
        targetScreen.classList.remove('hidden');
        targetScreen.classList.add('flex-1', 'flex', 'flex-col'); 
    }
    
    try {
        if (targetTab === 'data' && typeof loadDataTab === 'function') loadDataTab(); 
        if (targetTab === 'stats' && typeof loadStatsTab === 'function') loadStatsTab(); 
        if ((targetTab === 'config' || targetTab === 'upload') && typeof loadConfigTab === 'function') loadConfigTab();
    } catch (tabSwitchErr) {
        console.error("[Tab Content Load Error]", tabSwitchErr);
    }
};

function initNavigation() {
    const navButtons = document.querySelectorAll('.nav-link');
    navButtons.forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault(); 
            const targetTab = btn.getAttribute('data-tab'); 
            if (targetTab && typeof window.switchTab === 'function') {
                window.switchTab(targetTab);
            }
        });
    });
}

async function loadDataTab() {
    const container = document.getElementById('data-container'); 
    if (container) container.innerHTML = '<div class="text-sm font-mono text-outline py-md text-center">Загрузка архива...</div>';
    try {
        const res = await apiFetch(`/api/data/cards?subject=${currentSubject}`); 
        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || `HTTP ${res.status}`);
        }
        const data = await res.json();
        localCardsArchive = Array.isArray(data.cards) ? data.cards : []; 
        renderFilteredArchiveDOM();
    } catch (e) { 
        console.error("[Archive Load Error]", e);
        if (container) {
            container.innerHTML = `
                <div class="flex flex-col items-center justify-center py-lg text-center gap-2 font-mono">
                    <div class="text-xs text-error font-bold">${escapeHTML(e.message || 'Ошибка загрузки архива')}</div>
                    <button onclick="loadDataTab()" class="mt-2 px-3 py-1.5 border border-primary text-primary text-xs rounded-xl hover:bg-primary/10 transition-colors uppercase font-bold">
                        Повторить попытку
                    </button>
                </div>
            `;
        }
    }
}

// ---- Поиск по архиву: все слова запроса должны встретиться (в любом поле), фраза в кавычках — подряд.
// Слова от 6 букв ищутся без последних двух («судьи» найдёт «судья», «судей»): грубый, но быстрый учёт окончаний.
let currentDataQuery = '';
let archiveSearchTimer = null;

function normalizeSearchText(s) {
    return String(s || '').toLowerCase().replace(/ё/g, 'е');
}

function parseSearchQuery(raw) {
    const q = normalizeSearchText(raw).trim();
    const terms = [];
    const phrase = /"([^"]+)"|«([^»]+)»|(\S+)/g;
    let m;
    while ((m = phrase.exec(q)) !== null) {
        const quoted = m[1] || m[2];
        if (quoted) terms.push({ text: quoted.trim(), exact: true });
        else terms.push({ text: m[3].replace(/["«»]/g, ''), exact: false });
    }
    return terms.filter(t => t.text).map(t => ({
        text: t.exact || t.text.length < 6 ? t.text : t.text.slice(0, t.text.length - 2),
        exact: t.exact
    }));
}

function cardSearchFields(c) {
    const m = c.mnemonic && typeof c.mnemonic === 'object' ? `${c.mnemonic.keyword || ''} ${c.mnemonic.verbal_cue || ''}` : (c.mnemonic || '');
    return {
        text: normalizeSearchText(formatClozePlain(c.text)),
        translation: normalizeSearchText(window.stripBlurMarkup(c.translation)),
        secondary: normalizeSearchText(c.secondary_text),
        example: normalizeSearchText(c.example),
        mnemonic: normalizeSearchText(m)
    };
}

const SEARCH_LETTER = /[\p{L}\d]/u;

// Индексы вхождений слова, которые начинаются с границы слова (а не из середины другого слова)
function findTermIndexes(norm, term) {
    const out = [];
    if (!term) return out;
    let from = 0, i;
    while ((i = norm.indexOf(term, from)) !== -1) {
        if (i === 0 || !SEARCH_LETTER.test(norm[i - 1])) out.push(i);
        from = i + 1;
    }
    return out;
}

function cardMatchesQuery(c, terms) {
    if (!terms.length) return true;
    const f = cardSearchFields(c);
    const hay = `${f.text} ${f.translation} ${f.secondary} ${f.example} ${f.mnemonic}`;
    return terms.every(t => findTermIndexes(hay, t.text).length > 0);
}

function highlightMatches(text, terms) {
    const raw = String(text || '');
    if (!terms.length) return escapeHTML(raw);
    const norm = normalizeSearchText(raw);                 // та же длина: ё→е и lower не меняют число символов
    const spans = [];
    terms.forEach(t => {
        findTermIndexes(norm, t.text).forEach(i => spans.push([i, i + t.text.length]));
    });
    if (!spans.length) return escapeHTML(raw);
    spans.sort((a, b) => a[0] - b[0]);
    let out = '', pos = 0;
    spans.forEach(([a, b]) => {
        if (a < pos) a = pos;
        if (b <= a) return;
        out += escapeHTML(raw.slice(pos, a)) + '<mark class="archive-mark">' + escapeHTML(raw.slice(a, b)) + '</mark>';
        pos = b;
    });
    return out + escapeHTML(raw.slice(pos));
}

window.onArchiveSearchInput = function(value) {
    clearTimeout(archiveSearchTimer);
    archiveSearchTimer = setTimeout(() => {
        currentDataQuery = value || '';
        const clear = document.getElementById('archive-search-clear');
        if (clear) clear.classList.toggle('hidden', !currentDataQuery);
        renderFilteredArchiveDOM();
    }, 150);
};

window.clearArchiveSearch = function() {
    const input = document.getElementById('archive-search-input');
    if (input) input.value = '';
    currentDataQuery = '';
    const clear = document.getElementById('archive-search-clear');
    if (clear) clear.classList.add('hidden');
    renderFilteredArchiveDOM();
};

function initArchiveFilters() {
    const filterButtons = document.querySelectorAll('#archive-filter-bar button');
    filterButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            filterButtons.forEach(b => b.classList.remove('archive-filter-on'));
            btn.classList.add('archive-filter-on');
            currentDataFilter = btn.getAttribute('data-filter'); 
            renderFilteredArchiveDOM();
        });
    });
}

// РЕНДЕРИНГ СТРОКИ АРХИВА С ДОБАВЛЕНИЕМ КНОПКИ МИГРАЦИИ, РЕДАКТИРОВАНИЯ И ЧЕКБОКСОВ
function renderFilteredArchiveDOM() {
    const container = document.getElementById('data-container');
    if (!container) return;
    const cards = Array.isArray(localCardsArchive) ? localCardsArchive : [];
    const terms = parseSearchQuery(currentDataQuery);
    const filtered = cards.filter(c => {
        if (!c) return false;
        if (!cardMatchesQuery(c, terms)) return false;
        if (currentDataFilter === 'all') return true; 
        if (currentDataFilter === 'new') return c.state === 0; 
        if (currentDataFilter === 'review') return c.state > 0; 
        if (currentDataFilter === 'star' || currentDataFilter === 'flash') return (c.marks || []).includes(currentDataFilter);
        return true;
    });
    
    const totalCount = cards.length;
    const filteredCount = filtered.length;
    const countBadge = document.getElementById('archive-count');
    if (countBadge) {
        countBadge.innerText = filteredCount === totalCount ? `${totalCount}` : `${filteredCount} из ${totalCount}`;
    }
    
    if (filtered.length === 0) { 
        container.innerHTML = `<div class="archive-empty">${terms.length ? 'Ничего не найдено' : (totalCount ? 'Здесь пусто' : 'Карточек пока нет. Добавьте материал — список предметов вверху → «+ Добавить материал».')}</div>`; 
        return; 
    }
    
    container.innerHTML = filtered.map(c => {
        const labels = ['новая', 'учу', 'повтор', 'заново'];
        const hitInExample = terms.length && c.example && cardMatchesQuery({ text: '', translation: '', secondary_text: '', example: c.example }, terms);
        return `
            <div class="archive-row cursor-pointer" id="archive-row-${c.id}" data-card-id="${c.id}"
                 onmousedown="startPress(event, ${c.id})"
                 onmouseup="cancelPress()"
                 onmouseleave="cancelPress()"
                 ontouchstart="startPress(event, ${c.id})"
                 ontouchend="cancelPress()"
                 ontouchmove="cancelPress()"
                 onclick="onRowClick(event, ${c.id})">
                <input type="checkbox" class="card-checkbox hidden rounded-md border-neutral-300 dark:border-neutral-700 text-primary focus:ring-0" data-card-id="${c.id}" onchange="onCardCheckboxChange(event)">
                <div class="archive-row-body">
                    <div class="archive-row-q">${highlightMatches(formatClozePlain(c.text), terms)}</div>
                    <div class="archive-row-a">${highlightMatches(window.stripBlurMarkup(c.translation), terms)}</div>
                    ${hitInExample ? `<div class="archive-hit-line">в примере: ${highlightMatches(c.example, terms)}</div>` : ''}
                </div>
                ${(c.marks || []).map(k => markPillHTML(k)).join('')}
                <span class="archive-row-state">${labels[c.state] || 'новая'}</span>
            </div>
        `;
    }).join('');

    const cbStyle = isSelectionMode ? 'block' : 'none';
    document.querySelectorAll('.card-checkbox').forEach(cb => cb.style.display = cbStyle);
}

// АСИНХРОННЫЙ ПЕРЕНОС КАРТОЧКИ МЕЖДУ ПРЕДМЕТАМИ
async function requestMoveCard(cardId) {
    if (window.isExperimentPhase1) {
        alert("Перенос карточек заблокирован на время Фазы 1 эксперимента.");
        return;
    }
    const selector = document.getElementById('subject-selector');
    if (!selector) return;

    const options = Array.from(selector.options)
        .map(opt => opt.value)
        .filter(val => val !== 'all' && val !== currentSubject && !isServiceSubjectOption(val));

    if (options.length === 0) {
        alert("Нет других доступных предметов для переноса карточки.");
        return;
    }

    const promptMessage = `Введите код предмета для переноса карточки.\nДоступные дисциплины:\n${options.map(o => `- ${o}`).join('\n')}`;
    const targetSubject = prompt(promptMessage);
    
    if (!targetSubject) return; 
    const cleanTarget = window.normalizeSubjectName(targetSubject);

    if (!options.includes(cleanTarget)) {
        alert("Указан неверный или несуществующий код предмета.");
        return;
    }

    try {
        const response = await apiFetch(`/api/management/cards/${cardId}/move`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target_subject: cleanTarget })
        });

        if (response.ok) {
            localCardsArchive = localCardsArchive.filter(c => c.id !== cardId);
            const row = document.getElementById(`archive-row-${cardId}`);
            if (row) row.remove();
            updateGlobalBadges();
        } else {
            alert("Ошибка сервера при переносе карточки.");
        }
    } catch (e) {
        console.error("Критический сбой переноса:", e);
        alert("Сбой сети при переносе карточки.");
    }
}

async function requestDeleteCard(cardId) {
    if (window.isExperimentPhase1) {
        alert("Удаление карточек заблокировано на время Фазы 1 эксперимента.");
        return;
    }
    if (!confirm("Удалить эту карточку навсегда?")) return;
    try {
        const response = await apiFetch(`/api/management/cards/${cardId}`, { method: 'DELETE' });
        if (response.ok) {
            localCardsArchive = localCardsArchive.filter(c => c.id !== cardId);
            const row = document.getElementById(`archive-row-${cardId}`); if (row) row.remove();
            updateGlobalBadges();
        }
    } catch (e) { console.error("Сбой удаления карточки:", e); }
}

function renderMaturity(matData) {
    if (!matData) return;
    const f = matData.fragile || 0;
    const d = matData.developing || 0;
    const m = matData.mature || 0;
    const mast = matData.mastered || 0;
    const total = f + d + m + mast;
    
    const setSeg = (id, count) => {
        const el = document.getElementById(id);
        if (el) {
            const pct = total > 0 ? (count / total) * 100 : 0;
            el.style.width = `${pct}%`;
        }
    };
    setSeg('mat-seg-fragile', f);
    setSeg('mat-seg-dev', d);
    setSeg('mat-seg-mature', m);
    setSeg('mat-seg-mastered', mast);
    
    const setCnt = (id, count) => {
        const el = document.getElementById(id);
        if (el) {
            const pct = total > 0 ? Math.round((count / total) * 100) : 0;
            el.textContent = `${count} (${pct}%)`;
        }
    };
    setCnt('mat-cnt-fragile', f);
    setCnt('mat-cnt-dev', d);
    setCnt('mat-cnt-mature', m);
    setCnt('mat-cnt-mastered', mast);
}

function renderHeatmap(heatmapData) {
    const grid = document.getElementById('heatmap-grid');
    const totalLabel = document.getElementById('heatmap-total-label');
    if (!grid) return;
    
    grid.innerHTML = '';
    const hData = heatmapData || {};
    const now = new Date();
    let totalReviews60d = 0;
    
    // Генерируем даты за последние 60 дней в хронологическом порядке
    const days = [];
    for (let i = 59; i >= 0; i--) {
        const d = new Date(now);
        d.setDate(d.getDate() - i);
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const dateKey = `${yyyy}-${mm}-${dd}`;
        const count = hData[dateKey] || 0;
        totalReviews60d += count;
        days.push({ dateKey, count });
    }
    
    if (totalLabel) {
        totalLabel.textContent = `${totalReviews60d} повторений`;
    }
    
    days.forEach(day => {
        const cell = document.createElement('div');
        let bgClass = 'bg-neutral-200 dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-700';
        if (day.count > 0 && day.count <= 4) {
            bgClass = 'bg-emerald-300 dark:bg-emerald-900/80';
        } else if (day.count > 4 && day.count <= 14) {
            bgClass = 'bg-emerald-500 dark:bg-emerald-600';
        } else if (day.count > 14) {
            bgClass = 'bg-emerald-700 dark:bg-emerald-400';
        }
        cell.className = `w-3 h-3 rounded-xs transition-transform hover:scale-125 cursor-pointer ${bgClass}`;
        cell.title = `${day.dateKey}: ${day.count} повторений`;
        grid.appendChild(cell);
    });
}

// «Осталось учить»: новые карточки, срок при дневном лимите и (для путей знаний) сколько тем освоено
async function renderRemainingToLearn(data) {
    const left = data.cards_new || 0;
    const limit = Math.max(1, data.daily_new_limit || 10);
    const days = Math.ceil(left / limit);
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    // Пустой аккаунт — не «Всё изучено»: изучать пока просто нечего
    const total = data.total_cards || 0;
    const inProgress = (data.cards_learning || 0);
    set('stats-left-cards', left
        ? `${left} ${left % 10 === 1 && left % 100 !== 11 ? 'карточка' : (left % 10 >= 2 && left % 10 <= 4 && (left % 100 < 12 || left % 100 > 14) ? 'карточки' : 'карточек')}`
        : (!total ? 'Пока пусто' : (inProgress ? 'Новых нет' : 'Всё изучено')));
    set('stats-left-days', left
        ? `≈ ${days} дн. при лимите ${limit}/день`
        : (!total ? 'загрузите учебник или конспект — появятся карточки'
            : (inProgress ? `${inProgress} в изучении — закрепятся в повторениях` : 'новых карточек не осталось')));
    const row = document.getElementById('stats-left-topics-row');
    const subject = currentSubject !== 'all' ? currentSubject : (typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : '');
    if (row) row.classList.add('hidden');
    if (!subject || subject === 'all') return;
    try {
        const res = await apiFetch(`/api/path/${encodeURIComponent(subject)}`);
        if (!res.ok) return;
        const path = await res.json();
        const nodes = path.nodes || [];
        if (!nodes.length) return;
        const mastered = nodes.filter(n => n.status === 'mastered').length;
        set('stats-left-topics', `${mastered} из ${nodes.length}`);
        const bar = document.getElementById('stats-left-topics-bar');
        if (bar) bar.style.width = `${Math.round(100 * mastered / nodes.length)}%`;
        if (row) row.classList.remove('hidden');
        if (path.plan && path.plan.new_cards_left > 0) {
            set('stats-left-cards', `${path.plan.new_cards_left} карт.`);
            set('stats-left-days', `≈ ${path.plan.days_left} дн. при лимите ${path.plan.daily_limit}/день`);
        }
    } catch (_) { /* счётчик тем не критичен */ }
}

async function loadStatsTab() {
    try {
        const res = await apiFetch(`/api/stats/dashboard?subject=${currentSubject}`); 
        const data = await res.json();
        const elNew = document.getElementById('stat-new');
        const elLrn = document.getElementById('stat-learning');
        const elRev = document.getElementById('stat-review');
        const elPrg = document.getElementById('stat-progress');
        const elRet = document.getElementById('stat-retention');
        const elStr = document.getElementById('stat-streak');

        if (elNew) elNew.innerText = data.cards_new;
        if (elLrn) elLrn.innerText = data.cards_learning;
        if (elRev) elRev.innerText = data.cards_review;
        if (elPrg) elPrg.innerText = percentText(data.progress_percent);
        if (elRet) elRet.innerText = percentText(data.retention_rate_30d);
        if (elStr) {
            const n = data.streak_days || 0;
            elStr.innerText = `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'день' : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'дня' : 'дней')}`;
        }
        
        renderRemainingToLearn(data);
        if (data.maturity) renderMaturity(data.maturity);
        if (data.heatmap) renderHeatmap(data.heatmap);

        const titleContainer = document.getElementById('breakdown-title'); 
        const listContainer = document.getElementById('breakdown-list');
        if (titleContainer) {
            titleContainer.innerText = currentSubject === 'all' ? "--- ПРОГРЕСС ПО ПРЕДМЕТАМ ---" : "--- РАЗДЕЛЫ ПРЕДМЕТА ---";
        }
        if (!data.breakdown || data.breakdown.length === 0) { 
            if (listContainer) listContainer.innerHTML = '<div class="text-xs text-outline py-2 text-center">Нет данных по разделам</div>'; 
            return; 
        }
        
        if (listContainer) {
            listContainer.innerHTML = data.breakdown.map(item => {
                const pct = Math.min(100, Math.max(0, item.progress || 0));
                return `
                    <div class="flex flex-col p-3 mb-2 font-mono text-xs gap-2 bg-neutral-50 dark:bg-neutral-900/40 rounded-xl border border-neutral-200/60 dark:border-neutral-800/60">
                        <div class="flex justify-between items-center w-full">
                            <span class="text-on-surface font-bold uppercase truncate max-w-[75%]">${escapeHTML(item.label)}</span>
                            <span class="font-bold text-primary font-mono text-[11px]">${pct}%</span>
                        </div>
                        <div class="w-full h-1.5 bg-neutral-200 dark:bg-neutral-800 rounded-full overflow-hidden">
                            <div class="bg-primary h-full rounded-full transition-all duration-300" style="width: ${pct}%"></div>
                        </div>
                    </div>
                `;
            }).join('');
        }
    } catch (e) { console.error("Ошибка дашборда статистики:", e); }
}

// Тариф и квоты: строка видна, только если владелец включил квоты
async function refreshPlanUsage() {
    const box = document.getElementById('plan-usage');
    if (!box) return;
    try {
        const res = await apiFetch('/api/usage');
        if (!res.ok) return;
        const u = await res.json();
        box.classList.toggle('hidden', !u.enabled);
        if (!u.enabled) return;
        const name = u.plan === 'paid' ? 'Платный' : 'Бесплатный';
        const queue = u.limits.instant ? '' : ' · материалы идут в ночную очередь со скидкой';
        box.textContent = `${name} тариф · материалов в этом месяце: ${u.usage.books_this_month} из ${u.limits.books_per_month} (до ${Math.round(u.limits.book_chars / 1000)} тыс. знаков каждый)${queue}`;
    } catch (_) { /* строка не критична */ }
}

// --- Свой ключ ИИ (BYOK): нарезка за счёт пользователя, без очереди до часов скидки. Ключ сервер возвращает только маской ---
async function loadAiKeyStatus() {
    const box = document.getElementById('ai-key-card');
    if (!box) return;
    try {
        const res = await apiFetch('/api/config/ai-key');
        if (!res.ok) return;
        renderAiKeyStatus(await res.json());
    } catch (_) { /* блок не критичен */ }
}

function renderAiKeyStatus(st) {
    const box = document.getElementById('ai-key-card');
    if (!box) return;
    box.classList.toggle('hidden', !st.enabled);
    const status = document.getElementById('ai-key-status');
    const del = document.getElementById('btn-ai-key-delete');
    if (status) {
        status.textContent = st.has_key
            ? `Ключ сохранён: ${st.masked}${st.model ? ' · ' + st.model : ''}. Материалы режутся сразу и за ваш счёт.`
            : (st.needs_reentry ? 'Ключ нужно ввести заново.' : 'Ключ не задан: материалы режутся за счёт сервиса в часы скидки.');
    }
    if (del) del.classList.toggle('hidden', !st.has_key);
}

window.saveAiKey = async function() {
    const keyEl = document.getElementById('ai-key-input');
    const urlEl = document.getElementById('ai-key-base-url');
    const modelEl = document.getElementById('ai-key-model');
    const btn = document.getElementById('btn-ai-key-save');
    const apiKey = keyEl ? keyEl.value.trim() : '';
    if (!apiKey) { alert('Вставьте ключ API.'); return; }
    if (btn) { btn.disabled = true; btn.textContent = 'Проверяю ключ…'; }
    try {
        const res = await apiFetch('/api/config/ai-key', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ api_key: apiKey, base_url: urlEl ? urlEl.value.trim() : '', model: modelEl ? modelEl.value.trim() : '' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { alert('Ключ не сохранён: ' + apiErrorText(data, 'ошибка проверки')); return; }
        if (keyEl) keyEl.value = '';
        renderAiKeyStatus(data);
        if (typeof loadConfigTab === 'function') loadConfigTab();
    } catch (_) {
        alert('Сбой сети при проверке ключа.');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Проверить и сохранить'; }
    }
};

window.deleteAiKey = async function() {
    if (!confirm('Удалить свой ключ ИИ? Материалы снова будут нарезаться за счёт сервиса в часы скидки.')) return;
    try {
        const res = await apiFetch('/api/config/ai-key', { method: 'DELETE' });
        if (res.ok) renderAiKeyStatus(await res.json());
        if (typeof loadConfigTab === 'function') loadConfigTab();
    } catch (_) { alert('Сбой сети.'); }
};

async function loadConfigTab() {
    refreshPlanUsage();
    loadAiKeyStatus();
    restoreImportNightMode();
    try {
        const subjLabel = document.getElementById('config-subject-label');
        if (subjLabel) subjLabel.innerText = currentSubject === 'all' ? 'все предметы' : subjectLabel(currentSubject);

        const res = await apiFetch(`/api/config?subject=${currentSubject}`);
        const data = await res.json();

        window.isExperimentPhase1 = Boolean(data && data.is_experiment_locked);
        applyImportSchedule(data);
        renderNotifySettings(data.notify_mode, data.notify_hour);

        // Индикатор Фазы 1 эксперимента в заголовке
        const phaseBadge = document.getElementById('config-phase-badge');
        if (phaseBadge) {
            if (window.isExperimentPhase1) phaseBadge.classList.remove('hidden');
            else phaseBadge.classList.add('hidden');
        }

        // Блокировка нарезки материалов
        const lockBanner = document.getElementById('experiment-phase1-lock-banner');
        const slicingControls = document.getElementById('slicing-controls-container');
        if (window.isExperimentPhase1) {
            if (lockBanner) lockBanner.classList.remove('hidden');
            if (slicingControls) slicingControls.classList.add('hidden');
        } else {
            if (lockBanner) lockBanner.classList.add('hidden');
            if (slicingControls) slicingControls.classList.remove('hidden');
        }

        const shareSubBtn = document.getElementById('btn-share-subject');
        if (shareSubBtn) {
            if (currentSubject === 'all') shareSubBtn.classList.add('hidden');
            else shareSubBtn.classList.remove('hidden');
        }
        const deleteSubBtn = document.getElementById('btn-delete-subject');
        if (deleteSubBtn) {
            if (currentSubject === 'all' || window.isExperimentPhase1) deleteSubBtn.classList.add('hidden');
            else deleteSubBtn.classList.remove('hidden');
        }
        const renameSubBtn = document.getElementById('btn-rename-subject');
        if (renameSubBtn) {
            if (currentSubject === 'all' || window.isExperimentPhase1) renameSubBtn.classList.add('hidden');
            else renameSubBtn.classList.remove('hidden');
        }
        const presetContainer = document.getElementById('config-presets-container');
        const presetNotice = document.getElementById('config-presets-notice');
        if (currentSubject === 'all' && !window.isExperimentPhase1) {
            if (presetContainer) presetContainer.classList.add('hidden');
            if (presetNotice) presetNotice.classList.remove('hidden');
        } else {
            if (presetContainer) presetContainer.classList.remove('hidden');
            if (presetNotice) presetNotice.classList.add('hidden');
            renderPresetButtonsDOM(data.daily_limit);
        }
    } catch (e) { console.error("Ошибка загрузки конфига:", e); }
}

function renderPresetButtonsDOM(activeLimit) {
    [10, 20, 30, 10000].forEach(val => {
        const btn = document.getElementById(`btn-preset-${val}`);
        if (!btn) return;
        const locked = !!window.isExperimentPhase1;
        const on = locked ? val === 10 : val === activeLimit;
        btn.classList.toggle('cfg-option-on', on);
        btn.classList.toggle('cfg-option-locked', locked && !on);
        btn.title = locked ? 'Во время Фазы 1 эксперимента — 10 карточек в день' : '';
    });
}

// --- Напоминания: режим и час. Пустой час — «когда обычно занимаюсь» (сервер считает по истории) ---
const notifyState = { mode: 'daily', hour: null };

function renderNotifySettings(mode, hour) {
    notifyState.mode = mode || 'daily';
    notifyState.hour = hour ?? null;
    ['daily', 'rare', 'off'].forEach(m => {
        const btn = document.getElementById(`btn-notify-${m}`);
        if (btn) {
            btn.classList.toggle('cfg-option-on', m === notifyState.mode);
            btn.setAttribute('aria-pressed', String(m === notifyState.mode));
        }
    });
    const row = document.getElementById('notify-hour-row');
    if (row) row.classList.toggle('hidden', notifyState.mode === 'off');
    const sel = document.getElementById('notify-hour');
    if (!sel) return;
    if (!sel.options.length) {
        sel.add(new Option('Когда обычно занимаюсь', ''));
        for (let h = 8; h <= 21; h++) sel.add(new Option(`${h}:00`, String(h)));
    }
    sel.value = notifyState.hour === null ? '' : String(notifyState.hour);
}

async function saveNotifySettings(mode, hour) {
    const before = { ...notifyState };
    renderNotifySettings(mode, hour);
    try {
        const res = await apiFetch('/api/config/notify', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode, hour })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (_) {
        renderNotifySettings(before.mode, before.hour);
        showToast('Не удалось сохранить. Проверьте связь.', 'error');
    }
}
window.setNotifyMode = mode => saveNotifySettings(mode, notifyState.hour);
window.setNotifyHour = value => saveNotifySettings(notifyState.mode, value === '' ? null : Number(value));

async function setIntensityPreset(limit) {
    if (window.isExperimentPhase1) {
        alert("В Фазе 1 эксперимента дневной лимит зафиксирован на 10 карточек.");
        return;
    }
    renderPresetButtonsDOM(limit);
    try {
        await apiFetch(`/api/config?subject=${currentSubject}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ daily_limit: limit })
        });
        await fetchActiveSession();
    } catch (e) { console.error("Ошибка записи лимита:", e); }
}

window.toggleConfigHelp = function() {
    const content = document.getElementById('config-help-content');
    const icon = document.getElementById('config-help-icon');
    if (content && icon) {
        if (content.classList.contains('hidden')) {
            content.classList.remove('hidden'); icon.textContent = 'expand_less';
        } else {
            content.classList.add('hidden'); icon.textContent = 'expand_more';
        }
    }
}

window.onImportSubjectChange = function(event) {
    const val = event.target.value;
    const newSubInput = document.getElementById('import-new-subject-input');
    const tipEl = document.getElementById('subject-status-tip');
    if (val === '__new__') {
        if (newSubInput) {
            newSubInput.classList.remove('hidden');
            newSubInput.focus();
        }
        if (tipEl) tipEl.textContent = 'Новый предмет';
    } else {
        if (newSubInput) {
            newSubInput.classList.add('hidden');
            newSubInput.value = '';
        }
        if (tipEl) tipEl.textContent = val ? subjectLabel(val) : 'Выберите предмет';
    }
};

window.onStagingSubjectChange = function(event) {
    stagingSubject = window.normalizeSubjectName(event.target.value);
    const titleEl = document.getElementById('staging-topic-title');
    if (titleEl) titleEl.textContent = `${subjectLabel(stagingSubject)} · ${stagingTheme}`;
};

// Предмет не выбран и не назван — называем его по файлу или первой строке текста (на один ввод меньше до первой карточки).
// Так же поступает сервер (imports.default_subject), если предмет не пришёл
function subjectFromMaterial(name) {
    const base = String(name || '').trim().replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[_\-.=]+/g, ' ').replace(/\s+/g, ' ').trim();
    return (base.slice(0, 40).trim() || 'новый предмет').toLowerCase();
}
window.subjectFromMaterial = subjectFromMaterial;

function getSelectedImportSubject() {
    const subSel = document.getElementById('import-target-subject');
    if (!subSel) return '';
    let targetSubject = subSel.value;
    if (targetSubject === '__new__') {
        const newSubInp = document.getElementById('import-new-subject-input');
        targetSubject = newSubInp ? newSubInp.value.trim() : '';
    }
    return window.normalizeSubjectName(targetSubject);
}

async function loadDynamicSubjects() {
    try {
        let subjects = [];
        try {
            const res = await apiFetch('/api/subjects');
            if (res.ok) {
                const serverSubs = await res.json();
                if (Array.isArray(serverSubs)) {
                    subjects = serverSubs;
                    // Ответ сервера получен: стартовый экран по нему отличает нового пользователя (предметов нет).
                    // Кэш при сбое сети этот флаг не ставит — приветствие новичка не покажется старому пользователю
                    window.knownSubjectsLoaded = true;
                    localStorage.setItem('grinder_cached_subjects', JSON.stringify(subjects));
                }
            }
        } catch (netErr) {
            console.warn("Сбой сети при запросе предметов, пробуем локальный кэш:", netErr);
            const cached = localStorage.getItem('grinder_cached_subjects');
            if (cached) {
                try { subjects = JSON.parse(cached); } catch (e) {}
            }
        }

        if (!subjects || !Array.isArray(subjects)) {
            subjects = [];
        }
        const subjectNames = {};      // названия предметов — ровно как ввёл пользователь
        window.knownSubjectsCount = subjects.length;
        // Пока предметов нет, «Карточки», «Статистика» и выбор предмета пусты — новичку их не показываем
        document.body.classList.toggle('is-newbie', !!window.knownSubjectsLoaded && !subjects.length);

        // 1. Селекторы фильтрации карточек/тренировок
        const getSubSlug = (sub) => typeof sub === 'string' ? sub : (sub?.slug || sub?.name || String(sub || ''));
        const selectors = document.querySelectorAll('#subject-selector');
        selectors.forEach(sel => {
            sel.innerHTML = '<option value="all">Все предметы</option>';
            subjects.forEach(sub => {
                const subStr = getSubSlug(sub);
                const option = document.createElement('option'); 
                option.value = subStr;
                option.textContent = subjectNames[subStr] || subjectLabel(subStr);
                sel.appendChild(option);
            });
            // Вход в загрузку без отдельной кнопки: последний пункт списка предметов
            const addOpt = document.createElement('option');
            addOpt.value = ADD_MATERIAL_OPTION;
            addOpt.textContent = '+ Добавить материал…';
            sel.appendChild(addOpt);
            if (sel.value !== currentSubject && [...sel.options].some(o => o.value === currentSubject)) sel.value = currentSubject;
        });

        // 2. Селектор целевого предмета в панели импорта
        const importSel = document.getElementById('import-target-subject');
        if (importSel) {
            const currentVal = importSel.value;
            importSel.innerHTML = '<option value="" disabled selected>Выберите предмет</option>';
            subjects.forEach(sub => {
                const subStr = getSubSlug(sub);
                const opt = document.createElement('option');
                opt.value = subStr;
                opt.textContent = subjectNames[subStr] || subjectLabel(subStr);
                importSel.appendChild(opt);
            });
            const newOpt = document.createElement('option');
            newOpt.value = '__new__';
            newOpt.textContent = '+ Новый предмет…';
            importSel.appendChild(newOpt);

            const tipEl = document.getElementById('subject-status-tip');
            const inputNew = document.getElementById('import-new-subject-input');
            const subSlugs = subjects.map(getSubSlug);
            if (currentVal && (subSlugs.includes(currentVal) || currentVal === '__new__')) {
                importSel.value = currentVal;
                if (tipEl) tipEl.textContent = currentVal === '__new__' ? 'Новый предмет' : subjectLabel(currentVal);
            } else if (currentSubject && currentSubject !== 'all' && subSlugs.includes(currentSubject)) {
                importSel.value = currentSubject;
                if (tipEl) tipEl.textContent = subjectLabel(currentSubject);
                if (inputNew) inputNew.classList.add('hidden');
            } else if (subSlugs.length > 0) {
                importSel.value = subSlugs[0];
                if (tipEl) tipEl.textContent = subjectLabel(subSlugs[0]);
                if (inputNew) inputNew.classList.add('hidden');
            } else {
                importSel.value = '__new__';
                if (inputNew) inputNew.classList.remove('hidden');
                if (tipEl) tipEl.textContent = 'Новый предмет';
            }
        }

        // 3. Селектор предмета в шапке песочницы (Staging Sandbox)
        const stagingSel = document.getElementById('staging-subject-select');
        if (stagingSel) {
            stagingSel.innerHTML = '';
            subjects.forEach(sub => {
                const subStr = getSubSlug(sub);
                const opt = document.createElement('option');
                opt.value = subStr;
                opt.textContent = subjectNames[subStr] || subjectLabel(subStr);
                stagingSel.appendChild(opt);
            });
            if (typeof stagingSubject !== 'undefined' && stagingSubject) {
                if (!subjects.includes(stagingSubject)) {
                    const opt = document.createElement('option');
                    opt.value = stagingSubject;
                    opt.textContent = subjectLabel(stagingSubject);
                    stagingSel.appendChild(opt);
                }
                stagingSel.value = stagingSubject;
            }
        }

        bindDOMPointers();
    } catch (e) { 
        console.error("Ошибка загрузки предметов:", e); 
    }
}

// --- Экран отдыха: ротация ASCII-арта. Маскотные арты — спящий кот, 4–7 строк, ≤30 знаков ---
const REST_MASCOT_ARTS = [
    `   /\\_/\\     zZ
  ( -.- )   zZ
  (  ^  )
 /|     |\\
  '-...-'`,
    `    /\\_/\\
   / - - \\   zZ
  |   ^   | zZ
   \\_____/`,
    `      *        .
   /\\_/\\    zZ
  ( -.- )  zZ
   > ^ <
  '-----'`
];
const REST_ASCII_ARTS = [...REST_MASCOT_ARTS, ...COGNITIVE_ASCII_ARTS];
const REST_ART_ROTATE_MS = 25000;

function initPomodoroEngine() {
    const sessionTimer = document.getElementById('session-timer'); const restOverlay = document.getElementById('rest-overlay');
    const restTimerDisplay = document.getElementById('rest-timer-display'); const skipRest = document.getElementById('skip-rest');
    const asciiContainer = document.getElementById('rest-ascii-art');

    // Арт меняется раз в ~25 с и никогда не повторяется подряд; под reduced-motion —
    // просто новый текст, без fade-класса
    let restArtTimer = null;
    let restArtIndex = -1;

    function showRestArt() {
        if (!REST_ASCII_ARTS.length) return;
        let idx = Math.floor(Math.random() * REST_ASCII_ARTS.length);
        if (idx === restArtIndex && REST_ASCII_ARTS.length > 1) idx = (idx + 1) % REST_ASCII_ARTS.length;
        restArtIndex = idx;
        if (!asciiContainer) return;
        asciiContainer.textContent = REST_ASCII_ARTS[idx];
        if (!prefersReducedMotion() && typeof window.restartCssAnimation === 'function') {
            window.restartCssAnimation(asciiContainer, 'rest-art-swap');
        }
    }

    function startRestArtRotation() {
        stopRestArtRotation();
        if (REST_ASCII_ARTS.length > 1) restArtTimer = setInterval(showRestArt, REST_ART_ROTATE_MS);
    }

    function stopRestArtRotation() {
        if (restArtTimer) { clearInterval(restArtTimer); restArtTimer = null; }
    }

    function formatTime(seconds) { const mins = Math.floor(seconds / 60); const secs = seconds % 60; return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`; }
    function runTimerLoop() {
        if (pomodoroInterval) clearInterval(pomodoroInterval);
        pomodoroInterval = setInterval(async () => {
            if (timeRemaining > 0) {
                timeRemaining--; 
                if (!isRestPhase) { if (sessionTimer) sessionTimer.textContent = formatTime(timeRemaining); } 
                else { if (restTimerDisplay) restTimerDisplay.textContent = formatTime(timeRemaining); }
            } else {
                if (!isRestPhase) {
                    isRestPhase = true; timeRemaining = 17 * 60; if (restTimerDisplay) restTimerDisplay.textContent = formatTime(timeRemaining);
                    showRestArt();
                    startRestArtRotation();
                    if (restOverlay) { restOverlay.classList.remove('hidden'); restOverlay.classList.add('flex'); }
                    try { await apiFetch(`/api/timer/rest?tg_id=${tgId}`, { method: 'POST' }); } catch (e) { console.error("Ошибка перерыва:", e); }
                } else {
                    isRestPhase = false; timeRemaining = 52 * 60; if (sessionTimer) sessionTimer.textContent = formatTime(timeRemaining);
                    stopRestArtRotation();
                    if (restOverlay) { restOverlay.classList.add('hidden'); restOverlay.classList.remove('flex'); }
                }
            }
        }, 1000);
    }
    // Таймер «52 минуты учёбы — 17 отдыха» виден в шапке только после запуска: застывшее «52:00» на главном экране — шум
    const showTimer = () => { const c = document.getElementById('session-timer-container'); if (c) c.classList.remove('hidden'); };
    window.startGlobalPomodoro = function() { if (isTimerRunning) return; isTimerRunning = true; showTimer(); runTimerLoop(); };
    window.syncTimerWithServer = async function() {
        try {
            const res = await apiFetch(`/api/timer/status?tg_id=${tgId}`); const data = await res.json();
            if (data.is_resting) {
                isRestPhase = true; timeRemaining = data.seconds_left; isTimerRunning = true;
                showRestArt();
                startRestArtRotation();
                if (restTimerDisplay) restTimerDisplay.textContent = formatTime(timeRemaining); 
                if (restOverlay) { restOverlay.classList.remove('hidden'); restOverlay.classList.add('flex'); }
                showTimer();
                runTimerLoop();
            }
        } catch (e) { console.error("Ошибка синхронизации времени:", e); }
    };
    if (skipRest) {
        skipRest.addEventListener('click', () => {
            isRestPhase = false; timeRemaining = 52 * 60; if (sessionTimer) sessionTimer.textContent = formatTime(timeRemaining);
            stopRestArtRotation();
            if (restOverlay) { restOverlay.classList.add('hidden'); restOverlay.classList.remove('flex'); }
        });
    }
}

let currentGranularityMode = 'atomic';
let currentVolumeLimit = 'auto';
let currentDetailDensity = 'medium';

// Глубина нарезки по выбранному пресету: сколько карточек просить у материала
function importDepth() {
    if (currentGranularityMode === 'detailed') return 'detailed';
    if (currentGranularityMode === 'blitz' || currentGranularityMode === 'cheatsheet') return 'compact';
    return 'standard';
}

window.setGranularityMode = function(mode) {
    currentGranularityMode = mode;
    ['atomic', 'detailed', 'blitz'].forEach(m => {
        const el = document.getElementById(`gran-${m}`);
        if (el) {
            if (m === mode) {
                el.className = 'border border-primary bg-primary text-on-primary py-2 px-1 text-[10px] font-bold transition-all flex flex-col items-center justify-center rounded-xl shadow-xs cursor-pointer';
            } else {
                el.className = 'border border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:border-primary hover:text-primary py-2 px-1 text-[10px] font-bold transition-all flex flex-col items-center justify-center rounded-xl shadow-xs cursor-pointer';
            }
        }
    });

    if (mode === 'detailed') {
        currentDetailDensity = 'high';
        currentVolumeLimit = 'max';
    } else if (mode === 'blitz' || mode === 'cheatsheet') {
        currentDetailDensity = 'low';
        currentVolumeLimit = 'low_5';
    } else {
        currentDetailDensity = 'medium';
        currentVolumeLimit = 'auto';
    }

    updateImportExplanation();
};

window.toggleFocusChip = function(btn, chipText) {
    const input = document.getElementById('import-custom-instruction');
    if (!input) return;
    
    const isActive = btn.classList.contains('active-chip');
    if (isActive) {
        btn.classList.remove('active-chip', 'bg-primary/15', 'border-primary', 'text-primary', 'font-bold');
        btn.classList.add('border-neutral-200', 'dark:border-neutral-700', 'text-neutral-600', 'dark:text-neutral-300');
        let current = input.value;
        current = current.replace(chipText, '').replace(/;\s*;/g, ';').replace(/^;\s*|;\s*$/g, '').trim();
        input.value = current;
    } else {
        btn.classList.add('active-chip', 'bg-primary/15', 'border-primary', 'text-primary', 'font-bold');
        btn.classList.remove('border-neutral-200', 'dark:border-neutral-700', 'text-neutral-600', 'dark:text-neutral-300');
        let current = input.value.trim();
        if (current) {
            input.value = current + '; ' + chipText;
        } else {
            input.value = chipText;
        }
    }
};

function updateImportExplanation() {
    const explEl = document.getElementById('import-mode-explanation');
    if (!explEl) return;

    if (currentGranularityMode === 'detailed') {
        explEl.textContent = 'Подробно: на 40% больше карточек и конспекта (около 700 на учебник). Для экзамена с большим числом деталей.';
    } else if (currentGranularityMode === 'blitz' || currentGranularityMode === 'cheatsheet') {
        explEl.textContent = 'Кратко: на 40% меньше карточек (около 300 на учебник), только главное. Для быстрого входа в тему.';
    } else {
        explEl.textContent = 'Стандарт: самое важное из материала, около 500 карточек на учебник; остальное попадает в «Конспект темы». Если в предмете уже есть материалы, повторов не будет: берётся только новое.';
    }
}

function isOffPeakWindow() {
    // Пик DeepSeek: пн–пт 01:00–04:00 и 06:00–10:00 UTC, всё остальное время — скидка 50%
    const now = new Date();
    const day = now.getUTCDay();
    if (day === 0 || day === 6) return true;
    const h = now.getUTCHours();
    return !((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

// Когда материал пойдёт в работу. Пока нет оплаты, сервер берёт его только в часы скидки (OFFPEAK_ONLY):
// выбирать нечего — форма одной строкой говорит, когда начнётся обработка
window.importSchedule = null;

// Начало ближайшего окна скидки по МСК — как format_offpeak_start_msk на сервере (пик заканчивается в 04:00 или 10:00 UTC)
function nextOffpeakStartMsk() {
    const h = new Date().getUTCHours();
    return h < 4 ? '07:00 по МСК' : '13:00 по МСК';
}

function importWaitsForDiscount() {
    const sch = window.importSchedule;
    return !!(sch && sch.offpeak_only && !isOffPeakWindow());
}

function applyImportSchedule(data) {
    if (data && 'offpeak_only' in data) window.importSchedule = data;
    const sch = window.importSchedule;
    const forced = !!(sch && sch.offpeak_only);
    const waits = importWaitsForDiscount();
    const hint = document.getElementById('import-drop-hint');
    if (hint) {
        hint.textContent = waits
            ? `PDF, Word, EPUB, PowerPoint. Сейчас у ИИ дорогие часы — обработка начнётся в ${nextOffpeakStartMsk()}`
            : 'PDF, Word, EPUB, PowerPoint — карточки начнут создаваться сразу';
    }
    // Выбор «сейчас / ночью» нужен только там, где правило не действует (админ, OFFPEAK_ONLY=0)
    const night = document.getElementById('import-night-label');
    if (night) night.classList.toggle('hidden', forced);
    const banner = document.getElementById('tariff-banner');
    if (banner) banner.classList.toggle('hidden', forced);
}

// Галочка «Обработать ночью» (только без правила «только в часы скидки»): выбор запоминается на этом устройстве
function importNightMode() {
    if (importWaitsForDiscount()) return true;
    const box = document.getElementById('import-night-mode');
    return !!(box && box.checked && !box.closest('.hidden'));
}
window.importNightMode = importNightMode;
window.saveImportNightMode = function(on) {
    try { localStorage.setItem('import_night_mode', on ? '1' : '0'); } catch (_) {}
};
function restoreImportNightMode() {
    const box = document.getElementById('import-night-mode');
    if (!box) return;
    try { box.checked = localStorage.getItem('import_night_mode') === '1'; } catch (_) {}
}

let cachedAiProviderInfo = null;
let lastAiProviderFetchTime = 0;

window.updateTariffBanner = async function() {
    const bannerTitle = document.getElementById('tariff-status-title');
    const bannerBadge = document.getElementById('tariff-status-badge');
    const btnDeferred = document.getElementById('btn-import-deferred');
    if (!bannerBadge) return;

    // Запрашиваем актуального ИИ-провайдера и модель с сервера (с кэшем 30 сек)
    const nowTs = Date.now();
    if (!cachedAiProviderInfo || (nowTs - lastAiProviderFetchTime > 30000)) {
        try {
            const res = await apiFetch('/api/config/ai-provider');
            if (res.ok) {
                cachedAiProviderInfo = await res.json();
                lastAiProviderFetchTime = nowTs;
            }
        } catch (e) {
            // Игнорируем сетевые сбои фонового опроса
        }
    }

    const prov = (cachedAiProviderInfo?.provider || 'deepseek').toUpperCase();
    const model = (cachedAiProviderInfo?.model || 'deepseek-flash').toUpperCase();
    const isOffPeak = isOffPeakWindow();

    const titleText = `ИИ: <span class="text-primary font-bold">${prov} (${model})</span>`;

    if (isOffPeak) {
        if (bannerTitle) bannerTitle.innerHTML = titleText;
        bannerBadge.className = "text-emerald-600 dark:text-emerald-400 font-bold font-mono animate-pulse";
        bannerBadge.textContent = "Скидка 50% сейчас";
        if (btnDeferred) {
            btnDeferred.innerHTML = `<span class="material-symbols-outlined text-[15px]">dark_mode</span><span>СКИДКА -50% (СЕЙЧАС)</span>`;
        }
    } else {
        // Пик заканчивается в 04:00 или 10:00 UTC
        const now = new Date();
        const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
        const peakEnd = utcMinutes < 240 ? 240 : 600;
        const diffMinutes = Math.max(0, peakEnd - utcMinutes);
        const h = Math.floor(diffMinutes / 60);
        const m = diffMinutes % 60;

        if (bannerTitle) bannerTitle.innerHTML = titleText;
        bannerBadge.className = "text-secondary font-bold font-mono";
        bannerBadge.textContent = `[СКИДКА 50% ЧЕРЕЗ ${h}ч ${m}м]`;
        if (btnDeferred) {
            btnDeferred.innerHTML = `<span class="material-symbols-outlined text-[15px]">dark_mode</span><span>СО СКИДКОЙ (-50%)</span>`;
        }
    }
};

window.currentStagingJobId = null;

window.discardStagingDeck = async function(targetJobId) {
    const idToDelete = targetJobId || window.currentStagingJobId;
    if (!confirm("Удалить эту колоду карточек? Это действие необратимо.")) {
        return;
    }

    try {
        if (idToDelete) {
            const res = await apiFetch(`/api/config/import/staging/job/${idToDelete}`, {
                method: 'DELETE'
            });
            const data = await res.json();
            if (!res.ok) {
                alert(data.detail || data.message || "Не удалось удалить колоду.");
                return;
            }
        }

        // Если удалялась текущая открытая колода или колода из песочницы
        if (!targetJobId || String(targetJobId) === String(window.currentStagingJobId)) {
            window.currentStagingJobId = null;
            stagingCards = [];
            approvedStagingCards = [];
            rejectedStagingCards = [];
            stagingHistory = [];
            currentStagingIndex = 0;
            if (window.location.hash && window.location.hash.includes('staging_job')) {
                try {
                    history.replaceState(null, '', window.location.pathname + window.location.search);
                } catch (e) {}
            }
            closeStagingOverlay();
        }

        if (typeof checkNightQueueStatus === 'function') {
            checkNightQueueStatus();
        }
    } catch (e) {
        console.error("Ошибка при удалении колоды из песочницы:", e);
        alert("Сбой сети при удалении колоды.");
    }
};

window.openStagingJob = async function(jobId) {
    try {
        const res = await apiFetch(`/api/config/import/staging/job/${jobId}`);
        const data = await res.json();
        if (res.ok && data.status === 'staging') {
            window.currentStagingJobId = jobId;
            startStagingSession(data);
        } else {
            alert(data.detail || data.message || "Не удалось загрузить карточки задачи.");
        }
    } catch (e) {
        console.error("Ошибка открытия песочницы для задачи:", e);
        alert("Сбой сети при загрузке карточек.");
    }
};

window.checkDeepLinkOrHash = async function() {
    let jobId = null;
    const hash = window.location.hash || '';

    // Приглашение в учебную группу: start_param вида g_<код> (один раз за запуск)
    if (typeof window.joinGroupFromStartParam === 'function') await window.joinGroupFromStartParam();

    // Вызов на дуэль: #duel_<код> из бота или start_param d_<код>
    if (typeof window.openDuelFromLink === 'function' && await window.openDuelFromLink(hash)) return;

    // Кнопка «Реже или выключить» под напоминанием
    if (/^#notify\b/i.test(hash)) {
        switchTab('config');
        const card = document.getElementById('notify-card');
        if (card) card.scrollIntoView({ block: 'start' });
        return;
    }

    // Ссылка из push «Путь знаний готов»: #path_<предмет> → сразу «Учёба» этого предмета с первым шагом пути
    // (раньше открывался граф: его нужно было закрыть и ещё выбрать предмет вверху)
    const pathMatch = hash.match(/^#path_(.+)$/i);
    if (pathMatch) {
        await window.openReadySubject(decodeURIComponent(pathMatch[1]));
        return;
    }

    const matchHash = hash.match(/#staging_job_?(\d+)/i);
    if (matchHash) {
        jobId = matchHash[1];
    } else if (window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initDataUnsafe) {
        const startParam = window.Telegram.WebApp.initDataUnsafe.start_param || '';
        const matchParam = startParam.match(/staging_job_?(\d+)/i);
        if (matchParam) {
            jobId = matchParam[1];
        }
    }

    if (jobId) {
        await window.openStagingJob(jobId);
    }
};

window.checkNightQueueStatus = async function() {
    try {
        const res = await apiFetch('/api/config/import/queue');
        if (!res.ok) return;
        const data = await res.json();
        const indicator = document.getElementById('night-queue-indicator');
        const countSpan = document.getElementById('night-queue-count');
        const listEl = document.getElementById('night-queue-list');
        if (!indicator || !countSpan) return;

        const jobs = data.jobs || [];
        const activeJobs = jobs.filter(j => ['pending', 'processing', 'ready_for_review'].includes(j.status));
        if (activeJobs.length > 0) {
            countSpan.textContent = activeJobs.length;
            indicator.classList.remove('hidden');
            if (listEl) {
                listEl.innerHTML = activeJobs.map(j => {
                    if (j.status === 'ready_for_review') {
                        return `
                            <div class="flex items-center justify-between py-1.5 px-2 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-300 dark:border-emerald-800 rounded-lg text-[10px] font-mono my-1">
                                <div class="truncate max-w-[55%]">
                                    <span class="font-bold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1"><span class="material-symbols-outlined text-[12px]">check_circle</span>${escapeHTML(j.theme || 'Материал')}</span>
                                    <span class="text-[9px] text-neutral-600 dark:text-neutral-400 block font-sans">${j.cards_count} карт. готовы к разбору</span>
                                </div>
                                <div class="flex items-center gap-1">
                                    <button onclick="discardStagingDeck(${j.id})" class="px-2 py-1 border border-secondary text-secondary hover:bg-secondary hover:text-on-secondary rounded text-[9px] font-bold uppercase transition-all flex items-center gap-1 font-mono" title="Удалить колоду">
                                        <span class="material-symbols-outlined text-[12px]">delete</span>
                                        <span>Удалить</span>
                                    </button>
                                    <button onclick="openStagingJob(${j.id})" class="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[9px] font-bold uppercase transition-all shadow-sm flex items-center gap-1 font-mono">
                                        <span class="material-symbols-outlined text-[13px]">style</span>
                                        <span>Разобрать</span>
                                    </button>
                                </div>
                            </div>
                        `;
                    }
                    return `
                        <div class="flex items-center justify-between py-1 text-[10px] font-mono">
                            <div class="truncate max-w-[65%]">
                                <span class="font-bold text-on-surface">${escapeHTML(j.theme || 'Материал')}</span>
                                <span class="text-[9px] text-secondary">(${j.status === 'processing' ? 'обрабатывается...' : 'в очереди'})</span>
                            </div>
                            <button onclick="cancelQueuedJob(${j.id})" class="px-2 py-0.5 border border-secondary text-secondary hover:bg-secondary hover:text-on-secondary rounded-md text-[9px] font-bold uppercase transition-all flex items-center gap-1">
                                <span class="material-symbols-outlined text-[12px]">close</span>
                                <span>Отменить</span>
                            </button>
                        </div>
                    `;
                }).join('');
            }
        } else {
            indicator.classList.add('hidden');
            if (listEl) listEl.innerHTML = '';
        }
    } catch (e) {}
};


window.cancelQueuedJob = async function(jobId) {
    if (!confirm("Отменить эту задачу создания карточек?")) return;
    try {
        const res = await apiFetch(`/api/config/import/queue/${jobId}`, { method: 'DELETE' });
        const data = await res.json();
        if (res.ok) {
            alert(data.message || "Задача успешно отменена.");
            checkNightQueueStatus();
        } else {
            alert(data.detail || "Не удалось отменить задачу.");
        }
    } catch (e) {
        console.error("Ошибка отмены задачи из очереди:", e);
        alert("Сбой сети при отмене задачи.");
    }
};

let activeImportAbortController = null;

window.cancelActiveGeneration = function() {
    if (activeImportAbortController) {
        activeImportAbortController.abort();
        activeImportAbortController = null;
    }
    const activeBar = document.getElementById('generation-active-bar');
    if (activeBar) activeBar.classList.add('hidden');
    const btnInstant = document.getElementById('btn-import-instant');
    const btnDeferred = document.getElementById('btn-import-deferred');
    if (btnInstant) {
        btnInstant.disabled = false;
        btnInstant.innerHTML = `<span class="material-symbols-outlined text-[16px]">auto_awesome</span><span>Создать карточки</span>`;
    }
    if (btnDeferred) {
        btnDeferred.disabled = false;
        btnDeferred.innerHTML = `<span class="material-symbols-outlined text-[15px]">dark_mode</span><span>${isOffPeakWindow() ? 'СКИДКА -50% (СЕЙЧАС)' : 'НОЧЬЮ (-50%)'}</span>`;
    }
    const statusEl = document.getElementById('file-import-status');
    if (statusEl) statusEl.classList.add('hidden');
    console.log("[Data Grinder] Активная генерация отменена пользователем.");
};

// Повторная нарезка заменяет изучаемый предмет: сервер отвечает 409 replace_confirm, спрашиваем согласие и повторяем
async function fetchWithReplaceConfirm(send) {
    let response = await send(false);
    if (response.status === 409) {
        let data = null;
        try { data = await response.clone().json(); } catch (_) {}
        const d = data && data.detail;
        if (d && (d.code === 'replace_confirm' || d.code === 'duplicate_source')) {
            if (!confirm(d.message)) return null;
            response = await send(true);
        }
    }
    return response;
}

// Понятный текст ошибки из ответа сервера (detail может быть строкой, объектом или списком)
function apiErrorText(data, fallback) {
    let t = data && (data.detail || data.message);
    if (!t) return fallback || 'Неизвестная ошибка';
    if (Array.isArray(t)) return t.map(e => (typeof e === 'object' ? (e.msg || JSON.stringify(e)) : e)).join(', ');
    if (typeof t === 'object') return t.message || JSON.stringify(t);
    return t;
}

async function importTextKnowledge(isDeferred = false) {
    if (window.isExperimentPhase1) {
        alert("Нарезка материалов заблокирована на период Фазы 1 эксперимента. Доступно только тестирование готовых карточек (10 шт/день).");
        return;
    }
    const textarea = document.getElementById('import-text'); 
    const btnInstant = document.getElementById('btn-import-instant'); 
    const btnDeferred = document.getElementById('btn-import-deferred'); 
    const text = textarea ? textarea.value.trim() : "";
    if (!text) { alert("Поле ввода пусто. Вставьте текст лекции или конспекта!"); return; }
    
    const firstLine = (text.split('\n').find(l => l.trim() && !/^(===|---)/.test(l.trim())) || '').trim();
    const targetSubject = getSelectedImportSubject() || subjectFromMaterial(firstLine);

    const pref = localStorage.getItem('assoc_preference') || 'acoustic';
    const customInstruction = document.getElementById('import-custom-instruction')?.value.trim() || '';

    if (btnInstant) btnInstant.disabled = true;
    if (btnDeferred) btnDeferred.disabled = true;

    if (isDeferred) {
        if (btnDeferred) btnDeferred.innerText = "Ставлю в очередь…";
    } else {
        if (btnInstant) btnInstant.innerText = "Создаю карточки…";
        activeImportAbortController = new AbortController();
        const activeBar = document.getElementById('generation-active-bar');
        const activeStatus = document.getElementById('generation-active-status');
        if (activeBar) activeBar.classList.remove('hidden');
        if (activeStatus) activeStatus.textContent = "ИИ создает карточки...";
    }

    let keepActiveBar = false;
    try {
        const response = await fetchWithReplaceConfirm((confirmReplace) => apiFetch('/api/config/import', {
            method: 'POST', 
            headers: { 'Content-Type': 'application/json' }, 
            signal: activeImportAbortController ? activeImportAbortController.signal : undefined,
            body: JSON.stringify({ 
                text: text, 
                subject: targetSubject,
                density: currentDetailDensity, 
                volume: currentVolumeLimit, 
                priority: 'balanced',
                assoc_preference: pref,
                granularity_mode: currentGranularityMode,
                custom_instruction: customInstruction,
                depth: importDepth(),
                source_kind: document.getElementById('import-source-kind')?.value || '',
                commit_now: false, // Направляем на проверку
                is_deferred: isDeferred,
                confirm_replace: confirmReplace
            })
        }));
        if (!response) return; // пользователь отказался заменять предмет
        const data = await response.json();
        if (response.ok && data.status === 'queued') {
            if (textarea) textarea.value = "";
            keepActiveBar = window.handleQueuedJob ? window.handleQueuedJob(data, null) : false;
        } else if (response.ok && data.status === 'staging') {
            startStagingSession(data);
        } else if (response.ok && data.status === 'success') {
            alert(`Создано карточек: ${data.cards_count}`);
            if (textarea) textarea.value = ""; 
            await loadDynamicSubjects(); 
            updateGlobalBadges();
        } else { 
            alert("Ошибка создания карточек: " + apiErrorText(data, "Неизвестный сбой.")); 
        }
    } catch (e) { 
        if (e.name === 'AbortError' || e.message === 'The user aborted a request.') {
            console.log("[Data Grinder] Запрос создания карточек отменен пользователем.");
            return;
        }
        console.error("Сбой сети при создании карточек:", e); 
        alert("Сбой сети при обращении к серверу."); 
    } finally { 
        activeImportAbortController = null;
        if (!keepActiveBar) {
            const activeBar = document.getElementById('generation-active-bar');
            if (activeBar) activeBar.classList.add('hidden');
        }
        if (btnInstant) { 
            btnInstant.disabled = false; 
            btnInstant.innerHTML = `<span class="material-symbols-outlined text-[16px]">auto_awesome</span><span>Создать карточки</span>`;
        }
        if (btnDeferred) { 
            btnDeferred.disabled = false; 
            btnDeferred.innerHTML = `<span class="material-symbols-outlined text-[15px]">dark_mode</span><span>${isOffPeakWindow() ? 'СКИДКА -50% (СЕЙЧАС)' : 'НОЧЬЮ (-50%)'}</span>`;
        }
    }
}

window.importPreset = async function(presetName) {
    const btn = document.getElementById('btn-import');
    if (btn) { btn.disabled = true; btn.innerText = "Загружаю…"; }
    try {
        const response = await apiFetch('/api/config/import/preset', {
            method: 'POST', 
            headers: { 'Content-Type': 'application/json' }, 
            body: JSON.stringify({ preset_name: presetName, commit_now: false })
        });
        const data = await response.json();
        if (response.ok && data.status === 'staging') {
            startStagingSession(data);
        } else if (response.ok && data.status === 'success') {
            alert(`Библиотека успешно импортирована!\n\nСоздан топик: ${data.theme}\nИмпортировано карт: ${data.cards_count}\nДобавлено в предмет: «${subjectLabel(data.subject)}»`);
            await loadDynamicSubjects(); 
            updateGlobalBadges();
        } else { 
            alert("Ошибка импорта: " + (data.message || "Неизвестный сбой.")); 
        }
    } catch (e) { 
        console.error("Сбой сети при импорте готовой колоды:", e); 
        alert("Критический сбой сети при импорте."); 
    } finally { 
        if (btn) { btn.disabled = false; btn.innerText = "Создать карточки"; } 
    }
};

// Нарезка готова (опрос очереди или ссылка из push): выбираем предмет и открываем «Учёбу» — стартовый экран
// сразу предлагает первый шаг пути одной кнопкой, без поиска предмета в списке
window.openReadySubject = async function(subject) {
    if (!subject) return;
    currentSubject = subject;
    try { localStorage.setItem('selected_subject', subject); } catch (_) {}
    if (typeof loadDynamicSubjects === 'function') await loadDynamicSubjects();
    const sel = document.getElementById('subject-selector');
    if (sel && [...sel.options].some(o => o.value === subject)) sel.value = subject;
    cardsQueue = []; currentIndex = 0;
    if (typeof switchTab === 'function') switchTab('train');
    if (typeof fetchActiveSession === 'function') fetchActiveSession();
    if (typeof updateGlobalBadges === 'function') updateGlobalBadges();
    if (typeof refreshPathRunButton === 'function') refreshPathRunButton();
};

window.handleQueuedJob = function(data, statusEl) {
    if (statusEl) statusEl.classList.add('hidden');
    checkNightQueueStatus();

    const activeBar = document.getElementById('generation-active-bar');
    const activeStatus = document.getElementById('generation-active-status');

    if (!data.is_immediate) {
        // Задача отложена до ближайшего окна скидки DeepSeek
        alert(data.message);
        if (activeBar) activeBar.classList.add('hidden');
        return false;
    }

    // Немедленная фоновая обработка (скидка 50% активна прямо сейчас или дневной экспресс)
    if (activeBar) activeBar.classList.remove('hidden');
    if (activeStatus) {
        activeStatus.textContent = data.is_offpeak 
            ? `ИИ нарезает карточки со скидкой 50%...` 
            : `ИИ нарезает карточки в фоновом режиме...`;
    }

    const jobId = data.job_id;
    if (!jobId) return true;

    let pollAttempts = 0;
    const maxPollAttempts = 300; // до 15 минут для объемных книг
    const pollInterval = setInterval(async () => {
        pollAttempts++;
        if (pollAttempts > maxPollAttempts) {
            clearInterval(pollInterval);
            if (activeBar) activeBar.classList.add('hidden');
            return;
        }

        try {
            const res = await apiFetch('/api/config/import/queue');
            if (!res.ok) return;
            const qData = await res.json();
            const jobs = qData.jobs || [];
            const thisJob = jobs.find(j => j.id === jobId);

            if (!thisJob) {
                clearInterval(pollInterval);
                if (activeBar) activeBar.classList.add('hidden');
                return;
            }

            if (thisJob.status === 'completed') {
                clearInterval(pollInterval);
                if (activeBar) activeBar.classList.add('hidden');
                checkNightQueueStatus();
                const readySubject = thisJob.subject || data.subject;
                // Ждал на экране загрузки — сразу к первому шагу; ушёл учить другое — не выдёргиваем, только сообщаем
                if (currentTab === 'upload') await window.openReadySubject(readySubject);
                else {
                    if (typeof loadDynamicSubjects === 'function') loadDynamicSubjects();
                    if (typeof showToast === 'function') showToast(`Готово: «${subjectLabel(readySubject)}» можно учить`);
                }
            } else if (thisJob.status === 'processing') {
                if (activeStatus) {
                    activeStatus.textContent = data.is_offpeak 
                        ? `ИИ нарезает карточки (-50%): обработка блоков...`
                        : `ИИ нарезает карточки: обработка блоков...`;
                }
            } else if (thisJob.status === 'ready_for_review') {
                clearInterval(pollInterval);
                if (activeBar) activeBar.classList.add('hidden');
                checkNightQueueStatus();
                // Автоматически открываем Песочницу с готовыми карточками!
                await window.openStagingJob(jobId);
            } else if (thisJob.status === 'failed') {
                clearInterval(pollInterval);
                if (activeBar) activeBar.classList.add('hidden');
                checkNightQueueStatus();
                alert(`Ошибка при нарезке материала: ${thisJob.error_message || 'Неизвестная ошибка'}`);
            } else if (thisJob.status === 'cancelled') {
                clearInterval(pollInterval);
                if (activeBar) activeBar.classList.add('hidden');
                checkNightQueueStatus();
            }
        } catch (e) {
            console.warn("[Job Polling Error]", e);
        }
    }, 3000);

    return true;
};

window.handleFileUpload = async function(event) {
    if (window.isExperimentPhase1) {
        alert("Нарезка материалов заблокирована на период Фазы 1 эксперимента.");
        event.target.value = '';
        return;
    }
    const files = event.target.files;
    if (!files || files.length === 0) return;

    const targetSubject = getSelectedImportSubject() || subjectFromMaterial(files[0].name);

    const statusEl = document.getElementById('file-import-status');
    if (statusEl) {
        const fileNames = Array.from(files).map(f => f.name).join(', ');
        statusEl.textContent = files.length === 1
            ? `Читаю «${files[0].name}»…`
            : `Читаю ${files.length} файлов: ${fileNames.substring(0, 40)}…`;
        statusEl.classList.remove('hidden');
    }

    const pref = localStorage.getItem('assoc_preference') || 'acoustic';
    const fileSizeMb = (files[0].size / (1024 * 1024)).toFixed(1);
    const fileName = files.length === 1 ? files[0].name : `${files.length} файлов`;

    const formData = new FormData();
    for (let i = 0; i < files.length; i++) {
        formData.append('files', files[i]);
    }
    formData.append('subject', targetSubject);
    formData.append('density', currentDetailDensity);
    formData.append('volume', currentVolumeLimit);
    formData.append('priority', 'balanced');
    formData.append('assoc_preference', pref);
    formData.append('granularity_mode', currentGranularityMode);
    formData.append('depth', importDepth());
    formData.append('source_kind', document.getElementById('import-source-kind')?.value || '');
    formData.append('custom_instruction', document.getElementById('import-custom-instruction')?.value.trim() || '');
    formData.append('commit_now', 'false');

    // Если сейчас УЖЕ действует скидка DeepSeek, сразу генерируем со скидкой 50%
    // Предлагаем отложить в очередь ТОЛЬКО в дневные часы, чтобы пользователь мог сэкономить 50%.
    // Ночная обработка — по галочке в «Дополнительно», без всплывающего вопроса при каждой загрузке
    const isDeferred = importNightMode();
    formData.append('is_deferred', isDeferred ? 'true' : 'false');

    activeImportAbortController = new AbortController();
    if (!isDeferred) {
        const activeBar = document.getElementById('generation-active-bar');
        const activeStatus = document.getElementById('generation-active-status');
        if (activeBar) activeBar.classList.remove('hidden');
        if (activeStatus) activeStatus.textContent = "ИИ обрабатывает файлы...";
    }

    let keepActiveBar = false;
    try {
        const response = await fetchWithReplaceConfirm((confirmReplace) => {
            formData.set('confirm_replace', confirmReplace ? 'true' : 'false');
            return apiFetch('/api/config/import/file', {
                method: 'POST',
                signal: activeImportAbortController ? activeImportAbortController.signal : undefined,
                body: formData
            });
        });
        if (!response) { if (statusEl) statusEl.classList.add('hidden'); return; }

        if (response.status === 413) {
            let d413 = null;
            try { d413 = await response.clone().json(); } catch (_) {}
            alert(d413 && d413.detail ? apiErrorText(d413) : `Файл слишком большой для веб-сервера (${fileSizeMb} МБ). Рекомендуем разбить документ по главам.`);
            if (statusEl) statusEl.classList.add('hidden');
            return;
        }

        const data = await response.json();
        if (response.ok && Array.isArray(data.warnings) && data.warnings.length) {
            data.warnings.forEach(w => window.showToast(w, 'error'));   // часть файлов не прочитана: остальные загружены
        }
        if (response.ok && data.status === 'queued') {
            keepActiveBar = window.handleQueuedJob ? window.handleQueuedJob(data, statusEl) : false;
        } else if (response.ok && data.status === 'staging') {
            if (statusEl) statusEl.classList.add('hidden');
            startStagingSession(data);
        } else if (response.ok && data.status === 'success') {
            // Готовые карточки (Anki, CSV) уже в предмете
            if (statusEl) statusEl.classList.add('hidden');
            alert(`Добавлено карточек: ${data.cards_count}`);
            if (typeof loadDynamicSubjects === 'function') await loadDynamicSubjects();
            if (typeof updateGlobalBadges === 'function') updateGlobalBadges();
        } else {
            let errorText = data.detail || data.message || "Неизвестная ошибка";
            if (typeof errorText === 'object') {
                if (Array.isArray(errorText)) {
                    errorText = errorText.map(e => (typeof e === 'object' ? (e.msg || JSON.stringify(e)) : e)).join(', ');
                } else {
                    errorText = JSON.stringify(errorText);
                }
            }
            alert("Ошибка обработки файла: " + errorText);
            if (statusEl) statusEl.classList.add('hidden');
        }
    } catch (err) {
        if (err.name === 'AbortError' || err.message === 'The user aborted a request.') {
            console.log("[Data Grinder] Загрузка и обработка файлов отменена пользователем.");
            return;
        }
        console.error("Сбой загрузки файла:", err);
        alert(`Ошибка сети при отправке файла (${fileSizeMb} МБ). Если размер превышает 1 МБ, сервер Nginx может блокировать запрос лимитом client_max_body_size.`);
        if (statusEl) statusEl.classList.add('hidden');
    } finally {
        activeImportAbortController = null;
        if (!keepActiveBar) {
            const activeBar = document.getElementById('generation-active-bar');
            if (activeBar) activeBar.classList.add('hidden');
        }
        event.target.value = '';
    }
};

// Предварительная оптимизация изображения перед передачей в OCR (масштабирование без OOM в мобильном браузере)
async function preprocessImageForOcr(file) {
    return new Promise((resolve) => {
        try {
            const img = new Image();
            const url = URL.createObjectURL(file);
            img.onload = () => {
                URL.revokeObjectURL(url);
                const maxDim = 2000; // Оптимальное разрешение для четкого OCR текста без утечек памяти
                let width = img.width;
                let height = img.height;
                if (width > maxDim || height > maxDim) {
                    if (width > height) {
                        height = Math.round((height * maxDim) / width);
                        width = maxDim;
                    } else {
                        width = Math.round((width * maxDim) / height);
                        height = maxDim;
                    }
                }
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(img, 0, 0, width, height);

                // Экспортируем в чистый PNG без потерь качества и без сжатия JPEG
                // Встроенный в Tesseract движок Leptonica сам выполнит идеальную адаптивную бинаризацию (Otsu)
                canvas.toBlob((blob) => {
                    resolve(blob || file);
                }, 'image/png');
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                resolve(file);
            };
            img.src = url;
        } catch (err) {
            resolve(file);
        }
    });
}

window.handleImageOcr = async function(event) {
    if (window.isExperimentPhase1) {
        alert("Нарезка материалов заблокирована на период Фазы 1 эксперимента.");
        event.target.value = '';
        return;
    }
    const files = event.target.files ? Array.from(event.target.files) : [];
    if (files.length === 0) return;

    const targetSubject = getSelectedImportSubject();
    if (!targetSubject) {
        alert("Выберите целевой предмет из списка или укажите новый перед распознаванием фото!");
        event.target.value = '';
        return;
    }

    const statusEl = document.getElementById('file-import-status');
    if (statusEl) {
        statusEl.textContent = files.length === 1 
            ? "[OCR: ОПТИМИЗАЦИЯ ФОТО...]" 
            : `[OCR: ОПТИМИЗАЦИЯ ПАЧКИ ИЗ ${files.length} ФОТО...]`;
        statusEl.className = "text-[10px] font-mono text-center text-primary font-bold py-1.5 bg-neutral-100 dark:bg-neutral-800 rounded-xl px-2 border border-neutral-300 dark:border-neutral-700 block";
        statusEl.classList.remove('hidden');
    }

    if (typeof Tesseract === 'undefined') {
        if (statusEl) {
            statusEl.textContent = "Готовлю распознавание текста…";
            statusEl.classList.remove('hidden');
        }
        try {
            await new Promise((resolve, reject) => {
                const s = document.createElement('script');
                s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
                s.onload = resolve;
                s.onerror = () => reject(new Error("Не удалось загрузить библиотеку Tesseract OCR"));
                document.head.appendChild(s);
            });
        } catch (loadErr) {
            alert("Ошибка загрузки движка OCR: " + loadErr.message);
            if (statusEl) statusEl.classList.add('hidden');
            event.target.value = '';
            return;
        }
    }

    const recognizedPages = [];
    const totalFiles = files.length;
    let failedCount = 0;

    try {
        for (let idx = 0; idx < totalFiles; idx++) {
            const rawFile = files[idx];
            const pageNum = idx + 1;
            
            if (statusEl) {
                statusEl.textContent = `[OCR ${pageNum}/${totalFiles}: ПОДГОТОВКА ФОТО (${rawFile.name})...]`;
            }

            // Предварительное масштабирование фото на canvas (избегаем OOM крашей в мобильном браузере)
            const processedBlob = await preprocessImageForOcr(rawFile);

            if (statusEl) {
                statusEl.textContent = `[OCR ${pageNum}/${totalFiles}: РАСПОЗНАВАНИЕ ТЕКСТА...]`;
            }

            try {
                const result = await Tesseract.recognize(
                    processedBlob,
                    'rus+eng',
                    {
                        logger: m => {
                            if (m.status === 'recognizing text' && statusEl) {
                                const pct = Math.round((m.progress || 0) * 100);
                                statusEl.textContent = `[OCR ${pageNum}/${totalFiles}: ${pct}%]`;
                            }
                        }
                    }
                );

                let pageText = (result && result.data && result.data.text) ? result.data.text : "";
                // Санитизация OCR-текста
                pageText = pageText
                    .replace(/\r\n/g, '\n')
                    .replace(/[ \t]+/g, ' ')
                    .replace(/\n\s*\n\s*\n+/g, '\n\n')
                    .trim();

                // Проверяем, что в тексте действительно есть осмысленные буквы/цифры, а не только шум палочек и тире
                const meaningfulChars = pageText.replace(/[^a-zA-Zа-яА-Я0-9ёЁ]/g, '');

                if (meaningfulChars.length >= 15) {
                    const header = `=== МАТЕРИАЛ: ФОТО ${pageNum} (${rawFile.name}) ===\n`;
                    recognizedPages.push(header + pageText);
                } else {
                    console.warn(`[OCR WARN] Фото ${pageNum} (${rawFile.name}) не содержит разборчивого текста (${meaningfulChars.length} знаков).`);
                    failedCount++;
                }
            } catch (singleErr) {
                console.error(`[OCR ERROR] Сбой при распознавании фото ${pageNum}:`, singleErr);
                failedCount++;
            }
        }

        const combinedText = recognizedPages.join('\n\n');

        if (!combinedText.trim()) {
            alert("Не удалось распознать читаемый текст на выбранных фото. Убедитесь, что конспект в фокусе, сфотографирован прямо и при хорошем свете.");
            if (statusEl) statusEl.classList.add('hidden');
            return;
        }

        // Помещаем распознанный текст в текстовое поле импорта (добавляем или перезаписываем)
        const textarea = document.getElementById('import-text');
        if (textarea) {
            if (textarea.value.trim()) {
                textarea.value = textarea.value.trim() + '\n\n' + combinedText;
            } else {
                textarea.value = combinedText;
            }
            // Плавная прокрутка к полю с текстом
            textarea.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        if (statusEl) {
            statusEl.textContent = `Распознано ${recognizedPages.length} из ${totalFiles} фото — проверьте текст и нажмите «Создать карточки»`;
            statusEl.className = "text-[10px] font-mono text-center text-primary font-bold py-1.5 bg-neutral-100 dark:bg-neutral-800 rounded-xl px-2 border border-neutral-300 dark:border-neutral-700 block flex items-center justify-center gap-1";
        }

        let alertMsg = `Успешно распознано: ${recognizedPages.length} из ${totalFiles} фото (${combinedText.length} символов).`;
        if (failedCount > 0) {
            alertMsg += `\n(На ${failedCount} фото текст был слишком нечетким и пропущен).`;
        }
        alertMsg += `\n\nТекст помещен в поле ввода.\nПроверьте его и нажмите «Создать карточки».`;
        alert(alertMsg);
    } catch (ocrErr) {
        console.error("Ошибка пакетного OCR:", ocrErr);
        alert("Ошибка распознавания фото: " + ocrErr.message);
        if (statusEl) statusEl.classList.add('hidden');
    } finally {
        event.target.value = '';
    }
};



// Распознавание текста на фото в браузере (Tesseract, бесплатно, без сервера): для списков билетов и других коротких текстов
window.ocrImagesToText = async function(files, onStatus) {
    const say = (t) => { if (onStatus) onStatus(t); };
    if (typeof Tesseract === 'undefined') {
        say('Загружаю распознавание текста…');
        await new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
            s.onload = resolve;
            s.onerror = () => reject(new Error('Не удалось загрузить распознавание текста'));
            document.head.appendChild(s);
        });
    }
    const pages = [];
    for (let i = 0; i < files.length; i++) {
        say(`Фото ${i + 1} из ${files.length}: подготовка…`);
        const blob = await preprocessImageForOcr(files[i]);
        const result = await Tesseract.recognize(blob, 'rus+eng', {
            logger: m => { if (m.status === 'recognizing text') say(`Фото ${i + 1} из ${files.length}: ${Math.round((m.progress || 0) * 100)}%`); }
        });
        const text = ((result && result.data && result.data.text) || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
        if (text.replace(/[^a-zA-Zа-яА-ЯёЁ0-9]/g, '').length >= 8) pages.push(text);
    }
    return pages.join('\n');
};

// ---- Просмотр карточки из архива (по нажатию на строку; долгое нажатие по-прежнему включает выбор)
const CARD_STATE_LABELS = ['Новая', 'Заучивание', 'Повторение', 'Переобучение'];

window.openCardView = function(cardId) {
    const c = (localCardsArchive || []).find(x => x.id === cardId);
    const modal = document.getElementById('card-view-modal');
    if (!c || !modal) return;
    const domain = window.detectCardDomain(c);
    const terms = parseSearchQuery(currentDataQuery);
    const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
    const setText = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    const show = (id, on) => { const el = document.getElementById(id); if (el) el.classList.toggle('hidden', !on); };

    setText('card-view-answer-label', domain.labels.main);
    setText('card-view-context-label', domain.labels.sec);
    setText('card-view-example-label', domain.labels.ex);

    const qEl = document.getElementById('card-view-question');
    if (qEl) {
        qEl.innerHTML = highlightMatches(formatClozePlain(c.text), terms);
        const cleanQ = String(c.text || '').trim();
        if (/[\u4e00-\u9fa5]/.test(cleanQ) && cleanQ.length <= 6) {
            qEl.style.fontSize = cleanQ.length <= 2 ? '2.2rem' : '1.75rem';
            qEl.style.letterSpacing = '0.04em';
        } else {
            qEl.style.fontSize = '';
            qEl.style.letterSpacing = '';
        }
    }
    set('card-view-answer', highlightMatches(window.stripBlurMarkup(c.translation), terms));

    const secClean = (c.secondary_text && c.secondary_text !== '---') ? c.secondary_text.trim() : '';
    if (secClean) {
        set('card-view-context', `<div class="blur-chips-row">${window.renderPartialBlurChipsHTML(secClean, domain, { masked: false, searchTerms: terms })}</div>`);
        show('card-view-context-box', true);
    } else {
        set('card-view-context', '');
        show('card-view-context-box', false);
    }

    const exClean = (c.example && c.example !== '---') ? c.example.trim() : '';
    if (exClean) {
        set('card-view-example', window.renderExampleTokensHTML(exClean, c, { masked: false, searchTerms: terms }));
        show('card-view-example-box', true);
    } else {
        set('card-view-example', '');
        show('card-view-example-box', false);
    }

    const speakBtn = document.getElementById('card-view-speak-btn');
    if (speakBtn) {
        const canSpeakTerm = window.isSpeakable(c.text, c);
        speakBtn.classList.toggle('hidden', !canSpeakTerm);
        speakBtn.onclick = canSpeakTerm ? (ev) => { ev.stopPropagation(); window.executeVoiceSynthesis(c.text, c); } : null;
    }
    const exSpeakBtn = document.getElementById('card-view-example-speak-btn');
    if (exSpeakBtn) {
        const canSpeakEx = exClean && window.isSpeakable(exClean, c);
        exSpeakBtn.classList.toggle('hidden', !canSpeakEx);
        exSpeakBtn.onclick = canSpeakEx ? (ev) => { ev.stopPropagation(); window.replayAudioForText(exClean, c); } : null;
    }

    const m = c.mnemonic && typeof c.mnemonic === 'object' ? `${c.mnemonic.keyword || ''}: ${c.mnemonic.verbal_cue || ''}` : (c.mnemonic || '');
    set('card-view-mnemonic', escapeHTML(m));
    show('card-view-mnemonic-box', !!String(m).replace(/[:\s]/g, ''));

    const state = document.getElementById('card-view-state');
    if (state) state.textContent = CARD_STATE_LABELS[c.state] || 'Новая';
    const bits = [c.subject_title || c.subject];
    if (c.state > 0 && c.lapses) {
        bits.push(`ошибок: ${c.lapses}`);
    }
    set('card-view-meta', bits.filter(Boolean).map(escapeHTML).join(' · '));

    set('card-view-analogy', cardAnalogyHTML(c));
    const marksEl = document.getElementById('card-view-marks');
    if (marksEl) {
        marksEl.innerHTML = ['star', 'flash'].map(k => markPillHTML(k, { tag: 'button', label: true, on: (c.marks || []).includes(k),
            attrs: `onclick="window.toggleArchiveMark(${Number(cardId)}, '${k}')"` })).join('');
    }

    const bind = (id, fn) => { const b = document.getElementById(id); if (b) b.onclick = () => { closeCardView(); fn(cardId); }; };
    bind('card-view-edit', id => requestEditCard(id));
    bind('card-view-move', id => requestMoveCard(id));
    bind('card-view-delete', id => requestDeleteCard(id));

    modal.classList.remove('hidden');
    if (typeof triggerHaptic === 'function') triggerHaptic('light');
};

// Пометки «важно» и «изменилось» в карточке из списка; уходят через очередь с client_id
window.toggleArchiveMark = function(cardId, mark) {
    const c = (localCardsArchive || []).find(x => x.id === cardId);
    if (!c) return;
    const on = !(c.marks || []).includes(mark);
    window.setCardMark(cardId, mark, on);
    if (typeof triggerHaptic === 'function') triggerHaptic('light');
    const marksEl = document.getElementById('card-view-marks');
    if (marksEl) marksEl.querySelectorAll('button').forEach(b => {
        const k = b.classList.contains('mark-pill--star') ? 'star' : 'flash';
        const is = (c.marks || []).includes(k);
        b.classList.toggle('is-on', is);
        b.setAttribute('aria-pressed', is ? 'true' : 'false');
    });
    renderFilteredArchiveDOM();
};

window.closeCardView = function() {
    const modal = document.getElementById('card-view-modal');
    if (modal) modal.classList.add('hidden');
};
// ============================================================================
// ПЕСОЧНИЦА КАРТОЧЕК (STAGING SANDBOX): СВАЙПЫ, МОДЕРАЦИЯ, ПРЕДПРОСМОТР
// ============================================================================
let stagingCards = [];
let currentStagingIndex = 0;
let approvedStagingCards = [];
let rejectedStagingCards = [];
let stagingHistory = []; // Стек действий для бесконечного Undo
let stagingSubject = 'generic';
let stagingTheme = 'Новый блок знаний';

function startStagingSession(data) {
    window.currentStagingJobId = data.job_id || null;
    stagingCards = (data.cards || []).map((c, idx) => {
        const text = c.text || c.front || c.question || '';
        const secondary = c.secondary_text || c.secondary || c.hint || '';
        const translation = c.translation || c.back || c.answer || c.definition || '';
        return {
            ...c,
            text: text,
            front: text,
            question: text,
            secondary_text: secondary,
            secondary: secondary,
            hint: secondary,
            translation: translation,
            back: translation,
            answer: translation,
            definition: translation,
            _orig_idx: idx
        };
    });
    currentStagingIndex = 0;
    approvedStagingCards = [];
    rejectedStagingCards = [];
    stagingHistory = [];
    stagingSubject = (data.subject || 'generic').toLowerCase();
    stagingTheme = data.theme || 'Новый блок знаний';

    if (stagingCards.length === 0) {
        alert("Не найдено карточек для отображения в песочнице.");
        return;
    }

    const overlay = document.getElementById('staging-overlay');
    const titleEl = document.getElementById('staging-topic-title');
    if (titleEl) titleEl.textContent = `${subjectLabel(stagingSubject)} · ${stagingTheme}`;

    // Синхронизация выпадающего списка предметов в шапке песочницы
    const stagingSel = document.getElementById('staging-subject-select');
    if (stagingSel) {
        let hasOpt = false;
        for (let i = 0; i < stagingSel.options.length; i++) {
            if (stagingSel.options[i].value === stagingSubject) {
                hasOpt = true;
                break;
            }
        }
        if (!hasOpt && stagingSubject) {
            const opt = document.createElement('option');
            opt.value = stagingSubject;
            opt.textContent = subjectLabel(stagingSubject);
            stagingSel.appendChild(opt);
        }
        stagingSel.value = stagingSubject;
    }

    if (overlay) {
        overlay.classList.remove('hidden');
        overlay.classList.add('flex');
        document.getElementById('bottom-nav')?.classList.add('hidden');
        document.body.classList.add('overflow-hidden');
    }

    renderCurrentStagingCard();
    initStagingGestures();
}

function renderCurrentStagingCard() {
    const cardEl = document.getElementById('staging-card');
    const commitBtn = document.getElementById('staging-commit-btn');
    const approvedCnt = document.getElementById('staging-approved-count');
    const rejectedCnt = document.getElementById('staging-rejected-count');
    const rejectedSubCnt = document.getElementById('staging-rejected-sub-cnt');
    const remainingCnt = document.getElementById('staging-remaining-count');
    const undoBtn = document.getElementById('staging-undo-btn');

    const total = stagingCards.length;
    const remaining = Math.max(0, total - currentStagingIndex);

    if (approvedCnt) approvedCnt.textContent = approvedStagingCards.length;
    if (rejectedCnt) rejectedCnt.textContent = rejectedStagingCards.length;
    if (rejectedSubCnt) rejectedSubCnt.textContent = rejectedStagingCards.length;
    if (remainingCnt) remainingCnt.textContent = remaining;
    if (commitBtn) commitBtn.textContent = `СОХРАНИТЬ (${approvedStagingCards.length})`;

    if (undoBtn) {
        if (stagingHistory.length > 0 && currentStagingIndex > 0) {
            undoBtn.classList.remove('opacity-40', 'cursor-not-allowed');
            undoBtn.classList.add('opacity-100', 'cursor-pointer');
            undoBtn.title = `Отменить последнее действие (${stagingHistory.length}) [Ctrl+Z / Backspace]`;
        } else {
            undoBtn.classList.add('opacity-40', 'cursor-not-allowed');
            undoBtn.classList.remove('opacity-100', 'cursor-pointer');
            undoBtn.title = "Нет действий для отмены";
        }
    }

    if (currentStagingIndex >= total) {
        if (cardEl) {
            cardEl.innerHTML = `
                <div class="flex-1 flex flex-col items-center justify-center text-center p-md gap-md">
                    <span class="material-symbols-outlined text-4xl text-primary">task_alt</span>
                    <h3 class="text-base font-bold uppercase text-primary">Песочница завершена!</h3>
                    <p class="text-xs text-outline leading-relaxed">
                        Одобрено карточек: <strong class="text-primary">${approvedStagingCards.length}</strong><br>
                        Отклонено: <strong class="text-secondary">${rejectedStagingCards.length}</strong>
                    </p>
                    <button onclick="commitApprovedStagingCards()" class="w-full border border-primary bg-primary text-on-primary py-sm font-bold uppercase text-xs hover:bg-transparent hover:text-primary transition-all mt-sm rounded-xl shadow-xs flex items-center justify-center gap-1.5">
                        <span class="material-symbols-outlined text-[15px]">save</span>
                        <span>СОХРАНИТЬ В БАЗУ ДАННЫХ (${approvedStagingCards.length})</span>
                    </button>
                    <div class="flex gap-2 w-full mt-2">
                        <button onclick="stagingUndo()" class="flex-1 border border-outline-variant text-outline hover:text-primary py-2 font-bold uppercase text-[10px] rounded-xl transition-all flex items-center justify-center gap-1">
                            <span class="material-symbols-outlined text-[13px]">undo</span>
                            <span>ВЕРНУТЬ КАРТУ</span>
                        </button>
                        <button onclick="stagingResetSession()" class="flex-1 border border-outline-variant text-outline hover:text-secondary py-2 font-bold uppercase text-[10px] rounded-xl transition-all flex items-center justify-center gap-1">
                            <span class="material-symbols-outlined text-[13px]">restart_alt</span>
                            <span>СБРОСИТЬ</span>
                        </button>
                        <button onclick="discardStagingDeck()" class="flex-1 border border-secondary text-secondary hover:bg-error-container/20 py-2 font-bold uppercase text-[10px] rounded-xl transition-all flex items-center justify-center gap-1" title="Удалить эту колоду">
                            <span class="material-symbols-outlined text-[13px]">delete</span>
                            <span>УДАЛИТЬ</span>
                        </button>
                    </div>
                </div>
            `;
        }
        return;
    }

    if (!document.getElementById('staging-card-text')) {
        if (cardEl) {
            cardEl.innerHTML = STAGING_CARD_TEMPLATE;
            initStagingGestures();
        }
    }

    const card = stagingCards[currentStagingIndex];
    if (!card || !cardEl) return;

    cardEl.style.transform = 'translate(0px, 0px) rotate(0deg)';
    cardEl.style.opacity = '1';
    
    const badgeAccept = document.getElementById('staging-badge-accept');
    const badgeReject = document.getElementById('staging-badge-reject');
    if (badgeAccept) badgeAccept.style.opacity = '0';
    if (badgeReject) badgeReject.style.opacity = '0';

    const numEl = document.getElementById('staging-card-number');
    const tierEl = document.getElementById('staging-card-tier');
    const textEl = document.getElementById('staging-card-text');
    const secEl = document.getElementById('staging-card-secondary');
    const transEl = document.getElementById('staging-card-translation');
    const exEl = document.getElementById('staging-card-example');
    const exBox = document.getElementById('staging-card-example-box');
    const mnemBox = document.getElementById('staging-card-mnemonic-box');
    const mnemEl = document.getElementById('staging-card-mnemonic');

    if (numEl) numEl.textContent = `Карточка ${currentStagingIndex + 1} из ${total}`;
    const themeBadge = document.getElementById('staging-card-theme-badge');
    if (themeBadge) {
        const cTheme = (card.theme || '').trim();
        if (cTheme && cTheme !== stagingTheme) {
            themeBadge.textContent = cTheme.toUpperCase();
            themeBadge.title = `Тематический кластер: ${cTheme}`;
            themeBadge.classList.remove('hidden');
        } else {
            themeBadge.classList.add('hidden');
        }
    }
    if (tierEl) tierEl.textContent = card.initial_difficulty_tier || 'medium';
    const stagingChBadge = document.getElementById('staging-card-chapter-badge');
    const stagingChText = document.getElementById('staging-card-chapter-text');
    const stagingChName = (card.chapter || card.phrase_text || card.theme || '').trim();
    if (stagingChBadge && stagingChText) {
        if (stagingChName) {
            stagingChText.textContent = stagingChName;
            stagingChBadge.classList.remove('hidden');
            stagingChBadge.classList.add('inline-flex');
        } else {
            stagingChBadge.classList.add('hidden');
            stagingChBadge.classList.remove('inline-flex');
        }
    }
    const cardText = card.text || card.front || card.question || '---';
    const answerText = (card.translation || card.back || card.answer || card.definition || '').trim();
    const secRaw = (card.secondary_text || card.secondary || card.hint || '').trim();
    const secText = secRaw === '---' ? '' : secRaw;
    const cardWithSub = { ...card, text: cardText, translation: answerText, secondary_text: secText, subject: card.subject || stagingSubject };
    const domain = window.detectCardDomain(cardWithSub);

    const ansLabelEl = document.getElementById('staging-card-answer-label');
    const secLabelEl = document.getElementById('staging-card-sec-label');
    const exLabelEl = document.getElementById('staging-card-example-label');
    if (ansLabelEl) ansLabelEl.textContent = domain.labels.main;
    if (secLabelEl) secLabelEl.textContent = domain.labels.sec;
    if (exLabelEl) exLabelEl.textContent = domain.labels.ex;

    if (textEl) {
        if (card.content_type === 'cloze' || /\{\{c\d+::/.test(cardText)) {
            textEl.innerHTML = formatClozeHTML(cardText, false);
        } else {
            textEl.textContent = cardText;
        }
        applyDynamicCardTypography(textEl, cardText);
    }
    const speakBtn = document.getElementById('staging-card-speak-btn');
    if (speakBtn) {
        const canSpeakTerm = window.isSpeakable(cardText, cardWithSub);
        speakBtn.classList.toggle('hidden', !canSpeakTerm);
        speakBtn.onclick = canSpeakTerm ? (ev) => { ev.stopPropagation(); window.executeVoiceSynthesis(cardText, cardWithSub); } : null;
    }

    const secWrap = document.getElementById('staging-card-secondary-wrap');
    const blurBtn = document.getElementById('staging-card-blur-btn');
    if (blurBtn) {
        blurBtn.textContent = 'Скрыть';
        blurBtn.classList.remove('is-active');
    }
    if (secEl) {
        if (secText) {
            secEl.innerHTML = window.renderPartialBlurChipsHTML(secText, domain, { masked: false });
            if (secWrap) secWrap.classList.remove('hidden');
        } else {
            secEl.innerHTML = '';
            if (secWrap) secWrap.classList.add('hidden');
        }
    }
    if (transEl) {
        transEl.textContent = answerText || '---';
    }
    const exSpeakBtn = document.getElementById('staging-card-example-speak-btn');
    if (exEl) {
        if (card.example && card.example.trim() && card.example !== '---') {
            exEl.innerHTML = window.renderExampleTokensHTML(card.example, cardWithSub, { masked: false });
            if (exBox) exBox.classList.remove('hidden');
            if (exSpeakBtn) {
                const canSpeakEx = window.isSpeakable(card.example, cardWithSub);
                exSpeakBtn.classList.toggle('hidden', !canSpeakEx);
                exSpeakBtn.onclick = canSpeakEx ? (ev) => { ev.stopPropagation(); window.replayAudioForText(card.example, cardWithSub); } : null;
            }
        } else {
            exEl.innerHTML = '';
            if (exBox) exBox.classList.add('hidden');
            if (exSpeakBtn) exSpeakBtn.classList.add('hidden');
        }
    }

    if (mnemBox && mnemEl) {
        let mText = '';
        if (card.mnemonic) {
            if (typeof card.mnemonic === 'object' && card.mnemonic.keyword) {
                mText = `${card.mnemonic.keyword}: ${card.mnemonic.verbal_cue || ''}`;
            } else if (typeof card.mnemonic === 'string') {
                mText = card.mnemonic;
            }
        }
        if (mText) {
            mnemEl.textContent = mText;
            mnemBox.classList.remove('hidden');
        } else {
            mnemBox.classList.add('hidden');
        }
    }
}

window.stagingSwipeRight = function() {
    if (currentStagingIndex >= stagingCards.length) return;
    const currentCard = stagingCards[currentStagingIndex];
    const cardEl = document.getElementById('staging-card');
    const badgeAccept = document.getElementById('staging-badge-accept');
    if (badgeAccept) badgeAccept.style.opacity = '1';

    if (cardEl) {
        cardEl.style.transition = 'transform 0.3s ease, opacity 0.3s ease';
        cardEl.style.transform = 'translate(120%, 20px) rotate(20deg)';
        cardEl.style.opacity = '0';
    }

    approvedStagingCards.push(currentCard);
    stagingHistory.push({ action: 'approve', card: currentCard, index: currentStagingIndex });
    setTimeout(() => {
        currentStagingIndex++;
        if (cardEl) cardEl.style.transition = 'none';
        renderCurrentStagingCard();
    }, 250);
};

window.stagingSwipeLeft = function() {
    if (currentStagingIndex >= stagingCards.length) return;
    const currentCard = stagingCards[currentStagingIndex];
    const cardEl = document.getElementById('staging-card');
    const badgeReject = document.getElementById('staging-badge-reject');
    if (badgeReject) badgeReject.style.opacity = '1';

    if (cardEl) {
        cardEl.style.transition = 'transform 0.3s ease, opacity 0.3s ease';
        cardEl.style.transform = 'translate(-120%, 20px) rotate(-20deg)';
        cardEl.style.opacity = '0';
    }

    rejectedStagingCards.push(currentCard);
    stagingHistory.push({ action: 'reject', card: currentCard, index: currentStagingIndex });
    setTimeout(() => {
        currentStagingIndex++;
        if (cardEl) cardEl.style.transition = 'none';
        renderCurrentStagingCard();
    }, 250);
};

window.stagingUndo = function() {
    if (stagingHistory.length === 0 || currentStagingIndex <= 0) return;
    const lastAction = stagingHistory.pop();
    if (!lastAction) return;

    if (lastAction.action === 'approve') {
        const idx = approvedStagingCards.lastIndexOf(lastAction.card);
        if (idx !== -1) approvedStagingCards.splice(idx, 1);
    } else if (lastAction.action === 'reject') {
        const idx = rejectedStagingCards.lastIndexOf(lastAction.card);
        if (idx !== -1) rejectedStagingCards.splice(idx, 1);
    }

    currentStagingIndex = Math.max(0, currentStagingIndex - 1);
    const cardEl = document.getElementById('staging-card');
    if (cardEl) {
        const startTranslate = lastAction.action === 'approve' ? '120%' : '-120%';
        const startRotate = lastAction.action === 'approve' ? '20deg' : '-20deg';
        cardEl.style.transition = 'none';
        cardEl.style.transform = `translate(${startTranslate}, 20px) rotate(${startRotate})`;
        cardEl.style.opacity = '0';
        
        renderCurrentStagingCard();
        
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                cardEl.style.transition = 'transform 0.28s cubic-bezier(0.175, 0.885, 0.32, 1.275), opacity 0.25s ease';
                cardEl.style.transform = 'translate(0px, 0px) rotate(0deg)';
                cardEl.style.opacity = '1';
            });
        });
    } else {
        renderCurrentStagingCard();
    }
};

window.stagingResetSession = function() {
    if (currentStagingIndex === 0 && approvedStagingCards.length === 0 && rejectedStagingCards.length === 0) {
        alert("Разбор еще не начат.");
        return;
    }
    if (!confirm("Сбросить текущий разбор и начать сначала? Все решения (одобренные и отклоненные) будут сброшены.")) {
        return;
    }
    currentStagingIndex = 0;
    approvedStagingCards = [];
    rejectedStagingCards = [];
    stagingHistory = [];
    renderCurrentStagingCard();
};

window.openRejectedDrawer = function() {
    const modal = document.getElementById('staging-rejected-modal');
    const listEl = document.getElementById('staging-rejected-list');
    if (!modal || !listEl) return;

    if (rejectedStagingCards.length === 0) {
        listEl.innerHTML = `
            <div class="py-8 text-center text-outline flex flex-col items-center gap-2">
                <span class="material-symbols-outlined text-2xl opacity-40">delete_sweep</span>
                <span>Список отклоненных карточек пуст</span>
            </div>
        `;
    } else {
        listEl.innerHTML = rejectedStagingCards.map((card, i) => {
            const rawTitle = card.text || '---';
            const displayTitle = rawTitle.length > 80 ? rawTitle.substring(0, 80) + '...' : rawTitle;
            const rawSub = card.translation || card.secondary_text || '';
            const displaySub = rawSub.length > 60 ? rawSub.substring(0, 60) + '...' : rawSub;
            const safeTitle = displayTitle.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            const safeSub = displaySub.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            return `
                <div class="py-2.5 px-1 flex items-center justify-between gap-2 hover:bg-surface-container-low transition-colors rounded-lg">
                    <div class="flex-1 min-w-0 pr-2">
                        <div class="text-[11px] font-bold text-on-surface truncate">${safeTitle}</div>
                        <div class="text-[10px] text-outline truncate">${safeSub}</div>
                    </div>
                    <button onclick="restoreRejectedCard(${i})" class="shrink-0 border border-primary text-primary hover:bg-primary hover:text-on-primary py-1 px-2.5 rounded-lg text-[10px] font-bold uppercase transition-all shadow-xs" title="Восстановить и одобрить эту карточку">
                        + ВЕРНУТЬ
                    </button>
                </div>
            `;
        }).join('');
    }

    modal.classList.remove('hidden');
    modal.classList.add('flex');
};

window.closeRejectedDrawer = function() {
    const modal = document.getElementById('staging-rejected-modal');
    if (modal) {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
    }
};

window.restoreRejectedCard = function(rejectedIdx) {
    if (rejectedIdx < 0 || rejectedIdx >= rejectedStagingCards.length) return;
    const [restored] = rejectedStagingCards.splice(rejectedIdx, 1);
    if (restored) {
        approvedStagingCards.push(restored);
        openRejectedDrawer();
        renderCurrentStagingCard();
    }
};

window.stagingAcceptAll = function() {
    while (currentStagingIndex < stagingCards.length) {
        const card = stagingCards[currentStagingIndex];
        approvedStagingCards.push(card);
        stagingHistory.push({ action: 'approve', card: card, index: currentStagingIndex });
        currentStagingIndex++;
    }
    renderCurrentStagingCard();
};

window.closeStagingOverlay = function() {
    const overlay = document.getElementById('staging-overlay');
    if (overlay) {
        overlay.classList.add('hidden');
        overlay.classList.remove('flex');
    }
    document.getElementById('bottom-nav')?.classList.remove('hidden');
    document.body.classList.remove('overflow-hidden');
    window.currentStagingJobId = null;
    if (window.location.hash && window.location.hash.includes('staging_job')) {
        try {
            history.replaceState(null, '', window.location.pathname + window.location.search);
        } catch (e) {}
    }
};

window.commitApprovedStagingCards = async function() {
    if (approvedStagingCards.length === 0) {
        alert("Нет одобренных карточек для сохранения.");
        return;
    }

    const btn = document.getElementById('staging-commit-btn');
    if (btn) {
        btn.disabled = true;
        btn.innerText = "Сохраняю…";
    }

    try {
        const payload = {
            subject: stagingSubject,
            theme: stagingTheme,
            cards: approvedStagingCards.map(c => ({
                text: c.text || c.front || c.question || '',
                secondary_text: c.secondary_text || c.secondary || c.hint || '',
                translation: c.translation || c.back || c.answer || c.definition || '',
                example: c.example || '',
                initial_difficulty_tier: c.initial_difficulty_tier || 'medium',
                mnemonic: c.mnemonic || null,
                theme: c.theme || ''
            }))
        };
        if (window.currentStagingJobId) {
            payload.job_id = window.currentStagingJobId;
        }

        const response = await apiFetch('/api/config/import/commit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        const data = await response.json();
        if (response.ok && data.status === 'success') {
            alert(`Успешно сохранено ${data.cards_count} карточек в предмет «${subjectLabel(data.subject)}»`);
            window.currentStagingJobId = null;
            if (window.location.hash.includes('staging_job')) {
                try { history.replaceState(null, '', window.location.pathname + window.location.search); } catch (e) {}
            }
            closeStagingOverlay();
            const textarea = document.getElementById('import-text');
            if (textarea) textarea.value = '';
            await loadDynamicSubjects();
            updateGlobalBadges();
            if (typeof checkNightQueueStatus === 'function') checkNightQueueStatus();
            if (currentTab === 'data') loadDataTab();
            if (typeof loadKnowledgeGraph === 'function') {
                loadKnowledgeGraph(data.subject || stagingSubject);
            }
        } else {
            let errMsg = data.detail || data.message || "Неизвестная ошибка";
            if (typeof errMsg === 'object') {
                try {
                    errMsg = Array.isArray(errMsg) 
                        ? errMsg.map(e => `${e.loc ? e.loc.join('.') : ''}: ${e.msg}`).join('\n')
                        : JSON.stringify(errMsg);
                } catch (_) {}
            }
            alert("Ошибка сохранения: " + errMsg);
        }
    } catch (e) {
        console.error("Сбой фиксации песочницы:", e);
        alert("Сбой сети при сохранении карточек.");
    } finally {
        if (btn) btn.disabled = false;
    }
};

let stagingDrag = { 
    isDragging: false, 
    startX: 0, 
    startY: 0, 
    currentX: 0, 
    currentY: 0,
    isScrolling: false,
    isSwiping: false,
    gestureDetermined: false
};

function initStagingGestures() {
    const card = document.getElementById('staging-card');
    if (!card) return;

    const resetDrag = () => {
        stagingDrag.isDragging = false;
        stagingDrag.isScrolling = false;
        stagingDrag.isSwiping = false;
        stagingDrag.gestureDetermined = false;
    };

    const onStart = (clientX, clientY) => {
        stagingDrag.isDragging = true;
        stagingDrag.startX = clientX;
        stagingDrag.startY = clientY;
        stagingDrag.currentX = clientX;
        stagingDrag.currentY = clientY;
        stagingDrag.isScrolling = false;
        stagingDrag.isSwiping = false;
        stagingDrag.gestureDetermined = false;
    };

    const onMove = (clientX, clientY, e) => {
        if (!stagingDrag.isDragging || stagingDrag.isScrolling) return;
        stagingDrag.currentX = clientX;
        stagingDrag.currentY = clientY;
        const deltaX = clientX - stagingDrag.startX;
        const deltaY = clientY - stagingDrag.startY;
        const absX = Math.abs(deltaX);
        const absY = Math.abs(deltaY);

        if (!stagingDrag.gestureDetermined) {
            if (absX < 8 && absY < 8) return; // порог чувствительности
            if (absY >= absX) {
                // Преимущественно вертикальный жест: отдаем нативный скролл контейнеру .card-scroll-clean
                stagingDrag.isScrolling = true;
                stagingDrag.gestureDetermined = true;
                return;
            } else {
                // Горизонтальный свайп карточки
                stagingDrag.isSwiping = true;
                stagingDrag.gestureDetermined = true;
                card.style.transition = 'none';
            }
        }

        if (stagingDrag.isSwiping) {
            if (e && e.cancelable) e.preventDefault();
            const rotate = deltaX * 0.07;
            card.style.transform = `translate(${deltaX}px, ${deltaY * 0.3}px) rotate(${rotate}deg)`;

            const badgeAccept = document.getElementById('staging-badge-accept');
            const badgeReject = document.getElementById('staging-badge-reject');

            if (deltaX > 25) {
                if (badgeAccept) badgeAccept.style.opacity = Math.min(1, (deltaX - 25) / 80).toString();
                if (badgeReject) badgeReject.style.opacity = '0';
            } else if (deltaX < -25) {
                if (badgeReject) badgeReject.style.opacity = Math.min(1, (-deltaX - 25) / 80).toString();
                if (badgeAccept) badgeAccept.style.opacity = '0';
            } else {
                if (badgeAccept) badgeAccept.style.opacity = '0';
                if (badgeReject) badgeReject.style.opacity = '0';
            }
        }
    };

    const onEnd = () => {
        if (!stagingDrag.isDragging) return;
        const wasSwiping = stagingDrag.isSwiping;
        const deltaX = stagingDrag.currentX - stagingDrag.startX;
        resetDrag();

        if (wasSwiping) {
            if (deltaX > 80) {
                stagingSwipeRight();
            } else if (deltaX < -80) {
                stagingSwipeLeft();
            } else {
                card.style.transition = 'transform 0.2s ease';
                card.style.transform = 'translate(0px, 0px) rotate(0deg)';
                const badgeAccept = document.getElementById('staging-badge-accept');
                const badgeReject = document.getElementById('staging-badge-reject');
                if (badgeAccept) badgeAccept.style.opacity = '0';
                if (badgeReject) badgeReject.style.opacity = '0';
            }
        }
    };

    if (!card._gestures_bound) {
        card._gestures_bound = true;

        // На тач-экранах: не блокируем интерактивные элементы, разделяем скролл/свайп
        card.addEventListener('touchstart', (e) => {
            if (e.target.closest('button, a, select, input, textarea, [data-no-swipe]')) return;
            const t = e.touches[0];
            onStart(t.clientX, t.clientY);
        }, { passive: true });

        // На мыши: не блокируем скролл и выделение текста внутри карточки
        card.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('button, a, select, input, textarea, .card-scroll-clean, [data-no-swipe]')) return;
            onStart(e.clientX, e.clientY);
        });
    }

    if (!window._staging_window_gestures_bound) {
        window._staging_window_gestures_bound = true;

        window.addEventListener('touchmove', (e) => {
            if (!stagingDrag.isDragging) return;
            const t = e.touches[0];
            onMove(t.clientX, t.clientY, e);
        }, { passive: false });

        window.addEventListener('touchend', () => {
            if (stagingDrag.isDragging) onEnd();
        });

        window.addEventListener('touchcancel', () => {
            if (stagingDrag.isDragging) onEnd();
        });

        window.addEventListener('mousemove', (e) => {
            if (!stagingDrag.isDragging) return;
            onMove(e.clientX, e.clientY, e);
        });

        window.addEventListener('mouseup', () => {
            if (stagingDrag.isDragging) onEnd();
        });
    }
}

// Горячие клавиши для Песочницы (Tinder-like Sandbox)
window.addEventListener('keydown', (e) => {
    const overlay = document.getElementById('staging-overlay');
    if (!overlay || overlay.classList.contains('hidden')) return;

    // Не перехватываем, если пользователь вводит текст в input/textarea
    const activeTag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
    if (activeTag === 'input' || activeTag === 'textarea' || document.activeElement.isContentEditable) return;

    // Закрытие модального окна отклоненных по Escape
    if (e.key === 'Escape') {
        const rejectedModal = document.getElementById('staging-rejected-modal');
        if (rejectedModal && !rejectedModal.classList.contains('hidden')) {
            closeRejectedDrawer();
            e.preventDefault();
            return;
        }
    }

    // Ctrl+Z или Cmd+Z или Backspace -> Отмена (Undo)
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z' || e.key === 'я' || e.key === 'Я')) {
        e.preventDefault();
        stagingUndo();
        return;
    }
    if (e.key === 'Backspace') {
        e.preventDefault();
        stagingUndo();
        return;
    }

    // Стрелка вправо -> Принять карточку
    if (e.key === 'ArrowRight') {
        e.preventDefault();
        stagingSwipeRight();
        return;
    }

    // Стрелка влево -> Отклонить карточку
    if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stagingSwipeLeft();
        return;
    }
});

// ============================================================================
// МОДАЛЬНОЕ ОКНО РЕДАКТИРОВАНИЯ И РУЧНОГО СОЗДАНИЯ КАРТОЧЕК
// ============================================================================
window.openManualCardModal = function() {
    if (window.isExperimentPhase1) {
        alert("Создание карточек вручную заблокировано на период Фазы 1 эксперимента.");
        return;
    }
    const modal = document.getElementById('card-editor-modal');
    const title = document.getElementById('card-editor-title');
    if (title) title.textContent = "СОЗДАНИЕ НОВОЙ КАРТОЧКИ";

    document.getElementById('edit-card-id').value = "";
    document.getElementById('edit-is-staging').value = "false";
    document.getElementById('edit-card-subject').value = currentSubject === 'all' ? 'generic' : currentSubject;
    document.getElementById('edit-card-text').value = "";
    document.getElementById('edit-card-secondary').value = "";
    document.getElementById('edit-card-translation').value = "";
    document.getElementById('edit-card-example').value = "";
    document.getElementById('edit-card-mnem-keyword').value = "";
    document.getElementById('edit-card-mnem-cue').value = "";

    if (modal) modal.classList.remove('hidden');
};

window.requestEditCard = function(cardId) {
    if (window.isExperimentPhase1) {
        alert("Редактирование карточек заблокировано на период Фазы 1 эксперимента (режим тестирования).");
        return;
    }
    const card = localCardsArchive.find(c => c.id === cardId);
    if (!card) return;

    const modal = document.getElementById('card-editor-modal');
    const title = document.getElementById('card-editor-title');
    if (title) title.textContent = `РЕДАКТИРОВАНИЕ КАРТОЧКИ #${cardId}`;

    document.getElementById('edit-card-id').value = cardId;
    document.getElementById('edit-is-staging').value = "false";
    document.getElementById('edit-card-subject').value = card.subject || currentSubject;
    document.getElementById('edit-card-text').value = card.text || "";
    document.getElementById('edit-card-secondary').value = card.secondary_text || "";
    document.getElementById('edit-card-translation').value = card.translation || "";
    document.getElementById('edit-card-example').value = card.example || "";

    let kw = "", cue = "";
    if (card.mnemonic && typeof card.mnemonic === 'object') {
        kw = card.mnemonic.keyword || "";
        cue = card.mnemonic.verbal_cue || "";
    }
    document.getElementById('edit-card-mnem-keyword').value = kw;
    document.getElementById('edit-card-mnem-cue').value = cue;

    if (modal) modal.classList.remove('hidden');
};

window.openStagingEditor = function() {
    if (currentStagingIndex >= stagingCards.length) return;
    const card = stagingCards[currentStagingIndex];
    const modal = document.getElementById('card-editor-modal');
    const title = document.getElementById('card-editor-title');
    if (title) title.textContent = "РЕДАКТИРОВАНИЕ КАРТОЧКИ В ПЕСОЧНИЦЕ";

    document.getElementById('edit-card-id').value = "";
    document.getElementById('edit-is-staging').value = "true";
    document.getElementById('edit-card-subject').value = stagingSubject;
    document.getElementById('edit-card-text').value = card.text || card.front || card.question || "";
    document.getElementById('edit-card-secondary').value = card.secondary_text || card.secondary || card.hint || "";
    document.getElementById('edit-card-translation').value = card.translation || card.back || card.answer || card.definition || "";
    document.getElementById('edit-card-example').value = card.example || "";

    let kw = "", cue = "";
    if (card.mnemonic && typeof card.mnemonic === 'object') {
        kw = card.mnemonic.keyword || "";
        cue = card.mnemonic.verbal_cue || "";
    }
    document.getElementById('edit-card-mnem-keyword').value = kw;
    document.getElementById('edit-card-mnem-cue').value = cue;

    if (modal) modal.classList.remove('hidden');
};

window.closeCardEditorModal = function() {
    const modal = document.getElementById('card-editor-modal');
    if (modal) modal.classList.add('hidden');
};

window.saveCardEditorData = async function() {
    const cardId = document.getElementById('edit-card-id')?.value;
    const isStaging = document.getElementById('edit-is-staging')?.value === "true";
    const subject = document.getElementById('edit-card-subject')?.value.trim() || 'generic';
    const text = document.getElementById('edit-card-text')?.value.trim();
    const secondary = document.getElementById('edit-card-secondary')?.value.trim();
    const translation = document.getElementById('edit-card-translation')?.value.trim();
    const example = document.getElementById('edit-card-example')?.value.trim();
    const mnemKw = document.getElementById('edit-card-mnem-keyword')?.value.trim();
    const mnemCue = document.getElementById('edit-card-mnem-cue')?.value.trim();

    if (!text || !translation) {
        alert("Лицевая сторона и перевод обязательны к заполнению!");
        return;
    }

    if (isStaging) {
        stagingCards[currentStagingIndex].text = text;
        stagingCards[currentStagingIndex].front = text;
        stagingCards[currentStagingIndex].secondary_text = secondary;
        stagingCards[currentStagingIndex].secondary = secondary;
        stagingCards[currentStagingIndex].hint = secondary;
        stagingCards[currentStagingIndex].translation = translation;
        stagingCards[currentStagingIndex].back = translation;
        stagingCards[currentStagingIndex].answer = translation;
        stagingCards[currentStagingIndex].example = example;
        stagingCards[currentStagingIndex].mnemonic = (mnemKw || mnemCue) ? { keyword: mnemKw, verbal_cue: mnemCue } : null;
        stagingSubject = subject.toLowerCase();

        const stagingSel = document.getElementById('staging-subject-select');
        if (stagingSel) {
            let hasOpt = false;
            for (let i = 0; i < stagingSel.options.length; i++) {
                if (stagingSel.options[i].value === stagingSubject) {
                    hasOpt = true;
                    break;
                }
            }
            if (!hasOpt && stagingSubject) {
                const opt = document.createElement('option');
                opt.value = stagingSubject;
                opt.textContent = subjectLabel(stagingSubject);
                stagingSel.appendChild(opt);
            }
            stagingSel.value = stagingSubject;
        }
        const titleEl = document.getElementById('staging-topic-title');
        if (titleEl) titleEl.textContent = `${subjectLabel(stagingSubject)} · ${stagingTheme}`;

        renderCurrentStagingCard();
        closeCardEditorModal();
        return;
    }

    if (cardId) {
        try {
            const res = await apiFetch(`/api/management/cards/${cardId}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    text: text,
                    secondary_text: secondary,
                    translation: translation,
                    example: example,
                    mnemonic_keyword: mnemKw,
                    mnemonic_cue: mnemCue
                })
            });
            if (res.ok) {
                const cleanSub = subject.toLowerCase();
                const origCard = (typeof localCardsArchive !== 'undefined' && localCardsArchive) ? localCardsArchive.find(c => c.id == cardId) : null;
                if (origCard && origCard.subject !== cleanSub && cleanSub) {
                    try {
                        await apiFetch(`/api/management/cards/${cardId}/move`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ target_subject: cleanSub })
                        });
                    } catch (mErr) {
                        console.error("Ошибка перемещения карточки:", mErr);
                    }
                }
                closeCardEditorModal();
                loadDataTab();
                await loadDynamicSubjects();
                updateGlobalBadges();
            } else {
                alert("Ошибка сохранения изменений карточки.");
            }
        } catch (e) {
            console.error("Сбой сохранения:", e);
            alert("Ошибка сети при сохранении карточки.");
        }
    } else {
        try {
            const res = await apiFetch('/api/management/cards', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    subject: subject,
                    phrase_title: "Пользовательские карточки",
                    text: text,
                    secondary_text: secondary,
                    translation: translation,
                    example: example,
                    mnemonic_keyword: mnemKw,
                    mnemonic_cue: mnemCue
                })
            });
            if (res.ok) {
                closeCardEditorModal();
                alert("Карточка успешно создана!");
                await loadDynamicSubjects();
                loadDataTab();
                updateGlobalBadges();
            } else {
                alert("Ошибка создания карточки.");
            }
        } catch (e) {
            console.error("Сбой создания карточки:", e);
            alert("Ошибка сети при создании карточки.");
        }
    }
};

window.regenerateStagingMnemonic = async function() {
    if (currentStagingIndex >= stagingCards.length) return;
    const card = stagingCards[currentStagingIndex];
    try {
        const pref = localStorage.getItem('assoc_preference') || 'acoustic';
        const res = await apiFetch('/api/management/cards/0/regenerate_mnemonic', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                preference: pref,
                text: card.text || '',
                translation: card.translation || '',
                subject: card.subject || currentSubject || ''
            })
        });
        if (res.ok) {
            const data = await res.json();
            if (data.mnemonic) {
                card.mnemonic = data.mnemonic;
                const kw = typeof data.mnemonic === 'object' ? data.mnemonic.keyword : data.mnemonic;
                const cue = typeof data.mnemonic === 'object' ? data.mnemonic.verbal_cue : '';
                const mnemEl = document.getElementById('staging-card-mnemonic');
                const mnemBox = document.getElementById('staging-card-mnemonic-box');
                if (mnemEl && mnemBox) {
                    mnemEl.textContent = cue ? `${kw}: ${cue}` : kw;
                    mnemBox.classList.remove('hidden');
                }
            }
        }
    } catch (e) {
        console.error("Сбой генерации мнемоники в Staging:", e);
    }
};

window.generateEditorMnemonic = async function() {
    const textEl = document.getElementById('edit-card-text');
    const transEl = document.getElementById('edit-card-translation');
    const subEl = document.getElementById('edit-card-subject');
    const btn = document.getElementById('btn-gen-editor-mnem');
    const text = textEl ? textEl.value.trim() : '';
    const trans = transEl ? transEl.value.trim() : '';
    const sub = subEl ? subEl.value.trim() : (currentSubject || '');

    if (!text || !trans) {
        alert("Сначала укажите термин на лицевой стороне и значение на обороте.");
        return;
    }

    const oldBtnText = btn ? btn.innerHTML : '';
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="material-symbols-outlined text-xs animate-spin">refresh</span>Генерация...';
    }

    try {
        const pref = localStorage.getItem('assoc_preference') || 'visual';
        const res = await apiFetch('/api/management/cards/0/regenerate_mnemonic', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ preference: pref, text, translation: trans, subject: sub })
        });
        if (res.ok) {
            const data = await res.json();
            if (data.mnemonic) {
                const kwInput = document.getElementById('edit-card-mnem-keyword');
                const cueInput = document.getElementById('edit-card-mnem-cue');
                if (kwInput && cueInput) {
                    kwInput.value = data.mnemonic.keyword || '';
                    cueInput.value = data.mnemonic.verbal_cue || '';
                }
            }
        } else {
            const err = await res.json();
            alert(err.detail || "Не удалось сгенерировать мнемонику.");
        }
    } catch (e) {
        console.error("Ошибка генерации мнемоники:", e);
        alert("Сетевая ошибка при генерации мнемоники.");
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = oldBtnText;
        }
    }
};

// --- ДОПОЛНИТЕЛЬНЫЙ ФУНКЦИОНАЛ: МАССОВЫЕ ДЕЙСТВИЯ И КОГНИТИВНЫЙ ОПРОС ---

window.startPress = function(e, cardId) {
    if (isSelectionMode) return;
    if (e.target.closest('button') || e.target.closest('input')) return;
    pressTimer = setTimeout(() => {
        activateSelectionMode(cardId);
    }, 700);
};

window.cancelPress = function() {
    clearTimeout(pressTimer);
};

window.onRowClick = function(e, cardId) {
    if (e.target.closest('button') || e.target.closest('input')) return;
    if (!isSelectionMode) {
        if (typeof window.openCardView === 'function') window.openCardView(cardId);
        return;
    }
    const cb = document.querySelector(`.card-checkbox[data-card-id="${cardId}"]`);
    if (cb) {
        cb.checked = !cb.checked;
        updateBulkActionBar();
    }
};

window.onCardCheckboxChange = function(e) {
    updateBulkActionBar();
};

function activateSelectionMode(initialCardId = null) {
    isSelectionMode = true;
    const container = document.getElementById('data-container');
    if (container) container.classList.add('selection-mode-active');
    
    const toggleBtn = document.getElementById('bulk-select-toggle');
    if (toggleBtn) {
        toggleBtn.textContent = 'Отмена';
        toggleBtn.className = "archive-action archive-action-active";
    }
    
    populateBulkSubjects();
    
    // Показываем чекбоксы
    document.querySelectorAll('.card-checkbox').forEach(cb => cb.style.display = 'block');
    
    if (initialCardId) {
        const cb = document.querySelector(`.card-checkbox[data-card-id="${initialCardId}"]`);
        if (cb) cb.checked = true;
    }
    updateBulkActionBar();
}

function deactivateSelectionMode() {
    isSelectionMode = false;
    const container = document.getElementById('data-container');
    if (container) container.classList.remove('selection-mode-active');
    
    const toggleBtn = document.getElementById('bulk-select-toggle');
    if (toggleBtn) {
        toggleBtn.textContent = 'Выбрать';
        toggleBtn.className = "archive-action";
    }
    
    // Скрываем чекбоксы и сбрасываем состояние
    document.querySelectorAll('.card-checkbox').forEach(cb => {
        cb.checked = false;
        cb.style.display = 'none';
    });
    updateBulkActionBar();
}
window.exitBulkMode = deactivateSelectionMode;

function updateBulkActionBar() {
    const checkedBoxes = document.querySelectorAll('.card-checkbox:checked');
    const count = checkedBoxes.length;
    const actionBar = document.getElementById('bulk-action-bar');
    const countSpan = document.getElementById('bulk-selected-count');
    
    if (count > 0) {
        if (countSpan) countSpan.textContent = `Выбрано карточек: ${count}`;
        if (actionBar) {
            actionBar.classList.remove('hidden');
            setTimeout(() => {
                actionBar.classList.remove('translate-y-full');
            }, 10);
        }
    } else {
        if (actionBar) {
            actionBar.classList.add('translate-y-full');
            setTimeout(() => {
                if (document.querySelectorAll('.card-checkbox:checked').length === 0) {
                    actionBar.classList.add('hidden');
                }
            }, 300);
        }
    }
}

function populateBulkSubjects() {
    const bulkSelector = document.getElementById('bulk-target-subject');
    const mainSelector = document.getElementById('subject-selector');
    if (!bulkSelector || !mainSelector) return;
    
    bulkSelector.innerHTML = '';
    Array.from(mainSelector.options).forEach(opt => {
        if (opt.value !== 'all' && opt.value !== currentSubject && !isServiceSubjectOption(opt.value)) {
            const newOpt = document.createElement('option');
            newOpt.value = opt.value;
            newOpt.textContent = opt.textContent;
            bulkSelector.appendChild(newOpt);
        }
    });
}

window.executeBulkMove = async function() {
    if (window.isExperimentPhase1) {
        alert("Перенос карточек заблокирован на время Фазы 1 эксперимента.");
        return;
    }
    const bulkSelector = document.getElementById('bulk-target-subject');
    if (!bulkSelector) return;
    const targetSubject = bulkSelector.value;
    if (!targetSubject) {
        alert("Выберите целевой предмет для переноса.");
        return;
    }
    
    const checkedBoxes = document.querySelectorAll('.card-checkbox:checked');
    const cardIds = Array.from(checkedBoxes).map(cb => parseInt(cb.getAttribute('data-card-id')));
    
    if (cardIds.length === 0) {
        alert("Не выбрано ни одной карточки.");
        return;
    }
    
    try {
        const response = await apiFetch('/api/data/cards/move', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                card_ids: cardIds,
                target_subject: targetSubject
            })
        });
        
        if (response.ok) {
            cardIds.forEach(id => {
                const row = document.getElementById(`archive-row-${id}`);
                if (row) {
                    row.style.transition = 'all 0.3s ease';
                    row.style.opacity = '0';
                    row.style.transform = 'translateX(-20px)';
                    setTimeout(() => {
                        row.remove();
                    }, 300);
                }
                localCardsArchive = localCardsArchive.filter(c => c.id !== id);
            });
            
            deactivateSelectionMode();
            updateGlobalBadges();
        } else {
            const errData = await response.json();
            alert("Ошибка при массовом переносе: " + (errData.detail || "Неизвестная ошибка"));
        }
    } catch (e) {
        console.error("Сбой массового переноса:", e);
        alert("Ошибка сети при массовом переносе.");
    }
};

window.executeBulkDelete = async function() {
    if (window.isExperimentPhase1) {
        alert("Удаление карточек заблокировано на время Фазы 1 эксперимента.");
        return;
    }
    const checkedBoxes = document.querySelectorAll('.card-checkbox:checked');
    const cardIds = Array.from(checkedBoxes).map(cb => parseInt(cb.getAttribute('data-card-id')));
    
    if (cardIds.length === 0) {
        alert("Не выбрано ни одной карточки.");
        return;
    }
    
    if (!confirm(`Вы действительно хотите безвозвратно удалить ${cardIds.length} выбранных карточек?`)) {
        return;
    }
    
    try {
        const response = await apiFetch('/api/data/cards/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ card_ids: cardIds })
        });
        
        if (response.ok) {
            cardIds.forEach(id => {
                const row = document.getElementById(`archive-row-${id}`);
                if (row) {
                    row.style.transition = 'all 0.3s ease';
                    row.style.opacity = '0';
                    row.style.transform = 'translateX(-20px)';
                    setTimeout(() => {
                        row.remove();
                    }, 300);
                }
                localCardsArchive = localCardsArchive.filter(c => c.id !== id);
            });
            
            deactivateSelectionMode();
            updateGlobalBadges();
            await loadDynamicSubjects();
        } else {
            const errData = await response.json();
            alert("Ошибка при массовом удалении: " + (errData.detail || "Неизвестная ошибка"));
        }
    } catch (e) {
        console.error("Сбой массового удаления:", e);
        alert("Ошибка сети при массовом удалении.");
    }
};

// ============================================================================
// УПРАВЛЕНИЕ ПРЕДМЕТАМИ (СПИСОК, ПЕРЕИМЕНОВАНИЕ, УДАЛЕНИЕ)
// ============================================================================

window.openSubjectsManagerModal = async function() {
    const modal = document.getElementById('subjects-manager-modal');
    if (modal) modal.classList.remove('hidden');
    await loadSubjectsManagerList();
};

window.closeSubjectsManagerModal = function() {
    const modal = document.getElementById('subjects-manager-modal');
    if (modal) modal.classList.add('hidden');
};

window.loadSubjectsManagerList = async function() {
    const container = document.getElementById('subjects-manager-list');
    if (!container) return;
    
    container.innerHTML = '<div class="text-center py-6 text-neutral-400 text-xs font-mono">Загрузка предметов...</div>';
    
    try {
        const res = await apiFetch('/api/data/subjects/details');
        if (!res.ok) {
            container.innerHTML = '<div class="text-center py-6 text-secondary text-xs font-mono">Не удалось загрузить предметы</div>';
            return;
        }
        const data = await res.json();
        const subjects = data.subjects || [];
        
        if (subjects.length === 0) {
            container.innerHTML = '<div class="text-center py-6 text-neutral-400 text-xs font-mono">Нет созданных предметов</div>';
            return;
        }
        
        container.innerHTML = '';
        subjects.forEach(sub => {
            const row = document.createElement('div');
            row.className = "flex items-center justify-between py-2.5 px-2 hover:bg-neutral-50 dark:hover:bg-neutral-800/40 rounded-xl transition-colors";
            
            const isCurrent = sub.slug === currentSubject;
            const badgeHtml = isCurrent ? '<span class="text-[9px] px-1.5 py-0.5 bg-primary text-on-primary font-bold rounded">ТЕКУЩИЙ</span>' : '';
            
            row.innerHTML = `
                <div class="flex flex-col min-w-0 pr-2">
                    <div class="font-bold text-xs text-neutral-800 dark:text-neutral-200 font-sans truncate flex items-center gap-1.5">
                        <span class="truncate">${escapeHTML(subjectLabel(sub.slug || sub.name))}</span>
                        ${badgeHtml}
                    </div>
                    <div class="text-[10px] text-neutral-400 font-mono mt-0.5">
                        Карточек: <span class="font-bold text-neutral-600 dark:text-neutral-300">${sub.cards_count}</span>
                    </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                    <button onclick="shareSubjectDeck('${escapeHTML(sub.slug)}')" class="px-2 py-1 text-[10px] font-mono font-bold uppercase border border-primary text-primary hover:bg-primary hover:text-on-primary rounded-lg transition-all flex items-center gap-1" title="Поделиться колодой в Telegram">
                        <span class="material-symbols-outlined text-[12px]">share</span>
                        <span>Поделиться</span>
                    </button>
                    <button onclick="openSubjectSourcesModal('${escapeHTML(sub.slug)}')" class="px-2 py-1 text-[10px] font-mono font-bold uppercase border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-700 rounded-lg transition-all" title="Материалы, из которых собран курс">
                        Материалы
                    </button>
                    <button onclick="openSubjectRenameModal('${escapeHTML(sub.slug)}')" class="px-2 py-1 text-[10px] font-mono font-bold uppercase border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-700 rounded-lg transition-all" title="Переименовать предмет">
                        Имя
                    </button>
                    <button onclick="deleteSubjectByName('${escapeHTML(sub.slug)}')" class="px-2 py-1 text-[10px] font-mono font-bold uppercase border border-secondary text-secondary hover:bg-secondary hover:text-on-secondary rounded-lg transition-all" title="Удалить предмет">
                        Удалить
                    </button>
                </div>
            `;
            container.appendChild(row);
        });
    } catch (e) {
        console.error("Сбой загрузки списка предметов:", e);
        container.innerHTML = '<div class="text-center py-6 text-secondary text-xs font-mono">Ошибка загрузки списка предметов</div>';
    }
};

window.shareSubjectDeck = async function(subjectSlug) {
    if (!subjectSlug || subjectSlug === 'all') {
        alert("Выберите конкретный предмет для шеринга.");
        return;
    }
    const btn = event?.target?.closest('button');
    const oldHtml = btn ? btn.innerHTML : '';
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="material-symbols-outlined text-[12px] animate-spin">sync</span> Ждем...';
    }
    try {
        const res = await apiFetch('/api/data/cards/share', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subject: subjectSlug })
        });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            alert("Ошибка создания ссылки для шеринга: " + (err.detail || "Неизвестная ошибка"));
            return;
        }
        const data = await res.json();
        const shareUrl = data.share_url;
        const deckTitle = data.title || subjectLabel(subjectSlug);
        const totalCards = data.total_cards || 0;
        const shareMsg = `Колода Data Grinder: «${deckTitle}» (${totalCards} карточек). Откройте ссылку для добавления в бота:`;
        const tgShareUrl = `https://t.me/share/url?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(shareMsg)}`;
        
        if (window.Telegram?.WebApp?.openTelegramLink) {
            window.Telegram.WebApp.openTelegramLink(tgShareUrl);
        } else if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(shareUrl);
            alert(`Ссылка на колоду скопирована в буфер обмена!\n\n${shareUrl}`);
        } else {
            prompt("Скопируйте ссылку на колоду:", shareUrl);
        }
    } catch (e) {
        console.error("Сбой шеринга колоды:", e);
        alert("Ошибка сети при подготовке ссылки для шеринга.");
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = oldHtml;
        }
    }
};

// Материалы курса: новый материал добавляется к предмету, а здесь его можно убрать, не трогая остальные
window.openSubjectSourcesModal = async function(subjectSlug) {
    const modal = document.getElementById('subject-sources-modal');
    const list = document.getElementById('subject-sources-list');
    const label = document.getElementById('subject-sources-subject');
    if (!modal || !list) return;
    modal.dataset.subject = subjectSlug;
    if (label) label.textContent = subjectLabel(subjectSlug);
    modal.classList.remove('hidden');
    list.innerHTML = '<div class="text-center py-6 text-neutral-400 text-xs font-mono">Загрузка...</div>';
    try {
        const res = await apiFetch('/api/path/' + encodeURIComponent(subjectSlug) + '/sources');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const sources = data.sources || [];
        const totalEl = document.getElementById('subject-sources-total');
        if (totalEl) {
            const cards = sources.reduce((a, s) => a + (s.cards || 0), 0);
            totalEl.textContent = sources.length
                ? `Всего в курсе ${cards} карточек из ${sources.length} ${sources.length === 1 ? 'материала' : 'материалов'}. Колода не раздувается: новый материал получает карточки только на то, чего в курсе ещё нет, и не больше общего потолка предмета.`
                : '';
        }
        if (!sources.length) {
            list.innerHTML = '<div class="text-center py-6 text-neutral-400 text-xs font-mono">Материалов нет. Карточки этого предмета созданы вручную или импортом.</div>';
            return;
        }
        list.innerHTML = '';
        sources.forEach(src => {
            const row = document.createElement('div');
            row.className = 'flex items-center justify-between gap-2 py-2.5 px-2 rounded-xl';
            const size = src.chars ? (Math.max(1, Math.round(src.chars / 1000)) + ' тыс. знаков · ') : '';
            row.innerHTML = `
                <div class="flex flex-col min-w-0">
                    <div class="font-bold text-xs text-neutral-800 dark:text-neutral-200 truncate">${escapeHTML(src.name || 'Материал')}</div>
                    <div class="text-[10px] text-neutral-400 font-mono mt-0.5">${size}тем: ${src.nodes} · карточек: ${src.cards} · ответов: ${src.reviews}</div>
                </div>
                <button class="shrink-0 px-2 py-1 text-[10px] font-mono font-bold uppercase border border-secondary text-secondary hover:bg-secondary hover:text-on-secondary rounded-lg transition-all">Удалить</button>`;
            row.querySelector('button').addEventListener('click', () => deleteSubjectSource(subjectSlug, src));
            list.appendChild(row);
        });
    } catch (e) {
        console.error('Сбой загрузки материалов:', e);
        list.innerHTML = '<div class="text-center py-6 text-secondary text-xs font-mono">Не удалось загрузить материалы</div>';
    }
};

// Колода предмета в Anki (.apkg): файлом или документом в чат с ботом
window.exportSubjectAnki = async function(mode) {
    const modal = document.getElementById('subject-sources-modal');
    const subject = modal && modal.dataset.subject;
    if (!subject) return;
    try {
        if (mode === 'chat') {
            const res = await apiFetch('/api/export/anki/send?subject=' + encodeURIComponent(subject), { method: 'POST' });
            const body = await res.json().catch(() => ({}));
            alert(res.ok ? `Отправил в чат с ботом: ${body.cards} карточек.` : (body.detail || 'Не получилось отправить.'));
            return;
        }
        const res = await apiFetch('/api/export/anki?subject=' + encodeURIComponent(subject));
        if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            alert(body.detail || 'Не получилось собрать колоду.');
            return;
        }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = `data_grinder_${subject}.apkg`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
        console.error('Сбой экспорта в Anki:', e);
        alert('Не получилось. Проверьте связь и попробуйте ещё раз.');
    }
};

window.closeSubjectSourcesModal = function() {
    const modal = document.getElementById('subject-sources-modal');
    if (modal) modal.classList.add('hidden');
};

window.deleteSubjectSource = async function(subjectSlug, src) {
    const msg = `Удалить материал «${src.name}»?\n\nБудут удалены его темы, уроки, карточки (${src.cards}) и ответы по ним (${src.reviews}). ` +
                `Остальные материалы предмета и их прогресс останутся.`;
    if (!confirm(msg)) return;
    try {
        const res = await apiFetch('/api/path/' + encodeURIComponent(subjectSlug) + '/sources/' + src.id, { method: 'DELETE' });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            alert('Не удалось удалить материал: ' + (err.detail || ('HTTP ' + res.status)));
            return;
        }
        await openSubjectSourcesModal(subjectSlug);
        if (typeof loadSubjectsManagerList === 'function') loadSubjectsManagerList();
        if (typeof loadDynamicSubjects === 'function') await loadDynamicSubjects();
        if (typeof updateGlobalBadges === 'function') updateGlobalBadges();
    } catch (e) {
        console.error('Сбой удаления материала:', e);
        alert('Сбой сети при удалении материала.');
    }
};

window.shareCurrentSubject = function() {
    shareSubjectDeck(currentSubject);
};

window.openSubjectRenameModal = function(subjectSlug) {
    if (!subjectSlug || subjectSlug === 'all') {
        alert("Нельзя переименовать общий вид «Все предметы». Выберите конкретный предмет.");
        return;
    }
    const oldInput = document.getElementById('rename-old-subject');
    const oldLabel = document.getElementById('rename-old-label');
    const newInput = document.getElementById('rename-new-input');
    const modal = document.getElementById('subject-rename-modal');
    
    if (oldInput) oldInput.value = subjectSlug;
    if (oldLabel) oldLabel.textContent = subjectLabel(subjectSlug);
    if (newInput) {
        newInput.value = subjectSlug;
    }
    if (modal) {
        modal.classList.remove('hidden');
        if (newInput) {
            setTimeout(() => {
                newInput.focus();
                newInput.select();
            }, 50);
        }
    }
};

window.closeSubjectRenameModal = function() {
    const modal = document.getElementById('subject-rename-modal');
    if (modal) modal.classList.add('hidden');
    const newInput = document.getElementById('rename-new-input');
    if (newInput) newInput.value = '';
};

window.submitSubjectRename = async function() {
    const oldSub = (document.getElementById('rename-old-subject')?.value || '').trim().toLowerCase();
    const newSub = window.normalizeSubjectName(document.getElementById('rename-new-input')?.value);
    
    if (!oldSub || !newSub) {
        alert("Название предмета не может быть пустым.");
        return;
    }
    if (newSub === 'all') {
        alert("Нельзя использовать имя 'all' (зарезервировано).");
        return;
    }
    try {
        const response = await apiFetch('/api/data/subjects/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ old_subject: oldSub, new_subject: newSub })
        });
        
        if (response.ok) {
            const resData = await response.json();
            closeSubjectRenameModal();
            
            currentSubject = newSub;
            localStorage.setItem('selected_subject', currentSubject);
            localStorage.removeItem('grinder_cached_subjects');
            
            await loadDynamicSubjects();
            const mainSel = document.getElementById('subject-selector');
            if (mainSel && currentSubject) mainSel.value = currentSubject;
            
            const managerModal = document.getElementById('subjects-manager-modal');
            if (managerModal && !managerModal.classList.contains('hidden')) {
                await loadSubjectsManagerList();
            }
            
            if (currentTab === 'config' || currentTab === 'upload') await loadConfigTab();
            if (currentTab === 'data') await loadArchiveData();
            if (currentTab === 'stats') await loadStatsTab();
            await fetchActiveSession();
            
            alert(`Предмет успешно переименован в «${subjectLabel(newSub)}». Обновлено карточек: ${resData.cards_updated || 0}.`);
        } else {
            const errData = await response.json();
            alert("Ошибка при переименовании: " + (errData.detail || "Неизвестная ошибка"));
        }
    } catch (e) {
        console.error("Сбой переименования предмета:", e);
        alert("Ошибка сети при переименовании предмета.");
    }
};

window.renameCurrentSubject = function() {
    if (!currentSubject || currentSubject === 'all') {
        alert("Нельзя переименовать общий вид «Все предметы». Выберите конкретный предмет.");
        return;
    }
    openSubjectRenameModal(currentSubject);
};

window.deleteSubjectByName = async function(subjectSlug) {
    if (!subjectSlug || subjectSlug === 'all') {
        alert("Нельзя удалить общий вид «Все предметы».");
        return;
    }
    
    const subName = subjectLabel(subjectSlug);
    if (!confirm(`ВНИМАНИЕ! Удалить предмет «${subName}» и ВСЕ связанные с ним карточки? Это действие необратимо!`)) {
        return;
    }
    
    try {
        const response = await apiFetch(`/api/data/subjects/${encodeURIComponent(subjectSlug)}`, {
            method: 'DELETE'
        });
        
        if (response.ok) {
            if (currentSubject === subjectSlug) {
                currentSubject = 'all';
                localStorage.setItem('selected_subject', 'all');
            }
            
            await loadDynamicSubjects();
            const mainSel = document.getElementById('subject-selector');
            if (mainSel) mainSel.value = currentSubject;
            
            const managerModal = document.getElementById('subjects-manager-modal');
            if (managerModal && !managerModal.classList.contains('hidden')) {
                await loadSubjectsManagerList();
            }
            
            if (currentTab === 'config' || currentTab === 'upload') await loadConfigTab();
            if (currentTab === 'data') await loadArchiveData();
            if (currentTab === 'stats') await loadStatsTab();
            await fetchActiveSession();
            
            alert(`Предмет [${subName}] успешно удален.`);
        } else {
            const errData = await response.json();
            alert("Ошибка при удалении предмета: " + (errData.detail || "Неизвестная ошибка"));
        }
    } catch (e) {
        console.error("Сбой при удалении предмета:", e);
        alert("Ошибка сети при удалении предмета.");
    }
};

window.deleteCurrentSubject = async function() {
    if (!currentSubject || currentSubject === 'all') {
        alert("Нельзя удалить общий вид «Все предметы». Выберите конкретный предмет.");
        return;
    }
    await deleteSubjectByName(currentSubject);
};

window.submitDailySessionSurvey = async function() {
    const btn = document.getElementById('survey-submit-btn');
    if (btn) {
        btn.disabled = true;
        btn.innerText = "Отправляю…";
    }
    
    const mental = parseInt(document.getElementById('survey-mental')?.value || '3');
    const assoc = parseInt(document.getElementById('survey-assoc')?.value || '3');
    const retention = parseInt(document.getElementById('survey-retention')?.value || '3');
    
    const durationSeconds = Math.max(10, (52 * 60) - timeRemaining);
    
    try {
        const response = await apiFetch(`/api/stats/daily_session?tg_id=${tgId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mental_effort: mental,
                association_utility: assoc,
                perceived_retention: retention,
                session_duration: durationSeconds
            })
        });
        
        if (response.ok) {
            triggerHaptic('success');
            if (window.showNotification) {
                window.showNotification("Отчет сессии сохранен для аналитики FSRS!", "success");
            } else {
                alert("Спасибо! Ответы сохранены.");
            }
            window.surveyCompletedToday = true;
            
            const surveyContainer = document.getElementById('survey-container');
            if (surveyContainer) surveyContainer.classList.add('hidden');
            if (btn) {
                btn.disabled = false;
                btn.innerText = "Отправить";
            }
            
            if (typeof window.showSessionDebrief === 'function') {
                window.showSessionDebrief();
            } else {
                window.exitToSessionMenu();
            }
        } else {
            alert("Ошибка при отправке отчета сессии.");
            if (btn) {
                btn.disabled = false;
                btn.innerText = "Отправить";
            }
        }
    } catch (e) {
        console.error("Сбой отправки опроса:", e);
        alert("Сбой сети при отправке отчета.");
        if (btn) {
            btn.disabled = false;
            btn.innerText = "Отправить";
        }
    }
};

window.exportCardsJSON = async function() {
    try {
        const sub = (typeof currentSubject !== 'undefined' && currentSubject) ? currentSubject : 'all';
        const res = await apiFetch(`/api/data/cards/export?subject=${sub}`);
        if (!res.ok) {
            alert("Ошибка выгрузки карточек с сервера");
            return;
        }
        const blob = await res.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `grinder_deck_${sub}.json`;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        a.remove();
    } catch (err) {
        console.error("Ошибка экспорта карточек:", err);
        alert("Не удалось скачать карточки: " + err.message);
    }
};

/* ==========================================================================
   MILESTONE 4: KNOWLEDGE GRAPH & TREE MINDMAP CONTROLLER
   ========================================================================== */

function getActiveDeckSubject() {
    if (currentSubject && currentSubject !== 'all') return currentSubject;
    const sel = document.getElementById('subject-selector');
    if (sel && sel.options) {
        for (let i = 0; i < sel.options.length; i++) {
            const val = sel.options[i].value;
            if (val && val !== 'all' && !isServiceSubjectOption(val)) return val;
        }
    }
    return currentKgSubject || '';
}

let currentKgSubject = '';
let currentKgGraphData = null;
let currentKgView = 'tree'; // 'tree' | 'graph'
let currentKgLayout = 'constellation'; // 'constellation' (облака тем) | 'radial' | 'tree' (сверху вниз) | 'horizontal' (слева направо)
let currentForceGraphInstance = null;

// Динамический асинхронный загрузчик библиотек физики графа (D3 & ForceGraph)
let graphVendorLoadingPromise = null;
function ensureGraphVendorLoaded() {
    if (window.ForceGraph && window.d3) {
        return Promise.resolve();
    }
    if (graphVendorLoadingPromise) {
        return graphVendorLoadingPromise;
    }
    graphVendorLoadingPromise = new Promise((resolve, reject) => {
        const loadScript = (src) => new Promise((res, rej) => {
            if (document.querySelector(`script[src="${src}"]`)) {
                res();
                return;
            }
            const s = document.createElement('script');
            s.src = src;
            s.async = false;
            s.onload = () => res();
            s.onerror = (e) => rej(new Error(`Failed to load ${src}`));
            document.head.appendChild(s);
        });

        loadScript('/vendor/d3.min.js')
            .then(() => loadScript('/vendor/force-graph.min.js'))
            .then(() => {
                console.log('[Graph] Библиотеки D3 и ForceGraph успешно загружены в фоновом режиме');
                resolve();
            })
            .catch(err => {
                console.error('[Graph Vendor Load Error]', err);
                graphVendorLoadingPromise = null;
                reject(err);
            });
    });
    return graphVendorLoadingPromise;
}

// Цвета категорий узлов (Neon Dark Cyber theme)
const KG_CATEGORY_COLORS = {
    'authority': '#f59e0b',     // Amber / Gold
    'instance': '#06b6d4',      // Cyan
    'condition': '#10b981',     // Emerald
    'exception': '#f43f5e',     // Rose
    'legal_status': '#a855f7',  // Violet / Purple
    // Статусы узлов «Пути знаний»
    'locked': '#94a3b8',        // Серый силуэт
    'open': '#3b82f6',          // Синий — можно начать урок
    'lesson_done': '#f59e0b',   // Янтарный — урок пройден, идут карточки
    'mastered': '#10b981',      // Изумрудный — освоено
    'default': '#3b82f6'        // Blue
};

const KG_CATEGORY_NAMES = {
    'authority': 'Орган / Компетенция',
    'instance': 'Инстанция / Звено',
    'condition': 'Условие / Основание',
    'exception': 'Исключение / Изъятие',
    'legal_status': 'Правовой статус',
    'locked': 'Закрыто',
    'open': 'Открыто',
    'lesson_done': 'Урок пройден',
    'mastered': 'Освоено'
};

const PATH_TIER_NAMES = ['Основы', 'Тема', 'Подтема', 'Кейс'];
let currentPathState = null;

// Узлы «Пути знаний» → формат графа: id = ключ узла, цвет = статус, размер = ярус.
// Линии дерева (родитель → ребёнок) строятся по тому же структурному дереву, что и раскладка
// (07a_path_layout.js), и добавляются первыми; смысловые связи ИИ — только между ещё не связанными узлами.
function pathStateToGraphData(state) {
    const nodes = (state.nodes || []).map(n => ({
        id: n.key,
        db_id: n.id,
        name: n.name,
        category: n.status,
        status: n.status,
        summary: n.summary || '',
        level: Math.min(n.tier, 2),
        tier: n.tier,
        parent_id: n.parent_key || undefined,
        prereq_keys: n.prereq_keys || [],
        lesson_status: n.lesson_status,
        facts_count: n.facts_count || 0,
        cards_total: n.cards_total || 0,
        cards_answered: n.cards_answered || 0,
        is_learned: n.status === 'mastered',
        card_state: n.status === 'mastered' ? 2 : (n.status === 'lesson_done' ? 1 : 0)
    }));
    const tree = buildPathTree(nodes);
    const edges = [];
    const linked = new Set();
    const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
    nodes.forEach(n => {
        const p = tree.parent.get(n.id);
        if (!p || p === PATH_COURSE_ID) return;
        n.path_parent = p;
        linked.add(pairKey(p, n.id));
        const isMapParent = n.parent_id === p;
        edges.push({
            source: p,
            target: n.id,
            relation: isMapParent ? 'part_of' : 'prereq',
            label: isMapParent ? 'включает' : 'открывает путь к',
            __structural: true
        });
    });
    (state.edges || []).forEach(e => {
        if (e.from === e.to || linked.has(pairKey(e.from, e.to))) return;
        linked.add(pairKey(e.from, e.to));
        edges.push({ source: e.from, target: e.to, relation: e.relation, label: e.label });
    });
    return { nodes, edges };
}

const KG_RELATION_STYLES = {
    'subject_to_jurisdiction': {
        color: '#60a5fa',        // Яркий синий (структура/институт)
        lightColor: '#2563eb',
        label: 'входит в структуру',
        icon: 'schema',
        borderClass: 'border-blue-500/30 hover:border-blue-500',
        textClass: 'text-blue-600 dark:text-blue-400',
        bgClass: 'bg-blue-50/70 dark:bg-blue-950/40'
    },
    'demarcated_from': {
        color: '#fbbf24',        // Яркий янтарный (разграничение компетенции)
        lightColor: '#d97706',
        label: 'разграничивается с',
        icon: 'compare_arrows',
        borderClass: 'border-amber-500/30 hover:border-amber-500',
        textClass: 'text-amber-600 dark:text-amber-400',
        bgClass: 'bg-amber-50/70 dark:bg-amber-950/40'
    },
    'appealed_to': {
        color: '#22d3ee',        // Яркий циан (обжалование / инстанция)
        lightColor: '#0891b2',
        label: 'обжалуется в',
        icon: 'upgrade',
        borderClass: 'border-cyan-500/30 hover:border-cyan-500',
        textClass: 'text-cyan-600 dark:text-cyan-400',
        bgClass: 'bg-cyan-50/70 dark:bg-cyan-950/40'
    },
    'excludes_application': {
        color: '#fb7185',        // Яркий кораллово-розовый (исключение нормы)
        lightColor: '#e11d48',
        label: 'исключает применение',
        icon: 'block',
        borderClass: 'border-rose-500/30 hover:border-rose-500',
        textClass: 'text-rose-600 dark:text-rose-400',
        bgClass: 'bg-rose-50/70 dark:bg-rose-950/40'
    },
    // «Путь знаний»: пререквизит — тема открывается после освоения этого узла
    'prereq': {
        color: '#a78bfa',
        lightColor: '#7c3aed',
        label: 'открывает путь к',
        icon: 'lock_open',
        borderClass: 'border-violet-300 dark:border-violet-700 hover:border-primary',
        textClass: 'text-violet-700 dark:text-violet-300',
        bgClass: 'bg-violet-50 dark:bg-violet-950/40'
    },
    'default': {
        color: '#94a3b8',        // Светло-серебристый сланец
        lightColor: '#64748b',
        label: 'связь',
        icon: 'arrow_forward',
        borderClass: 'border-neutral-300 dark:border-neutral-700 hover:border-primary',
        textClass: 'text-neutral-600 dark:text-neutral-400',
        bgClass: 'bg-neutral-50 dark:bg-neutral-800/60'
    }
};

function getKgRelationStyle(rel) {
    const key = (rel || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    return KG_RELATION_STYLES[key] || KG_RELATION_STYLES['default'];
}

function getKgRelationChipClass(rel) {
    const key = (rel || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    if (key === 'subject_to_jurisdiction') return 'chip-relation chip-relation-jurisdiction';
    if (key === 'demarcated_from') return 'chip-relation chip-relation-demarcated';
    if (key === 'appealed_to') return 'chip-relation chip-relation-appealed';
    if (key === 'excludes_application') return 'chip-relation chip-relation-excluded';
    return 'chip-relation chip-relation-default';
}

function getKgNodeColor(category) {
    return KG_CATEGORY_COLORS[category] || KG_CATEGORY_COLORS['default'];
}

function getKgRelationLinkColor(relation, isLit, isDark, softMultiplier = 1.0) {
    const key = (relation || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    const style = getKgRelationStyle(key);

    if (isLit) {
        // Подсвеченное / активное состояние: сочные чистые цвета как в основном приложении
        return isDark ? (style.color || '#38bdf8') : (style.lightColor || style.color || '#0284c7');
    }

    // Спокойное состояние: яркие, насыщенные цвета приложения без блеклости
    if (key === 'subject_to_jurisdiction') {
        return isDark
            ? `rgba(96, 165, 250, ${Math.min(1.0, 0.52 * softMultiplier)})`
            : `rgba(37, 99, 235, ${Math.min(1.0, 0.45 * softMultiplier)})`;
    }
    if (key === 'demarcated_from') {
        return isDark
            ? `rgba(251, 191, 36, ${Math.min(1.0, 0.65 * softMultiplier)})`
            : `rgba(217, 119, 6, ${Math.min(1.0, 0.55 * softMultiplier)})`;
    }
    if (key === 'appealed_to') {
        return isDark
            ? `rgba(34, 211, 238, ${Math.min(1.0, 0.65 * softMultiplier)})`
            : `rgba(8, 145, 178, ${Math.min(1.0, 0.55 * softMultiplier)})`;
    }
    if (key === 'excludes_application') {
        return isDark
            ? `rgba(251, 113, 133, ${Math.min(1.0, 0.65 * softMultiplier)})`
            : `rgba(225, 29, 72, ${Math.min(1.0, 0.55 * softMultiplier)})`;
    }
    return isDark
        ? `rgba(148, 163, 184, ${Math.min(1.0, 0.42 * softMultiplier)})`
        : `rgba(100, 116, 139, ${Math.min(1.0, 0.38 * softMultiplier)})`;
}

function getCleanGraphData() {
    if (!currentKgGraphData || !currentKgGraphData.nodes || currentKgGraphData.nodes.length === 0) {
        return null;
    }

    // 1. Clean nodes: preserve parent_id, hierarchy levels, and real-time FSRS learning states
    const seenNodeIds = new Set();
    const nodes = [];
    for (const n of currentKgGraphData.nodes) {
        if (!n || !n.id) continue;
        const nId = String(n.id);
        if (seenNodeIds.has(nId)) continue;
        seenNodeIds.add(nId);
        const lvl = n.level !== undefined ? Number(n.level) : (n.parent_id ? 2 : 1);
        const cardState = n.card_state !== undefined ? n.card_state : (n.is_learned ? 2 : 0);
        nodes.push({
            id: nId,
            name: n.name || n.id,
            category: n.category || 'authority',
            summary: n.summary || '',
            level: lvl,
            parent_id: n.parent_id ? String(n.parent_id) : undefined,
            val: lvl === 0 ? 14 : (lvl === 1 ? 8 : 4.5),
            card_id: n.card_id,
            card_state: cardState,
            is_learned: Boolean(n.is_learned || cardState > 0),
            reps: n.reps || 0,
            learned_count: n.learned_count || 0,
            total_leaves: n.total_leaves || 0,
            mastered_count: n.mastered_count || 0,
            // Поля «Пути знаний»
            db_id: n.db_id,
            status: n.status,
            tier: n.tier,
            prereq_keys: n.prereq_keys,
            lesson_status: n.lesson_status,
            facts_count: n.facts_count,
            cards_total: n.cards_total,
            cards_answered: n.cards_answered,
            path_parent: n.path_parent
        });
    }

    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    const nodeIds = seenNodeIds;

    // 2. Clean links: D3 converts source/target to node object references.
    // We always extract the underlying ID string to prevent object-in-Set lookup failures.
    const rawEdges = (currentKgGraphData.edges || currentKgGraphData.links || []);
    const links = rawEdges
        .map(e => {
            const s = (typeof e.source === 'object' && e.source !== null) ? String(e.source.id) : String(e.source);
            const t = (typeof e.target === 'object' && e.target !== null) ? String(e.target.id) : String(e.target);
            return {
                source: s,
                target: t,
                relation: e.relation || '',
                label: e.label || '',
                __structural: Boolean(e.__structural),
                __key: getGraphLinkKey(s, t)
            };
        })
        .filter(e => nodeIds.has(e.source) && nodeIds.has(e.target) && e.source !== e.target);

    // Compute __curvature for reciprocal or parallel links
    const pairMap = new Map();
    links.forEach(l => {
        const pairKey = l.source < l.target ? `${l.source}~${l.target}` : `${l.target}~${l.source}`;
        if (!pairMap.has(pairKey)) {
            pairMap.set(pairKey, []);
        }
        pairMap.get(pairKey).push(l);
    });

    pairMap.forEach(group => {
        if (group.length === 1) {
            group[0].__curvature = 0;
        } else if (group.length === 2) {
            const [l1, l2] = group;
            if (l1.source === l2.target && l1.target === l2.source) {
                // Reciprocal edges A->B and B->A bow away from each other
                l1.__curvature = 0.2;
                l2.__curvature = 0.2;
            } else {
                // Parallel edges in the same direction A->B and A->B
                l1.__curvature = 0.2;
                l2.__curvature = -0.2;
            }
        } else {
            group.forEach((l, idx) => {
                const sign = (idx % 2 === 0) ? 1 : -1;
                const factor = Math.ceil((idx + 1) / 2);
                l.__curvature = sign * factor * 0.18;
            });
        }
    });

    // 3. Fallback: If any level 2 concept lacks parent_id, infer it from connecting edge to a level 1 institute
    links.forEach(l => {
        const sNode = nodeMap.get(l.source);
        const tNode = nodeMap.get(l.target);
        if (sNode && tNode) {
            if (sNode.level === 1 && tNode.level === 2 && !tNode.parent_id) {
                tNode.parent_id = sNode.id;
            } else if (tNode.level === 1 && sNode.level === 2 && !sNode.parent_id) {
                sNode.parent_id = tNode.id;
            }
        }
    });

    return { nodes, links };
}

window.openKnowledgeGraphModal = function(targetSubject) {
    const sub = targetSubject || getActiveDeckSubject();
    currentKgSubject = sub;

    // Фоновая предварительная загрузка библиотек физики графа
    if (!window.ForceGraph || !window.d3) {
        ensureGraphVendorLoaded().catch(() => {});
    }

    const modal = document.getElementById('knowledge-graph-modal');
    if (!modal) return;
    
    modal.classList.remove('hidden');

    const badge = document.getElementById('kg-subject-badge');
    if (badge) badge.textContent = subjectLabel(sub);

    // Preserve selected view or default to tree view initially
    switchKgView('graph');
    loadKnowledgeGraph(sub);
};

window.closeKnowledgeGraphModal = function() {
    const modal = document.getElementById('knowledge-graph-modal');
    if (modal) modal.classList.add('hidden');
    closeKgNodeDrawer();
    if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
    }
    const icon = document.getElementById('kg-fullscreen-icon');
    if (icon) icon.textContent = 'fullscreen';
    if (currentForceGraphInstance && currentForceGraphInstance.pauseAnimation) {
        currentForceGraphInstance.pauseAnimation();
    }
};

window.toggleKgFullscreen = function() {
    const modal = document.getElementById('knowledge-graph-modal');
    const icon = document.getElementById('kg-fullscreen-icon');
    if (!modal) return;

    if (!document.fullscreenElement) {
        if (modal.requestFullscreen) {
            modal.requestFullscreen().catch(() => {});
        }
        if (icon) icon.textContent = 'fullscreen_exit';
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
        }
        if (icon) icon.textContent = 'fullscreen';
    }

    setTimeout(() => {
        if (currentForceGraphInstance && currentKgView === 'graph') {
            const wrapper = document.getElementById('kg-graph-canvas-wrapper');
            if (wrapper) {
                const w = wrapper.clientWidth || window.innerWidth;
                const h = wrapper.clientHeight || (window.innerHeight - 120);
                currentForceGraphInstance.width(w).height(h);
                currentForceGraphInstance.zoomToFit(400, 30);
            }
        }
    }, 250);
};

document.addEventListener('fullscreenchange', () => {
    const icon = document.getElementById('kg-fullscreen-icon');
    if (icon) {
        icon.textContent = document.fullscreenElement ? 'fullscreen_exit' : 'fullscreen';
    }
    if (currentForceGraphInstance && currentKgView === 'graph') {
        setTimeout(() => {
            const wrapper = document.getElementById('kg-graph-canvas-wrapper');
            if (wrapper) {
                const w = wrapper.clientWidth || window.innerWidth;
                const h = wrapper.clientHeight || (window.innerHeight - 120);
                currentForceGraphInstance.width(w).height(h);
                currentForceGraphInstance.zoomToFit(400, 30);
            }
        }, 200);
    }
});

// Граф — единственный вид «Пути знаний» (вид «Дерево» удалён). Функцию вызывают и из тренировки.
window.switchKgView = function() {
    currentKgView = 'graph';
    const graphView = document.getElementById('kg-graph-view');
    if (graphView) graphView.classList.remove('hidden');
    if (currentKgGraphData) {
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                kgRenderCurrentView();
            });
        });
    }
};

window.loadKnowledgeGraph = async function(subject) {
    let sub = subject || currentKgSubject || getActiveDeckSubject();
    if (!sub || sub === 'all') {
        const sel = document.getElementById('subject-selector');
        if (sel && sel.options) {
            for (let i = 0; i < sel.options.length; i++) {
                if (sel.options[i].value && sel.options[i].value !== 'all' && !isServiceSubjectOption(sel.options[i].value)) {
                    sub = sel.options[i].value;
                    break;
                }
            }
        }
    }

    const badge = document.getElementById('kg-subject-badge');
    const loading = document.getElementById('kg-loading');
    const emptyState = document.getElementById('kg-empty-state');
    const countBadge = document.getElementById('kg-node-count-badge');

    if (!sub || sub === 'all') {
        if (loading) loading.classList.add('hidden');
        if (emptyState) {
            emptyState.classList.remove('hidden');
            const h4 = emptyState.querySelector('h4');
            if (h4) h4.textContent = 'Колоды пока отсутствуют';
            const p = emptyState.querySelector('p');
            if (p) {
                p.textContent = 'У вас пока нет колод для построения графа знаний. Загрузите или создайте учебный материал.';
            }
            const actions = emptyState.querySelector('#kg-empty-actions') || emptyState.querySelector('.flex.flex-col, .flex.gap-2') || emptyState.querySelector('div:last-child');
            if (actions) {
                actions.innerHTML = '';
            }
        }
        if (countBadge) countBadge.textContent = '0 узлов';
        if (badge) badge.textContent = '—';
        currentKgGraphData = null;
        return;
    }

    currentKgSubject = sub;
    if (badge) badge.textContent = subjectLabel(sub);

    if (loading) loading.classList.remove('hidden');
    if (emptyState) emptyState.classList.add('hidden');
    closeKgNodeDrawer();

    try {
        const res = await apiFetch(`/api/path/${encodeURIComponent(sub)}`);
        if (!res.ok) {
            // Check if 404
            if (emptyState) emptyState.classList.remove('hidden');
            if (countBadge) countBadge.textContent = '0 узлов';
            currentKgGraphData = null;
            return;
        }

        const data = await res.json();
        currentPathState = data;
        currentKgSubject = data.subject || sub;
        if (badge) badge.textContent = subjectLabel(currentKgSubject);
        currentKgGraphData = pathStateToGraphData(data);

        const nodesCount = (currentKgGraphData && currentKgGraphData.nodes) ? currentKgGraphData.nodes.length : 0;
        if (countBadge) {
            const plan = data && data.plan;
            countBadge.textContent = `${nodesCount} узлов`;
            if (plan && plan.new_cards_left > 0) {
                countBadge.textContent += ` · ещё ${plan.new_cards_left} карт ≈ ${plan.days_left} дн. по ${plan.daily_limit}/день`;
                countBadge.title = 'Оценка: новых карточек осталось / дневной лимит. Лимит меняется в настройках.';
            }
        }

        if (nodesCount === 0) {
            if (emptyState) emptyState.classList.remove('hidden');
            return;
        }

        setTimeout(() => {
            kgRenderCurrentView();
        }, 50);

    } catch (e) {
        console.error("Сбой загрузки каркаса знаний:", e);
        if (emptyState) emptyState.classList.remove('hidden');
    } finally {
        if (loading) loading.classList.add('hidden');
    }
};

function wrapNodeText(text, maxChars = 16) {
    text = String(text || '');
    if (!text || text.length <= maxChars) return [text || ''];
    const words = text.split(' ');
    const lines = [];
    let cur = '';
    for (const w of words) {
        if ((cur ? (cur + ' ' + w) : w).length <= maxChars) {
            cur = cur ? (cur + ' ' + w) : w;
        } else {
            if (cur) lines.push(cur);
            cur = w;
        }
    }
    if (cur) lines.push(cur);
    if (lines.length > 2) {
        return [lines[0], lines.slice(1).join(' ').substring(0, maxChars - 2) + '..'];
    }
    return lines;
}

let isInitialLayoutFit = true;
let isInitializingGraph = false;
let kgViewportBounds = { minX: -1e6, maxX: 1e6, minY: -1e6, maxY: 1e6 };
let searchHighlightNodes = new Set();
let searchHighlightLinkKeys = new Set();
let searchBackboneNodes = new Set();
let searchBackboneLinkKeys = new Set();
let activeSearchTargetId = null;
let activeSelectedLink = null;
let nodeClickStep = 0; // 0 = idle, 1 = node focused (drawer open), 2 = spotlight backbone & relations
let isDrawerCollapsed = false;
let lastPointerDownPos = null;
let currentLinksFilter = 'all';

let hoveredNode = null;
let hoveredLink = null;
let hoveredLinkKeys = new Set();
let hoveredNeighborNodeIds = new Set();
let kgResizeHandler = null;

function getGraphLinkKey(source, target) {
    const s = String((typeof source === 'object' && source !== null) ? source.id : source);
    const t = String((typeof target === 'object' && target !== null) ? target.id : target);
    return `${s}->${t}`;
}

function getUndirectedLinkKey(source, target) {
    const s = String((typeof source === 'object' && source !== null) ? source.id : source);
    const t = String((typeof target === 'object' && target !== null) ? target.id : target);
    return s < t ? `${s}--${t}` : `${t}--${s}`;
}

// Результат последней раскладки: круг/узел предмета и изгибы линий (рисуются в onRenderFramePre и linkCanvasObject)
let kgPathLayoutMeta = null;

// Связи между основами и темами: по умолчанию фоном (видно дерево пути), по кнопке «Связи» — все ярко.
// Связи выбранного или наведённого узла подсвечиваются всегда.
let kgShowCrossLinks = false;

window.toggleKgCrossLinks = function() {
    kgShowCrossLinks = !kgShowCrossLinks;
    const btn = document.getElementById('kg-cross-links-toggle');
    if (btn) {
        btn.setAttribute('aria-pressed', String(kgShowCrossLinks));
        btn.classList.toggle('bg-primary', kgShowCrossLinks);
        btn.classList.toggle('text-on-primary', kgShowCrossLinks);
        btn.classList.toggle('text-neutral-500', !kgShowCrossLinks);
    }
    if (currentForceGraphInstance) {
        // Движок перерисовывает кадр только при изменениях: незаметный сдвиг масштаба, физику не трогаем
        const z = currentForceGraphInstance.zoom();
        currentForceGraphInstance.zoom(z * 1.0001, 0);
    }
};

// Раскладка «Пути знаний»: координаты считает 07a_path_layout.js, здесь узлы фиксируются,
// линиям дерева передаются изгибы, связям между ветками — дуги (в круговой) или скрытие (в слоях).
function applyPathLayout(graphData, layoutType) {
    const wrap = document.getElementById('kg-graph-canvas-wrapper');
    const aspect = wrap && wrap.clientWidth ? wrap.clientHeight / wrap.clientWidth : 1;
    const meta = computePathLayout(graphData.nodes, graphData.links, layoutType, aspect);
    kgPathLayoutMeta = { layout: layoutType, ...meta };
    const nodeById = new Map(graphData.nodes.map(n => [String(n.id), n]));
    let ringLane = 0;
    graphData.nodes.forEach(n => {
        const p = meta.positions[String(n.id)];
        if (!p) return;
        n.x = n.fx = p.x;
        n.y = n.fy = p.y;
    });
    graphData.links.forEach(l => {
        const sId = String(typeof l.source === 'object' ? l.source.id : l.source);
        const tId = String(typeof l.target === 'object' ? l.target.id : l.target);
        l.__bends = null;
        l.__ring = null;
        if (l.__structural) {
            l.__curvature = 0;
            if (layoutType !== 'radial' && meta.parent[tId] === sId) l.__bends = meta.bends[tId] || null;
            return;
        }
        const a = nodeById.get(sId);
        const b = nodeById.get(tId);
        if (!a || !b) return;
        if (layoutType === 'radial') {
            // Связь идёт по «кольцевой дороге» между кругом основ и кольцом тем: не режет центр
            l.__curvature = 0;
            l.__ring = (meta.routeRadius || 0) + (ringLane++ % 7 - 3) * 6;
        } else {
            l.__curvature = 0.25;
        }
    });
}

// Предмет не является узлом графа (по нему нельзя тапнуть): рисуем его на подложке.
// Круговая — круг с названием, основы на его ободе. Слои — плашка-заголовок и линии к основам.
function drawPathCourse(ctx, globalScale) {
    const meta = kgPathLayoutMeta;
    const dark = document.documentElement.classList.contains('dark');
    if (meta && meta.clusters) {
        // «Созвездие»: мягкое облако под каждой темой — структура видна без линий
        ctx.save();
        meta.clusters.forEach(c => {
            ctx.beginPath();
            ctx.arc(c.x, c.y, c.r, 0, 2 * Math.PI, false);
            ctx.fillStyle = c.id === '_core'
                ? (dark ? 'rgba(99, 102, 241, 0.10)' : 'rgba(79, 70, 229, 0.06)')
                : (dark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.035)');
            ctx.fill();
            if (c.id === '_core' && globalScale < 1.2) {
                const fs = 13 / globalScale;
                ctx.font = `700 ${fs}px "Plus Jakarta Sans", -apple-system, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillStyle = dark ? 'rgba(165, 180, 252, 0.9)' : 'rgba(79, 70, 229, 0.85)';
                ctx.fillText('Основы', c.x, c.y - c.r - fs);
            }
        });
        ctx.restore();
        return;
    }
    if (!meta || !meta.course) return;
    const title = (currentPathState && currentPathState.title) || '';
    ctx.save();
    if (meta.layout === 'radial') {
        if (meta.hubRadius > 0) {
            ctx.beginPath();
            ctx.arc(0, 0, meta.hubRadius, 0, 2 * Math.PI, false);
            ctx.fillStyle = dark ? 'rgba(59, 130, 246, 0.06)' : 'rgba(59, 130, 246, 0.05)';
            ctx.fill();
            ctx.lineWidth = 2 / Math.max(globalScale, 0.2);
            ctx.strokeStyle = dark ? 'rgba(96, 165, 250, 0.45)' : 'rgba(37, 99, 235, 0.35)';
            ctx.stroke();
        }
        if (title) {
            const fontSize = Math.max(12, (meta.hubRadius || 120) * 0.14);
            ctx.font = `700 ${fontSize}px "Plus Jakarta Sans", -apple-system, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = dark ? 'rgba(226, 232, 240, 0.85)' : 'rgba(15, 23, 42, 0.75)';
            wrapNodeText(title, 18).slice(0, 3).forEach((line, idx, arr) => {
                ctx.fillText(line, 0, (idx - (arr.length - 1) / 2) * fontSize * 1.2);
            });
        }
        ctx.restore();
        return;
    }
    // Линии от предмета к основам (с изгибами той же «шины»)
    ctx.strokeStyle = dark ? 'rgba(148, 163, 184, 0.7)' : 'rgba(71, 85, 105, 0.6)';
    ctx.lineWidth = 1.4 / globalScale;
    Object.entries(meta.parent).forEach(([id, parentId]) => {
        if (parentId !== PATH_COURSE_ID) return;
        const target = meta.positions[id];
        if (!target) return;
        ctx.beginPath();
        ctx.moveTo(meta.course.x, meta.course.y);
        (meta.bends[id] || []).forEach(pt => ctx.lineTo(pt.x, pt.y));
        ctx.lineTo(target.x, target.y);
        ctx.stroke();
    });
    // Плашка предмета
    const fontSize = 13;
    ctx.font = `700 ${fontSize}px "Plus Jakarta Sans", -apple-system, sans-serif`;
    const lines = wrapNodeText(title || 'Предмет', 22).slice(0, 2);
    const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + 28;
    const h = lines.length * fontSize * 1.25 + 16;
    const x = meta.course.x - w / 2;
    const y = meta.course.y - h / 2;
    ctx.fillStyle = dark ? '#1e293b' : '#eff6ff';
    ctx.strokeStyle = dark ? 'rgba(96, 165, 250, 0.6)' : 'rgba(37, 99, 235, 0.5)';
    ctx.lineWidth = 1.5 / globalScale;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, 10); else ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = dark ? '#e2e8f0' : '#0f172a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    lines.forEach((line, idx) => ctx.fillText(line, meta.course.x, meta.course.y + (idx - (lines.length - 1) / 2) * fontSize * 1.25));
    ctx.restore();
}

// Связь между ветками в круговой раскладке: радиально к кольцевой дороге, по ней короткой дугой, обратно к узлу
function drawRingRoadLink(link, ctx, globalScale) {
    const s = link.source;
    const t = link.target;
    if (!s || !t || !Number.isFinite(s.x) || !Number.isFinite(t.x)) return;
    const colorFn = currentForceGraphInstance.linkColor();
    const color = typeof colorFn === 'function' ? colorFn(link) : colorFn;
    if (!color || color === 'rgba(0, 0, 0, 0)') return;
    const widthFn = currentForceGraphInstance.linkWidth();
    const r = link.__ring;
    const a1 = Math.atan2(s.y, s.x);
    const a2 = Math.atan2(t.y, t.x);
    let delta = a2 - a1;
    while (delta > Math.PI) delta -= 2 * Math.PI;
    while (delta < -Math.PI) delta += 2 * Math.PI;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.lineTo(Math.cos(a1) * r, Math.sin(a1) * r);
    ctx.arc(0, 0, r, a1, a1 + delta, delta < 0);
    ctx.lineTo(t.x, t.y);
    ctx.strokeStyle = color;
    ctx.lineWidth = (typeof widthFn === 'function' ? widthFn(link) : widthFn) / globalScale;
    ctx.stroke();
    ctx.restore();
}

function kgStructuralLinkBends(link) {
    return link && link.__bends && link.__bends.length ? link.__bends : null;
}

window.setGraphLayout = function(layoutType) {
    const allowed = ['constellation', 'radial', 'tree', 'horizontal'];
    currentKgLayout = allowed.includes(layoutType) ? layoutType : 'constellation';
    isInitialLayoutFit = true;

    const buttons = { radial: 'kg-layout-radial', tree: 'kg-layout-tree', horizontal: 'kg-layout-lr' };
    const inactiveClass = "p-1.5 sm:px-2.5 sm:py-1 rounded-lg font-bold uppercase transition-all text-neutral-500 hover:text-primary hover:bg-neutral-100 dark:hover:bg-neutral-800 flex items-center gap-1 cursor-pointer";
    const activeClass = "p-1.5 sm:px-2.5 sm:py-1 rounded-lg font-bold uppercase transition-all bg-primary text-on-primary shadow-xs flex items-center gap-1 cursor-pointer";
    Object.entries(buttons).forEach(([layout, id]) => {
        const btn = document.getElementById(id);
        if (btn) btn.className = currentKgLayout === layout ? activeClass : inactiveClass;
    });

    if (!currentForceGraphInstance) return;

    // Сбрасываем зависшие сенсорные выделения связей и узлов при смене раскладки
    hoveredNode = null;
    hoveredLink = null;
    hoveredLinkKeys.clear();
    hoveredNeighborNodeIds.clear();

    const cleanData = getCleanGraphData();
    if (!cleanData) return;
    applyPathLayout(cleanData, currentKgLayout);

    // Все узлы стоят на вычисленных местах: физика не нужна, остаётся только отрисовка
    currentForceGraphInstance.d3Force('charge', null);
    currentForceGraphInstance.d3Force('center', null);
    currentForceGraphInstance.d3Force('collide', null);
    currentForceGraphInstance.d3Force('x', null);
    currentForceGraphInstance.d3Force('y', null);
    currentForceGraphInstance.d3Force('radial', null);
    if (currentForceGraphInstance.d3Force('link')) {
        currentForceGraphInstance.d3Force('link').strength(0);
    }
    currentForceGraphInstance
        .dagMode(null)
        .onDagError(() => false)
        .graphData(cleanData);

    setTimeout(() => {
        if (currentForceGraphInstance && isInitialLayoutFit) {
            isInitialLayoutFit = false;
            currentForceGraphInstance.zoomToFit(500, 60);
        }
    }, 300);
};

/* ==========================================================================
   ПОИСК ПО ГРАФУ И ПОДСВЕТКА ЛИНИИ СВЯЗЕЙ (SPOTLIGHT SUBGRAPH)
   ========================================================================== */

window.onKgSearchKeyDown = function(e) {
    if (e.key === 'Enter') {
        e.preventDefault();
        window.submitKgSearch();
    }
};

window.submitKgSearch = function() {
    const input = document.getElementById('kg-search-input');
    if (!input) return;
    const q = (input.value || '').trim().toLowerCase();
    input.blur(); // Скрываем виртуальную клавиатуру на мобильных телефонах

    const resBox = document.getElementById('kg-search-results');
    if (resBox) resBox.classList.add('hidden');

    const cleanData = getCleanGraphData();
    if (!cleanData || !cleanData.nodes || cleanData.nodes.length === 0) return;

    if (!q) {
        clearKgSearch();
        return;
    }

    // Ищем лучшее совпадение: точное имя, затем префикс, затем вхождение в имя, затем вхождение в описание
    let match = cleanData.nodes.find(n => (n.name || '').toLowerCase() === q);
    if (!match) {
        match = cleanData.nodes.find(n => (n.name || '').toLowerCase().startsWith(q));
    }
    if (!match) {
        match = cleanData.nodes.find(n => (n.name || '').toLowerCase().includes(q));
    }
    if (!match) {
        match = cleanData.nodes.find(n => (n.summary || '').toLowerCase().includes(q));
    }

    if (match) {
        selectSearchResult(match, true);
    } else {
        if (typeof window.showNotification === 'function') {
            window.showNotification("Понятие не найдено в графе", "info");
        }
    }
};

window.onKgSearchInput = function(query) {
    highlightConceptSearch(query);
};

window.clearKgSearch = function(preserveCamera = false) {
    const input = document.getElementById('kg-search-input');
    if (input) input.value = '';
    const clearBtn = document.getElementById('kg-search-clear');
    if (clearBtn) clearBtn.classList.add('hidden');
    const resBox = document.getElementById('kg-search-results');
    if (resBox) resBox.classList.add('hidden');

    const pill = document.getElementById('kg-selection-pill');
    if (pill) pill.classList.add('hidden');

    searchHighlightNodes.clear();
    searchHighlightLinkKeys.clear();
    searchBackboneNodes.clear();
    searchBackboneLinkKeys.clear();
    activeSearchTargetId = null;
    activeSelectedLink = null;
    nodeClickStep = 0;
    isDrawerCollapsed = false;

    hoveredNode = null;
    hoveredLink = null;
    hoveredLinkKeys.clear();
    hoveredNeighborNodeIds.clear();

    closeKgNodeDrawer();

    if (currentForceGraphInstance) {
        currentForceGraphInstance.refresh();
        if (!preserveCamera) {
            currentForceGraphInstance.zoomToFit(400, 40);
        }
    }
    triggerHaptic('light');
};

window.highlightConceptSearch = function(searchTerm) {
    const clearBtn = document.getElementById('kg-search-clear');
    const resBox = document.getElementById('kg-search-results');

    if (!searchTerm || !searchTerm.trim()) {
        window.clearKgSearch();
        return;
    }

    if (clearBtn) clearBtn.classList.remove('hidden');

    const cleanData = getCleanGraphData();
    if (!cleanData || !cleanData.nodes) return;

    const q = searchTerm.toLowerCase().trim();

    // Поиск по названию узла, описанию и смысловым совпадениям
    const matches = cleanData.nodes.filter(n => {
        const name = (n.name || '').toLowerCase();
        const summary = (n.summary || '').toLowerCase();
        return name.includes(q) || summary.includes(q);
    });

    if (matches.length === 0) {
        if (resBox) {
            resBox.innerHTML = '<div class="p-2 text-neutral-400 text-center">Ничего не найдено</div>';
            resBox.classList.remove('hidden');
        }
        return;
    }

    // Рендер выпадающего списка быстрых совпадений
    if (resBox) {
        resBox.innerHTML = '';
        matches.slice(0, 8).forEach(m => {
            const item = document.createElement('div');
            item.className = 'px-2.5 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 rounded-lg cursor-pointer flex items-center justify-between gap-2 text-neutral-800 dark:text-neutral-200 transition-colors';
            item.innerHTML = `
                <div class="flex items-center gap-1.5 min-w-0">
                    <span class="w-2 h-2 rounded-full shrink-0 bg-neutral-400"></span>
                    <span class="truncate font-medium">${escapeHTML(m.name || m.id)}</span>
                </div>
                <span class="text-[9px] text-neutral-400 uppercase shrink-0 font-mono">${m.level === 0 ? 'КУРС' : (m.level === 1 ? 'ИНСТИТУТ' : 'ПОНЯТИЕ')}</span>
            `;
            item.onclick = () => {
                selectSearchResult(m, true);
            };
            resBox.appendChild(item);
        });
        resBox.classList.remove('hidden');
    }

    // Фокусируемся на первом лучшем совпадении
    selectSearchResult(matches[0], false);
};

function centerCameraOnNode(targetNode) {
    if (!currentForceGraphInstance) return;
    const cleanData = getCleanGraphData();
    const gNodes = (currentForceGraphInstance.graphData && currentForceGraphInstance.graphData().nodes) || (cleanData ? cleanData.nodes : []) || [];
    const liveTarget = gNodes.find(n => String(n.id) === String(targetNode.id)) || targetNode;
    if (typeof liveTarget.x === 'number' && !isNaN(liveTarget.x) && (liveTarget.x !== 0 || liveTarget.y !== 0)) {
        const isMobile = window.innerWidth <= 768;
        const curZoom = currentForceGraphInstance.zoom ? currentForceGraphInstance.zoom() : 1.0;
        const targetZoom = Math.max(curZoom, isMobile ? 1.30 : 1.50);
        const wrapper = document.getElementById('kg-graph-canvas-wrapper');
        const h = wrapper ? wrapper.clientHeight : (window.innerHeight - 150);
        const yOffset = isMobile ? (h * 0.16 / targetZoom) : 0;
        currentForceGraphInstance.centerAt(liveTarget.x, liveTarget.y + yOffset, 500);
        currentForceGraphInstance.zoom(targetZoom, 500);
    }
}

function focusNodeStep1(targetNode) {
    activeSearchTargetId = String(targetNode.id);
    activeSelectedLink = null;
    nodeClickStep = 1;

    searchBackboneNodes.clear();
    searchBackboneLinkKeys.clear();
    searchHighlightNodes.clear();
    searchHighlightNodes.add(activeSearchTargetId);
    searchHighlightLinkKeys.clear();

    // Шаг 1: Фокус исключительно на выбранном узле (шторка развернута, связи еще не подсвечиваются)

    centerCameraOnNode(targetNode);

    const pill = document.getElementById('kg-selection-pill');
    const pillName = document.getElementById('kg-selection-pill-name');
    if (pill && pillName) {
        pillName.textContent = targetNode.name || targetNode.id;
        pill.classList.remove('hidden');
    }

    // Открываем развернутую шторку (полный вид с описанием)
    showKgNodeDrawer(targetNode, false);
    triggerHaptic('light');

    if (currentForceGraphInstance) {
        currentForceGraphInstance.refresh();
    }
}

function focusNodeStep2(targetNode) {
    activeSearchTargetId = String(targetNode.id);
    activeSelectedLink = null;
    nodeClickStep = 2;

    searchBackboneNodes.clear();
    searchBackboneLinkKeys.clear();
    searchHighlightNodes.clear();
    searchHighlightNodes.add(activeSearchTargetId);
    searchHighlightLinkKeys.clear();

    const cleanData = getCleanGraphData();
    const allLinks = (cleanData.links && cleanData.links.length > 0)
        ? cleanData.links
        : ((currentKgGraphData && currentKgGraphData.edges) ? currentKgGraphData.edges : []);

    const nodeMap = new Map(cleanData.nodes.map(n => [String(n.id), n]));
    const rootNode = cleanData.nodes.find(n => n.level === 0);
    const rootId = rootNode ? String(rootNode.id) : null;

    // 1. Магистраль от ядра к институту и целевому узлу
    let currNode = targetNode;
    while (currNode && currNode.parent_id) {
        const pId = String(currNode.parent_id);
        const parentNode = nodeMap.get(pId);
        if (!parentNode) break;

        searchHighlightNodes.add(pId);
        searchBackboneNodes.add(pId);

        const cId = String(currNode.id);
        const pEdge = allLinks.find(e => {
            const s = String((typeof e.source === 'object' && e.source !== null) ? e.source.id : e.source);
            const t = String((typeof e.target === 'object' && e.target !== null) ? e.target.id : e.target);
            return (s === pId && t === cId) || (s === cId && t === pId);
        });

        if (pEdge) {
            const lKey = pEdge.__key || getGraphLinkKey(pEdge.source, pEdge.target);
            searchBackboneLinkKeys.add(lKey);
            searchHighlightLinkKeys.add(lKey);
        }

        currNode = parentNode;
    }

    if (rootId && !searchHighlightNodes.has(rootId)) {
        const topNodeId = currNode ? String(currNode.id) : null;
        if (topNodeId && topNodeId !== rootId) {
            const rootEdge = allLinks.find(e => {
                const s = String((typeof e.source === 'object' && e.source !== null) ? e.source.id : e.source);
                const t = String((typeof e.target === 'object' && e.target !== null) ? e.target.id : e.target);
                return (s === rootId && t === topNodeId) || (s === topNodeId && t === rootId);
            });
            if (rootEdge) {
                searchHighlightNodes.add(rootId);
                searchBackboneNodes.add(rootId);
                const lKey = rootEdge.__key || getGraphLinkKey(rootEdge.source, rootEdge.target);
                searchBackboneLinkKeys.add(lKey);
                searchHighlightLinkKeys.add(lKey);
            }
        }
    }

    // 2. Все связи целевого узла (исходящие и входящие)
    allLinks.forEach(edge => {
        const sId = String((typeof edge.source === 'object' && edge.source !== null) ? edge.source.id : edge.source);
        const tId = String((typeof edge.target === 'object' && edge.target !== null) ? edge.target.id : edge.target);
        if (sId === activeSearchTargetId || tId === activeSearchTargetId) {
            const lKey = edge.__key || getGraphLinkKey(sId, tId);
            searchHighlightLinkKeys.add(lKey);
            searchHighlightNodes.add(sId);
            searchHighlightNodes.add(tId);
        }
    });

    const pill = document.getElementById('kg-selection-pill');
    const pillName = document.getElementById('kg-selection-pill-name');
    if (pill && pillName) {
        pillName.textContent = `${targetNode.name || targetNode.id} • Магистраль и связи (${searchHighlightLinkKeys.size})`;
        pill.classList.remove('hidden');
    }

    // Сворачиваем шторку в компактную полоску (Peek), чтобы весь граф связей был открыт на холсте
    showKgNodeDrawer(targetNode, true);
    triggerHaptic('medium');

    if (currentForceGraphInstance) {
        currentForceGraphInstance.refresh();
    }
}

window.selectSearchResult = function(targetNode, closeDropdown = true) {
    if (!targetNode) return;
    const resBox = document.getElementById('kg-search-results');
    if (closeDropdown && resBox) resBox.classList.add('hidden');
    focusNodeStep1(targetNode);
};

window.focusNodeInGraph = function(nodeId) {
    const cleanData = getCleanGraphData();
    if (!cleanData || !cleanData.nodes) return;
    const target = cleanData.nodes.find(n => String(n.id) === String(nodeId));
    if (!target) return;

    const nId = String(target.id);
    if (activeSearchTargetId !== nId) {
        // Тап по новому узлу -> Шаг 1: Фокус на понятии и развернутая шторка
        focusNodeStep1(target);
    } else if (nodeClickStep === 1) {
        // Повторный тап по тому же узлу -> Шаг 2: Подсветка связей (магистраль от ядра + разграничения)
        focusNodeStep2(target);
    } else {
        // Третий тап по тому же узлу -> Шаг 3: Полный сброс выделения
        window.clearKgSearch(true);
        window.closeKgNodeDrawer();
        triggerHaptic('light');
    }
};

window.highlightSessionInGraph = function(cards) {
    if (!cards || cards.length === 0) return;
    const cleanData = getCleanGraphData();
    if (!cleanData || !cleanData.nodes || cleanData.nodes.length === 0) return;

    searchHighlightNodes.clear();
    searchHighlightLinkKeys.clear();
    searchBackboneNodes.clear();
    searchBackboneLinkKeys.clear();

    const rootNode = cleanData.nodes.find(n => n.level === 0);
    const rootId = rootNode ? String(rootNode.id) : null;
    if (rootId) {
        searchBackboneNodes.add(rootId);
        searchHighlightNodes.add(rootId);
    }

    const matchedNodes = [];
    cards.forEach(card => {
        let node = null;
        if (card.id) {
            node = cleanData.nodes.find(n => n.card_id === card.id || (n.card_ids && n.card_ids.includes(card.id)));
        }
        if (!node && card.organ_slug) {
            node = cleanData.nodes.find(n => String(n.id) === String(card.organ_slug));
        }
        if (!node && card.translation) {
            const tLower = window.stripBlurMarkup(card.translation).toLowerCase().trim();
            node = cleanData.nodes.find(n => n.name && n.name.toLowerCase().trim() === tLower);
            if (!node) {
                node = cleanData.nodes.find(n => n.name && (tLower.includes(n.name.toLowerCase()) || n.name.toLowerCase().includes(tLower)));
            }
        }
        if (!node && card.text) {
            const qLower = card.text.toLowerCase().trim();
            node = cleanData.nodes.find(n => n.name && qLower.includes(n.name.toLowerCase().trim()));
            if (!node) {
                const words = qLower.match(/[a-zа-яё0-9]{4,}/g) || [];
                for (const w of words) {
                    const stem = w.slice(0, 5);
                    node = cleanData.nodes.find(n => n.name && n.name.toLowerCase().includes(stem));
                    if (node) break;
                }
            }
        }
        if (node && !matchedNodes.some(m => String(m.id) === String(node.id))) {
            matchedNodes.push(node);
        }
    });

    matchedNodes.forEach(node => {
        const nId = String(node.id);
        searchHighlightNodes.add(nId);
        searchBackboneNodes.add(nId);
        if (node.parent_id) {
            const pId = String(node.parent_id);
            searchHighlightNodes.add(pId);
            searchBackboneNodes.add(pId);
        }
    });

    const allLinks = (cleanData.links && cleanData.links.length > 0)
        ? cleanData.links
        : ((currentKgGraphData && currentKgGraphData.edges) ? currentKgGraphData.edges : []);

    allLinks.forEach(edge => {
        const sId = String((typeof edge.source === 'object' && edge.source !== null) ? edge.source.id : edge.source);
        const tId = String((typeof edge.target === 'object' && edge.target !== null) ? edge.target.id : edge.target);
        const lKey = edge.__key || getGraphLinkKey(sId, tId);

        if (searchBackboneNodes.has(sId) && searchBackboneNodes.has(tId)) {
            searchBackboneLinkKeys.add(lKey);
            searchHighlightLinkKeys.add(lKey);
        } else if (searchHighlightNodes.has(sId) && searchHighlightNodes.has(tId)) {
            searchHighlightLinkKeys.add(lKey);
        }
    });

    if (matchedNodes.length > 0) {
        activeSearchTargetId = String(matchedNodes[matchedNodes.length - 1].id);
    }

    if (currentForceGraphInstance) {
        currentForceGraphInstance.refresh();
        setTimeout(() => {
            if (currentForceGraphInstance) {
                currentForceGraphInstance.zoomToFit(600, 50);
            }
        }, 250);
    }

    const pill = document.getElementById('kg-selection-pill');
    const pillName = document.getElementById('kg-selection-pill-name');
    if (pill && pillName) {
        pillName.textContent = `Пройдено в блоке: ${matchedNodes.length} понятий`;
        pill.classList.remove('hidden');
    }
};

window.initForceGraph = async function(graphData) {
    const wrapper = document.getElementById('kg-graph-canvas-wrapper');
    if (!wrapper) return;

    const container = wrapper.parentElement || wrapper;
    const width = wrapper.clientWidth || container.clientWidth || window.innerWidth;
    const height = wrapper.clientHeight || container.clientHeight || (window.innerHeight - 150);

    const isDark = document.documentElement.classList.contains('dark');
    const bgColor = isDark ? '#0e0e0e' : '#fbfbfb';

    // 1. Если граф уже инициализирован, только обновляем размеры и возобновляем анимацию
    if (currentForceGraphInstance) {
        currentForceGraphInstance
            .width(width)
            .height(height)
            .backgroundColor(bgColor);
        if (currentForceGraphInstance.resumeAnimation) {
            currentForceGraphInstance.resumeAnimation();
        }
        setGraphLayout(currentKgLayout || 'radial');
        return;
    }

    // 2. Защита от параллельного двойного запуска конструктора
    if (isInitializingGraph) return;
    isInitializingGraph = true;

    try {
        if (!window.ForceGraph || !window.d3) {
            wrapper.innerHTML = `
                <div class="flex flex-col items-center justify-center p-6 text-center h-full min-h-[300px] text-neutral-600 dark:text-neutral-400">
                    <span class="material-symbols-outlined text-4xl text-primary animate-spin mb-2">sync</span>
                    <p class="font-mono text-sm font-bold text-neutral-800 dark:text-neutral-200 mb-1">Загрузка 2D-движка графа...</p>
                    <p class="text-xs text-neutral-500">Инициализация физической модели D3 и холста...</p>
                </div>
            `;
            try {
                await ensureGraphVendorLoaded();
            } catch (err) {
                wrapper.innerHTML = `
                    <div class="flex flex-col items-center justify-center p-6 text-center h-full min-h-[300px] text-neutral-600 dark:text-neutral-400">
                        <span class="material-symbols-outlined text-4xl text-amber-500 mb-2">account_tree</span>
                        <p class="font-mono text-sm font-bold text-neutral-800 dark:text-neutral-200 mb-1">2D-движок графа недоступен</p>
                        <p class="text-xs mb-4 max-w-sm">Скрипт 2D-визуализации не смог загрузиться из-за сетевых ограничений.</p>
                        <button onclick="window.loadKnowledgeGraph()" class="px-4 py-2 bg-primary text-on-primary rounded-xl font-mono text-xs font-bold uppercase transition-all shadow-xs cursor-pointer flex items-center gap-1.5">
                            <span class="material-symbols-outlined text-[16px]">refresh</span>
                            <span>Повторить</span>
                        </button>
                    </div>
                `;
                return;
            }
        }

        if (!window.ForceGraph) return;
        if (currentForceGraphInstance) return;

        const cleanData = getCleanGraphData();
        if (!cleanData || !cleanData.nodes || cleanData.nodes.length === 0) return;

        wrapper.innerHTML = '';
        isInitialLayoutFit = true;
        wrapper.addEventListener('pointerdown', (e) => {
            isInitialLayoutFit = false;
            lastPointerDownPos = { x: e.clientX, y: e.clientY, time: Date.now() };
        }, { passive: true });
        wrapper.addEventListener('touchstart', (e) => {
            isInitialLayoutFit = false;
            if (e.touches && e.touches[0]) {
                lastPointerDownPos = { x: e.touches[0].clientX, y: e.touches[0].clientY, time: Date.now() };
            }
        }, { passive: true });
        wrapper.addEventListener('wheel', () => { isInitialLayoutFit = false; }, { passive: true });

    currentForceGraphInstance = ForceGraph()(wrapper)
        .width(width)
        .height(height)
        .backgroundColor(bgColor)
        .nodeId('id')
        .nodeVal('val')
        .nodeLabel(node => `${node.name} (${KG_CATEGORY_NAMES[node.category] || node.category})`)
        .linkDirectionalArrowLength(link => {
            if (kgStructuralLinkBends(link) || link.__structural || link.__ring) return 0;  // без стрелок: дерево и кольцевые связи
            const lKey = link.__key || getGraphLinkKey(link.source, link.target);
            if (nodeClickStep === 2) {
                if (searchBackboneLinkKeys.has(lKey) || searchHighlightLinkKeys.has(lKey)) return 7.5;
                return 4.0;
            }
            if (nodeClickStep === 1) {
                const sId = (typeof link.source === 'object' && link.source !== null) ? String(link.source.id) : String(link.source);
                const tId = (typeof link.target === 'object' && link.target !== null) ? String(link.target.id) : String(link.target);
                if (sId === activeSearchTargetId || tId === activeSearchTargetId) return 7.0;
                return 5.0;
            }
            return 5.5;
        })
        .linkDirectionalArrowRelPos(0.88)
        .linkCurvature(link => link.__curvature || 0)
        .linkLineDash(link => (link.relation === 'prereq' ? [5, 4] : null))
        .linkColor(link => {
            const lKey = link.__key || getGraphLinkKey(link.source, link.target);
            const isHovered = hoveredLink === link || hoveredLinkKeys.has(lKey);
            if (isHovered) {
                return getKgRelationLinkColor(link.relation, true, isDark);
            }
            if (nodeClickStep === 2) {
                if (searchBackboneLinkKeys.has(lKey)) {
                    // Магистраль от истока к понятию (Sky Blue)
                    return isDark ? '#38bdf8' : '#0284c7';
                }
                if (searchHighlightLinkKeys.has(lKey)) {
                    // Исходящая или входящая связь/разграничение: яркий сочный цвет из приложения!
                    return getKgRelationLinkColor(link.relation, true, isDark);
                }
                return isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.05)';
            }
            if (nodeClickStep === 1) {
                // Шаг 1: Фокус на выбранном понятии. Прямые связи подсвечиваются ярче!
                const sId = (typeof link.source === 'object' && link.source !== null) ? String(link.source.id) : String(link.source);
                const tId = (typeof link.target === 'object' && link.target !== null) ? String(link.target.id) : String(link.target);
                if (sId === activeSearchTargetId || tId === activeSearchTargetId) {
                    return getKgRelationLinkColor(link.relation, true, isDark);
                }
                // Фоновые связи сохраняют читаемый цвет с комфортным смягчением
                return getKgRelationLinkColor(link.relation, false, isDark, 0.45);
            }
            if (searchHighlightNodes.size > 0 || activeSelectedLink) {
                if (searchBackboneLinkKeys.has(lKey)) {
                    return isDark ? '#38bdf8' : '#0284c7';
                }
                if (searchHighlightLinkKeys.has(lKey)) {
                    return getKgRelationLinkColor(link.relation, true, isDark);
                }
                return isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.05)';
            }
            if (hoveredNode || hoveredLink) {
                return isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)';
            }
            // Обычное состояние: дерево пути — ярко; связи между ветками — по кнопке «Связи»
            // (в круговой — едва заметными дугами, в слоях — скрыты, чтобы не перечёркивать слои)
            if (!link.__structural) {
                if (kgShowCrossLinks) return getKgRelationLinkColor(link.relation, false, isDark, 0.9);
                if (currentKgLayout === 'radial') return isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.05)';
                return 'rgba(0, 0, 0, 0)';
            }
            // «Созвездие»: линии от основ к облакам тем — фоном, иначе центр снова превращается в «ежа»
            if (currentKgLayout === 'constellation' && link.source && link.source.tier === 0 && link.target && link.target.tier >= 1) {
                return isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)';
            }
            return getKgRelationLinkColor(link.relation, false, isDark);
        })
        .linkWidth(link => {
            const lKey = link.__key || getGraphLinkKey(link.source, link.target);
            const isHovered = hoveredLink === link || hoveredLinkKeys.has(lKey);
            if (isHovered) return 3.0;
            if (nodeClickStep === 2) {
                if (searchBackboneLinkKeys.has(lKey)) return 3.2; // Магистраль от истока
                if (searchHighlightLinkKeys.has(lKey)) return 2.8; // Связи и разграничения
                return 0.5;
            }
            if (nodeClickStep === 1) {
                const sId = (typeof link.source === 'object' && link.source !== null) ? String(link.source.id) : String(link.source);
                const tId = (typeof link.target === 'object' && link.target !== null) ? String(link.target.id) : String(link.target);
                if (sId === activeSearchTargetId || tId === activeSearchTargetId) {
                    return 2.4; // Прямые связи выбранного понятия выделены заметно
                }
                return 0.8;
            }
            if (searchHighlightNodes.size > 0 || activeSelectedLink) {
                if (searchBackboneLinkKeys.has(lKey)) return 3.0;
                if (searchHighlightLinkKeys.has(lKey)) return 2.8;
                return 0.5;
            }
            // Обычное состояние: 1.2px для структурных связей, 1.6px для разграничений и исключений
            const rel = (link.relation || '').toLowerCase();
            if (rel === 'demarcated_from' || rel === 'excludes_application' || rel === 'appealed_to') {
                return 1.6;
            }
            return 1.2;
        })
        .linkDirectionalParticles(() => 0) // Без вырвиглазных бегущих частиц!
        .onRenderFramePre((ctx, globalScale) => {
            drawPathCourse(ctx, globalScale);
            try {
                if (currentForceGraphInstance && typeof currentForceGraphInstance.screen2GraphCoords === 'function') {
                    const pad = 120;
                    const w = currentForceGraphInstance.width ? currentForceGraphInstance.width() : ctx.canvas.width;
                    const h = currentForceGraphInstance.height ? currentForceGraphInstance.height() : ctx.canvas.height;
                    const tl = currentForceGraphInstance.screen2GraphCoords(-pad, -pad);
                    const br = currentForceGraphInstance.screen2GraphCoords(w + pad, h + pad);
                    if (tl && br && Number.isFinite(tl.x) && Number.isFinite(br.x)) {
                        kgViewportBounds.minX = Math.min(tl.x, br.x);
                        kgViewportBounds.maxX = Math.max(tl.x, br.x);
                        kgViewportBounds.minY = Math.min(tl.y, br.y);
                        kgViewportBounds.maxY = Math.max(tl.y, br.y);
                        return;
                    }
                }
                kgViewportBounds.minX = -1e6;
                kgViewportBounds.maxX = 1e6;
                kgViewportBounds.minY = -1e6;
                kgViewportBounds.maxY = 1e6;
            } catch (_) {
                kgViewportBounds.minX = -1e6;
                kgViewportBounds.maxX = 1e6;
                kgViewportBounds.minY = -1e6;
                kgViewportBounds.maxY = 1e6;
            }
        })
        .linkCanvasObjectMode(link => (kgStructuralLinkBends(link) || link.__ring ? 'replace' : 'after'))
        .linkCanvasObject((link, ctx, globalScale) => {
            if (link.__ring) {
                drawRingRoadLink(link, ctx, globalScale);
                return;
            }
            // Линия дерева в слоистых раскладках — ломаная «оргчарта» через изгибы из раскладки
            const bends = kgStructuralLinkBends(link);
            if (bends) {
                if (!link.source || !link.target || !Number.isFinite(link.source.x) || !Number.isFinite(link.target.x)) return;
                const colorFn = currentForceGraphInstance.linkColor();
                const widthFn = currentForceGraphInstance.linkWidth();
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(link.source.x, link.source.y);
                bends.forEach(pt => ctx.lineTo(pt.x, pt.y));
                ctx.lineTo(link.target.x, link.target.y);
                ctx.strokeStyle = typeof colorFn === 'function' ? colorFn(link) : colorFn;
                ctx.lineWidth = (typeof widthFn === 'function' ? widthFn(link) : widthFn) / globalScale;
                if (link.relation === 'prereq') ctx.setLineDash([5 / globalScale, 4 / globalScale]);
                ctx.stroke();
                ctx.restore();
                return;
            }
            try {
                if (!link.source || !link.target) return;
                const sx = Number.isFinite(link.source.x) ? link.source.x : null;
                const sy = Number.isFinite(link.source.y) ? link.source.y : null;
                const tx = Number.isFinite(link.target.x) ? link.target.x : null;
                const ty = Number.isFinite(link.target.y) ? link.target.y : null;
                if (sx === null || sy === null || tx === null || ty === null) return;

                const lKey = link.__key || getGraphLinkKey(link.source, link.target);
                const isHovered = hoveredLink === link || hoveredLinkKeys.has(lKey);
                const isBackbone = searchBackboneLinkKeys.has(lKey);
                const isHighlightEdge = searchHighlightLinkKeys.has(lKey);

                // Подписи отображаются ТОЛЬКО на шаге 2 (подсветка связей и магистрали) или при наведении на ПК
                const shouldShowEdgeLabel = (nodeClickStep === 2 && (isBackbone || isHighlightEdge)) || isHovered;
                if (!shouldShowEdgeLabel) return;

                const relStyle = getKgRelationStyle(link.relation);
                const label = link.label || relStyle.label;
                if (!label) return;

                let midX = (sx + tx) / 2;
                let midY = (sy + ty) / 2;

                const curvature = link.__curvature || 0;
                if (curvature !== 0) {
                    const dx = tx - sx;
                    const dy = ty - sy;
                    midX += -dy * curvature * 0.5;
                    midY += dx * curvature * 0.5;
                }
                if (!Number.isFinite(midX) || !Number.isFinite(midY)) return;

                // Viewport Culling для подписи связи без вызова getTransform()
                if (midX < kgViewportBounds.minX || midX > kgViewportBounds.maxX ||
                    midY < kgViewportBounds.minY || midY > kgViewportBounds.maxY) {
                    return;
                }

                ctx.save();
                if (!isHovered && globalScale < 1.40) {
                    ctx.globalAlpha = Math.min(1.0, Math.max(0.1, (globalScale - 1.25) / 0.15));
                }
                if (searchHighlightNodes.size > 0 && !searchHighlightLinkKeys.has(lKey)) {
                    ctx.globalAlpha = 0.05;
                } else if ((hoveredNode || hoveredLink) && !isHovered) {
                    ctx.globalAlpha = 0.15;
                }

                const fontSize = 9;
                ctx.font = `500 ${fontSize}px Inter, "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';

                // Кэширование измерений текста на ребре для ликвидации просадок FPS (0 повторных measureText в кадре)
                if (link.__cachedLabel !== label || !link.__pillW) {
                    link.__cachedLabel = label;
                    const textWidth = ctx.measureText(label).width;
                    link.__textWidth = textWidth;
                    link.__pillW = textWidth + 9.0;
                    link.__pillH = fontSize + 5.0;
                }
                const pillW = link.__pillW;
                const pillH = link.__pillH;

                // Background chip
                ctx.beginPath();
                const pillR = 3.5;
                if (ctx.roundRect) {
                    ctx.roundRect(midX - pillW / 2, midY - pillH / 2, pillW, pillH, pillR);
                } else {
                    ctx.rect(midX - pillW / 2, midY - pillH / 2, pillW, pillH);
                }
                ctx.fillStyle = isDark ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.94)';
                ctx.fill();

                // Chip border
                const isEdgeLit = (nodeClickStep === 2 && (isBackbone || isHighlightEdge)) || isHovered;
                ctx.strokeStyle = isEdgeLit
                    ? (isBackbone ? (isDark ? '#38bdf8' : '#0284c7') : (isDark ? (relStyle.color || '#38bdf8') : (relStyle.lightColor || '#0284c7')))
                    : (isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.15)');
                ctx.lineWidth = isEdgeLit ? 1.6 : 0.8;
                ctx.stroke();

                // Text
                ctx.fillStyle = isDark ? '#f1f5f9' : '#0f172a';
                ctx.fillText(label, midX, midY);

                ctx.restore();
            } catch (_) {
                // Предотвращаем падение всего цикла анимации при специфичных сбоях холста
            }
        })
        .onNodeHover(node => {
            const isTouch = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0) || (window.Telegram && window.Telegram.WebApp);
            if (isTouch) return; // На смартфонах узлы выбираются по клику (onNodeClick), чтобы жесты зума не вызывали ложных срабатываний
            if ((!node && !hoveredNode) || (node && hoveredNode && node.id === hoveredNode.id)) return;
            hoveredNode = node || null;
            hoveredLinkKeys.clear();
            hoveredNeighborNodeIds.clear();

            if (node) {
                wrapper.style.cursor = 'pointer';
                const nId = String(node.id);
                hoveredNeighborNodeIds.add(nId);
                const gData = currentForceGraphInstance.graphData ? currentForceGraphInstance.graphData() : getCleanGraphData();
                if (gData && gData.links) {
                    gData.links.forEach(l => {
                        const sId = String((typeof l.source === 'object' && l.source !== null) ? l.source.id : l.source);
                        const tId = String((typeof l.target === 'object' && l.target !== null) ? l.target.id : l.target);
                        if (sId === nId || tId === nId) {
                            hoveredLinkKeys.add(l.__key || getGraphLinkKey(sId, tId));
                            hoveredNeighborNodeIds.add(sId);
                            hoveredNeighborNodeIds.add(tId);
                        }
                    });
                }
            } else {
                wrapper.style.cursor = null;
            }
            if (currentForceGraphInstance) {
                currentForceGraphInstance.refresh();
            }
        })
        .warmupTicks(0)
        .cooldownTicks(45)
        .d3VelocityDecay(0.45) // Быстрый и плавный разогрев на мобильных устройствах без блокировки UI-потока
        .onDagError(() => false)
        .onEngineStop(() => {
            if (isInitialLayoutFit && currentForceGraphInstance && currentKgView === 'graph') {
                isInitialLayoutFit = false;
                currentForceGraphInstance.zoomToFit(400, 35);
            }
        })
        .onNodeDrag(() => {
            isInitialLayoutFit = false;
        })
        .onNodeDragEnd(() => {
            isInitialLayoutFit = false;
        })
        .nodeCanvasObject((node, ctx, globalScale) => {
            try {
                if (!node || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return;

                // 0. Viewport Culling: мгновенно отсекаем узлы за пределами видимого экрана (0 DOMMatrix allocations)
                if (node.x < kgViewportBounds.minX || node.x > kgViewportBounds.maxX ||
                    node.y < kgViewportBounds.minY || node.y > kgViewportBounds.maxY) {
                    return;
                }

                const hasActiveSelection = searchHighlightNodes.size > 0;
                const isHighlighted = !hasActiveSelection || searchHighlightNodes.has(String(node.id));
                const isTarget = activeSearchTargetId === String(node.id);
                const isBackboneNode = searchBackboneNodes.has(String(node.id));
                const label = node.name || node.id;
                const baseR = Math.max(3.0, (node.val || 4) * 0.75);
                const radius = baseR * (isTarget ? 1.4 : (isBackboneNode ? 1.15 : 1.0));
                const currentDark = isDark;

                ctx.save();
            const isHoverActive = Boolean(hoveredNode || hoveredLink);
            const isHovered = (hoveredNode && String(hoveredNode.id) === String(node.id));
            const isHoverNeighbor = hoveredNeighborNodeIds.has(String(node.id));

            if (nodeClickStep === 2) {
                if (!isHighlighted) {
                    ctx.globalAlpha = 0.08;
                } else if (isHoverActive && !isHoverNeighbor) {
                    ctx.globalAlpha = 0.25;
                }
            } else if (nodeClickStep === 1) {
                if (!isTarget) {
                    ctx.globalAlpha = 0.65;
                }
            } else if (hasActiveSelection) {
                if (!isHighlighted) {
                    ctx.globalAlpha = 0.08;
                } else if (isHoverActive && !isHoverNeighbor) {
                    ctx.globalAlpha = 0.25;
                }
            } else if (isHoverActive && !isHoverNeighbor) {
                ctx.globalAlpha = 0.20;
            }

            // 1. Цвет узлов в зависимости от роли, фокуса и FSRS-статуса изучения
            let nodeFill;
            let nodeStroke;
            let strokeWidth = 1.0;
            const cardState = node.card_state !== undefined ? node.card_state : (node.is_learned ? 2 : 0);

            if (isTarget) {
                // Целевой узел: чистый высокий контраст с акцентным фокусом
                nodeFill = currentDark ? '#ffffff' : '#0f172a';
                nodeStroke = currentDark ? '#38bdf8' : '#0284c7';
                strokeWidth = 2.4;

                // Акцентный ореол активного фокуса
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + 4.5, 0, 2 * Math.PI, false);
                ctx.strokeStyle = currentDark ? '#38bdf8' : '#0284c7';
                ctx.lineWidth = 2.0;
                ctx.stroke();

            } else if (isBackboneNode) {
                // Узлы магистрали (Корень и Родительский институт)
                nodeFill = currentDark ? '#e2e8f0' : '#334155';
                nodeStroke = currentDark ? 'rgba(56, 189, 248, 0.6)' : 'rgba(2, 132, 199, 0.6)';
                strokeWidth = 1.6;

            } else if (hasActiveSelection && isHighlighted) {
                // Соседние понятия ветви
                const catColor = getKgNodeColor(node.category);
                if (cardState === 2) {
                    nodeFill = currentDark ? '#059669' : '#10b981';
                    nodeStroke = currentDark ? '#34d399' : '#047857';
                } else if (cardState === 1 || cardState === 3) {
                    nodeFill = currentDark ? '#1d4ed8' : '#3b82f6';
                    nodeStroke = currentDark ? '#60a5fa' : '#1d4ed8';
                } else {
                    nodeFill = currentDark ? '#181e29' : '#f8fafc';
                    nodeStroke = catColor;
                }
                strokeWidth = 1.5;

            } else {
                // ОБЫЧНОЕ СОСТОЯНИЕ
                if (node.level === 0) {
                    nodeFill = currentDark ? '#ffffff' : '#0f172a';
                    nodeStroke = currentDark ? '#38bdf8' : '#0284c7';
                    strokeWidth = 2.4;
                } else if (node.level === 1) {
                    if (cardState === 2) {
                        nodeFill = currentDark ? '#065f46' : '#059669';
                        nodeStroke = '#10b981';
                        strokeWidth = 2.0;
                    } else if (cardState === 1 || cardState === 3) {
                        nodeFill = currentDark ? '#1e3a8a' : '#2563eb';
                        nodeStroke = '#3b82f6';
                        strokeWidth = 2.0;
                    } else {
                        // Неизученный институт: золотисто-янтарный цвет категории authority (как в приложении)
                        nodeFill = currentDark ? '#292524' : '#fef3c7';
                        nodeStroke = currentDark ? '#fbbf24' : '#d97706';
                        strokeWidth = 1.8;
                    }
                } else {
                    const catColor = getKgNodeColor(node.category);
                    if (cardState === 2) {
                        // Изучено (Mastered): выразительный изумрудный цвет
                        nodeFill = currentDark ? '#059669' : '#10b981';
                        nodeStroke = currentDark ? '#34d399' : '#047857';
                        strokeWidth = 1.4;
                    } else if (cardState === 1 || cardState === 3) {
                        // В процессе изучения: выразительный синий цвет
                        nodeFill = currentDark ? '#1d4ed8' : '#3b82f6';
                        nodeStroke = currentDark ? '#60a5fa' : '#1d4ed8';
                        strokeWidth = 1.4;
                    } else {
                        // Новое понятие: темная сердцевина и окантовка цвета категории из приложения!
                        nodeFill = currentDark ? '#181e29' : '#f8fafc';
                        nodeStroke = catColor;
                        strokeWidth = 1.4;
                    }
                }
            }

            // «Путь знаний»: цвет узла определяется его статусом, закрытые узлы — бледные силуэты
            if (node.status && !isTarget) {
                const statusColor = getKgNodeColor(node.status);
                if (node.status === 'locked') {
                    nodeFill = currentDark ? '#1e293b' : '#f1f5f9';
                    nodeStroke = currentDark ? 'rgba(148, 163, 184, 0.45)' : 'rgba(100, 116, 139, 0.45)';
                    strokeWidth = 1.0;
                } else {
                    nodeFill = statusColor;
                    nodeStroke = currentDark ? '#ffffff' : '#0f172a';
                    strokeWidth = node.status === 'open' ? 2.2 : 1.4;
                }
            }

            // 2. Тело узла
            ctx.beginPath();
            ctx.arc(node.x, node.y, radius, 0, 2 * Math.PI, false);
            ctx.fillStyle = nodeFill;
            ctx.fill();

            // 3. Окантовка узла
            ctx.lineWidth = strokeWidth;
            ctx.strokeStyle = nodeStroke;
            ctx.stroke();

            // 3.1. Индикация изученности карточки (Learning Status Ring & Glow)
            if (cardState === 2) {
                // Изучено / Mastered: Изумрудное кольцо статуса
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + (node.level <= 1 ? 3.2 : 2.2), 0, 2 * Math.PI, false);
                ctx.strokeStyle = '#10b981';
                ctx.lineWidth = node.level <= 1 ? 2.2 : 1.8;
                ctx.stroke();
            } else if (cardState === 1 || cardState === 3) {
                // В процессе изучения: Синее кольцо статуса
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + (node.level <= 1 ? 3.2 : 2.2), 0, 2 * Math.PI, false);
                ctx.strokeStyle = '#3b82f6';
                ctx.lineWidth = node.level <= 1 ? 2.2 : 1.8;
                ctx.stroke();
            }

            // 3.2. Акцентный ореол наведенного узла
            if (!isTarget && isHovered) {
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + 3.8, 0, 2 * Math.PI, false);
                ctx.strokeStyle = currentDark ? '#38bdf8' : '#0284c7';
                ctx.lineWidth = 1.8;
                ctx.stroke();
            }

            // 3.3. Акцентный ореол ядра курса (корень графа)
            if (node.level === 0 && !isTarget) {
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + 4.2, 0, 2 * Math.PI, false);
                ctx.strokeStyle = currentDark ? 'rgba(56, 189, 248, 0.40)' : 'rgba(2, 132, 199, 0.35)';
                ctx.lineWidth = 1.6;
                ctx.stroke();
            }

            // 3.4. Карточки узла — спутники по кругу (без физики и линий); закрашены уже отвеченные
            if (node.cards_total && globalScale >= 0.45) {
                const total = Math.min(node.cards_total, 16);
                const answered = Math.round((node.cards_answered || 0) * total / node.cards_total);
                const orbit = radius + 4.5;
                const dotR = Math.max(0.9, Math.min(1.6, radius * 0.22));
                for (let i = 0; i < total; i++) {
                    const a = (2 * Math.PI * i) / total - Math.PI / 2;
                    ctx.beginPath();
                    ctx.arc(node.x + Math.cos(a) * orbit, node.y + Math.sin(a) * orbit, dotR, 0, 2 * Math.PI, false);
                    ctx.fillStyle = i < answered
                        ? '#10b981'
                        : (node.status === 'locked'
                            ? (currentDark ? 'rgba(148, 163, 184, 0.35)' : 'rgba(100, 116, 139, 0.35)')
                            : (currentDark ? 'rgba(148, 163, 184, 0.8)' : 'rgba(71, 85, 105, 0.75)'));
                    ctx.fill();
                }
            }

            // 4. Текстовая плашка-метка узла (Obsidian-Style Semantic Zoom LOD)
            let shouldShowLabel = false;
            let labelAlpha = 1.0;
            if (isTarget) {
                // Выделенный целевой узел виден всегда
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else if (nodeClickStep === 2 && (isBackboneNode || (hasActiveSelection && isHighlighted))) {
                // На шаге 2 магистраль и связанные понятия видны всегда
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else if (isHovered || isHoverNeighbor) {
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else if (hasActiveSelection && isHighlighted && nodeClickStep !== 1) {
                // Соседние понятия активной ветки показываются при комфортном масштабе
                shouldShowLabel = globalScale >= 0.70;
                labelAlpha = Math.min(1.0, Math.max(0.0, (globalScale - 0.65) / 0.15));
            } else if (node.level === 0) {
                // Заголовок курса (корень) виден всегда
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else if (node.level === 1) {
                // Темы подписаны всегда: вместе с основами это скелет предмета
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else {
                // Понятия появляются при глубоком приближении с плавным переходом 1.80 - 2.10
                shouldShowLabel = globalScale >= 1.80;
                labelAlpha = Math.min(1.0, Math.max(0.0, (globalScale - 1.80) / 0.30));
            }

            if (isHighlighted && shouldShowLabel && labelAlpha > 0.02) {
                const prevLabelAlpha = ctx.globalAlpha;
                ctx.globalAlpha = prevLabelAlpha * labelAlpha;

                // Фиксированный размер шрифта в мировых координатах (без раздувания при отдалении!)
                // В «Созвездии» подписи тем держат размер на экране при отдалении: обзор читается без приближения (основы подписаны облаком «Основы»)
                const keepSize = currentKgLayout === 'constellation' && node.level === 1 ? Math.max(1, 0.9 / globalScale) : 1;
                const baseFontSize = (isTarget ? 11 : (node.level === 0 ? 12 : (isBackboneNode || node.level === 1 ? 9.5 : 8))) * keepSize;
                ctx.font = `${isTarget || isBackboneNode || node.level <= 1 ? '700' : '500'} ${baseFontSize}px "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';

                // Кэширование разбиения строк и измерений ширины для предотвращения просадки FPS
                if (!node.__lines || node.__lastLabel !== label) {
                    node.__lines = wrapNodeText(label, node.level === 0 ? 22 : 16);
                    node.__lastLabel = label;
                    node.__lineMetrics = null;
                }

                const lineHeight = baseFontSize + 3.0;
                const startY = node.y + radius + 4.5 + (lineHeight / 2);

                if (!node.__lineMetrics || node.__lineMetricsSize !== baseFontSize) {
                    const padX = 4.0;
                    const padY = 2.5;
                    node.__lineMetricsSize = baseFontSize;
                    node.__lineMetrics = node.__lines.map(line => {
                        const textW = ctx.measureText(line).width;
                        return {
                            pillW: textW + (padX * 2),
                            pillH: baseFontSize + (padY * 2)
                        };
                    });
                }

                node.__lines.forEach((line, i) => {
                    const lineY = startY + (i * lineHeight);
                    const metrics = node.__lineMetrics[i] || { pillW: 40, pillH: baseFontSize + 5.0 };
                    const pillW = metrics.pillW;
                    const pillH = metrics.pillH;

                    // Фон плашки
                    if (isTarget) {
                        ctx.fillStyle = currentDark ? '#ffffff' : '#0f172a';
                    } else if (isBackboneNode) {
                        ctx.fillStyle = currentDark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(15, 23, 42, 0.16)';
                    } else {
                        ctx.fillStyle = currentDark ? 'rgba(18, 18, 18, 0.88)' : 'rgba(255, 255, 255, 0.94)';
                    }

                    ctx.beginPath();
                    const pillRadius = 3.0;
                    if (ctx.roundRect) {
                        ctx.roundRect(node.x - pillW / 2, lineY - pillH / 2, pillW, pillH, pillRadius);
                    } else {
                        ctx.rect(node.x - pillW / 2, lineY - pillH / 2, pillW, pillH);
                    }
                    ctx.fill();

                    // Рамка плашки
                    if (isTarget) {
                        ctx.strokeStyle = currentDark ? '#e2e8f0' : '#1e293b';
                        ctx.lineWidth = 1.0;
                    } else if (isBackboneNode) {
                        ctx.strokeStyle = currentDark ? 'rgba(255, 255, 255, 0.35)' : 'rgba(15, 23, 42, 0.25)';
                        ctx.lineWidth = 0.8;
                    } else {
                        ctx.strokeStyle = currentDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)';
                        ctx.lineWidth = 0.6;
                    }
                    ctx.stroke();

                    // Текст плашки
                    if (isTarget) {
                        ctx.fillStyle = currentDark ? '#000000' : '#ffffff';
                    } else if (isBackboneNode) {
                        ctx.fillStyle = currentDark ? '#ffffff' : '#0f172a';
                    } else {
                        ctx.fillStyle = currentDark ? '#f8fafc' : '#0f172a';
                    }
                    ctx.fillText(line, node.x, lineY);
                });

                ctx.globalAlpha = prevLabelAlpha;
            }

            ctx.restore();
            } catch (_) {
                // Предотвращаем срыв отрисовки холста
            }
        })
        .nodePointerAreaPaint((node, color, ctx) => {
            try {
                if (!node || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return;
                if (node.x < kgViewportBounds.minX || node.x > kgViewportBounds.maxX ||
                    node.y < kgViewportBounds.minY || node.y > kgViewportBounds.maxY) {
                    return;
                }

                const baseR = Math.max(3.0, (node.val || 4) * 0.75);
                const radius = Math.max(26, baseR + 10);
                ctx.fillStyle = color;
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius, 0, 2 * Math.PI, false);
                ctx.fill();
            } catch (_) {
                // Предотвращаем падение при сбоях сенсорного хит-теста
            }
        })
        .onNodeClick(node => {
            if (!node || !node.id) return;
            const now = Date.now();
            if (now - (window.__lastKgNodeClickTime || 0) < 250) return;
            window.__lastKgNodeClickTime = now;
            focusNodeInGraph(node.id);
        })
        .onBackgroundClick(event => {
            const resBox = document.getElementById('kg-search-results');
            if (resBox) resBox.classList.add('hidden');

            hoveredNode = null;
            hoveredLink = null;
            hoveredLinkKeys.clear();
            hoveredNeighborNodeIds.clear();

            // Защита от случайного сброса при перетаскивании (pan/drag) холста
            if (lastPointerDownPos && event) {
                const dx = Math.abs(event.clientX - lastPointerDownPos.x);
                const dy = Math.abs(event.clientY - lastPointerDownPos.y);
                const dt = Date.now() - (lastPointerDownPos.time || 0);
                if (dx > 7 || dy > 7 || dt > 650) {
                    return; // Пользователь панорамировал или зумил карту, не сбрасываем!
                }
            }

            // Закрываем шторку узла при клике на свободный фон
            const drawer = document.getElementById('kg-node-drawer');
            const isDrawerOpen = drawer && !drawer.classList.contains('hidden');
            if (isDrawerOpen) {
                closeKgNodeDrawer();
            }

            // Сброс выделения с сохранением зума и координат камеры (preserveCamera: true)
            if (activeSearchTargetId || activeSelectedLink || searchHighlightNodes.size > 0 || nodeClickStep > 0) {
                window.clearKgSearch(true);
            } else if (currentForceGraphInstance) {
                currentForceGraphInstance.refresh();
            }
        });

    setGraphLayout(currentKgLayout || 'radial');

    // Resize on window resize (remove previous listener to prevent memory leak and duplicate events)
    if (kgResizeHandler) {
        window.removeEventListener('resize', kgResizeHandler);
    }
    kgResizeHandler = () => {
        if (currentForceGraphInstance && currentKgView === 'graph') {
            const w = wrapper.clientWidth || (wrapper.parentElement ? wrapper.parentElement.clientWidth : 0) || window.innerWidth;
            const h = wrapper.clientHeight || (wrapper.parentElement ? wrapper.parentElement.clientHeight : 0) || (window.innerHeight - 150);
            currentForceGraphInstance.width(w).height(h);
        }
    };
    window.addEventListener('resize', kgResizeHandler);
    } finally {
        isInitializingGraph = false;
    }
};

window.zoomGraph = function(factor) {
    if (!currentForceGraphInstance) return;
    const currentZoom = currentForceGraphInstance.zoom();
    currentForceGraphInstance.zoom(currentZoom * factor, 300);
};

window.resetGraphZoom = function() {
    if (!currentForceGraphInstance) return;
    currentForceGraphInstance.zoomToFit(400, 40);
    triggerHaptic('light');
};

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const modal = document.getElementById('knowledge-graph-modal');
        if (modal && !modal.classList.contains('hidden') && currentKgView === 'graph') {
            if (activeSearchTargetId || activeSelectedLink || searchHighlightNodes.size > 0) {
                window.clearKgSearch(true);
            }
        }
    }
});

window.collapseKgNodeDrawer = function() {
    isDrawerCollapsed = true;
    const body = document.getElementById('kg-drawer-body');
    const toggleIcon = document.getElementById('kg-drawer-toggle-icon');
    if (body) {
        body.classList.add('hidden');
    }
    if (toggleIcon) {
        toggleIcon.textContent = 'expand_less';
    }
};

window.expandKgNodeDrawer = function() {
    isDrawerCollapsed = false;
    const body = document.getElementById('kg-drawer-body');
    const toggleIcon = document.getElementById('kg-drawer-toggle-icon');
    if (body) {
        body.classList.remove('hidden');
    }
    if (toggleIcon) {
        toggleIcon.textContent = 'expand_more';
    }
};

window.toggleKgNodeDrawerCollapse = function() {
    if (isDrawerCollapsed) {
        window.expandKgNodeDrawer();
    } else {
        window.collapseKgNodeDrawer();
    }
    triggerHaptic('light');
};

let kgDrawerGesturesInitialized = false;

function initKgDrawerGestures() {
    if (kgDrawerGesturesInitialized) return;
    kgDrawerGesturesInitialized = true;

    const drawer = document.getElementById('kg-node-drawer');
    const handle = document.getElementById('kg-drawer-handle');
    const header = document.getElementById('kg-drawer-header');
    if (!drawer) return;

    if (header) {
        header.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            window.toggleKgNodeDrawerCollapse();
        });
    }

    let startY = 0;
    let startX = 0;
    let startTime = 0;

    const onTouchStart = (e) => {
        if (!e.touches || e.touches.length === 0) return;
        startY = e.touches[0].clientY;
        startX = e.touches[0].clientX;
        startTime = Date.now();
    };

    const onTouchEnd = (e) => {
        if (!e.changedTouches || e.changedTouches.length === 0) return;
        const endY = e.changedTouches[0].clientY;
        const endX = e.changedTouches[0].clientX;
        const deltaY = endY - startY;
        const deltaX = Math.abs(endX - startX);
        const dt = Date.now() - startTime;

        if (deltaX > Math.abs(deltaY) || dt > 800) return;

        if (deltaY > 35) {
            // Свайп вниз
            if (!isDrawerCollapsed) {
                window.collapseKgNodeDrawer();
                triggerHaptic('light');
            } else {
                window.clearKgSearch(true);
                window.closeKgNodeDrawer();
                triggerHaptic('medium');
            }
        } else if (deltaY < -35) {
            // Свайп вверх
            if (isDrawerCollapsed) {
                window.expandKgNodeDrawer();
                triggerHaptic('light');
            }
        }
    };

    if (handle) {
        handle.addEventListener('touchstart', onTouchStart, { passive: true });
        handle.addEventListener('touchend', onTouchEnd, { passive: true });
    }
    if (header) {
        header.addEventListener('touchstart', onTouchStart, { passive: true });
        header.addEventListener('touchend', onTouchEnd, { passive: true });
    }
}

window.showKgNodeDrawer = function(node, startCollapsed = false) {
    const drawer = document.getElementById('kg-node-drawer');
    const badge = document.getElementById('kg-drawer-badge');
    const statusBadge = document.getElementById('kg-drawer-status-badge');
    const title = document.getElementById('kg-drawer-title');
    const summary = document.getElementById('kg-drawer-summary');
    const linksContainer = document.getElementById('kg-drawer-links');
    const linksSection = document.getElementById('kg-drawer-links-section');
    const linksCountEl = document.getElementById('kg-drawer-links-count');
    const linksFilterEl = document.getElementById('kg-drawer-links-filter');
    const cardBtn = document.getElementById('kg-drawer-btn-card');

    if (!drawer) return;
    currentKgDrawerNode = node;

    const cat = node.category || 'authority';
    if (badge) {
        badge.className = `px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 badge-${cat}`;
        badge.textContent = KG_CATEGORY_NAMES[cat] || cat.toUpperCase();
    }

    if (statusBadge) {
        const cardState = node.card_state !== undefined ? node.card_state : (node.is_learned ? 2 : 0);
        if (cardState === 2) {
            statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20';
            statusBadge.textContent = 'Изучено';
            statusBadge.classList.remove('hidden');
        } else if (cardState === 1 || cardState === 3) {
            statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20';
            statusBadge.textContent = 'В процессе';
            statusBadge.classList.remove('hidden');
        } else if (node.total_leaves) {
            statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/20';
            statusBadge.textContent = `Прогресс ${node.learned_count || 0}/${node.total_leaves}`;
            statusBadge.classList.remove('hidden');
        } else if (node.level > 0) {
            statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 bg-neutral-500/10 text-neutral-500 border border-neutral-500/20';
            statusBadge.textContent = 'Новое';
            statusBadge.classList.remove('hidden');
        } else {
            statusBadge.classList.add('hidden');
        }
    }

    renderPathDrawerState(node);

    if (cardBtn) {
        if (node.card_id) {
            cardBtn.classList.remove('hidden');
        } else {
            cardBtn.classList.add('hidden');
        }
    }

    if (title) title.textContent = node.name || node.id;
    if (summary) summary.textContent = node.summary || 'Детальное описание пока отсутствует.';

    // Рендер связей и разграничений
    if (linksContainer && currentKgGraphData) {
        linksContainer.innerHTML = '';
        const allEdges = currentKgGraphData ? (currentKgGraphData.edges || currentKgGraphData.links || []) : [];
        const connectedEdges = allEdges.filter(e => {
            const s = (typeof e.source === 'object' && e.source !== null) ? String(e.source.id) : String(e.source);
            const t = (typeof e.target === 'object' && e.target !== null) ? String(e.target.id) : String(e.target);
            return s === String(node.id) || t === String(node.id);
        });

        if (linksCountEl) linksCountEl.textContent = connectedEdges.length;

        if (connectedEdges.length > 0) {
            if (linksSection) linksSection.classList.remove('hidden');

            // Подсчет связей по группам
            const groups = {
                'all': connectedEdges.length,
                'subject_to_jurisdiction': connectedEdges.filter(e => (e.relation || 'subject_to_jurisdiction') === 'subject_to_jurisdiction').length,
                'demarcated_from': connectedEdges.filter(e => e.relation === 'demarcated_from').length,
                'other': connectedEdges.filter(e => e.relation !== 'subject_to_jurisdiction' && e.relation !== 'demarcated_from').length
            };

            // Если связей больше 8 (как у корня, где их 50+), отображаем табы фильтрации
            if (linksFilterEl) {
                if (connectedEdges.length > 8) {
                    linksFilterEl.innerHTML = '';
                    const tabDefs = [
                        { key: 'all', label: `Все (${groups.all})` },
                        { key: 'subject_to_jurisdiction', label: `Ветви (${groups.subject_to_jurisdiction})` }
                    ];
                    if (groups.demarcated_from > 0) tabDefs.push({ key: 'demarcated_from', label: `Разграничения (${groups.demarcated_from})` });
                    if (groups.other > 0) tabDefs.push({ key: 'other', label: `Иные (${groups.other})` });

                    tabDefs.forEach(td => {
                        const btn = document.createElement('button');
                        const isActive = currentLinksFilter === td.key;
                        btn.className = `px-1.5 py-0.5 rounded text-[9px] font-bold uppercase transition-all cursor-pointer ${
                            isActive ? 'bg-primary text-on-primary' : 'text-neutral-500 hover:text-primary bg-neutral-100 dark:bg-neutral-800'
                        }`;
                        btn.textContent = td.label;
                        btn.onclick = (ev) => {
                            ev.stopPropagation();
                            currentLinksFilter = td.key;
                            showKgNodeDrawer(node, isDrawerCollapsed);
                        };
                        linksFilterEl.appendChild(btn);
                    });
                    linksFilterEl.classList.remove('hidden');
                } else {
                    linksFilterEl.innerHTML = '';
                    linksFilterEl.classList.add('hidden');
                    currentLinksFilter = 'all';
                }
            }

            // Фильтрация связей в соответствии с выбранным табом
            const displayedEdges = connectedEdges.filter(e => {
                if (currentLinksFilter === 'all') return true;
                const rel = e.relation || 'subject_to_jurisdiction';
                if (currentLinksFilter === 'other') return rel !== 'subject_to_jurisdiction' && rel !== 'demarcated_from';
                return rel === currentLinksFilter;
            });

            displayedEdges.forEach(e => {
                const s = (typeof e.source === 'object' && e.source !== null) ? String(e.source.id) : String(e.source);
                const t = (typeof e.target === 'object' && e.target !== null) ? String(e.target.id) : String(e.target);
                const isOut = s === String(node.id);
                const otherId = isOut ? t : s;
                const otherNode = (currentKgGraphData.nodes || []).find(n => String(n.id) === String(otherId));
                const otherName = otherNode ? (otherNode.name || otherNode.id) : otherId;
                const otherCat = otherNode ? (otherNode.category || 'default') : 'default';
                const otherCatColor = getKgNodeColor(otherCat);
                const relationType = e.relation || 'subject_to_jurisdiction';
                const relStyle = getKgRelationStyle(relationType);
                const relationLabel = e.label || relStyle.label;

                const chip = document.createElement('div');
                chip.className = getKgRelationChipClass(relationType);
                chip.innerHTML = `
                    <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${otherCatColor};" title="${KG_CATEGORY_NAMES[otherCat] || otherCat}"></span>
                    <span class="rel-label font-bold inline-flex items-center gap-0.5">
                        <span class="material-symbols-outlined text-[13px]">${relStyle.icon}</span> ${escapeHTML(relationLabel)}:
                    </span>
                    <span class="font-medium text-neutral-900 dark:text-neutral-100 truncate max-w-[200px]">${escapeHTML(otherName)}</span>
                `;
                chip.onclick = () => {
                    if (!otherNode) return;
                    // В видах «Тропа / Фокус / Круги» связь ведёт в этот вид, а не в холст графа
                    if (typeof window.kgAltNavigate === 'function' && window.kgAltNavigate(otherNode.id)) return;
                    focusNodeInGraph(otherNode.id);
                };
                linksContainer.appendChild(chip);
            });
        } else {
            if (linksSection) linksSection.classList.add('hidden');
        }
    }

    initKgDrawerGestures();

    if (startCollapsed) {
        window.collapseKgNodeDrawer();
    } else {
        window.expandKgNodeDrawer();
    }

    if (drawer && !drawer.__touchIsolated) {
        drawer.__touchIsolated = true;
        drawer.addEventListener('touchstart', e => e.stopPropagation(), { passive: true });
        drawer.addEventListener('touchmove', e => e.stopPropagation(), { passive: true });
        drawer.addEventListener('pointerdown', e => e.stopPropagation(), { passive: true });
    }

    drawer.classList.remove('hidden');
};

let currentKgDrawerNode = null;

function renderPathDrawerState(node) {
    const lessonBtn = document.getElementById('kg-drawer-btn-lesson');
    const lessonLabel = document.getElementById('kg-drawer-btn-lesson-label');
    const hint = document.getElementById('kg-drawer-path-hint');
    const statusBadge = document.getElementById('kg-drawer-status-badge');
    if (!node.status) {
        if (lessonBtn) lessonBtn.classList.add('hidden');
        if (hint) hint.classList.add('hidden');
        return;
    }
    const tierName = PATH_TIER_NAMES[node.tier] || '';
    if (statusBadge) {
        statusBadge.classList.remove('hidden');
        statusBadge.className = `px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 badge-${node.status}`;
        statusBadge.textContent = node.cards_total
            ? `${tierName} · ${node.cards_answered}/${node.cards_total}`
            : tierName;
    }
    if (hint) {
        if (node.status === 'locked') {
            const byKey = new Map((currentKgGraphData.nodes || []).map(n => [n.id, n]));
            const missing = (node.prereq_keys || [])
                .map(k => byKey.get(k))
                .filter(n => n && n.status !== 'mastered')
                .map(n => `«${n.name}»`);
            hint.textContent = missing.length ? `Откроется после: ${missing.join(', ')}` : 'Пока закрыто';
            hint.classList.remove('hidden');
        } else if (node.status === 'lesson_done') {
            hint.textContent = 'Урок пройден. Карточки темы уже в тренировке.';
            hint.classList.remove('hidden');
        } else {
            hint.classList.add('hidden');
        }
    }
    const factsBtn = document.getElementById('kg-drawer-btn-facts');
    if (factsBtn) factsBtn.classList.toggle('hidden', !(node.status !== 'locked' && (node.facts_count || 0) > 0));
    if (lessonBtn) {
        const available = node.status !== 'locked' && node.lesson_status === 'ready';
        lessonBtn.classList.toggle('hidden', !available);
        if (lessonLabel) lessonLabel.textContent = node.status === 'open' ? 'Начать урок' : 'Повторить урок';
    }
}

window.openLessonForKgNode = function() {
    if (!currentKgDrawerNode || !currentKgDrawerNode.db_id) return;
    if (window.openLesson) {
        window.openLesson(currentKgDrawerNode.db_id);
    }
};

window.openFactsForKgNode = function() {
    if (!currentKgDrawerNode || !currentKgDrawerNode.db_id) return;
    if (window.openFactSheet) {
        window.openFactSheet(currentKgDrawerNode.db_id);
    }
};

window.closeKgNodeDrawer = function() {
    const drawer = document.getElementById('kg-node-drawer');
    if (drawer) drawer.classList.add('hidden');
    isDrawerCollapsed = false;
    currentKgDrawerNode = null;
};

window.openPracticeForKgNode = function() {
    const sub = currentKgSubject || (typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : 'all');
    if (window.openPracticeModal) {
        window.openPracticeModal(sub);
    }
};

window.openCardForKgNode = function() {
    if (!currentKgDrawerNode || !currentKgDrawerNode.card_id) return;
    if (window.requestEditCard) {
        window.requestEditCard(currentKgDrawerNode.card_id);
    }
};




// ============================================================================
// РАСКЛАДКА «ПУТИ ЗНАНИЙ»: СТРУКТУРНОЕ ДЕРЕВО → КООРДИНАТЫ
// Круговая (кольца от центра предмета), «сверху вниз» и «слева направо» (слои).
// Чистые функции без DOM: проверяются автотестом через node (tests/js/path_layout_check.js).
//
// Дерево: корень — предмет, его дети — основы; у остальных узлов ровно один структурный
// родитель (родитель из карты или первый пререквизит ярусом выше). Слой = глубина в дереве,
// поэтому подтема, привязанная прямо к основе, стоит под ней и её линия не перескакивает слои.
// Линии дерева не пересекаются по построению: каждое поддерево занимает свою полосу (сектор).
// ============================================================================

const PATH_COURSE_ID = '__course__';

const PATH_LAYOUT_CONFIG = {
    vertical: {
        depthGap: 150,          // расстояние между слоями
        siblingGap: 22,         // зазор между соседними поддеревьями
        columnThreshold: 4,     // больше стольких листьев у узла — складываем их в столбик
        columnMaxRows: 8,
        columnWidth: 130,
        rowGap: 50,
        leafOffset: 55,         // сдвиг листа вправо от вертикальной «шины» столбика
        rowSpacing: 1.1,        // зазор между рядами при переносе (в долях depthGap)
        targetAspect: 1.3       // желаемое отношение ширины к высоте схемы при переносе рядами
    },
    horizontal: {
        depthGap: 240,
        siblingGap: 10,
        nodeBreadth: 46,        // по вертикали узел с подписью занимает ~46px
        rowSpacing: 0.6,        // зазор между колонками при переносе (в долях depthGap)
        targetAspect: 0.8       // поперечная ось здесь вертикальная: колонки выше, чем шире
    },
    radial: {
        firstRingGap: 220,
        ringGaps: [160, 120, 100],
        minRootArc: 170,        // минимальная дуга между основами на ободе
        minArc: 125,            // минимальная дуга между узлами второго кольца (подписи тем не слипаются)
        minLeafArc: 34,
        minCoreWeight: 2.5,     // минимальный «вес» сектора основы/темы
        leafSubRing: 55         // второй «подкольцевой» ряд для плотных вееров листьев
    }
};

function pathLabelWidth(node) {
    const maxChars = node && node.tier === 0 ? 22 : 16;
    const len = Math.min(String((node && node.name) || '').length, maxChars);
    return Math.max(70, len * 6.4 + 16);
}

// Структурный родитель каждого узла: родитель из карты → первый пререквизит ярусом выше → предмет.
// Циклы разрываются (узел уходит к предмету).
function buildPathTree(nodes) {
    const byId = new Map(nodes.map(n => [String(n.id), n]));
    const parent = new Map();
    nodes.forEach(n => {
        const id = String(n.id);
        let p = PATH_COURSE_ID;
        if (n.tier > 0) {
            const mapParent = n.parent_id !== undefined && n.parent_id !== null ? String(n.parent_id) : '';
            if (mapParent && mapParent !== id && byId.has(mapParent)) {
                p = mapParent;
            } else {
                const prereqs = (n.prereq_keys || [])
                    .map(k => byId.get(String(k)))
                    .filter(x => x && String(x.id) !== id && x.tier < n.tier);
                const primary = prereqs.find(x => x.tier === n.tier - 1) || prereqs.sort((a, b) => b.tier - a.tier)[0];
                if (primary) p = String(primary.id);
            }
        }
        parent.set(id, p);
    });
    nodes.forEach(n => {
        const id = String(n.id);
        const seen = new Set([id]);
        let cur = parent.get(id);
        while (cur && cur !== PATH_COURSE_ID) {
            if (seen.has(cur)) {
                parent.set(id, PATH_COURSE_ID);
                break;
            }
            seen.add(cur);
            cur = parent.get(cur);
        }
    });

    const children = new Map([[PATH_COURSE_ID, []]]);
    nodes.forEach(n => {
        const p = parent.get(String(n.id));
        if (!children.has(p)) children.set(p, []);
        children.get(p).push(String(n.id));
    });

    const depth = new Map([[PATH_COURSE_ID, 0]]);
    const queue = [PATH_COURSE_ID];
    while (queue.length) {
        const u = queue.shift();
        (children.get(u) || []).forEach(c => {
            depth.set(c, depth.get(u) + 1);
            queue.push(c);
        });
    }
    return { byId, parent, children, depth };
}

// Порядок детей: связанные между собой ветки (по смысловым связям) ставим рядом —
// межветочные связи становятся короче и реже пересекаются.
function orderPathChildren(tree, edges) {
    const topUnder = (id, parentId) => {
        let cur = id;
        let guard = 0;
        while (cur && tree.parent.get(cur) !== parentId && guard++ < 64) {
            cur = tree.parent.get(cur);
            if (!cur || cur === PATH_COURSE_ID) return null;
        }
        return tree.parent.get(cur) === parentId ? cur : null;
    };
    tree.children.forEach((kids, parentId) => {
        if (kids.length < 3) return;
        const originalIdx = new Map(kids.map((k, i) => [k, i]));
        const weight = new Map();
        const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
        (edges || []).forEach(e => {
            const a = topUnder(String(e.source), parentId);
            const b = topUnder(String(e.target), parentId);
            if (a && b && a !== b) weight.set(key(a, b), (weight.get(key(a, b)) || 0) + 1);
        });
        if (!weight.size) return;
        const ordered = [kids[0]];
        const rest = new Set(kids.slice(1));
        while (rest.size) {
            const last = ordered[ordered.length - 1];
            let best = null;
            let bestW = -1;
            rest.forEach(c => {
                const w = weight.get(key(last, c)) || 0;
                if (w > bestW || (w === bestW && originalIdx.get(c) < originalIdx.get(best))) {
                    best = c;
                    bestW = w;
                }
            });
            ordered.push(best);
            rest.delete(best);
        }
        tree.children.set(parentId, ordered);
    });
}

// Аккуратное слоистое дерево в координатах (breadth, depth): каждое поддерево — своя полоса.
// Связи рисуются «оргчартом»: от родителя вниз к шине, по шине, вниз к ребёнку.
function tidyPathTree(tree, cfg, breadthOf, wrapRoots) {
    const pos = new Map();
    const bends = new Map();
    const span = new Map();
    const isLeaf = id => !(tree.children.get(id) || []).length;
    const useColumns = cfg.columnThreshold !== undefined;

    const items = id => {
        const kids = tree.children.get(id) || [];
        const leaves = kids.filter(isLeaf);
        if (!useColumns || leaves.length <= cfg.columnThreshold) {
            return kids.map(k => ({ type: 'node', id: k }));
        }
        const branches = kids.filter(k => !isLeaf(k)).map(k => ({ type: 'node', id: k }));
        const column = { type: 'column', leaves, cols: Math.ceil(leaves.length / cfg.columnMaxRows) };
        branches.splice(Math.floor(branches.length / 2), 0, column);
        return branches;
    };
    const itemSpan = it => (it.type === 'column' ? it.cols * cfg.columnWidth : span.get(it.id));

    const measure = id => {
        const its = items(id);
        its.forEach(it => { if (it.type === 'node') measure(it.id); });
        const own = breadthOf(id) + cfg.siblingGap;
        const kidsSpan = its.reduce((sum, it) => sum + itemSpan(it), 0);
        span.set(id, Math.max(own, kidsSpan));
    };

    const place = (id, left, d) => {
        const total = span.get(id);
        const b = left + total / 2;
        pos.set(id, { b, d });
        const its = items(id);
        if (!its.length) return;
        const kidsSpan = its.reduce((sum, it) => sum + itemSpan(it), 0);
        let cur = left + (total - kidsSpan) / 2;
        const busD = d + cfg.depthGap * 0.45;
        its.forEach(it => {
            if (it.type === 'node') {
                place(it.id, cur, d + cfg.depthGap);
                bends.set(it.id, [{ b, d: busD }, { b: pos.get(it.id).b, d: busD }]);
            } else {
                it.leaves.forEach((leafId, idx) => {
                    const col = Math.floor(idx / cfg.columnMaxRows);
                    const row = idx % cfg.columnMaxRows;
                    const spineB = cur + col * cfg.columnWidth + 12;
                    const leafD = d + cfg.depthGap + row * cfg.rowGap;
                    pos.set(leafId, { b: spineB + cfg.leafOffset, d: leafD });
                    bends.set(leafId, [{ b, d: busD }, { b: spineB, d: busD }, { b: spineB, d: leafD }]);
                });
            }
            cur += itemSpan(it);
        });
    };

    measure(PATH_COURSE_ID);
    const roots = tree.children.get(PATH_COURSE_ID) || [];
    const totalSpan = roots.reduce((sum, r) => sum + span.get(r), 0);

    // Высота поддерева основы (по оси слоёв), включая столбики листьев
    const subtreeDepth = rootId => {
        let maxD = 0;
        const walk = id => {
            maxD = Math.max(maxD, pos.get(id).d);
            (tree.children.get(id) || []).forEach(walk);
        };
        walk(rootId);
        return maxD;
    };

    // Ряды: сколько основ с их деревьями в одном ряду, чтобы схема была близка к квадрату
    let rows = [roots];
    if (wrapRoots && roots.length > 1) {
        roots.forEach(r => place(r, 0, 0));
        const height = Math.max(...roots.map(subtreeDepth)) + cfg.depthGap * cfg.rowSpacing;
        const k = Math.max(1, Math.round(Math.sqrt(totalSpan / (cfg.targetAspect * height))));
        if (k > 1) {
            const maxRow = Math.max(...roots.map(r => span.get(r)), totalSpan / k);
            rows = [[]];
            let rowSpan = 0;
            roots.forEach(r => {
                if (rows[rows.length - 1].length && rowSpan + span.get(r) > maxRow * 1.05) {
                    rows.push([]);
                    rowSpan = 0;
                }
                rows[rows.length - 1].push(r);
                rowSpan += span.get(r);
            });
        }
    }

    if (rows.length === 1) {
        place(PATH_COURSE_ID, -span.get(PATH_COURSE_ID) / 2, 0);
        return { pos, bends };
    }

    // Перенос рядами: предмет в левом верхнем углу, от него вниз «ствол» левее всех деревьев,
    // от ствола к каждому ряду — своя шина между рядами. Линии дерева по-прежнему не пересекаются.
    const trunkB = -cfg.depthGap * 0.35;
    pos.set(PATH_COURSE_ID, { b: trunkB, d: 0 });
    let rowTop = cfg.depthGap;
    rows.forEach(row => {
        let left = 0;
        let rowBottom = rowTop;
        const busD = rowTop - cfg.depthGap * 0.45;
        row.forEach(r => {
            place(r, left, rowTop);
            bends.set(r, [{ b: trunkB, d: busD }, { b: pos.get(r).b, d: busD }]);
            rowBottom = Math.max(rowBottom, subtreeDepth(r));
            left += span.get(r);
        });
        rowTop = rowBottom + cfg.depthGap * cfg.rowSpacing;
    });
    return { pos, bends };
}

function layoutPathVertical(tree, horizontal) {
    const cfg = horizontal
        ? Object.assign({}, PATH_LAYOUT_CONFIG.horizontal)
        : Object.assign({}, PATH_LAYOUT_CONFIG.vertical);
    const breadthOf = id => {
        if (id === PATH_COURSE_ID) return horizontal ? 60 : 180;
        return horizontal ? cfg.nodeBreadth : pathLabelWidth(tree.byId.get(id));
    };
    const { pos, bends } = tidyPathTree(tree, cfg, breadthOf, true);
    const toXY = p => (horizontal ? { x: p.d, y: p.b } : { x: p.b, y: p.d });
    const positions = {};
    pos.forEach((p, id) => { positions[id] = toXY(p); });
    const outBends = {};
    bends.forEach((pts, id) => { outBends[id] = pts.map(toXY); });
    return { positions, bends: outBends, course: positions[PATH_COURSE_ID], hubRadius: 0 };
}

// Круговая: то же дерево в полярных координатах. Угол — полоса поддерева, радиус — слой.
function layoutPathRadial(tree) {
    const cfg = PATH_LAYOUT_CONFIG.radial;
    const leafWeight = new Map();
    const weightOf = id => {
        if (leafWeight.has(id)) return leafWeight.get(id);
        const kids = tree.children.get(id) || [];
        const node = tree.byId.get(id);
        // Основа или тема без подтем всё равно получает заметный сектор — иначе соседние темы слипаются
        const minWeight = node && node.tier <= 1 ? cfg.minCoreWeight : 1;
        const w = Math.max(minWeight, kids.length ? kids.reduce((s, k) => s + weightOf(k), 0) : 1);
        leafWeight.set(id, w);
        return w;
    };
    weightOf(PATH_COURSE_ID);

    const angle = new Map();
    const roots = tree.children.get(PATH_COURSE_ID) || [];
    const totalW = roots.reduce((s, r) => s + weightOf(r), 0) || 1;
    const equal = 1 / Math.max(1, roots.length);
    const assign = (id, start, end) => {
        angle.set(id, (start + end) / 2);
        const kids = tree.children.get(id) || [];
        if (!kids.length) return;
        const w = kids.reduce((s, k) => s + weightOf(k), 0);
        let cur = start;
        kids.forEach(k => {
            const share = (end - start) * weightOf(k) / w;
            assign(k, cur, cur + share);
            cur += share;
        });
    };
    // Сектор основы: половина поровну (основы не слипаются), половина — по размеру её ветвей
    let cur = -Math.PI / 2;
    roots.forEach(r => {
        const share = 2 * Math.PI * (0.5 * equal + 0.5 * weightOf(r) / totalW);
        assign(r, cur, cur + share);
        cur += share;
    });

    // Радиусы колец: не меньше, чем нужно, чтобы соседние подписи на кольце не слипались
    const byDepth = new Map();
    tree.depth.forEach((d, id) => {
        if (id === PATH_COURSE_ID) return;
        if (!byDepth.has(d)) byDepth.set(d, []);
        byDepth.get(d).push(id);
    });
    const minGapAngle = ids => {
        const a = ids.map(id => angle.get(id)).sort((x, y) => x - y);
        if (a.length < 2) return 2 * Math.PI;
        let g = 2 * Math.PI - (a[a.length - 1] - a[0]);
        for (let i = 1; i < a.length; i++) g = Math.min(g, a[i] - a[i - 1]);
        return Math.max(g, 1e-3);
    };
    const radius = new Map();
    const maxDepth = Math.max(0, ...byDepth.keys());
    const hubRadius = roots.length > 1 ? Math.max(130, cfg.minRootArc / minGapAngle(roots)) : 0;
    radius.set(1, hubRadius);
    for (let d = 2; d <= maxDepth; d++) {
        const ids = byDepth.get(d) || [];
        const gap = d === 2 ? cfg.firstRingGap : cfg.ringGaps[Math.min(d - 3, cfg.ringGaps.length - 1)];
        // Подписи тем (ярус ≤ 1) видны всегда — им нужна дуга minArc; мелким узлам хватает minLeafArc
        const core = ids.filter(id => (tree.byId.get(id) || {}).tier <= 1);
        const need = Math.max(
            core.length > 1 ? cfg.minArc / minGapAngle(core) : 0,
            cfg.minLeafArc / minGapAngle(ids)
        );
        radius.set(d, Math.min(2600, Math.max(radius.get(d - 1) + gap, need)));
    }

    const positions = { [PATH_COURSE_ID]: { x: 0, y: 0 } };
    tree.depth.forEach((d, id) => {
        if (id === PATH_COURSE_ID) return;
        let r = radius.get(d) || 0;
        // Плотный веер листьев одного родителя — через один на второе «подкольцо»
        const siblings = tree.children.get(tree.parent.get(id)) || [];
        const isLeaf = !(tree.children.get(id) || []).length;
        if (d > 2 && isLeaf && siblings.length > 5 && siblings.indexOf(id) % 2 === 1) r += cfg.leafSubRing;
        const a = angle.get(id);
        positions[id] = { x: Math.cos(a) * r, y: Math.sin(a) * r };
    });
    const ring2 = radius.get(2) || hubRadius + cfg.firstRingGap;
    const routeRadius = hubRadius + (ring2 - hubRadius) * 0.5;
    return { positions, bends: {}, course: { x: 0, y: 0 }, hubRadius, routeRadius };
}

// Главная точка входа: nodes [{id, tier, name, parent_id, prereq_keys}], edges [{source, target}]
// «Созвездие»: каждая тема — своё облако (тема в центре, её подтемы спиралью вокруг), основы — облако в центре,
// облака тем — по эллипсу вокруг него. aspect = высота / ширина экрана: на телефоне эллипс вытянут вверх.
const CONSTELLATION_STEP = 30;        // шаг спирали внутри облака
const CONSTELLATION_GAP = 46;         // зазор между облаками
function constellationCluster(tree, id) {
    let cur = id;
    for (let i = 0; i < 12 && cur && cur !== PATH_COURSE_ID; i++) {
        const n = tree.byId.get(cur);
        if (n && n.tier === 1) return cur;
        cur = tree.parent.get(cur);
    }
    return '_core';
}

function layoutPathConstellation(tree, aspect = 1) {
    const groups = new Map([['_core', []]]);
    tree.byId.forEach((n, id) => {
        const c = constellationCluster(tree, id);
        if (!groups.has(c)) groups.set(c, []);
        groups.get(c).push(id);
    });
    const positions = {};
    const clusters = [];
    const spiral = (ids, cx, cy) => ids.forEach((id, i) => {
        const r = i === 0 ? 0 : CONSTELLATION_STEP * Math.sqrt(i + 0.3);
        positions[id] = { x: cx + Math.cos(i * 2.39996) * r, y: cy + Math.sin(i * 2.39996) * r };
    });
    const radiusOf = ids => CONSTELLATION_STEP * Math.sqrt(Math.max(1, ids.length)) + 28;
    // В облаке первым стоит якорь: тема, а в центральном — основы
    const sortIds = (ids, anchor) => ids.slice().sort((a, b) =>
        (b === anchor) - (a === anchor) || tree.byId.get(a).tier - tree.byId.get(b).tier);
    const core = sortIds(groups.get('_core'), null);
    const coreR = core.length ? radiusOf(core) : 0;
    spiral(core, 0, 0);
    if (core.length) clusters.push({ id: '_core', x: 0, y: 0, r: coreR });

    const topics = [...groups.keys()].filter(k => k !== '_core');
    const radii = topics.map(k => radiusOf(groups.get(k)));
    const ar = Math.max(0.7, Math.min(1.9, aspect || 1));
    const need = radii.reduce((s, r) => s + 2 * r + CONSTELLATION_GAP, 0);
    // Эллипс: его периметр должен вместить все облака, и облака не должны задевать центральное.
    // Места раздаём по длине дуги, а не по углу: иначе на вытянутом эллипсе облака слипаются у его концов
    const SAMPLES = 720;
    const unit = [];
    let perim = 0;
    for (let s = 0; s <= SAMPLES; s++) {
        const t = -Math.PI / 2 + 2 * Math.PI * s / SAMPLES;
        const p = { x: Math.cos(t), y: Math.sin(t) * ar };
        if (s) perim += Math.hypot(p.x - unit[s - 1].x, p.y - unit[s - 1].y);
        p.len = perim;
        unit.push(p);
    }
    const rx = Math.max(need / perim, (coreR + Math.max(0, ...radii) + CONSTELLATION_GAP) / Math.min(1, ar));
    let acc = 0, s = 0;
    topics.forEach((k, i) => {
        const share = (2 * radii[i] + CONSTELLATION_GAP) / need;
        const target = (acc + share / 2) * perim;
        acc += share;
        while (s < SAMPLES && unit[s].len < target) s++;
        const cx = unit[s].x * rx, cy = unit[s].y * rx;
        spiral(sortIds(groups.get(k), k), cx, cy);
        clusters.push({ id: k, x: cx, y: cy, r: radii[i] });
    });
    return { positions, bends: {}, course: null, clusters };
}

function computePathLayout(nodes, edges, layoutType, aspect) {
    const tree = buildPathTree(nodes);
    orderPathChildren(tree, edges);
    const result = layoutType === 'radial' ? layoutPathRadial(tree)
        : layoutType === 'constellation' ? layoutPathConstellation(tree, aspect)
        : layoutPathVertical(tree, layoutType === 'horizontal');
    result.parent = {};
    tree.parent.forEach((p, id) => { result.parent[id] = p; });
    result.depth = {};
    tree.depth.forEach((d, id) => { result.depth[id] = d; });
    return result;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { PATH_COURSE_ID, PATH_LAYOUT_CONFIG, buildPathTree, computePathLayout, pathLabelWidth };
}
// ============================================================================
// ВИДЫ КАРТЫ ЗНАНИЙ: ТРОПА, ФОКУС, КРУГИ (+ «СОЗВЕЗДИЕ» — холст графа из 07_graph.js)
// Тропа отвечает на «что дальше», Фокус — «как тема связана с соседями», Круги — «сколько всего и сколько пройдено»,
// Созвездие — граф облаками тем. Все виды открывают одну и ту же шторку узла (showKgNodeDrawer).
// ============================================================================

const KG_VIEWS = ['path', 'focus', 'sun', 'sky'];
let kgViewMode = (() => {
    try {
        const v = localStorage.getItem('dg_kg_view');
        return KG_VIEWS.includes(v) ? v : 'path';
    } catch (_) { return 'path'; }
})();
let kgFocusId = null;     // тема в центре «Фокуса»
let kgSunZoom = null;     // приближённая тема в «Кругах»

const KG_ST_NAMES = { done: 'освоено', part: 'урок пройден', cur: 'вы здесь', open: 'открыто', lock: 'закрыто' };

window.setKgViewMode = function(mode) {
    kgViewMode = KG_VIEWS.includes(mode) ? mode : 'path';
    try { localStorage.setItem('dg_kg_view', kgViewMode); } catch (_) { /* вид просто не запомнится */ }
    kgFocusId = null;
    kgSunZoom = null;
    if (typeof closeKgNodeDrawer === 'function') closeKgNodeDrawer();
    triggerHaptic('light');
    kgRenderCurrentView();
};

window.kgRenderCurrentView = function() {
    const sky = kgViewMode === 'sky';
    document.querySelectorAll('#kg-view-switch [data-kgview]').forEach(b => {
        const on = b.dataset.kgview === kgViewMode;
        b.setAttribute('aria-selected', String(on));
        b.classList.toggle('is-active', on);
    });
    ['kg-graph-canvas-wrapper', 'kg-sky-toolbar', 'kg-sky-zoom'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', !sky);
    });
    const alt = document.getElementById('kg-alt-view');
    if (alt) alt.classList.toggle('hidden', sky);
    const data = currentKgGraphData;
    if (!data || !data.nodes || !data.nodes.length) return;
    if (sky) {
        initForceGraph(data);
        return;
    }
    if (currentForceGraphInstance && currentForceGraphInstance.pauseAnimation) currentForceGraphInstance.pauseAnimation();
    if (!alt) return;
    alt.innerHTML = '';
    const model = kgViewModel();
    ({ path: kgRenderPath, focus: kgRenderFocus, sun: kgRenderSun })[kgViewMode](model, alt);
};

// Связь в шторке ведёт внутри текущего вида. false — пусть шторка сама фокусирует холст графа
window.kgAltNavigate = function(id) {
    if (kgViewMode === 'sky') return false;
    const model = kgViewModel();
    const node = model.by.get(String(id));
    if (!node) return false;
    if (kgViewMode === 'focus') {
        kgFocusId = String(id);
        closeKgNodeDrawer();
        kgRenderCurrentView();
    } else {
        showKgNodeDrawer(node);
        const stop = document.querySelector(`#kg-alt-view [data-kgnode="${CSS.escape(String(id))}"]`);
        if (stop && stop.scrollIntoView) stop.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }
    return true;
};

// Курс → основы и темы с подтемами (подтема, висящая на основе или на другой подтеме, относится к ближайшей теме вверх)
function kgViewModel() {
    const nodes = currentKgGraphData.nodes;
    const order = new Map(nodes.map((n, i) => [n, i]));
    const by = new Map(nodes.map(n => [String(n.id), n]));
    const parentOf = n => (n.path_parent || n.parent_id) ? String(n.path_parent || n.parent_id) : null;
    const home = n => {
        let p = n;
        for (let g = 0; p && g < 12; g++) {
            if (p.tier === 1) return String(p.id);
            if (p.tier === 0) return '_core';
            p = by.get(parentOf(p) || '');
        }
        return '_core';
    };
    const plan = (currentPathState && currentPathState.plan) || {};
    const curDb = (plan.unfinished && plan.unfinished.node_id) || (plan.next_lesson && plan.next_lesson.node_id);
    const cur = nodes.find(n => n.db_id === curDb) || nodes.find(n => n.status === 'open') || null;
    const byOrder = (a, b) => order.get(a) - order.get(b);
    const deep = nodes.filter(n => n.tier >= 2).sort((a, b) => a.tier - b.tier || byOrder(a, b));
    const topics = nodes.filter(n => n.tier === 1).sort(byOrder).map(t => ({ node: t, kids: deep.filter(n => home(n) === String(t.id)) }));
    const core = [...nodes.filter(n => n.tier === 0).sort(byOrder), ...deep.filter(n => home(n) === '_core')];
    const st = n => n === cur ? 'cur' : ({ mastered: 'done', lesson_done: 'part', open: 'open' }[n.status] || 'lock');
    const edges = currentKgGraphData.edges || currentKgGraphData.links || [];
    const endId = v => String(v && typeof v === 'object' ? v.id : v);
    return { nodes, by, parentOf, topics, core, cur, st, edges, endId, seq: [...core, ...topics.flatMap(t => [t.node, ...t.kids])] };
}

function kgNeighbors(M, n) {
    const out = [];
    const push = (id, rel) => {
        const m = M.by.get(String(id));
        if (m && m !== n && !out.some(x => x.n === m)) out.push({ n: m, rel });
    };
    const p = M.parentOf(n);
    if (p) push(p, 'входит в');
    (n.prereq_keys || []).forEach(k => push(k, 'нужно знать'));
    M.edges.forEach(e => {
        if (e.__structural) return;
        const s = M.endId(e.source), t = M.endId(e.target);
        if (s === String(n.id)) push(t, e.label || 'связано');
        else if (t === String(n.id)) push(s, e.label || 'связано');
    });
    M.nodes.filter(x => M.parentOf(x) === String(n.id)).forEach(x => push(x.id, 'внутри'));
    if (p && out.length < 6) M.nodes.filter(x => M.parentOf(x) === p).forEach(x => { if (out.length < 7) push(x.id, 'рядом'); });
    return out.slice(0, 8);
}

// ---------- Тропа ----------
function kgRenderPath(M, el) {
    const sc = document.createElement('div');
    sc.className = 'kgp-scroll';
    const sections = [{ title: 'Основы', nodes: M.core }, ...M.topics.map(t => ({ title: t.node.name, nodes: [t.node, ...t.kids] }))]
        .filter(s => s.nodes.length);
    const icon = { done: 'check', part: 'more_horiz', lock: 'lock' };
    const cat = (LESSON_CAT && LESSON_CAT.idle) ? LESSON_CAT.idle.frames[0].join('\n') : '';
    let i = 0, step = 0;
    sc.innerHTML = sections.map(sec => {
        const done = sec.nodes.filter(n => n.status === 'mastered').length;
        const here = sec.nodes.includes(M.cur);
        const stops = sec.nodes.map(n => {
            const s = M.st(n);
            const x = 50 + Math.sin(i++ * 0.9) * 26;
            step++;
            const inner = icon[s] ? `<span class="material-symbols-outlined" aria-hidden="true">${icon[s]}</span>` : (n.tier === 3 ? '?' : step);
            const catHtml = s === 'cur' && cat
                ? `<pre class="kgp-cat" aria-hidden="true" style="left:calc(${x}% ${x > 50 ? '- 128px' : '+ 44px'})">${escapeHTML(cat)}</pre><span class="kgp-here" style="left:calc(${x}% ${x > 50 ? '- 128px' : '+ 44px'})">вы здесь</span>`
                : '';
            return `<div class="kgp-stop"><button type="button" class="kgp-node kgp-${s}${n.tier === 1 ? ' kgp-topic' : ''}" style="left:${x}%" data-kgnode="${escapeHTML(String(n.id))}"
                aria-label="${escapeHTML(n.name)}: ${KG_ST_NAMES[s]}">${inner}</button>
                <div class="kgp-cap" style="left:${x}%">${escapeHTML(n.name)}</div>${catHtml}</div>`;
        }).join('');
        return `<div class="kgp-sect${here ? ' kgp-sect-here' : ''}"><b>${escapeHTML(sec.title)}</b><small>${done} из ${sec.nodes.length}${here ? ' · вы здесь' : ''}</small>
            <div class="kgp-bar"><i style="width:${Math.round(100 * done / sec.nodes.length)}%"></i></div></div><div class="kgp-trail">${stops}</div>`;
    }).join('');
    el.appendChild(sc);
    sc.querySelectorAll('[data-kgnode]').forEach(b => b.addEventListener('click', () => showKgNodeDrawer(M.by.get(b.dataset.kgnode))));
    const cur = sc.querySelector('.kgp-cur');
    if (cur) requestAnimationFrame(() => {
        sc.scrollTop = cur.getBoundingClientRect().top - sc.getBoundingClientRect().top - sc.clientHeight / 2 + 30;
    });
}

// ---------- Фокус ----------
function kgRenderFocus(M, el) {
    const c = M.by.get(String(kgFocusId)) || M.cur || M.seq[0];
    if (!c) return;
    kgFocusId = String(c.id);
    const W = el.clientWidth, H = el.clientHeight, cx = W / 2, cy = H / 2 - 6;
    const nb = kgNeighbors(M, c);
    const trail = [];
    for (let p = c, g = 0; p && g < 12; g++) { trail.unshift(p); p = M.by.get(M.parentOf(p) || ''); }
    // Соседи — сеткой по два в ряд над центром и под ним: ни одна плашка не налезает на другую
    const top = nb.slice(0, Math.ceil(nb.length / 2)), bot = nb.slice(top.length);
    const rowGap = Math.max(62, Math.min(96, H - 120 - cy - 82));      // нижний ряд не налезает на подсказку внизу
    const place = (list, dir) => list.map((x, k) => {
        const row = Math.floor(k / 2), alone = k === list.length - 1 && list.length % 2 === 1;
        const px = alone ? cx : (k % 2 ? W * 0.74 : W * 0.26);
        return { ...x, px, py: cy + dir * (82 + row * rowGap) };
    });
    const pos = [...place(top, -1), ...place(bot, 1)];
    const tierName = n => PATH_TIER_NAMES[n.tier] || '';
    let html = `<nav class="kgf-crumbs" aria-label="Где эта тема в курсе">${trail.map((n, k) => k < trail.length - 1
        ? `<button type="button" data-kgfocus="${escapeHTML(String(n.id))}">${escapeHTML(n.name)}</button><span aria-hidden="true">›</span>`
        : `<span>${escapeHTML(n.name)}</span>`).join('')}</nav>`;
    html += `<svg class="kgf-lines" width="${W}" height="${H}" aria-hidden="true">${pos.map(p => `<line x1="${cx}" y1="${cy}" x2="${p.px}" y2="${p.py}"/>`).join('')}</svg>`;
    html += `<button type="button" class="kgf-node kgf-center kgf-${M.st(c)}" style="left:${cx}px;top:${cy}px" data-kgopen="1">${escapeHTML(c.name)}<small>${tierName(c)} · ${KG_ST_NAMES[M.st(c)]}</small></button>`;
    html += pos.map(p => `<button type="button" class="kgf-node kgf-${M.st(p.n)}" style="left:${p.px}px;top:${p.py}px" data-kgfocus="${escapeHTML(String(p.n.id))}">${escapeHTML(p.n.name)}<small>${escapeHTML(p.rel)}</small></button>`).join('');
    html += `<div class="kgf-foot">${nb.length ? 'Тап по соседу — перейти к нему. Тап по центру — урок и карточки.' : 'У этой темы нет связей в карте.'}
        ${M.cur && M.cur !== c ? '<button type="button" class="kgf-home" data-kghome="1">К «вы здесь»</button>' : ''}</div>`;
    el.innerHTML = html;
    el.querySelectorAll('[data-kgfocus]').forEach(b => b.addEventListener('click', () => {
        kgFocusId = b.dataset.kgfocus;
        closeKgNodeDrawer();
        triggerHaptic('light');
        kgRenderCurrentView();
    }));
    el.querySelector('[data-kgopen]').addEventListener('click', () => showKgNodeDrawer(c));
    const home = el.querySelector('[data-kghome]');
    if (home) home.addEventListener('click', () => { kgFocusId = String(M.cur.id); kgRenderCurrentView(); });
}

// ---------- Круги ----------
function kgArc(cx, cy, r0, r1, a0, a1) {
    const p = (r, a) => `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
    const big = a1 - a0 > Math.PI ? 1 : 0;
    return `M${p(r1, a0)}A${r1},${r1} 0 ${big} 1 ${p(r1, a1)}L${p(r0, a1)}A${r0},${r0} 0 ${big} 0 ${p(r0, a0)}Z`;
}

function kgRenderSun(M, el) {
    const W = el.clientWidth, H = el.clientHeight, cx = W / 2, cy = H / 2 - 12;
    const groupState = (head, kids) => {
        const all = head ? [head, ...kids] : kids;
        if (all.includes(M.cur)) return 'cur';
        if (all.every(n => n.status === 'mastered')) return 'done';
        if (all.some(n => n.status !== 'locked')) return 'open';
        return 'lock';
    };
    let groups = [{ id: '_core', name: 'Основы', head: null, kids: M.core }, ...M.topics.map(t => ({ id: String(t.node.id), name: t.node.name, head: t.node, kids: t.kids }))];
    let zoomed = kgSunZoom ? groups.find(g => g.id === kgSunZoom) : null;
    const items = zoomed ? (zoomed.head ? [zoomed.head, ...zoomed.kids] : zoomed.kids) : M.seq;
    if (zoomed) groups = items.map(n => ({ id: String(n.id), name: n.name, head: n, kids: [], leaf: true }));
    const done = items.filter(n => n.status === 'mastered').length;
    const total = groups.reduce((s, g) => s + Math.max(1, g.kids.length), 0);
    const R = Math.min(W, H) / 2 - 64;
    const r0 = Math.max(44, R * 0.36), r1 = zoomed ? R : R * 0.72, r2 = R;
    let a = -Math.PI / 2;
    let svg = `<svg class="kgs-svg" width="${W}" height="${H}" role="img" aria-label="Курс кругами: темы и подтемы">`;
    groups.forEach(g => {
        const span = 2 * Math.PI * Math.max(1, g.kids.length) / total, a0 = a, a1 = a + span;
        const s = g.leaf ? M.st(g.head) : groupState(g.head, g.kids);
        svg += `<path class="kgs-seg kgs-${s}" d="${kgArc(cx, cy, r0, r1, a0 + 0.004, a1 - 0.004)}" data-kgsun="${escapeHTML(g.id)}" tabindex="0"><title>${escapeHTML(g.name)}</title></path>`;
        if (!zoomed) g.kids.forEach((k, i) => {
            const b0 = a0 + span * i / g.kids.length, b1 = a0 + span * (i + 1) / g.kids.length;
            svg += `<path class="kgs-seg kgs-${M.st(k)}" d="${kgArc(cx, cy, r1 + 3, r2, b0 + 0.006, b1 - 0.006)}" data-kgnode="${escapeHTML(String(k.id))}"><title>${escapeHTML(k.name)}</title></path>`;
        });
        if (span > 0.3) {
            const mid = (a0 + a1) / 2, lr = zoomed ? (r0 + r1) / 2 : r2 + 12;
            const lines = (typeof wrapNodeText === 'function' ? wrapNodeText(g.name, 12) : [g.name]).slice(0, 2);
            const anchor = zoomed ? 'middle' : (Math.cos(mid) > 0.25 ? 'start' : Math.cos(mid) < -0.25 ? 'end' : 'middle');
            const tw = Math.max(...lines.map(l => l.length)) * 6.2;      // подпись не уходит за край экрана
            let x = cx + Math.cos(mid) * lr;
            if (anchor === 'end') x = Math.max(x, tw + 6); else if (anchor === 'start') x = Math.min(x, W - tw - 6);
            const y = cy + Math.sin(mid) * lr - (lines.length - 1) * 6;
            const onFill = zoomed && (s === 'done' || s === 'cur');
            svg += `<text class="kgs-label${onFill ? ' kgs-on-fill' : ''}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}">${lines.map((l, i) => `<tspan x="${x.toFixed(1)}" dy="${i ? 12 : 0}">${escapeHTML(l)}</tspan>`).join('')}</text>`;
        }
        a = a1;
    });
    const title = zoomed ? zoomed.name : ((currentPathState && currentPathState.title) || 'Курс');
    svg += `<circle class="kgs-hub${zoomed ? ' kgs-back' : ''}" cx="${cx}" cy="${cy}" r="${r0 - 5}" ${zoomed ? 'data-kgback="1" tabindex="0"' : ''}><title>${zoomed ? 'Назад ко всему курсу' : escapeHTML(title)}</title></circle>`;
    const short = title.length > 18 ? `${title.slice(0, 17)}…` : title;
    svg += `<text class="kgs-hub-title" x="${cx}" y="${cy - 4}" text-anchor="middle">${escapeHTML(short)}</text>`;
    svg += `<text class="kgs-hub-sub" x="${cx}" y="${cy + 13}" text-anchor="middle">${done} из ${items.length} · ${Math.round(100 * done / Math.max(1, items.length))}%</text></svg>`;
    el.innerHTML = svg + `<div class="kgf-foot">${zoomed ? 'Тап по сектору — урок и карточки. Тап по центру — назад ко всему курсу.' : 'Внутри — темы, снаружи — подтемы. Тап по теме — приблизить.'}</div>`;
    el.querySelectorAll('[data-kgsun]').forEach(p => p.addEventListener('click', () => {
        if (zoomed) { showKgNodeDrawer(M.by.get(p.dataset.kgsun)); return; }
        kgSunZoom = p.dataset.kgsun;
        closeKgNodeDrawer();
        kgRenderCurrentView();
    }));
    el.querySelectorAll('[data-kgnode]').forEach(p => p.addEventListener('click', () => showKgNodeDrawer(M.by.get(p.dataset.kgnode))));
    const back = el.querySelector('[data-kgback]');
    if (back) back.addEventListener('click', () => { kgSunZoom = null; closeKgNodeDrawer(); kgRenderCurrentView(); });
}

// Поворот телефона / смена размера окна: виды без холста пересчитываются под новый размер
window.addEventListener('resize', () => {
    const modal = document.getElementById('knowledge-graph-modal');
    if (modal && !modal.classList.contains('hidden') && kgViewMode !== 'sky' && kgViewMode !== 'path') kgRenderCurrentView();
});

/* ==========================================================================
   MILESTONE 4: INTERACTIVE PRACTICE MODULE CONTROLLER (R5)
   ========================================================================== */

let practiceItems = [];
let practiceFailedItems = [];
let practiceCurrentIndex = 0;
let practiceScore = 0;
let practiceAnswerSubmitted = false;
let isRetrySession = false;
let currentPracticeSubject = '';
let practiceStreak = 0;

const PRACTICE_CAT_INTRO = {
    recall: 'Варианты похожи — выбирайте внимательно.',
    situational: 'Разберём ситуацию: какое правило здесь работает?',
    relation: 'Как связаны эти темы?',
    check: 'Вопрос из урока — помните, о чём мы говорили?'
};
// Меньше заданий — это не тест, а угадайка
const PRACTICE_MIN_ITEMS = 4;

function practiceCat(emotion, text, reaction) {
    if (typeof setCatWidget === 'function') setCatWidget('practice-cat', 'practice-cat-say', emotion, text, reaction);
}

function normalizeAnswer(str) {
    if (!str) return '';
    return str
        .replace(/[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, ' ')
        .trim()
        .replace(/[.!?,;:]+$/g, '')
        .trim()
        .toLowerCase();
}

window.openPracticeModal = function(targetSubject) {
    const modal = document.getElementById('practice-modal');
    if (!modal) return;

    currentPracticeSubject = targetSubject || (typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : '');
    window.currentPracticeSubject = currentPracticeSubject;
    const sub = currentPracticeSubject;
    const badge = document.getElementById('practice-subject-badge');
    if (badge) badge.textContent = sub.toUpperCase();

    modal.classList.remove('hidden');
    startPracticeSession(sub);
};

window.closePracticeModal = function() {
    const modal = document.getElementById('practice-modal');
    if (modal) modal.classList.add('hidden');
};

window.startPracticeSession = async function(customSub) {
    isRetrySession = false;
    currentPracticeSubject = customSub || currentPracticeSubject || (typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : '');
    window.currentPracticeSubject = currentPracticeSubject;
    const sub = currentPracticeSubject;
    
    const loading = document.getElementById('practice-loading');
    const cardContainer = document.getElementById('practice-card-container');
    const finishScreen = document.getElementById('practice-finish-screen');

    if (loading) loading.classList.remove('hidden');
    if (cardContainer) cardContainer.classList.remove('hidden');
    if (finishScreen) finishScreen.classList.add('hidden');

    practiceItems = [];
    practiceFailedItems = [];
    practiceCurrentIndex = 0;
    practiceScore = 0;
    practiceStreak = 0;
    practiceAnswerSubmitted = false;

    try {
        const run = window.pathRun && window.pathRun.active ? window.pathRun : null;
        const count = (run && run.practiceCount) || 10;
        // Режим экзамена: практика только по темам билетов
        const examPlan = run && run.step && run.step.plan_id ? `&exam_plan=${run.step.plan_id}` : '';
        const res = await apiFetch(`/api/practice/session?subject=${encodeURIComponent(sub)}&count=${count}${examPlan}`);
        if (res.ok) {
            practiceItems = await res.json();
        }

        // Тест собирается только из выученного: пройденные уроки и их выученные карточки
        if (!practiceItems || practiceItems.length < PRACTICE_MIN_ITEMS) {
            alert("Тест собирается только из того, что вы уже выучили. Пройдите ещё тему и выучите её карточки — тогда будет из чего собрать практику.");
            closePracticeModal();
            return;
        }

        renderPracticeQuestion();

    } catch (e) {
        console.error("Сбой запуска практики:", e);
        alert("Ошибка сети при подготовке практических заданий.");
        closePracticeModal();
    } finally {
        if (loading) loading.classList.add('hidden');
    }
};

function renderPracticeQuestion() {
    if (practiceCurrentIndex >= practiceItems.length) {
        showPracticeFinish();
        return;
    }

    const item = practiceItems[practiceCurrentIndex];
    practiceAnswerSubmitted = false;

    // Counters
    const curStep = document.getElementById('practice-current-step');
    const totStep = document.getElementById('practice-total-step');
    if (curStep) curStep.textContent = practiceCurrentIndex + 1;
    if (totStep) totStep.textContent = practiceItems.length;
    const fill = document.getElementById('practice-progress-fill');
    if (fill) fill.style.width = `${(practiceCurrentIndex / Math.max(1, practiceItems.length)) * 100}%`;

    // Type badge
    const typeBadge = document.getElementById('practice-item-type-badge');
    if (typeBadge) {
        const typeConfigs = {
            'situational': { icon: 'psychology', label: 'СИТУАЦИОННЫЙ КЕЙС' },
            'recall': { icon: 'quiz', label: 'ВСПОМНИТЕ ОТВЕТ' },
            'relation': { icon: 'hub', label: 'СВЯЗЬ ТЕМ' },
            'check': { icon: 'school', label: 'ВОПРОС ИЗ УРОКА' },
            'contrast_pair': { icon: 'compare_arrows', label: 'КОНТРАСТНАЯ ПАРА' },
            'slot_filling': { icon: 'edit_note', label: 'ЗАПОЛНЕНИЕ ПРОПУСКА' },
            'conceptual': { icon: 'quiz', label: 'ТЕСТОВЫЙ ВОПРОС' },
            'taxonomy': { icon: 'account_tree', label: 'КЛАССИФИКАЦИЯ' },
            'open_recall': { icon: 'edit_note', label: 'ВПИШИТЕ ОТВЕТ' }
        };
        const cfg = typeConfigs[item.type] || { icon: 'quiz', label: 'ПРАКТИЧЕСКИЙ ТЕСТ' };
        typeBadge.innerHTML = `<span class="material-symbols-outlined text-[13px]">${cfg.icon}</span><span>${cfg.label}</span>`;
    }

    // Prompt
    const promptEl = document.getElementById('practice-prompt');
    if (promptEl) promptEl.textContent = item.prompt;

    // Кот объявляет задание; на первом — напоминает, что ошибаться здесь нормально
    const isOpenItem = !item.options || item.options.length === 0;
    const catLine = PRACTICE_CAT_INTRO[item.type] || (isOpenItem ? 'Напишите ответ своими словами, вариантов не будет.' : 'Выберите верный вариант.');
    practiceCat('think', practiceCurrentIndex === 0 && !isRetrySession
        ? `Практика вперемешку: учимся отличать похожее. Ошибаться здесь нормально. ${catLine}`
        : (isRetrySession ? `Работа над ошибками. ${catLine}` : catLine));

    // Hide feedback container
    const feedbackBox = document.getElementById('practice-feedback-container');
    if (feedbackBox) feedbackBox.classList.add('hidden');

    // Render options
    const optionsContainer = document.getElementById('practice-options-list');
    if (!optionsContainer) return;
    optionsContainer.innerHTML = '';

    if (isOpenItem) {
        // Письменный ответ вместо выбора из вариантов: проверяется по ключевым тезисам на сервере
        const input = document.createElement('textarea');
        input.className = 'oq-textarea';
        input.rows = 3;
        input.maxLength = 3000;
        input.setAttribute('aria-label', 'Ваш ответ');
        input.placeholder = 'Напишите ответ своими словами…';
        const send = document.createElement('button');
        send.type = 'button';
        send.className = 'oq-btn oq-btn-primary';
        send.style.marginTop = '8px';
        send.textContent = 'Проверить';
        send.disabled = true;
        input.addEventListener('input', () => { send.disabled = !input.value.trim(); });
        send.onclick = () => { input.disabled = true; selectPracticeOption(item.id, input.value, send); };
        const skip = document.createElement('button');
        skip.type = 'button';
        skip.className = 'oq-btn';
        skip.style.marginTop = '8px';
        skip.style.marginRight = '8px';
        skip.textContent = 'Не знаю';
        skip.onclick = () => { input.disabled = true; selectPracticeOption(item.id, '', skip); };
        optionsContainer.appendChild(input);
        optionsContainer.appendChild(skip);
        optionsContainer.appendChild(send);
        setTimeout(() => { try { input.focus(); } catch (_) {} }, 50);
        return;
    }

    const letters = ['A', 'B', 'C', 'D', 'E'];
    item.options.forEach((optText, idx) => {
        const btn = document.createElement('button');
        btn.className = "practice-option-btn w-full p-3 rounded-xl bg-surface-container-lowest border border-neutral-200 dark:border-neutral-800 hover:border-neutral-400 transition-all text-left flex items-start gap-3 cursor-pointer select-none text-xs sm:text-sm text-neutral-800 dark:text-neutral-200 shadow-xs";
        btn.innerHTML = `
            <span class="w-6 h-6 rounded-lg bg-neutral-100 dark:bg-neutral-800 border border-neutral-200 dark:border-neutral-700 text-neutral-700 dark:text-neutral-300 font-mono font-bold text-xs flex items-center justify-center shrink-0">
                ${letters[idx] || (idx + 1)}
            </span>
            <span class="leading-snug pt-0.5">${escapeHTML(optText)}</span>
        `;

        btn.onclick = () => {
            selectPracticeOption(item.id, optText, btn);
        };

        optionsContainer.appendChild(btn);
    });
}

async function selectPracticeOption(itemId, selectedText, clickedBtn) {
    if (practiceAnswerSubmitted) return;
    practiceAnswerSubmitted = true;
    const currentItem = practiceItems[practiceCurrentIndex];

    // Disable all option buttons
    const allButtons = document.querySelectorAll('#practice-options-list button');
    allButtons.forEach(b => {
        b.disabled = true;
        b.classList.remove('hover:border-neutral-400', 'cursor-pointer');
    });

    clickedBtn.innerHTML += ` <span class="material-symbols-outlined text-sm animate-spin ml-auto">sync</span>`;

    const handleVerifyFailure = () => {
        const openInput = document.querySelector('#practice-options-list textarea');
        if (openInput) openInput.disabled = false;
        const spinner = clickedBtn.querySelector('.animate-spin');
        if (spinner) spinner.remove();
        allButtons.forEach(b => {
            b.disabled = false;
            b.classList.add('hover:border-neutral-400', 'cursor-pointer');
        });
        practiceAnswerSubmitted = false;
        if (typeof window.showNotification === 'function') {
            window.showNotification("Ошибка проверки ответа. Попробуйте еще раз.", "error");
        } else {
            alert("Ошибка проверки ответа. Попробуйте еще раз.");
        }
    };

    try {
        const res = await apiFetch('/api/practice/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                item_id: itemId,
                selected_answer: selectedText
            })
        });

        if (!res.ok) {
            handleVerifyFailure();
            return;
        }

        const data = await res.json();
        
        // Remove spinner
        const spinner = clickedBtn.querySelector('.animate-spin');
        if (spinner) spinner.remove();

        const isCorrect = data.correct;
        const why = (data.explanation && data.explanation !== `Правильный ответ: ${data.correct_answer}`) ? ` ${data.explanation}` : '';
        if (isCorrect) {
            practiceStreak++;
            practiceCat('happy', `Верно!${why}`, 'bounce');
        } else {
            practiceStreak = 0;
            const rightAnswer = String(data.correct_answer || '').replace(/[.!]+$/, '');
            if (selectedText === '') {
                // «Не знаю» — не ошибка, а повод повторить: кот не ругается, карточка придёт пораньше
                practiceCat('think', `Ничего страшного. Ответ: «${rightAnswer}». Закрепим эту тему позже.${why}`);
            } else {
                practiceCat('confused', `Не совсем. Правильно: «${rightAnswer}».${why}`, 'shake');
            }
        }
        if (isCorrect) {
            practiceScore++;
            clickedBtn.classList.add('practice-option-correct');
            if (window.Telegram?.WebApp?.HapticFeedback) {
                window.Telegram.WebApp.HapticFeedback.notificationOccurred('success');
            }
        } else {
            if (currentItem) {
                practiceFailedItems.push(currentItem);
            }
            clickedBtn.classList.add('practice-option-wrong');
            if (window.Telegram?.WebApp?.HapticFeedback) {
                window.Telegram.WebApp.HapticFeedback.notificationOccurred('error');
            }

            // Highlight authoritative correct answer button
            allButtons.forEach(b => {
                const textSpan = b.querySelectorAll('span')[1];
                if (textSpan && normalizeAnswer(textSpan.textContent) === normalizeAnswer(data.correct_answer)) {
                    b.classList.add('practice-option-correct');
                }
            });
        }

        // Show feedback container
        const feedbackContainer = document.getElementById('practice-feedback-container');
        const statusEl = document.getElementById('practice-feedback-status');
        const goldBox = document.getElementById('practice-gold-standard-box');
        const goldText = document.getElementById('practice-gold-standard-text');
        const explText = document.getElementById('practice-explanation-text');

        if (statusEl) {
            if (isCorrect) {
                statusEl.className = "flex items-center gap-2 font-mono font-bold text-xs uppercase text-emerald-700 dark:text-emerald-400";
                statusEl.innerHTML = `<span class="material-symbols-outlined text-base">check_circle</span> <span>${data.open ? 'ВЕРНО! ОТВЕТ ПОКРЫВАЕТ ТЕЗИСЫ' : 'ВЕРНО! ТОЧНЫЙ ВЫБОР'}</span>`;
            } else {
                statusEl.className = "flex items-center gap-2 font-mono font-bold text-xs uppercase text-secondary";
                statusEl.innerHTML = `<span class="material-symbols-outlined text-base">cancel</span> <span>${data.open ? 'ПОКА НЕПОЛНО. ЭТАЛОН: ' : 'НЕВЕРНО. ПРАВИЛЬНЫЙ ОТВЕТ: '}${escapeHTML(data.correct_answer)}</span>`;
            }
        }

        if (goldBox && goldText) {
            if (data.gold_standard && normalizeAnswer(data.gold_standard) !== normalizeAnswer(data.correct_answer)) {
                goldBox.classList.remove('hidden');
                goldText.textContent = data.gold_standard;
            } else {
                goldBox.classList.add('hidden');
            }
        }

        if (explText) {
            explText.textContent = data.explanation || 'Обоснование отсутствует.';
        }
        // Разъяснение уже сказал кот — не дублируем его ниже
        const explBox = document.getElementById('practice-explanation-box');
        if (explBox) explBox.classList.toggle('hidden', !!why);

        if (feedbackContainer) {
            feedbackContainer.classList.remove('hidden');
            feedbackContainer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }

    } catch (e) {
        console.error("Сбой проверки ответа:", e);
        handleVerifyFailure();
    }
}

window.nextPracticeQuestion = function() {
    practiceCurrentIndex++;
    renderPracticeQuestion();
};

function showPracticeFinish() {
    const cardContainer = document.getElementById('practice-card-container');
    const finishScreen = document.getElementById('practice-finish-screen');
    const scoreEl = document.getElementById('practice-finish-score');
    const msgEl = document.getElementById('practice-finish-message');
    const savedBadge = document.getElementById('practice-saved-badge');

    if (cardContainer) cardContainer.classList.add('hidden');
    if (finishScreen) finishScreen.classList.remove('hidden');

    const total = practiceItems.length;
    const percent = total > 0 ? Math.round((practiceScore / total) * 100) : 0;

    if (scoreEl) {
        scoreEl.textContent = `${practiceScore} / ${total} (${percent}%)`;
    }

    let finishEmo = 'happy';
    if (msgEl) {
        if (isRetrySession) {
            msgEl.textContent = "Ошибки разобраны — теперь эти различия за вами.";
        } else if (percent >= 80) {
            msgEl.textContent = "Отлично различаете похожее. Мур!";
            finishEmo = 'proud';
        } else if (percent >= 50) {
            msgEl.textContent = "Неплохо! Ошибки — это как раз то, что стоит разобрать ещё раз.";
            finishEmo = 'think';
        } else {
            msgEl.textContent = "Пока путается — это нормально. Разберите ошибки, и в следующий раз будет легче.";
            finishEmo = 'confused';
        }
    }
    const finishCat = document.getElementById('practice-finish-cat');
    if (finishCat && typeof LESSON_CAT !== 'undefined') {
        // Финальный кот тоже дышит и моргает, а не застывает картинкой
        startMascot(finishCat, finishEmo, {
            baseClass: 'lesson-cat intro-cat practice-finish-cat font-mono text-primary',
            reaction: (finishEmo === 'happy' || finishEmo === 'proud') ? 'bounce' : null,
            enter: true
        });
    }

    // Сохраняем результат в базу данных и обновляем бейдж на стартовом экране (только для основных сессий)
    const curSub = currentPracticeSubject || (typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : '');
    if (isRetrySession) {
        if (savedBadge) {
            savedBadge.innerHTML = `<span class="material-symbols-outlined text-sm">task_alt</span><span>Ошибки успешно проработаны!</span>`;
        }
    } else {
        if (savedBadge) {
            savedBadge.innerHTML = `<span class="material-symbols-outlined text-sm">check_circle</span><span>Результат практики зафиксирован в профиле</span>`;
        }
        apiFetch('/api/practice/complete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                subject: curSub,
                score: practiceScore,
                total: total
            })
        }).then(() => {
            if (typeof checkTodayPracticeStats === 'function') checkTodayPracticeStats(curSub);
            if (typeof checkDayGoal === 'function') checkDayGoal(curSub);
        }).catch(err => {
            console.warn("Сбой фиксации результатов практики:", err);
        });
    }

    // Настройка кнопки повторения ошибок
    const retryBtn = document.getElementById('practice-retry-errors-btn');
    const errorsCountEl = document.getElementById('practice-errors-count');
    if (retryBtn && errorsCountEl) {
        if (practiceFailedItems.length > 0) {
            errorsCountEl.textContent = practiceFailedItems.length;
            retryBtn.classList.remove('hidden');
        } else {
            retryBtn.classList.add('hidden');
        }
    }

    // Настройка кнопки прохождения новой сессии; в «Продолжить путь» она ведёт к следующему шагу
    const newSessionBtn = document.getElementById('practice-new-session-btn');
    if (newSessionBtn) {
        const inRun = window.pathRun && window.pathRun.active;
        newSessionBtn.innerHTML = inRun
            ? '<span class="material-symbols-outlined text-sm">arrow_forward</span><span>Дальше по пути</span>'
            : '<span class="material-symbols-outlined text-sm">refresh</span><span>Пройти новую сессию</span>';
        newSessionBtn.onclick = inRun
            ? () => { closePracticeModal(); window.pathRun.stepFinished(); }
            : () => startPracticeSession(currentPracticeSubject);
    }
}

window.retryPracticeErrors = function() {
    if (!practiceFailedItems || practiceFailedItems.length === 0) return;

    isRetrySession = true;

    const cardContainer = document.getElementById('practice-card-container');
    const finishScreen = document.getElementById('practice-finish-screen');
    if (cardContainer) cardContainer.classList.remove('hidden');
    if (finishScreen) finishScreen.classList.add('hidden');

    practiceItems = [...practiceFailedItems];
    practiceFailedItems = [];
    practiceCurrentIndex = 0;
    practiceScore = 0;
    practiceAnswerSubmitted = false;

    renderPracticeQuestion();
};

window.checkTodayPracticeStats = async function(sub) {
    const targetSub = sub || getActiveDeckSubject();
    const badge = document.getElementById('starter-practice-badge');
    if (!badge) return;

    try {
        const res = await apiFetch(`/api/practice/stats?subject=${encodeURIComponent(targetSub)}`);
        if (res.ok) {
            const data = await res.json();
            if (data && data.today_completed) {
                // Галочка = «сегодня практика уже пройдена»; результат — в подсказке плитки
                badge.className = "starter-tile-badge starter-tile-badge-ok";
                badge.innerHTML = '<span class="material-symbols-outlined">check</span>';
                if (badge.parentElement) badge.parentElement.title = `Сегодня пройдена: ${data.last_score} из ${data.last_total}`;
                return;
            }
        }
        badge.className = "starter-tile-badge";
        badge.textContent = "";
    } catch (e) {
        console.warn("Сбой проверки статистики практики:", e);
    }
};
// ============================================================================
// УРОК УЗЛА «ПУТИ ЗНАНИЙ»: КОТ-РАССКАЗЧИК, ВОПРОСЫ НА ПОНИМАНИЕ, ЗАВЕРШЕНИЕ
// Озвучки нет: кот «говорит» только текстом (TTS работает лишь в тренировке языков).
// ============================================================================

// Кадры кота: 3 строки ровно по 9 знаков — уши / морда с усами / рот.
// Ширина строк строго одинаковая, иначе <pre> «прыгает» при смене эмоции.
// Первые шесть эмоций приходят из урока (поле emo); sleepy, wink, proud, cheer и sad
// выбирает только клиент — в промпт урока и VALID_EMOTIONS их добавлять не нужно.
const LESSON_CAT = {
    idle: {
        frames: [['  /\\_/\\  ', ' ( \'w\' ) ', ' (") (") ']],
        blink: ['  /\\_/\\  ', ' ( -w- ) ', ' (") (") '],
        // редкие «вздохи» между морганиями: тихое мяу и прищур
        idleFrames: [
            ['  /\\_/\\  ', ' ( \'o\' ) ', ' (") (") '],
            ['  /\\_/\\  ', ' ( -w- ) ', ' (") (") ']
        ]
    },
    talk: {
        frames: [
            ['  /\\_/\\  ', ' ( \'o\' ) ', ' (") (") '],
            ['  /\\_/\\  ', ' ( \'w\' ) ', ' (") (") '],
            ['  /\\_/\\  ', ' ( \'v\' ) ', ' (") (") ']
        ]
    },
    happy:     { frames: [['  /\\_/\\  ', ' ( ^w^ ) ', ' (") (") ']], blink: ['  /\\_/\\  ', ' ( ^-^ ) ', ' (") (") '] },
    think:     { frames: [['  /\\_/\\ ?', ' ( -.- ) ', ' (") (") '], ['  /\\_/\\? ', ' ( -.- ) ', ' (") (") ']] },
    surprised: { frames: [['  /\\_/\\ !', ' ( O.O ) ', ' (") (") ']] },
    confused:  { frames: [['  /\\_/\\ ?', ' ( o.O ) ', ' (") (") ']] },
    sleepy:    { frames: [['  /\\_/\\ z', ' ( u.u ) ', ' (") (") '], ['  /\\_/\\zZ', ' ( u.u ) ', ' (") (") ']] },
    wink:      { frames: [['  /\\_/\\  ', ' ( ^.~ ) ', ' (") (") ']] },
    proud:     { frames: [['* /\\_/\\ *', ' ( *.* ) ', ' (") (") '], [' */\\_/\\* ', ' ( *.* ) ', ' (") (") ']] },
    // Только клиент: радость за правильный ответ и сочувствие при ошибке
    cheer:     { frames: [['* /\\_/\\ *', ' ( ^o^ ) ', ' (") (") ']], blink: ['* /\\_/\\ *', ' ( ^-^ ) ', ' (") (") '] },
    sad:       { frames: [['  /\\_/\\  ', ' ( T.T )\'', ' (") (") ']] },
    // Дразнилки дуэлей; те же мордочки для сообщений в Telegram — CAT_FACES в app/services/duels.py
    tongue:    { frames: [['  /\\_/\\  ', ' ( ^p^ ) ', ' (") (") '], ['  /\\_/\\  ', ' ( >p< ) ', ' (") (") ']] },
    smug:      { frames: [['  /\\_/\\  ', ' ( <.< ) ', ' (") (") '], ['  /\\_/\\  ', ' ( >.> ) ', ' (") (") ']] },
    cool:      { frames: [['  /\\_/\\  ', ' ( #_# ) ', ' (") (") ']] },
    angry:     { frames: [['  /\\_/\\ #', ' ( >.< ) ', ' (") (") '], ['# /\\_/\\  ', ' ( >o< ) ', ' (") (") ']] },
    king:      { frames: [['  /\\M/\\  ', ' ( ^w^ ) ', ' (") (") ']], blink: ['  /\\M/\\  ', ' ( -w- ) ', ' (") (") '] }
};
const LESSON_TIER_NAMES = ['Основы', 'Тема', 'Подтема', 'Кейс на различение'];
const LESSON_TYPE_MS = 18;

let lessonState = null;
let lessonTypeTimer = null;

function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// ============================================================================
// ОБЩИЙ ДВИЖОК ASCII-МАСКОТА
// Кадры, моргание, редкие «вздохи» и одноразовые реакции. Таймеры живут на самом
// <pre>, поэтому экраны и карточки не наследуют чужие интервалы.
// ============================================================================
const CAT_MASCOT_TIMERS = new WeakMap();

// Медленный цикл спокойного кота: дыхание → моргание → тихое мяу → моргание.
// Паузы подобраны так, чтобы кот казался живым, но не отвлекал от текста.
const CAT_IDLE_PLAN = [
    { frame: 'base', hold: 2500 },
    { frame: 'blink', hold: 140 },
    { frame: 'base', hold: 850 },
    { frame: 'alt1', hold: 900 },
    { frame: 'base', hold: 2200 },
    { frame: 'blink', hold: 130 },
    { frame: 'base', hold: 1700 },
    { frame: 'alt2', hold: 700 }
];

function catFrameFor(cat, kind) {
    if (kind === 'blink' && cat.blink) return cat.blink;
    if (kind === 'alt1' && cat.idleFrames && cat.idleFrames[0]) return cat.idleFrames[0];
    if (kind === 'alt2' && cat.idleFrames && cat.idleFrames[1]) return cat.idleFrames[1];
    return cat.frames[0];
}

// Перезапуск одноразовой CSS-анимации: снять класс, форсировать reflow, повесить снова
function restartCssAnimation(el, cls) {
    if (!el || !cls) return;
    el._dgAnimTimers = el._dgAnimTimers || {};
    clearTimeout(el._dgAnimTimers[cls]);
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
    const clear = () => el.classList.remove(cls);
    el.addEventListener('animationend', clear, { once: true });
    // страховка: у скрытого элемента animationend может не прийти
    el._dgAnimTimers[cls] = setTimeout(clear, 1000);
}

function stopMascot(el) {
    if (!el) return;
    const token = CAT_MASCOT_TIMERS.get(el);
    if (!token) return;
    token.stopped = true;
    clearTimeout(token.timer);
    CAT_MASCOT_TIMERS.delete(el);
}

function startMascot(el, emotion, options = {}) {
    if (!el || typeof LESSON_CAT === 'undefined') return;
    const cat = LESSON_CAT[emotion] || LESSON_CAT.idle;
    stopMascot(el);
    el.textContent = cat.frames[0].join('\n');
    el.className = `${options.baseClass || 'lesson-cat font-mono text-primary'} cat-emo-${emotion}`;
    if (!prefersReducedMotion()) {
        if (options.enter) restartCssAnimation(el, 'cat-enter');
        if (options.reaction) restartCssAnimation(el, `cat-react-${options.reaction}`);
    }
    if (prefersReducedMotion()) return;

    const token = { stopped: false, timer: null };
    CAT_MASCOT_TIMERS.set(el, token);
    const draw = frame => { if (!token.stopped) el.textContent = frame.join('\n'); };

    // Несколько кадров — кот говорит, сопит или сияет; один кадр — живёт медленным циклом.
    // Во время печати урока рот меняется быстро (170мс), на статичных репликах — мягко (620мс).
    if (cat.frames.length > 1) {
        const talkDelay = options.talkDelay || 620;
        const delay = emotion === 'talk' ? talkDelay : (emotion === 'sleepy' ? 900 : 680);
        let i = 0;
        const tick = () => {
            i = (i + 1) % cat.frames.length;
            draw(cat.frames[i]);
            token.timer = setTimeout(tick, delay);
        };
        token.timer = setTimeout(tick, delay);
        return;
    }

    let step = 0;
    const tick = () => {
        const item = CAT_IDLE_PLAN[step % CAT_IDLE_PLAN.length];
        draw(catFrameFor(cat, item.frame));
        step += 1;
        token.timer = setTimeout(tick, item.hold);
    };
    tick();
}

// Общая точка входа для любого <pre>-кота: урок, карточка, практика, старт, экзамен
function setMascotFor(elementId, emotion, options = {}) {
    const el = document.getElementById(elementId);
    if (!el) return;
    const enter = options.enter === undefined ? !el.textContent.trim() : !!options.enter;
    startMascot(el, emotion, { ...options, enter });
}

function setLessonCat(emotion, reaction) {
    // В уроке кот «говорит» синхронно с печатью текста, поэтому рот меняется чаще
    setMascotFor('lesson-cat', emotion, { reaction, baseClass: 'lesson-cat font-mono text-primary', talkDelay: 170 });
}

window.startMascot = startMascot;
window.stopMascot = stopMascot;
window.setMascotFor = setMascotFor;
window.restartCssAnimation = restartCssAnimation;

// Печать реплики по буквам с паузами на знаках препинания; кот «говорит», пока идёт
// текст, потом принимает эмоцию реплики. Курсор-«▍» рисует CSS-класс is-typing.
function lessonTypeDelay(ch) {
    if (!ch) return LESSON_TYPE_MS;
    if ('.!?…:;'.includes(ch)) return LESSON_TYPE_MS + 95;
    if (',—–-'.includes(ch)) return LESSON_TYPE_MS + 45;
    if (ch === ' ') return LESSON_TYPE_MS + 6;
    return LESSON_TYPE_MS;
}

// Цветовые акценты прямо в тексте: accents = [{text, kind: 'term'|'key'|'number'}] (точные подстроки text).
// Строим HTML из кусков сырой строки по индексам, каждый кусок экранируется; чужой текст в разметку не попадает.
function lessonAccentHTML(text, accents) {
    const src = String(text == null ? '' : text);
    const spans = [];
    (Array.isArray(accents) ? accents : []).forEach(a => {
        const t = a && typeof a.text === 'string' ? a.text : '';
        if (!t) return;
        const start = src.indexOf(t);
        if (start < 0) return;
        const end = start + t.length;
        if (spans.some(s => start < s.end && s.start < end)) return;
        const kind = ['term', 'key', 'number'].includes(a.kind) ? a.kind : 'key';
        spans.push({ start, end, kind });
    });
    spans.sort((x, y) => x.start - y.start);
    let html = '';
    let pos = 0;
    spans.forEach(s => {
        html += escapeHTML(src.slice(pos, s.start));
        html += `<mark class="lesson-accent lesson-accent--${s.kind}">${escapeHTML(src.slice(s.start, s.end))}</mark>`;
        pos = s.end;
    });
    return html + escapeHTML(src.slice(pos));
}

function setLessonText(el, text, accents) {
    if (accents && accents.length) el.innerHTML = lessonAccentHTML(text, accents);
    else el.textContent = text;
}

function sayLesson(text, emotionAfter, reaction, accents) {
    const textEl = document.getElementById('lesson-text');
    clearTimeout(lessonTypeTimer);
    lessonTypeTimer = null;
    if (!textEl) return;

    if (!prefersReducedMotion()) {
        restartCssAnimation(document.getElementById('lesson-bubble') || textEl, 'bubble-swap');
    }
    // Печать по буквам отнимает контроль (не пробежать глазами, не видно длину): по умолчанию текст сразу целиком.
    // Печать — только по выбору в настройках или в варианте эксперимента «typing»
    if (!lessonTypingEnabled() || !lessonState) {
        setLessonText(textEl, text, accents);
        textEl.classList.remove('is-typing');
        setLessonCat(emotionAfter, reaction);
        return;
    }

    setLessonCat('talk');
    let pos = 0;
    textEl.textContent = '';
    textEl.classList.add('is-typing');
    const finish = () => {
        clearTimeout(lessonTypeTimer);
        lessonTypeTimer = null;
        setLessonText(textEl, text, accents);     // печатали простым текстом, акценты проявляются по окончании
        textEl.classList.remove('is-typing');
        if (lessonState) lessonState.typingDone = null;
        setLessonCat(emotionAfter, reaction);
    };
    lessonState.typingDone = finish;
    const typeNext = () => {
        if (!lessonState) { clearTimeout(lessonTypeTimer); return; }
        pos += 1;
        textEl.textContent = text.slice(0, pos);
        if (pos >= text.length) { finish(); return; }
        lessonTypeTimer = setTimeout(typeNext, lessonTypeDelay(text[pos]));
    };
    lessonTypeTimer = setTimeout(typeNext, lessonTypeDelay(text[0]));
}

window.skipLessonTyping = function() {
    if (lessonState && lessonState.typingDone) {
        lessonLogEvent('typing_skip', { screen: lessonState.idx });
        lessonState.typingDone();
    }
};

function renderLessonProgress() {
    const el = document.getElementById('lesson-progress');
    if (!el || !lessonState) return;
    const pre = lessonState.hasPretest ? 1 : 0;
    const total = pre + lessonState.screens.length + lessonState.checks.length;
    const current = lessonState.phase === 'pretest' ? 0
        : lessonState.phase === 'screens' ? pre + lessonState.idx
        : lessonState.phase === 'check' ? pre + lessonState.screens.length + lessonState.idx
        : total;
    el.innerHTML = '';
    for (let i = 0; i < total; i++) {
        const dot = document.createElement('span');
        dot.className = `lesson-dot ${i < current ? 'lesson-dot-done' : (i === current ? 'lesson-dot-current' : '')}`;
        el.appendChild(dot);
    }
}

function setLessonButtons(nextLabel, nextEnabled, secondaryLabel) {
    const next = document.getElementById('lesson-next-btn');
    const secondary = document.getElementById('lesson-secondary-btn');
    if (next) {
        next.textContent = nextLabel;
        next.disabled = !nextEnabled;
    }
    if (secondary) {
        secondary.classList.toggle('hidden', !secondaryLabel);
        if (secondaryLabel) secondary.textContent = secondaryLabel;
    }
}

function clearLessonExtras() {
    ['lesson-visual-slot', 'lesson-focus', 'lesson-options', 'lesson-facts'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.innerHTML = '';
    });
    const visualEl = document.getElementById('lesson-visual-slot');
    if (visualEl) visualEl.classList.add('hidden');
    const factsEl = document.getElementById('lesson-facts');
    if (factsEl) factsEl.classList.add('hidden');
    const fb = document.getElementById('lesson-feedback');
    if (fb) fb.classList.add('hidden');
    clearLessonAnswerArea();
}

function renderLessonVisualSlot(s, nodesByKey) {
    const slot = document.getElementById('lesson-visual-slot');
    if (!slot || !s) return;
    const kgSub = (typeof currentKgSubject !== 'undefined' && currentKgSubject)
        ? currentKgSubject
        : (typeof currentSubject !== 'undefined' ? currentSubject : '');
    const focusNodes = (s.focus || []).map(k => nodesByKey.get(k)).filter(Boolean);
    const primaryNode = (lessonState && nodesByKey.get(lessonState.nodeId)) || focusNodes[0] || null;
    const shortNote = (txt, maxLen = 110) => {
        const t = String(txt || '').trim();
        if (!t) return '';
        return t.length > maxLen ? `${t.slice(0, maxLen - 1).trim()}…` : t;
    };

    // 1) Явная визуальная схема экрана от сервера (если есть)
    if (s.visual && typeof s.visual === 'object') {
        const v = s.visual;
        if (v.kind === 'contrast' && v.left && v.right) {
            slot.innerHTML = `
                <div class="lesson-visual-card">
                    <div class="lesson-contrast-grid">
                        <div class="lesson-contrast-col is-primary">
                            <span class="lesson-contrast-kicker">${escapeHTML(v.left.kicker || 'Разбираем')}</span>
                            <span class="lesson-contrast-name">${escapeHTML(v.left.name || '')}</span>
                            ${v.left.note ? `<span class="lesson-contrast-note">${escapeHTML(v.left.note)}</span>` : ''}
                        </div>
                        <div class="lesson-contrast-col is-vs">
                            <span class="lesson-contrast-kicker">${escapeHTML(v.right.kicker || 'Не путать с')}</span>
                            <span class="lesson-contrast-name">${escapeHTML(v.right.name || '')}</span>
                            ${v.right.note ? `<span class="lesson-contrast-note">${escapeHTML(v.right.note)}</span>` : ''}
                        </div>
                    </div>
                </div>`;
            slot.classList.remove('hidden');
            return;
        }
        if (v.term) {
            const canSpeakV = window.isSpeakable(v.term, kgSub);
            const isCompact = !/[\u4e00-\u9fa5]/.test(v.term) || v.term.length > 8;
            slot.innerHTML = `
                <div class="lesson-visual-card">
                    <div class="lesson-hanzi-row">
                        <div class="lesson-hanzi-glyph"${isCompact ? ' style="font-size:1.35rem;"' : ''}>${escapeHTML(v.term)}</div>
                        ${canSpeakV ? '<button type="button" data-no-swipe class="dg-speak-pill"><span class="material-symbols-outlined">volume_up</span><span>Слушать</span></button>' : ''}
                    </div>
                    ${v.note ? `<p class="lesson-visual-note">${escapeHTML(v.note)}</p>` : ''}
                </div>`;
            if (canSpeakV) {
                const btn = slot.querySelector('.dg-speak-pill');
                if (btn) btn.addEventListener('click', (e) => { e.stopPropagation(); window.replayAudioForText(v.term, kgSub); });
            }
            slot.classList.remove('hidden');
            return;
        }
    }

    // 2) Авто-карточка разграничения («не путать с») на основании графа связей
    const graphEdges = (typeof currentKgGraphData !== 'undefined' && currentKgGraphData)
        ? (currentKgGraphData.edges || currentKgGraphData.links || [])
        : [];
    if (focusNodes.length >= 2 && graphEdges.length > 0) {
        const focusIds = new Set(focusNodes.map(n => String(n.id)));
        const demEdge = graphEdges.find(e => {
            if (e.relation !== 'demarcated_from') return false;
            const sid = String(typeof e.source === 'object' && e.source ? e.source.id : e.source);
            const tid = String(typeof e.target === 'object' && e.target ? e.target.id : e.target);
            return focusIds.has(sid) && focusIds.has(tid) && sid !== tid;
        });
        if (demEdge) {
            const sid = String(typeof demEdge.source === 'object' && demEdge.source ? demEdge.source.id : demEdge.source);
            const tid = String(typeof demEdge.target === 'object' && demEdge.target ? demEdge.target.id : demEdge.target);
            const nA = nodesByKey.get(sid);
            const nB = nodesByKey.get(tid);
            if (nA && nB) {
                const noteA = shortNote(nA.summary, 90);
                const noteB = shortNote(nB.summary, 90);
                slot.innerHTML = `
                    <div class="lesson-visual-card">
                        <div class="lesson-contrast-grid">
                            <div class="lesson-contrast-col is-primary">
                                <span class="lesson-contrast-kicker">Разбираем</span>
                                <span class="lesson-contrast-name">${escapeHTML(nA.name)}</span>
                                ${noteA ? `<span class="lesson-contrast-note">${escapeHTML(noteA)}</span>` : ''}
                            </div>
                            <div class="lesson-contrast-col is-vs">
                                <span class="lesson-contrast-kicker">Не путать с</span>
                                <span class="lesson-contrast-name">${escapeHTML(nB.name)}</span>
                                ${noteB ? `<span class="lesson-contrast-note">${escapeHTML(noteB)}</span>` : ''}
                            </div>
                        </div>
                    </div>`;
                slot.classList.remove('hidden');
                return;
            }
        }
    }

    // 3) Крупный иероглиф / языковая единица + кнопка озвучки для языковых узлов
    const langCandidate = focusNodes.find(n => window.isSpeakable(n.name, kgSub))
        || (lessonState && lessonState.idx === 0 && primaryNode && window.isSpeakable(primaryNode.name, kgSub) ? primaryNode : null);
    if (langCandidate) {
        const term = String(langCandidate.name || '').trim();
        const isCjkShort = /[\u4e00-\u9fa5]/.test(term) && term.length <= 8;
        const noteTxt = (langCandidate.summary && langCandidate.summary !== s.say) ? shortNote(langCandidate.summary, 140) : '';
        slot.innerHTML = `
            <div class="lesson-visual-card">
                <div class="lesson-hanzi-row">
                    <div class="lesson-hanzi-glyph"${isCjkShort ? '' : ' style="font-size:1.35rem;"'}>${escapeHTML(term)}</div>
                    <button type="button" data-no-swipe class="dg-speak-pill"><span class="material-symbols-outlined">volume_up</span><span>Слушать</span></button>
                </div>
                ${noteTxt ? `<p class="lesson-visual-note">${escapeHTML(noteTxt)}</p>` : ''}
            </div>`;
        const btn = slot.querySelector('.dg-speak-pill');
        if (btn) btn.addEventListener('click', (e) => { e.stopPropagation(); window.replayAudioForText(term, kgSub); });
        slot.classList.remove('hidden');
    }
}

function renderLessonScreen() {
    const s = lessonState.screens[lessonState.idx];
    clearLessonExtras();
    renderLessonProgress();
    lessonScreenEnter();
    // Экран-вопрос: сначала действие, объяснение — только после попытки (renderLessonAsk в конце модуля)
    if (s.ask) {
        renderLessonAsk(s);
    } else {
        sayLesson(s.say, s.emo || 'idle', undefined, s.accents);
        setLessonReaction(null);
    }

    // Понятия, о которых говорит кот, — чипы с названиями узлов графа
    const focusEl = document.getElementById('lesson-focus');
    const nodesByKey = new Map(((typeof currentKgGraphData !== 'undefined' && currentKgGraphData && currentKgGraphData.nodes) || []).map(n => [n.id, n]));
    renderLessonVisualSlot(s, nodesByKey);
    (s.focus || []).forEach((key, i) => {
        const n = nodesByKey.get(key);
        if (!n || !focusEl) return;
        const chip = document.createElement('span');
        chip.className = `lesson-focus-chip px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase badge-${n.status || 'open'}`;
        chip.style.animationDelay = prefersReducedMotion() ? '' : `${i * 45}ms`;
        chip.textContent = n.name;
        focusEl.appendChild(chip);
    });

    const isLast = lessonState.idx === lessonState.screens.length - 1;
    const nextLabel = isLast ? (lessonState.checks.length ? 'Проверим себя' : 'Завершить урок') : 'Далее';
    setLessonButtons(nextLabel, true, lessonState.idx > 0 ? 'Назад' : null);
    if (s.ask) syncLessonAskButtons(s);
}

// Вопрос ДО урока (эффект предтеста, Richland, Kornell & Kao, 2009): попытка угадать,
// даже неудачная, настраивает внимание на главное. Сам поток — в 09a_pretest.js
// (догадка → варианты и уверенность → реакция на ошибку).
function renderLessonPretest() {
    const item = lessonState.pretest || null;
    if (!item) {
        lessonState.phase = 'screens';
        lessonState.idx = 0;
        renderLessonScreen();
        return;
    }
    startLessonPretest(item);
}

function renderLessonCheck() {
    const c = lessonState.checks[lessonState.idx];
    clearLessonExtras();
    renderLessonProgress();
    lessonState.answered = false;
    sayLesson(c.q, 'think');

    const optionsEl = document.getElementById('lesson-options');
    c.options.forEach((opt, i) => {
        const btn = document.createElement('button');
        btn.className = 'lesson-option w-full text-left rounded-xl text-sm transition-all cursor-pointer';
        btn.style.animationDelay = prefersReducedMotion() ? '' : `${i * 45}ms`;
        btn.textContent = opt;
        btn.onclick = () => answerLessonCheck(i);
        optionsEl.appendChild(btn);
    });
    setLessonButtons('Ответьте на вопрос', false, null);
}

function answerLessonCheck(choice) {
    if (!lessonState || lessonState.answered) return;
    lessonState.answered = true;
    const c = lessonState.checks[lessonState.idx];
    const correct = choice === c.answer;
    if (correct) lessonState.score += 1;

    document.querySelectorAll('#lesson-options .lesson-option').forEach((btn, i) => {
        btn.disabled = true;
        btn.classList.remove('cursor-pointer');
        if (i === c.answer) btn.classList.add('lesson-option-correct');
        else if (i === choice) btn.classList.add('lesson-option-wrong');
        else btn.classList.add('lesson-option-dim');
    });

    // Объяснение — ответ на выбор человека, кот только реагирует (1–6 слов)
    const right = c.options[c.answer];
    let verdict = correct ? `Да, «${right}».` : `Вы выбрали «${c.options[choice]}» — а верно «${right}».`;
    const pre = lessonState.idx === 0 ? lessonState.pretestChoice : null;
    if (correct && pre !== null && pre !== undefined && pre !== c.answer) verdict = `Да, «${right}». До урока вы выбрали другое.`;
    const explain = document.getElementById('lesson-explain');
    if (explain) {
        explain.innerHTML = `<p class="lesson-explain-lead">${escapeHTML(verdict)}</p>${c.why ? '<p class="lesson-explain-text"></p>' : ''}`;
        const t = explain.querySelector('.lesson-explain-text');
        if (t) t.textContent = c.why;
        explain.classList.remove('hidden');
    }
    setLessonReaction(correct ? 'glad' : 'surprised', lessonState.idx + choice);
    lessonLogEvent('answer', { payload: { kind: 'check', correct } });

    const isLast = lessonState.idx === lessonState.checks.length - 1;
    setLessonButtons(isLast ? 'Завершить урок' : 'Следующий вопрос', true, null);
}

async function finishLesson() {
    clearLessonExtras();
    lessonState.phase = 'done';
    renderLessonProgress();
    const hasChecks = lessonState.checks.length > 0;

    // Нужен хотя бы один верный ответ, иначе предлагаем пройти урок ещё раз
    if (hasChecks && lessonState.score === 0) {
        sayLesson('Ни одного верного ответа. Пройти урок ещё раз — пара минут.', 'confused', 'shake');
        setLessonButtons('Пройти ещё раз', true, 'Позже');
        lessonState.onNext = () => restartLesson();
        lessonState.onSecondary = () => closeLesson();
        return;
    }

    setLessonButtons('Сохраняю…', false, null);
    try {
        // Прохождение идёт через очередь: при обрыве связи оно сохранится на телефоне и дойдёт само, повтор не задвоится
        const outcome = await queueRequest(`/api/path/node/${lessonState.nodeId}/complete`,
            { checkpoint_score: lessonState.score, flags: lessonUnderstandingFlags() });
        if (outcome === 'rejected') throw new Error('rejected');
        lessonState.completed = true;
        lessonFlushEvents();
        if (outcome === 'queued') {
            sayLesson('Нет сети. Прогресс сохранён на телефоне и отправится, когда связь вернётся.', 'talk');
            setLessonButtons('Закрыть', true, null);
            lessonState.onNext = () => closeLesson();
            lessonState.onSecondary = null;
            return;
        }
    } catch (e) {
        console.error('Не удалось сохранить прохождение урока:', e);
        sayLesson('Прогресс не сохранился. Проверьте связь.', 'confused', 'shake');
        setLessonButtons('Повторить', true, 'Закрыть');
        lessonState.onNext = () => finishLesson();
        lessonState.onSecondary = () => closeLesson();
        return;
    }

    const scoreLine = hasChecks ? ` ${lessonState.score} из ${lessonState.checks.length} с первого раза.` : '';
    // Конспект темы: факты книги, которых нет в карточках. Читаются один раз сразу после урока, дальше доступны из графа
    if (!lessonState.intro && (lessonState.facts || []).length && !lessonState.factsShown) {
        lessonState.factsShown = true;
        showLessonFacts(lessonState.facts, `Урок пройден.${scoreLine} Конспект темы: карточки этого не спрашивают, на экзамене может быть.`,
            'Дальше', () => { lessonState.onNext = null; clearLessonExtras(); lessonTail(scoreLine); });
        return;
    }
    lessonTail(scoreLine);
}

// Конспект темы: список фактов под репликой кота; nextLabel и onNext — что делает главная кнопка после прочтения
function showLessonFacts(facts, say, nextLabel, onNext, secondaryLabel, onSecondary) {
    clearLessonExtras();
    renderLessonProgress();
    sayLesson(say, 'talk');
    const list = document.getElementById('lesson-facts');
    if (list) {
        facts.forEach((text, i) => {
            const li = document.createElement('li');
            li.style.animationDelay = prefersReducedMotion() ? '' : `${i * 55}ms`;
            li.textContent = text;
            list.appendChild(li);
        });
        list.classList.remove('hidden');
    }
    setLessonButtons(nextLabel, true, secondaryLabel || null);
    lessonState.onNext = onNext;
    lessonState.onSecondary = onSecondary || null;
}

// Конспект из графа: без урока и без сохранения прохождения
window.openFactSheet = async function(nodeId) {
    const modal = document.getElementById('lesson-modal');
    if (!modal) return;
    let data;
    try {
        const res = await apiFetch(`/api/path/node/${nodeId}/facts`);
        data = await res.json();
        if (!res.ok) {
            alert(data.detail || 'Конспект пока недоступен.');
            return;
        }
    } catch (e) {
        console.error('Сбой загрузки конспекта:', e);
        alert('Не удалось загрузить конспект. Проверьте связь.');
        return;
    }
    if (!(data.facts || []).length) {
        alert('Для этой темы конспекта нет: все её факты уже в карточках.');
        return;
    }
    lessonState = {
        nodeId, intro: false, screens: [], checks: [], hasPretest: false, pretestChoice: null, phase: 'done', idx: 0, score: 0,
        answered: false, typingDone: null, onNext: null, onSecondary: null, facts: data.facts, factsShown: true
    };
    const nameEl = document.getElementById('lesson-node-name');
    if (nameEl) nameEl.textContent = data.node.name;
    const tierEl = document.getElementById('lesson-tier-badge');
    if (tierEl) tierEl.textContent = 'Конспект темы';
    modal.classList.remove('hidden');
    showLessonFacts(data.facts, `Конспект темы: ${data.facts.length} фактов из учебника в порядке изложения. Удобно перечитать перед экзаменом.`,
        'Закрыть', () => closeLesson());
};

function lessonTail(scoreLine) {
    // Вводный урок: карточек у него нет, дальше — первая тема пути
    if (lessonState.intro) {
        const inRun = window.pathRun && window.pathRun.active;
        sayLesson('Карта курса есть. Дальше — первая тема.', 'happy', 'bounce');
        setLessonButtons(inRun ? 'К первой теме' : 'Закрыть', true, null);
        lessonState.onNext = () => {
            closeLesson();
            if (inRun) window.pathRun.stepFinished();
            else if (window.loadKnowledgeGraph) window.loadKnowledgeGraph(typeof currentKgSubject !== 'undefined' ? currentKgSubject : undefined);
        };
        return;
    }
    // В режиме «Продолжить путь» карточки темы идут сразу: вспоминание сразу после урока
    if (window.pathRun && window.pathRun.active) {
        sayLesson(`Урок пройден.${scoreLine} Дальше карточки, пока свежо.`, 'happy', 'bounce');
        setLessonButtons('К карточкам', true, null);
        lessonState.onNext = () => {
            setLessonButtons('…', false, null);
            window.pathRun.afterLesson();
        };
        return;
    }
    // Урок и его карточки неделимы: сразу ведём к карточкам темы, пока свежо
    const kgSubject = typeof currentKgSubject !== 'undefined' ? currentKgSubject : undefined;
    sayLesson(`Урок пройден.${scoreLine} Дальше карточки темы, пока свежо.`, 'happy', 'bounce');
    setLessonButtons('К карточкам', true, 'К графу');
    lessonState.onNext = () => {
        closeLesson();
        if (typeof closeKnowledgeGraphModal === 'function') closeKnowledgeGraphModal();
        if (typeof startTopicRun === 'function') startTopicRun(false, kgSubject);
    };
    lessonState.onSecondary = () => {
        closeLesson();
        if (window.loadKnowledgeGraph) window.loadKnowledgeGraph(kgSubject);
    };
}

function restartLesson() {
    lessonState.phase = 'screens';
    lessonState.idx = 0;
    lessonState.score = 0;
    lessonState.onNext = null;
    lessonState.onSecondary = null;
    lessonState.attempts = {};
    renderLessonScreen();
}

window.lessonNext = function() {
    if (!lessonState) return;
    if (lessonState.typingDone) {
        // Первое нажатие во время печати — просто допечатать реплику
        lessonState.typingDone();
        return;
    }
    if (lessonState.onNext) {
        lessonState.onNext();
        return;
    }
    if (lessonState.phase === 'pretest') {
        lessonState.phase = 'screens';
        lessonState.idx = 0;
        renderLessonScreen();
    } else if (lessonState.phase === 'screens') {
        const cur = lessonState.screens[lessonState.idx];
        if (cur && cur.ask && !lessonState.attempts[lessonState.idx]) return;   // сначала попытка, потом дальше
        lessonScreenLeave();
        if (lessonState.idx < lessonState.screens.length - 1) {
            lessonState.idx += 1;
            renderLessonScreen();
        } else if (lessonOffersAnalogy()) {
            renderLessonAnalogy();
        } else if (lessonState.checks.length) {
            lessonState.phase = 'check';
            lessonState.idx = 0;
            renderLessonCheck();
        } else {
            finishLesson();
        }
    } else if (lessonState.phase === 'check') {
        if (lessonState.idx < lessonState.checks.length - 1) {
            lessonState.idx += 1;
            renderLessonCheck();
        } else {
            finishLesson();
        }
    }
};

window.lessonSecondaryAction = function() {
    if (!lessonState) return;
    if (lessonState.onSecondary) {
        lessonState.onSecondary();
        return;
    }
    if (lessonState.phase === 'screens' && lessonState.idx > 0) {
        lessonScreenLeave();
        lessonState.idx -= 1;
        renderLessonScreen();
    }
};

window.openLesson = async function(nodeId) {
    const modal = document.getElementById('lesson-modal');
    if (!modal) return;
    let data;
    try {
        const res = await apiFetch(`/api/path/node/${nodeId}/lesson`);
        data = await res.json();
        if (!res.ok) {
            alert(data.detail || 'Урок пока недоступен.');
            return;
        }
    } catch (e) {
        console.error('Сбой загрузки урока:', e);
        alert('Не удалось загрузить урок. Проверьте связь.');
        return;
    }
    if (!data.lesson || !(data.lesson.screens || []).length) {
        // Урок не сгенерировался — не блокируем путь: сразу открываем карточки узла
        try {
            await apiFetch(`/api/path/node/${nodeId}/complete`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ checkpoint_score: 0 })
            });
        } catch (e) { console.error('Сбой открытия узла без урока:', e); }
        alert('Урока для этой темы нет — её карточки уже открыты в тренировке.');
        if (window.pathRun && window.pathRun.active) window.pathRun.stepFinished();
        else if (window.loadKnowledgeGraph) window.loadKnowledgeGraph(typeof currentKgSubject !== 'undefined' ? currentKgSubject : undefined);
        return;
    }

    lessonState = {
        nodeId,
        intro: !!data.intro,
        screens: data.lesson.screens,
        checks: data.lesson.check || [],
        facts: data.facts || [],
        factsShown: false,
        pretest: data.pretest || null,
        hasPretest: !!data.pretest,
        pretestChoice: null,
        phase: data.pretest ? 'pretest' : 'screens',
        idx: 0,
        score: 0,
        answered: false,
        typingDone: null,
        onNext: null,
        onSecondary: null,
        // Урок как серия вопросов: попытки по экранам, отметки «ошибся / удивило» (→ карточки из понимания), чтение экранов
        nodeName: data.node.name,
        subject: data.subject || (typeof currentKgSubject !== 'undefined' ? currentKgSubject : ''),
        delivery: data.delivery || { variant: 'instant', typing: false },
        learnerContext: data.from_deck ? { asked: true } : (data.learner_context || { asked: true }),
        analogyCheck: !!data.analogy_check,
        attempts: {},
        marks: {},
        events: [],
        screenT0: 0,
        analogyDone: false,
        completed: false
    };
    const nameEl = document.getElementById('lesson-node-name');
    if (nameEl) nameEl.textContent = data.node.name;
    const tierEl = document.getElementById('lesson-tier-badge');
    if (tierEl) tierEl.textContent = data.intro ? 'Вводный урок' : (LESSON_TIER_NAMES[data.node.tier] || '');

    applyLessonDeliveryMode();
    modal.classList.remove('hidden');
    // Кот появляется вместе с уроком — один раз, а не на каждой реплике
    if (!prefersReducedMotion()) restartCssAnimation(document.getElementById('lesson-cat'), 'cat-enter');
    // Один раз на предмет: зачем учит и что уже знает (можно пропустить)
    if (!lessonState.learnerContext.asked) {
        renderLessonContextForm();
        return;
    }
    if (lessonState.phase === 'pretest') renderLessonPretest();
    else renderLessonScreen();
};

window.closeLesson = function() {
    if (lessonState && !lessonState.completed && lessonState.screens.length) {
        lessonScreenLeave();
        lessonLogEvent('close', { screen: lessonState.idx, payload: { phase: lessonState.phase } });
    }
    lessonFlushEvents();
    clearTimeout(lessonTypeTimer);
    lessonTypeTimer = null;
    stopMascot(document.getElementById('lesson-cat'));
    const textEl = document.getElementById('lesson-text');
    if (textEl) {
        textEl.textContent = '';
        textEl.classList.remove('is-typing');
    }
    lessonState = null;
    const modal = document.getElementById('lesson-modal');
    if (modal) modal.classList.add('hidden');
};

// ============================================================================
// УРОК КАК СЕРИЯ ВОПРОСОВ: действие → короткое объяснение как ответ на попытку → следующая мысль.
// Кот — реакция на ответ (1–6 слов: рад / удивлён / подкалывает / нейтрален), а не автор длинных объяснений.
// Текст по умолчанию появляется сразу целиком; печать по буквам — только по выбору в настройках
// или в варианте эксперимента «typing» (сервер назначает вариант: delivery.variant).
// ============================================================================
const LESSON_TYPING_KEY = 'dg_lesson_typing';
const LESSON_REACTIONS = {
    glad:      { emo: 'cheer',     reaction: 'bounce', lines: ['Да!', 'В точку.', 'Так и есть.', 'Точно.'] },
    surprised: { emo: 'surprised', reaction: 'shake',  lines: ['Ого. Неочевидно, да?', 'Хм, мимо.', 'Ловушка сработала.'] },
    tease:     { emo: 'wink',      reaction: null,     lines: ['Почти.', 'Попались?', 'Так думают многие.'] },
    neutral:   { emo: 'idle',      reaction: null,     lines: ['Смотрим.', 'Вот как.', 'Запомним.'] }
};

function lessonTypingPref() {
    try { return localStorage.getItem(LESSON_TYPING_KEY) === '1'; } catch (_) { return false; }
}

function lessonTypingEnabled() {
    if (prefersReducedMotion()) return false;
    const d = lessonState && lessonState.delivery;
    // Идёт эксперимент — решает вариант (иначе данные смешаются); без эксперимента — настройка пользователя
    if (d && d.mode && d.mode !== 'off') return !!d.typing;
    return lessonTypingPref();
}

function updateLessonTypingUI() {
    const on = lessonTypingPref();
    const instant = document.getElementById('btn-lesson-text-instant');
    const typing = document.getElementById('btn-lesson-text-typing');
    if (instant) instant.classList.toggle('cfg-option-on', !on);
    if (typing) typing.classList.toggle('cfg-option-on', on);
}

window.setLessonTypingPref = function(on) {
    try { localStorage.setItem(LESSON_TYPING_KEY, on ? '1' : '0'); } catch (_) { /* выбор просто не запомнится */ }
    updateLessonTypingUI();
};
window.updateLessonTypingUI = updateLessonTypingUI;
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', updateLessonTypingUI);
else updateLessonTypingUI();

// «Тихий» режим (по умолчанию): кот маленький, рядом с ответом, текст — обычный блок без «хвостика» реплики.
// Вариант «typing»: кот рассказывает, текст печатается (как было) — для сравнения в эксперименте.
function applyLessonDeliveryMode() {
    const modal = document.getElementById('lesson-modal');
    if (!modal || !lessonState) return;
    const voice = lessonTypingEnabled();
    modal.classList.toggle('lesson-quiet', !voice);
    modal.classList.toggle('lesson-voice', voice);
    modal.dataset.variant = (lessonState.delivery && lessonState.delivery.variant) || 'instant';
}

function setLessonReaction(kind, seed) {
    const line = document.getElementById('lesson-cat-say');
    if (!kind) {
        if (line) { line.textContent = ''; line.classList.add('hidden'); }
        return;
    }
    const r = LESSON_REACTIONS[kind] || LESSON_REACTIONS.neutral;
    const text = r.lines[Math.abs(seed || 0) % r.lines.length];
    setLessonCat(r.emo, r.reaction);
    if (line) {
        line.textContent = text;
        line.classList.remove('hidden');
        if (!prefersReducedMotion()) restartCssAnimation(line, 'bubble-swap');
    }
}

function clearLessonAnswerArea() {
    ['lesson-explain', 'lesson-tools'].forEach(id => {
        const el = document.getElementById(id);
        if (el) { el.innerHTML = ''; el.classList.add('hidden'); }
    });
    setLessonReaction(null);
}

// ---------------------------------------------------------------------------
// Чтение: время на экране, пропуски, ответы → /lesson-events (эксперимент с подачей текста)
// ---------------------------------------------------------------------------
function lessonWords(text) {
    return (String(text || '').match(/[\wА-Яа-яЁё]+/g) || []).length;
}

function lessonLogEvent(kind, extra = {}) {
    if (!lessonState || !lessonState.events || !lessonState.nodeId) return;
    lessonState.events.push({ kind, ...extra });
    if (lessonState.events.length >= 25) lessonFlushEvents();
}

function lessonFlushEvents() {
    if (!lessonState || !lessonState.events || !lessonState.events.length) return;
    const events = lessonState.events.splice(0, lessonState.events.length);
    try {
        queueRequest(`/api/path/node/${lessonState.nodeId}/lesson-events`, { events });   // аналитика не мешает уроку, но и не теряется
    } catch (_) { /* аналитика не мешает уроку */ }
}

function lessonScreenEnter() {
    if (!lessonState) return;
    lessonState.screenT0 = Date.now();
    lessonState.screenExplainT0 = 0;
}

function lessonScreenLeave() {
    if (!lessonState || !lessonState.screenT0 || lessonState.phase !== 'screens') return;
    const s = lessonState.screens[lessonState.idx];
    if (!s) return;
    const words = lessonWords(s.say) + lessonWords(s.ask && s.ask.q);
    const payload = { typing: lessonTypingEnabled() };
    if (lessonState.screenExplainT0) payload.explain_ms = Date.now() - lessonState.screenExplainT0;
    lessonLogEvent('screen', { screen: lessonState.idx, duration_ms: Date.now() - lessonState.screenT0, words, payload });
    lessonState.screenT0 = 0;
}

// ---------------------------------------------------------------------------
// Экран-вопрос
// ---------------------------------------------------------------------------
function lessonNorm(text) {
    return String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/,/g, '.').replace(/[^\wа-я0-9.]+/gi, ' ').trim().replace(/\.$/, '');
}

// Вписанное слово засчитывается с точностью до окончания: «массу» = «масса», «27,3» = «27.3»
function lessonTypedMatches(value, ask) {
    const v = lessonNorm(value);
    if (!v) return false;
    return [ask.answer, ...(ask.accept || [])].some(ans => {
        const a = lessonNorm(ans);
        if (v === a) return true;
        if (/\d/.test(a) || v.length < 4 || a.length < 4) return false;
        const k = Math.max(4, Math.min(v.length, a.length) - 2);
        return v.slice(0, k) === a.slice(0, k);
    });
}

function renderLessonAsk(s) {
    const ask = s.ask;
    const attempt = lessonState.attempts[lessonState.idx];
    sayLesson(ask.q, 'think', undefined, (s.accents || []).filter(a => a && a.text && String(ask.q).includes(a.text)));   // акценты абзаца, которые не попали в пропуск
    const optionsEl = document.getElementById('lesson-options');
    if (!optionsEl) return;
    if (ask.kind === 'choose') {
        ask.options.forEach((opt, i) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'lesson-option w-full text-left rounded-xl text-sm transition-all cursor-pointer';
            btn.style.animationDelay = prefersReducedMotion() ? '' : `${i * 45}ms`;
            btn.textContent = opt;
            btn.onclick = () => answerLessonAsk(i);
            optionsEl.appendChild(btn);
        });
    } else {
        const isType = ask.kind === 'type';
        const form = document.createElement('form');
        form.className = 'lesson-ask-form';
        form.innerHTML = `
            ${isType
                ? '<input id="lesson-ask-input" class="lesson-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="60" placeholder="Слово на месте ___">'
                : '<textarea id="lesson-ask-input" class="lesson-input" rows="2" maxlength="300" placeholder="Ваш вариант — необязательно"></textarea>'}
            <button type="submit" class="lesson-ask-submit">${isType ? 'Проверить' : 'Показать ответ'}</button>`;
        form.onsubmit = (e) => {
            e.preventDefault();
            const input = document.getElementById('lesson-ask-input');
            const value = input ? input.value.trim() : '';
            if (isType && !value) { if (input) input.focus(); return; }
            answerLessonAsk(value);
        };
        optionsEl.appendChild(form);
    }
    if (attempt) showLessonAskResult(s, attempt, false);
}

function syncLessonAskButtons(s) {
    const isLast = lessonState.idx === lessonState.screens.length - 1;
    if (lessonState.attempts[lessonState.idx]) {
        lessonState.onSecondary = null;
        const nextLabel = isLast ? (lessonOffersAnalogy() || lessonState.checks.length ? 'Дальше' : 'Завершить урок') : 'Далее';
        setLessonButtons(nextLabel, true, lessonState.idx > 0 ? 'Назад' : null);
        return;
    }
    setLessonButtons(s.ask.kind === 'choose' ? 'Выберите вариант' : 'Сначала ответ', false, 'Не знаю');
    lessonState.onSecondary = () => answerLessonAsk(null);
}

// Попытка на экране: choice — индекс варианта, вписанный текст или null («Не знаю»)
function answerLessonAsk(choice) {
    if (!lessonState || lessonState.phase !== 'screens') return;
    const idx = lessonState.idx;
    const s = lessonState.screens[idx];
    if (!s || !s.ask || lessonState.attempts[idx]) return;
    const ask = s.ask;
    const skipped = choice === null || choice === undefined || choice === '';
    let correct = null;
    if (!skipped && ask.kind === 'choose') correct = choice === ask.answer;
    else if (!skipped && ask.kind === 'type') correct = lessonTypedMatches(choice, ask);
    const attempt = { choice: skipped ? null : choice, correct, skipped };
    lessonState.attempts[idx] = attempt;
    lessonState.screenExplainT0 = Date.now();

    // Ошибка и «не знаю» в вопросе с верным ответом — повод показать карточки этого экрана первыми
    if (ask.kind !== 'think' && (correct === false || skipped)) {
        lessonState.marks[idx] = { ...(lessonState.marks[idx] || {}), erred: true };
    }
    lessonLogEvent(skipped ? 'skip' : 'answer', { screen: idx, payload: { kind: ask.kind, correct, auto: !!ask.auto } });
    showLessonAskResult(s, attempt, true);
    syncLessonAskButtons(s);
}

function lessonEndSentence(text) {
    const t = String(text || '').trim();
    return !t || /[.!?…]$/.test(t) ? t : `${t}.`;
}

// Объяснение — ответ на попытку: «Вы выбрали X — но …», затем сама мысль экрана
function lessonFraming(ask, attempt) {
    if (ask.kind === 'choose') {
        const right = ask.options[ask.answer];
        if (attempt.skipped) return `Верный ответ — «${right}».`;
        if (attempt.correct) return `Да, «${right}».`;
        const picked = ask.options[attempt.choice];
        const why = (ask.why_not || [])[attempt.choice];
        return why ? lessonEndSentence(`Вы выбрали «${picked}» — но ${why}`) : `Вы выбрали «${picked}» — а верно «${right}».`;
    }
    if (ask.kind === 'type') {
        if (attempt.skipped) return `Ответ — «${ask.answer}».`;
        if (attempt.correct) return `Да, «${ask.answer}».`;
        return `Вы написали «${attempt.choice}» — а здесь «${ask.answer}».`;
    }
    return attempt.skipped ? '' : `Ваш вариант: «${attempt.choice}». Сравните:`;
}

function showLessonAskResult(s, attempt, fresh) {
    const ask = s.ask;
    if (ask.kind === 'choose') {
        document.querySelectorAll('#lesson-options .lesson-option').forEach((btn, i) => {
            btn.disabled = true;
            btn.classList.remove('cursor-pointer');
            if (i === ask.answer) btn.classList.add('lesson-option-correct');
            else if (i === attempt.choice) btn.classList.add('lesson-option-wrong');
            else btn.classList.add('lesson-option-dim');
        });
    } else {
        const input = document.getElementById('lesson-ask-input');
        if (input) {
            input.value = attempt.choice || '';
            input.disabled = true;
            input.classList.toggle('lesson-input-ok', attempt.correct === true);
            input.classList.toggle('lesson-input-bad', attempt.correct === false);
        }
        const submit = document.querySelector('#lesson-options .lesson-ask-submit');
        if (submit) submit.remove();
    }

    const explain = document.getElementById('lesson-explain');
    if (explain) {
        const framing = lessonFraming(ask, attempt);
        explain.innerHTML = `${framing ? `<p class="lesson-explain-lead">${escapeHTML(framing)}</p>` : ''}<p class="lesson-explain-text"></p>`;
        explain.classList.remove('hidden');
        const textEl = explain.querySelector('.lesson-explain-text');
        if (textEl) setLessonText(textEl, s.say || '', s.accents);
        if (fresh && !prefersReducedMotion()) restartCssAnimation(explain, 'bubble-swap');
    }

    // Реакция кота — короткая, рядом с ответом
    const seed = lessonState.idx + (attempt.choice === null ? 0 : String(attempt.choice).length);
    let kind = 'neutral';
    if (attempt.correct === true) kind = 'glad';
    else if (attempt.correct === false) kind = (lessonState.idx % 2 === 0) ? 'surprised' : 'tease';
    setLessonReaction(kind, seed);

    renderLessonSurpriseToggle();
}

// «Удивило»: отметка экрана, чьи карточки пойдут первыми (неожиданное запоминается)
function renderLessonSurpriseToggle() {
    const tools = document.getElementById('lesson-tools');
    if (!tools || !lessonState || lessonState.intro) return;
    const idx = lessonState.idx;
    const on = !!(lessonState.marks[idx] && lessonState.marks[idx].surprised);
    tools.innerHTML = `
        <button type="button" class="lesson-chip-btn ${on ? 'is-on' : ''}" aria-pressed="${on}" onclick="toggleLessonSurprise()">
            <span class="material-symbols-outlined">bolt</span><span>${on ? 'Удивило — отмечено' : 'Удивило'}</span>
        </button>`;
    tools.classList.remove('hidden');
}

window.toggleLessonSurprise = function() {
    if (!lessonState) return;
    const idx = lessonState.idx;
    const cur = lessonState.marks[idx] || {};
    lessonState.marks[idx] = { ...cur, surprised: !cur.surprised };
    if (!cur.surprised) lessonLogEvent('surprise', { screen: idx });
    renderLessonSurpriseToggle();
};

// Карточки экранов, где человек ошибся или удивился: сервер ставит им флаг, и они идут первыми
function lessonUnderstandingFlags() {
    if (!lessonState || !lessonState.marks) return [];
    const flags = [];
    Object.entries(lessonState.marks).forEach(([idx, m]) => {
        const s = lessonState.screens[Number(idx)];
        if (!s || !Array.isArray(s.cards)) return;
        const reason = m.erred ? 'erred' : (m.surprised ? 'surprised' : null);
        if (!reason) return;
        s.cards.forEach(id => flags.push({ card_id: id, reason }));
    });
    return flags.slice(0, 60);
}

// ---------------------------------------------------------------------------
// Своя аналогия: после экранов, до проверки. Необязательно; дешёвая проверка «где ломается»
// ---------------------------------------------------------------------------
function lessonOffersAnalogy() {
    return !!(lessonState && !lessonState.intro && !lessonState.analogyDone && lessonState.screens.length >= 2);
}

function lessonAfterScreens() {
    lessonState.onNext = null;
    lessonState.onSecondary = null;
    if (lessonState.checks.length) {
        lessonState.phase = 'check';
        lessonState.idx = 0;
        renderLessonCheck();
    } else {
        finishLesson();
    }
}

function renderLessonAnalogy() {
    lessonState.phase = 'analogy';
    lessonState.analogyDone = true;
    clearLessonExtras();
    renderLessonProgress();
    sayLesson(`Придумайте свою аналогию к теме «${lessonState.nodeName || 'урока'}». На что это похоже из вашей жизни?`, 'think');
    const optionsEl = document.getElementById('lesson-options');
    if (optionsEl) {
        optionsEl.innerHTML = `
            <div class="lesson-ask-form">
                <label for="lesson-analogy-input" class="lesson-field-label">Своя аналогия — необязательно</label>
                <textarea id="lesson-analogy-input" class="lesson-input" rows="3" maxlength="500" placeholder="Это как …"></textarea>
            </div>`;
        const input = document.getElementById('lesson-analogy-input');
        if (input) input.addEventListener('input', () => {
            const has = input.value.trim().length >= 3;
            setLessonButtons(has ? (lessonState.analogyCheck ? 'Проверить' : 'Сохранить') : 'Пропустить', true, has ? 'Пропустить' : null);
        });
    }
    setLessonButtons('Пропустить', true, null);
    lessonState.onSecondary = () => { lessonLogEvent('analogy_skip'); lessonAfterScreens(); };
    lessonState.onNext = () => {
        const input = document.getElementById('lesson-analogy-input');
        const text = input ? input.value.trim() : '';
        if (text.length < 3) { lessonLogEvent('analogy_skip'); lessonAfterScreens(); return; }
        submitLessonAnalogy(text);
    };
}

async function submitLessonAnalogy(text) {
    setLessonButtons('…', false, null);
    const input = document.getElementById('lesson-analogy-input');
    if (input) input.disabled = true;
    let data = null;
    try {
        const res = await apiFetch(`/api/path/node/${lessonState.nodeId}/analogy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text })
        });
        data = await res.json();
        if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    } catch (e) {
        console.error('Аналогия не сохранилась:', e);
        if (input) input.disabled = false;
        setLessonButtons('Повторить', true, 'Пропустить');
        return;
    }
    if (!lessonState) return;
    const explain = document.getElementById('lesson-explain');
    if (explain) {
        const lead = data.breaks ? 'Где аналогия ломается:' : (data.note || 'Сохранено. Аналогия будет на обороте карточек темы.');
        explain.innerHTML = `<p class="lesson-explain-lead">${escapeHTML(lead)}</p>${data.breaks ? '<p class="lesson-explain-text"></p>' : ''}`;
        const t = explain.querySelector('.lesson-explain-text');
        if (t) t.textContent = data.breaks;
        explain.classList.remove('hidden');
    }
    setLessonReaction(data.breaks ? 'tease' : 'glad', text.length);
    setLessonButtons(lessonState.checks.length ? 'Проверим себя' : 'Завершить урок', true, null);
    lessonState.onSecondary = null;
    lessonState.onNext = () => lessonAfterScreens();
}

// ---------------------------------------------------------------------------
// Контекст ученика: один раз на предмет, два поля, можно пропустить
// ---------------------------------------------------------------------------
function lessonStartAfterContext() {
    lessonState.onNext = null;
    lessonState.onSecondary = null;
    lessonState.learnerContext = { ...(lessonState.learnerContext || {}), asked: true };
    if (lessonState.phase === 'pretest') renderLessonPretest();
    else renderLessonScreen();
}

function renderLessonContextForm() {
    clearLessonExtras();
    renderLessonProgress();
    sayLesson('Два вопроса один раз на предмет — по ним подберём примеры в новых уроках.', 'idle');
    const optionsEl = document.getElementById('lesson-options');
    if (optionsEl) {
        optionsEl.innerHTML = `
            <div class="lesson-ask-form">
                <label for="lesson-ctx-goal" class="lesson-field-label">Зачем вы это учите?</label>
                <input id="lesson-ctx-goal" class="lesson-input" type="text" maxlength="300" placeholder="Экзамен в июне, работа, интерес…">
                <label for="lesson-ctx-known" class="lesson-field-label">Что уже знаете по теме?</label>
                <input id="lesson-ctx-known" class="lesson-input" type="text" maxlength="300" placeholder="Ничего / школьный курс / работаю с этим">
            </div>`;
    }
    setLessonButtons('Сохранить', true, 'Пропустить');
    const save = async (skip) => {
        const goal = skip ? '' : ((document.getElementById('lesson-ctx-goal') || {}).value || '').trim();
        const known = skip ? '' : ((document.getElementById('lesson-ctx-known') || {}).value || '').trim();
        setLessonButtons('…', false, null);
        try {
            await apiFetch(`/api/path/${encodeURIComponent(lessonState.subject || 'all')}/learner-context`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ goal, known, skip: skip || !(goal || known) })
            });
        } catch (e) {
            console.error('Контекст не сохранился:', e);   // урок не блокируем: спросим в следующий раз
        }
        if (lessonState) lessonStartAfterContext();
    };
    lessonState.onNext = () => save(false);
    lessonState.onSecondary = () => save(true);
}
// ============================================================================
// ПРЕДТЕСТ ТЕМЫ: вопрос ДО урока, который полезно немного «проиграть».
// Шаг 1 — своя догадка без вариантов (по форме вариантов не угадать; «Не знаю» — один тап).
// Шаг 2 — варианты (выбор, оценка числа, порядок) и отметка «Уверен / Сомневаюсь» до или вместе с ответом.
// Шаг 3 — реакция: уверенная ошибка получает отдельное «Неожиданно? Вот почему» (гиперкоррекция),
// объяснение отвечает на ошибку ученика, а не читает лекцию. Текст появляется сразу, без печати.
// Ответ уходит в журнал (POST /api/path/node/{id}/pretest): по нему видно «слишком очевидные» вопросы,
// а уверенная ошибка делает первое повторение связанных карточек чуть раньше.
// Старый курс без предтеста отдаёт первый вопрос проверки (legacy): его ответ не раскрываем — урок спросит его ещё раз.
// ============================================================================

const PRETEST_CONFIDENCE = [
    { value: 'sure', label: 'Уверен' },
    { value: 'unsure', label: 'Сомневаюсь' }
];

// Реплика кота в предтесте — сразу целиком, без эффекта печати
function pretestSay(text, emotion, reaction) {
    clearTimeout(lessonTypeTimer);
    lessonTypeTimer = null;
    if (lessonState) lessonState.typingDone = null;
    const textEl = document.getElementById('lesson-text');
    if (textEl) {
        textEl.textContent = text;
        textEl.classList.remove('is-typing');
    }
    setLessonCat(emotion || 'idle', reaction);
}

function pretestParseNumber(text) {
    const m = String(text || '').replace(/\s+/g, '').match(/-?\d+(?:[.,]\d+)?/);
    return m ? parseFloat(m[0].replace(',', '.')) : null;
}

function pretestFormatNumber(value) {
    if (value === null || value === undefined || !isFinite(value)) return '';
    const rounded = Math.abs(value) >= 100 ? Math.round(value) : Math.round(value * 100) / 100;
    return String(rounded).replace('.', ',');
}

// Та же проверка, что на сервере (app/services/pretest.py::check_answer): итог виден сразу, без ожидания сети
function pretestIsCorrect(item, choice) {
    if (!item) return false;
    if (item.kind === 'number') {
        const value = Number(choice);
        const answer = Number(item.answer);
        if (!isFinite(value) || !isFinite(answer)) return false;
        const tol = Number(item.tol) || 0.2;
        const margin = answer ? Math.abs(answer) * tol : tol * ((Number(item.max) || 1) - (Number(item.min) || 0));
        return Math.abs(value - answer) <= margin + 1e-9;
    }
    if (item.kind === 'order') {
        const shown = item.shown || item.items || [];
        const correct = item.items || [];
        return Array.isArray(choice) && choice.length === correct.length && choice.every((idx, pos) => shown[idx] === correct[pos]);
    }
    return Number(choice) === Number(item.answer);
}

function pretestLog(choice, correct) {
    const pt = lessonState && lessonState.pt;
    if (!pt || !pt.item || !pt.item.id) return;
    const body = {
        question_id: pt.item.id,
        choice,
        guess: pt.guess || null,
        confidence: pt.confidence || null,
        time_ms: Math.max(0, Date.now() - pt.startedAt)
    };
    // Журнал не должен задерживать урок и не теряться: запись идёт через очередь (повтор при сбое сети, без дублей)
    try {
        queueRequest(`/api/path/node/${lessonState.nodeId}/pretest`, body);
    } catch (e) {
        console.warn('Не удалось записать ответ предтеста:', e);
    }
}

// ---- Шаг 1: своя догадка ----------------------------------------------------
function renderPretestGuess() {
    const pt = lessonState.pt;
    const item = pt.item;
    clearLessonExtras();
    renderLessonProgress();
    pretestSay('Сначала угадайте. Ошибка здесь полезна: так лучше запомнится.', 'think');

    const box = document.getElementById('lesson-options');
    if (!box) return;
    box.innerHTML = `
        <p class="pt-question">${escapeHTML(item.q)}</p>
        <div class="pt-guess">
            <label for="pt-guess-input" class="pt-label">Ваша догадка</label>
            <input id="pt-guess-input" class="pt-input" type="text" maxlength="120" autocomplete="off" enterkeyhint="done"
                ${item.kind === 'number' ? 'inputmode="decimal" placeholder="Число навскидку"' : 'placeholder="Пара слов — как вы думаете"'}>
        </div>`;
    const input = document.getElementById('pt-guess-input');
    const sync = () => setLessonButtons('Дальше', !!input.value.trim(), 'Не знаю');
    input.addEventListener('input', sync);
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && input.value.trim()) {
            e.preventDefault();
            submitPretestGuess(input.value);
        }
    });
    sync();
    lessonState.onNext = () => submitPretestGuess(input.value);
    lessonState.onSecondary = () => submitPretestGuess('');
    // Клавиатуру не открываем сами: на телефоне она закрыла бы вопрос; фокус — только на широком экране
    if (window.matchMedia && window.matchMedia('(min-width: 768px)').matches) input.focus();
}

function submitPretestGuess(text) {
    const pt = lessonState && lessonState.pt;
    if (!pt || pt.step !== 'guess') return;
    pt.guess = String(text || '').trim().slice(0, 120);
    pt.step = 'answer';
    renderPretestAnswer();
}

// ---- Шаг 2: варианты и уверенность ------------------------------------------
function renderPretestAnswer() {
    const pt = lessonState.pt;
    const item = pt.item;
    clearLessonExtras();
    renderLessonProgress();
    const lead = pt.guess ? `Ваша догадка: «${pt.guess}». ` : '';
    const ask = item.kind === 'number' ? 'Теперь отметьте число на шкале.'
        : item.kind === 'order' ? 'Теперь расставьте по порядку: нажимайте по очереди.'
        : 'Теперь выберите вариант.';
    pretestSay(`${lead}${ask}`, 'think');

    const box = document.getElementById('lesson-options');
    if (!box) return;
    box.innerHTML = `<p class="pt-question">${escapeHTML(item.q)}</p>`;
    const body = document.createElement('div');
    body.className = 'pt-answer';
    box.appendChild(body);
    if (item.kind === 'number') renderPretestNumber(body, item);
    else if (item.kind === 'order') renderPretestOrder(body, item);
    else renderPretestChoice(body, item);

    const conf = document.createElement('div');
    conf.className = 'pt-confidence';
    conf.setAttribute('role', 'group');
    conf.setAttribute('aria-label', 'Насколько вы уверены');
    PRETEST_CONFIDENCE.forEach(c => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pt-conf-btn';
        btn.dataset.value = c.value;
        btn.textContent = c.label;
        btn.setAttribute('aria-pressed', 'false');
        btn.onclick = () => setPretestConfidence(c.value);
        conf.appendChild(btn);
    });
    box.appendChild(conf);
    updatePretestButtons();
    lessonState.onSecondary = null;
}

function renderPretestChoice(body, item) {
    (item.options || []).forEach((opt, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lesson-option pt-option w-full text-left rounded-xl text-sm transition-all cursor-pointer';
        btn.textContent = opt;
        btn.onclick = () => {
            if (lessonState.pt.step !== 'answer') return;
            lessonState.pt.choice = i;
            body.querySelectorAll('.pt-option').forEach((b, j) => b.classList.toggle('lesson-option-picked', j === i));
            updatePretestButtons();
            maybeSubmitPretest();
        };
        body.appendChild(btn);
    });
}

function renderPretestNumber(body, item) {
    const pt = lessonState.pt;
    const lo = Number(item.min), hi = Number(item.max);
    const step = Number(item.step) || (hi - lo) / 100 || 1;
    const fromGuess = pretestParseNumber(pt.guess);
    const start = fromGuess !== null ? Math.min(hi, Math.max(lo, fromGuess)) : lo + (hi - lo) / 2;
    pt.choice = fromGuess !== null ? start : null;   // догадка числом — уже ответ, шкалу можно не трогать
    body.innerHTML = `
        <div class="pt-number">
            <div class="pt-number-row">
                <input id="pt-number-input" class="pt-input pt-number-input" type="text" inputmode="decimal" autocomplete="off"
                    value="${pretestFormatNumber(start)}" aria-label="Ваша оценка">
                <span class="pt-unit">${escapeHTML(item.unit || '')}</span>
            </div>
            <input id="pt-number-range" class="pt-range" type="range" min="${lo}" max="${hi}" step="${step}" value="${start}" aria-label="Шкала">
            <div class="pt-range-ends"><span>${pretestFormatNumber(lo)}</span><span>${pretestFormatNumber(hi)}</span></div>
        </div>`;
    const range = body.querySelector('#pt-number-range');
    const input = body.querySelector('#pt-number-input');
    range.addEventListener('input', () => {
        pt.choice = Number(range.value);
        input.value = pretestFormatNumber(pt.choice);
        updatePretestButtons();
    });
    input.addEventListener('input', () => {
        const v = pretestParseNumber(input.value);
        pt.choice = v;
        if (v !== null) range.value = String(Math.min(hi, Math.max(lo, v)));
        updatePretestButtons();
    });
}

function renderPretestOrder(body, item) {
    const pt = lessonState.pt;
    pt.order = [];
    const shown = item.shown || item.items || [];
    const draw = () => {
        body.querySelectorAll('.pt-order-item').forEach((btn, i) => {
            const pos = pt.order.indexOf(i);
            btn.classList.toggle('is-placed', pos >= 0);
            const badge = btn.querySelector('.pt-order-num');
            if (badge) badge.textContent = pos >= 0 ? String(pos + 1) : '';
        });
        pt.choice = pt.order.length === shown.length ? pt.order.slice() : null;
        updatePretestButtons();
    };
    shown.forEach((text, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lesson-option pt-order-item w-full text-left rounded-xl text-sm transition-all cursor-pointer';
        btn.innerHTML = `<span class="pt-order-num" aria-hidden="true"></span><span class="pt-order-text">${escapeHTML(text)}</span>`;
        btn.onclick = () => {
            if (pt.step !== 'answer') return;
            const pos = pt.order.indexOf(i);
            // Повторное нажатие снимает пункт и всё, что поставлено после него
            if (pos >= 0) pt.order = pt.order.slice(0, pos);
            else pt.order.push(i);
            draw();
            maybeSubmitPretest();
        };
        body.appendChild(btn);
    });
    draw();
}

function setPretestConfidence(value) {
    const pt = lessonState && lessonState.pt;
    if (!pt || pt.step !== 'answer') return;
    pt.confidence = value;
    document.querySelectorAll('#lesson-options .pt-conf-btn').forEach(b => {
        const on = b.dataset.value === value;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    updatePretestButtons();
    // Выбор варианта уже сделан — отметка уверенности сразу отправляет ответ (для числа нужна ещё кнопка: шкалу двигают долго)
    if (pt.item.kind !== 'number') maybeSubmitPretest();
}

function pretestReady() {
    const pt = lessonState.pt;
    if (pt.item.kind === 'number') return pt.choice !== null && isFinite(pt.choice);
    if (pt.item.kind === 'order') return Array.isArray(pt.choice);
    return pt.choice !== null && pt.choice !== undefined;
}

function updatePretestButtons() {
    const pt = lessonState && lessonState.pt;
    if (!pt || pt.step !== 'answer') return;
    const ready = pretestReady();
    if (!pt.confidence) {
        setLessonButtons(ready ? 'Отметьте: уверены или нет' : (pt.item.kind === 'order' ? 'Расставьте пункты' : 'Выберите ответ'), false, null);
        lessonState.onNext = null;
        return;
    }
    setLessonButtons('Ответить', ready, null);
    lessonState.onNext = ready ? () => submitPretestAnswer() : null;
}

function maybeSubmitPretest() {
    const pt = lessonState && lessonState.pt;
    if (pt && pt.step === 'answer' && pt.confidence && pretestReady() && pt.item.kind !== 'number') submitPretestAnswer();
}

// ---- Шаг 3: реакция ---------------------------------------------------------
function submitPretestAnswer() {
    const pt = lessonState && lessonState.pt;
    if (!pt || pt.step !== 'answer' || !pretestReady()) return;
    pt.step = 'done';
    lessonState.answered = true;
    const item = pt.item;
    const correct = pretestIsCorrect(item, pt.choice);
    pt.correct = correct;
    if (item.kind === 'choice' && item.legacy) lessonState.pretestChoice = pt.choice;   // старый курс: урок задаст этот вопрос снова
    pretestLog(pt.choice, correct);
    renderPretestFeedback();
    lessonState.onNext = null;          // дальше — обычный переход «предтест → урок» (lessonNext)
    lessonState.onSecondary = null;
    setLessonButtons('Начать урок', true, null);
}

function renderPretestFeedback() {
    const pt = lessonState.pt;
    const item = pt.item;
    const box = document.getElementById('lesson-options');
    if (box) {
        box.querySelectorAll('button').forEach(b => { b.disabled = true; b.classList.remove('cursor-pointer'); });
        box.querySelectorAll('input').forEach(i => { i.disabled = true; });
    }
    const sure = pt.confidence === 'sure';

    // Старый курс: ответ не раскрываем, его даст урок и спросит ещё раз в конце
    if (item.legacy) {
        if (box) box.querySelectorAll('.pt-option').forEach((b, i) => b.classList.add(i === pt.choice ? 'lesson-option-picked' : 'lesson-option-dim'));
        pretestSay('Ваш вариант записан. В конце урока спрошу ещё раз.', 'happy', 'bounce');
        return;
    }

    if (box && item.kind === 'choice') {
        box.querySelectorAll('.pt-option').forEach((b, i) => {
            b.classList.remove('lesson-option-picked');
            if (i === item.answer) b.classList.add('lesson-option-correct');
            else if (i === pt.choice) b.classList.add('lesson-option-wrong');
            else b.classList.add('lesson-option-dim');
        });
    }
    if (box && item.kind === 'order' && !pt.correct) {
        const list = document.createElement('ol');
        list.className = 'pt-order-correct';
        (item.items || []).forEach(t => {
            const li = document.createElement('li');
            li.textContent = t;
            list.appendChild(li);
        });
        box.appendChild(list);
    }

    const why = String(item.why || '').trim();
    let lead;
    if (item.kind === 'number') {
        lead = `Ваша оценка — ${pretestFormatNumber(pt.choice)}, на деле — ${pretestFormatNumber(Number(item.answer))}${item.unit ? ' ' + item.unit : ''}.`;
    } else if (item.kind === 'order') {
        lead = pt.correct ? 'Порядок верный.' : 'Верный порядок — под пунктами.';
    } else {
        const miss = (item.miss || [])[pt.choice];
        lead = pt.correct ? '' : (miss || '');
    }
    const answerText = [lead, why].filter(Boolean).join(' ');

    if (!pt.correct && sure) {
        // Уверенная ошибка — самый сильный момент: отдельная реакция, объяснение как ответ на ошибку
        if (box) {
            const badge = document.createElement('div');
            badge.className = 'pt-surprise';
            badge.setAttribute('role', 'status');
            badge.textContent = 'Неожиданно? Вот почему';
            box.prepend(badge);
            if (!prefersReducedMotion()) restartCssAnimation(badge, 'pt-surprise-in');
        }
        pretestSay(answerText || 'На деле всё иначе — урок покажет почему.', 'surprised', 'shake');
    } else if (!pt.correct) {
        pretestSay(`Мимо — и это нормально, так запомнится лучше. ${answerText}`.trim(), 'think');
    } else if (sure) {
        pretestSay(`Верно, и вы были уверены. ${answerText}`.trim(), 'happy', 'bounce');
    } else {
        pretestSay(`Верно — чутьё не подвело. ${answerText}`.trim(), 'happy', 'bounce');
    }
}

// Точка входа из урока (09_lesson.js::renderLessonPretest)
function startLessonPretest(item) {
    lessonState.pt = { item, step: 'guess', guess: '', choice: null, confidence: null, order: [], correct: null, startedAt: Date.now() };
    lessonState.answered = false;
    // Вопрос ссылается на варианты («что из этого…»): без них свободная догадка бессмысленна — сразу варианты и уверенность.
    // Флаг needs_options ставит сервер (pretest_quality.needs_options)
    if (item && item.needs_options) {
        lessonState.pt.step = 'answer';
        renderPretestAnswer();
        return;
    }
    renderPretestGuess();
}

// ============================================================================
// «ПРОДОЛЖИТЬ ПУТЬ»: ЗАНЯТИЕ ОДНОЙ КНОПКОЙ
// Сервер выбирает следующий шаг (/api/path/{subject}/next): разминка-повторение →
// урок → его карточки → практика вперемешку → итог дня. Кот объявляет каждый шаг,
// а в конце удачного дня — большой ASCII-кот на весь экран.
// ============================================================================

const PATH_RUN_STEP_VIEW = {
    intro:    { icon: 'explore',        kind: 'Знакомство' },
    review:   { icon: 'history',        kind: 'Разминка' },
    cards:    { icon: 'style',          kind: 'Закрепление' },
    lesson:   { icon: 'school',         kind: 'Новая тема' },
    practice: { icon: 'psychology_alt', kind: 'Практика на различение' },
    recap:    { icon: 'replay',         kind: 'Закрепление' },
    ticket:   { icon: 'assignment',     kind: 'Билеты' },
    drill:    { icon: 'replay',         kind: 'Прогон билетов' }
};

const pathRun = {
    active: false,
    subject: '',
    done: [],
    step: null,
    stepStarted: false,
    note: '',
    practiceCount: null,
    scope: 'day',   // day — «Продолжить путь», topic — кнопка «Новая тема» (одна порция урок → карточки)
    extra: false,   // тема сверх дневной нормы по явному выбору
    onDoneGo: null
};
window.pathRun = pathRun;

function pathRunPlural(n, one, few, many) {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
}

// Кот в «Продолжить путь» рисуется общим движком маскота (09_lesson.js): кадры,
// моргание, реакции и prefers-reduced-motion уже внутри. Здесь — эмоция и реакция.
function drawPathRunCat(emotion) {
    const el = document.getElementById('path-run-cat');
    if (!el || typeof LESSON_CAT === 'undefined') return;
    const emo = LESSON_CAT[emotion] ? emotion : 'idle';
    if (typeof window.startMascot !== 'function') {
        el.textContent = LESSON_CAT[emo].frames[0].join('\n');
        el.className = `lesson-cat font-mono text-primary cat-emo-${emo}`;
        return;
    }
    window.startMascot(el, emo, {
        baseClass: 'lesson-cat font-mono text-primary',
        reaction: emo === 'happy' || emo === 'proud' ? 'bounce' : null
    });
}

function describePathStep(step, isFirst) {
    const n = step.count || 0;
    switch (step.type) {
        case 'review':
            return {
                name: `${n} ${pathRunPlural(n, 'карточка', 'карточки', 'карточек')} на повторение`,
                say: isFirst
                    ? 'Сначала разминка.'
                    : 'Ещё подход — и дальше.',
                emo: 'talk'
            };
        case 'cards':
            return {
                name: `«${step.node_name}» · ${n} ${pathRunPlural(n, 'карточка', 'карточки', 'карточек')}`,
                say: 'Закрепим, пока свежо.',
                emo: 'happy'
            };
        case 'intro':
            return {
                name: step.node_name || 'Знакомство с курсом',
                say: 'Сначала карта курса. Пара минут.',
                emo: 'talk'
            };
        case 'lesson':
            return {
                name: step.cards ? `${step.node_name} · ${step.cards} ${pathRunPlural(step.cards, 'карточка', 'карточки', 'карточек')}` : step.node_name,
                say: 'Новая тема. Сначала угадать.',
                emo: 'surprised'
            };
        case 'practice':
            return {
                name: `${n} ${pathRunPlural(n, 'задание', 'задания', 'заданий')} вперемешку`,
                say: step.plan_id
                    ? 'Похожее по билетам. Ошибаться можно.'
                    : 'Отличаем похожее. Ошибаться можно.',
                emo: 'think'
            };
        case 'recap':
            return {
                name: `${n} ${pathRunPlural(n, 'карточка', 'карточки', 'карточек')} из выученного сегодня`,
                say: 'Последний повтор на сегодня.',
                emo: 'happy'
            };
        case 'ticket':
            return {
                name: `${n} ${pathRunPlural(n, 'билет', 'билета', 'билетов')} письменно`,
                say: 'Теперь сам билет. Своими словами.',
                emo: 'think'
            };
        case 'drill':
            return {
                name: `${n} ${pathRunPlural(n, 'билет', 'билета', 'билетов')} на прогон`,
                say: 'Прогоняем слабые билеты.',
                emo: 'surprised'
            };
        default:
            return { name: '', say: '', emo: 'idle' };
    }
}

function renderPathRunSteps() {
    const el = document.getElementById('path-run-steps');
    if (!el) return;
    el.innerHTML = '';
    pathRun.done.forEach((type, i) => {
        const isCurrent = i === pathRun.done.length - 1 && pathRun.step && pathRun.step.type === type && pathRun.stepStarted;
        const chip = document.createElement('span');
        chip.className = `path-run-step ${isCurrent ? 'path-run-step-current' : 'path-run-step-done'}`;
        chip.innerHTML = `<span class="material-symbols-outlined">${(PATH_RUN_STEP_VIEW[type] || {}).icon || 'check'}</span>`;
        el.appendChild(chip);
    });
}

function setPathRunView({ say, emo, card, goLabel, goEnabled = true, secondaryLabel = 'Хватит на сегодня' }) {
    const text = document.getElementById('path-run-text');
    if (text) text.textContent = say;
    drawPathRunCat(emo || 'idle');

    const cardEl = document.getElementById('path-run-card');
    if (cardEl) {
        cardEl.classList.toggle('hidden', !card);
        if (card) {
            document.getElementById('path-run-card-icon').textContent = card.icon;
            document.getElementById('path-run-card-kind').textContent = card.kind;
            document.getElementById('path-run-card-name').textContent = card.name;
        }
    }
    const go = document.getElementById('path-run-go');
    if (go) {
        go.textContent = goLabel;
        go.disabled = !goEnabled;
    }
    const secondary = document.getElementById('path-run-secondary');
    if (secondary) {
        secondary.classList.toggle('hidden', !secondaryLabel);
        if (secondaryLabel) secondary.textContent = secondaryLabel;
    }
    renderPathRunSteps();
}

function showPathRunOverlay(visible) {
    const el = document.getElementById('path-run-overlay');
    if (el) el.classList.toggle('hidden', !visible);
    if (!visible) {
        // Оверлей скрыт — у кота не должно остаться таймеров кадров
        if (typeof window.stopMascot === 'function') window.stopMascot(document.getElementById('path-run-cat'));
    } else setRunMode(false);
}

// Режим занятия на экране карточек: шапка, нижнее меню и счётчики уходят,
// остаются крестик, название шага и прогресс — как в уроке, без «системных» цифр
function setRunMode(on, stepType) {
    document.body.classList.toggle('path-run-mode', !!on);
    if (!on) return;
    const kind = document.getElementById('run-bar-kind');
    if (kind) kind.textContent = (PATH_RUN_STEP_VIEW[stepType] || {}).kind || '';
    window.updateRunBar(0, 0);
}

window.updateRunBar = function(index, total) {
    const fill = document.getElementById('run-bar-fill');
    const count = document.getElementById('run-bar-count');
    if (fill) fill.style.width = total ? `${Math.min(100, (index / total) * 100)}%` : '0%';
    if (count) count.textContent = total ? `${Math.min(index + 1, total)}/${total}` : '';
};

async function fetchPathStep(done) {
    const q = `done=${encodeURIComponent(done.join(','))}&scope=${pathRun.scope}${pathRun.extra ? '&extra=true' : ''}`;
    const res = await apiFetch(`/api/path/${encodeURIComponent(pathRun.subject)}/next?${q}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

pathRun.start = async function(subject, opts = {}) {
    if (!subject || subject === 'all') {
        alert('Сначала выберите предмет.');
        return;
    }
    triggerHaptic('medium');
    Object.assign(pathRun, {
        active: true, subject, done: [], step: null, stepStarted: false, note: '', practiceCount: null,
        scope: opts.scope || 'day', extra: !!opts.extra, onDoneGo: null
    });
    showPathRunOverlay(true);
    if (opts.step && opts.step.type !== 'done') {
        // Шаг уже объявлен котом на стартовом экране — сразу к делу.
        // Оверлей с этим шагом остаётся под уроком/практикой: закрыл их — вернулся к коту.
        pathRun.showStep(opts.step);
        pathRun.go();
        return;
    }
    await pathRun.loadNext();
};

pathRun.loadNext = async function(prefetched = null) {
    let step = prefetched;
    if (!step) {
        setPathRunView({ say: pathRun.note ? `${pathRun.note} Смотрю, что дальше…` : 'Смотрю, с чего начать…', emo: 'think', goLabel: '…', goEnabled: false });
        try {
            step = await fetchPathStep(pathRun.done);
        } catch (e) {
            console.error('Сбой выбора следующего шага:', e);
            setPathRunView({ say: 'Не получилось связаться с сервером. Попробуем ещё раз?', emo: 'confused', goLabel: 'Повторить' });
            pathRun.step = null;
            return;
        }
    }
    if (step.type === 'done') {
        pathRun.step = step;
        pathRun.stepStarted = false;
        pathRun.finish(step);
        return;
    }
    pathRun.showStep(step);
};

pathRun.showStep = function(step) {
    pathRun.step = step;
    pathRun.stepStarted = false;
    const d = describePathStep(step, pathRun.done.length === 0);
    const view = PATH_RUN_STEP_VIEW[step.type];
    setPathRunView({
        say: pathRun.note ? `${pathRun.note} ${d.say}` : d.say,
        emo: pathRun.note ? 'happy' : d.emo,
        card: { icon: view.icon, kind: view.kind, name: d.name },
        goLabel: 'Поехали'
    });
    pathRun.note = '';
};

pathRun.go = function() {
    const step = pathRun.step;
    if (!pathRun.active) return;
    if (!step) {
        pathRun.loadNext();
        return;
    }
    if (step.type === 'done') {
        const next = pathRun.onDoneGo;
        pathRun.stop();
        if (next) next();
        return;
    }
    triggerHaptic('light');
    if (!pathRun.stepStarted) {
        pathRun.done.push(step.type);
        pathRun.stepStarted = true;
    }
    if (['review', 'recap', 'cards', 'ticket', 'drill'].includes(step.type)) {
        showPathRunOverlay(false);
        if (typeof switchTab === 'function') switchTab('train');
        setRunMode(true, step.type);
        startSession(['review', 'recap', 'drill'].includes(step.type) ? 'review' : 'new');
    } else if (step.type === 'lesson' || step.type === 'intro') {
        openLesson(step.node_id);
    } else if (step.type === 'practice') {
        pathRun.practiceCount = step.count;
        openPracticeModal(pathRun.subject);
    }
};

// Параметры /api/session для текущего шага: короткий подход повторений или карточки одного узла
pathRun.sessionQuery = function() {
    const step = pathRun.step || {};
    let params = '';
    if (step.type === 'review') params = `&limit_cards=${step.count}&due_only=true`;
    if (step.type === 'recap') params = `&limit_cards=${step.count}`;
    if (step.type === 'cards') params = `&node_id=${step.node_id}`;
    if (step.type === 'ticket') params = `&exam_plan=${step.plan_id}&limit_cards=${step.count}`;
    if (step.type === 'drill') params = `&exam_plan=${step.plan_id}&exam_drill=true`;
    return { subject: pathRun.subject, params };
};

pathRun.stepFinished = function(prefetched = null) {
    if (!pathRun.active) return;
    showPathRunOverlay(true);
    pathRun.loadNext(prefetched);
};

// Урок пройден: если дальше его карточки (а так почти всегда), идём к ним сразу —
// кот уже сказал это в конце урока, второй экран с тем же смыслом только тормозит
pathRun.afterLesson = async function() {
    let step = null;
    try { step = await fetchPathStep(pathRun.done); } catch (_) { /* покажем шаг через оверлей */ }
    if (typeof closeLesson === 'function') closeLesson();
    if (step && step.type === 'cards') {
        showPathRunOverlay(true);
        pathRun.showStep(step);
        pathRun.go();
        return;
    }
    pathRun.stepFinished(step);
};

pathRun.trainFinished = function(stats) {
    if (!pathRun.active) return;
    if (typeof showSessionStarter === 'function') showSessionStarter();
    if (stats && stats.totalAnswered) {
        const n = stats.totalAnswered;
        pathRun.note = `Есть! ${n} ${pathRunPlural(n, 'карточка', 'карточки', 'карточек')}.`;
    }
    pathRun.stepFinished();
};

// Пользователь вышел из тренировки посреди шага — возвращаемся к коту, шаг можно продолжить
pathRun.trainInterrupted = function() {
    if (!pathRun.active) return;
    showPathRunOverlay(true);
    setPathRunView({
        say: 'Прервались — ничего страшного. Продолжим с того же места?',
        emo: 'confused',
        card: pathRun.step ? { icon: PATH_RUN_STEP_VIEW[pathRun.step.type].icon, kind: PATH_RUN_STEP_VIEW[pathRun.step.type].kind, name: describePathStep(pathRun.step, false).name } : null,
        goLabel: 'Продолжить'
    });
};

pathRun.stop = function() {
    pathRun.active = false;
    pathRun.step = null;
    showPathRunOverlay(false);
    setRunMode(false);
    if (typeof showSessionStarter === 'function') showSessionStarter();
};

// Победная мордочка — один раз за учебный день (день считает сервер, по Москве)
function dayCelebratedKey(subject, day) {
    return `dg_day_celebrated_${subject}_${day || new Date().toISOString().slice(0, 10)}`;
}

// Цель дня выполнена и мордочку сегодня ещё не показывали → показываем. Возвращает true, если показали.
function celebrateIfGoalMet(subject, plan, result) {
    if (!plan || !plan.goal_met) return false;
    const key = dayCelebratedKey(subject, plan.day);
    try {
        if (localStorage.getItem(key) === '1') return false;
        localStorage.setItem(key, '1');
    } catch (_) { /* без хранилища просто покажем */ }
    showDayCelebration(result);
    return true;
}

// Проверка цели дня после любого действия вне «Продолжить путь»: урок, карточки, практика
window.checkDayGoal = async function(subject) {
    subject = subject || (typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : currentSubject);
    if (!subject || subject === 'all' || pathRun.active) return;
    try {
        const res = await apiFetch(`/api/path/${encodeURIComponent(subject)}/day`);
        if (!res.ok) return;
        const plan = await res.json();
        if (!plan.is_path) return;
        const nextUp = plan.next_lesson ? plan.next_lesson.node_name : null;
        celebrateIfGoalMet(subject, plan, { today: plan.today, next_up: nextUp });
    } catch (_) { /* награда не критична */ }
};

pathRun.finish = function(result) {
    const didSomething = pathRun.done.length > 0;
    const subject = pathRun.subject;
    if (celebrateIfGoalMet(subject, result.plan, result)) {
        pathRun.stop();
        return;
    }

    const plan = result.plan || {};

    if (pathRun.scope === 'topic') {
        let say, goLabel = 'Отлично', secondaryLabel = null;
        if (result.reason === 'topic_done') {
            say = 'Тема закрыта! Её карточки ушли в повторение — я напомню, когда пора.';
            if (plan.next_lesson && plan.can_start_lesson) {
                say += ` Место на сегодня ещё есть: «${plan.next_lesson.node_name}».`;
                goLabel = 'Следующая тема';
                secondaryLabel = 'Хватит на сегодня';
                pathRun.onDoneGo = () => pathRun.start(subject, { scope: 'topic' });
            }
        } else if (result.reason === 'limit') {
            say = `Норма новых на сегодня закрыта (${plan.learned_today} из ${plan.limit}). Можно взять ещё тему сверх нормы — но мозгу нужно время, чтобы всё улеглось.`;
            goLabel = 'Ещё тема';
            secondaryLabel = 'Хватит на сегодня';
            pathRun.onDoneGo = () => pathRun.start(subject, { scope: 'topic', extra: true });
        } else {
            say = 'Новых тем пока нет: следующие откроются, когда освоите пройденные в повторениях.';
        }
        setPathRunView({ say, emo: result.reason === 'topic_done' ? 'proud' : 'sleepy', goLabel, secondaryLabel });
        return;
    }

    if (pathRun.scope === 'exam') {
        const ex = examDoneView(result);
        if (ex.extra) pathRun.onDoneGo = () => pathRun.start(subject, { scope: 'exam', extra: true });
        else if (ex.openPlan) pathRun.onDoneGo = () => openExamModal();
        setPathRunView({
            say: `${didSomething ? 'На сегодня всё! ' : ''}${ex.say}`,
            emo: 'happy',
            goLabel: ex.goLabel,
            secondaryLabel: ex.extra || ex.openPlan ? 'Хватит на сегодня' : null
        });
        return;
    }

    const reasonText = {
        reviews_left: 'Остальные повторения лучше оставить на потом — короткие подходы работают лучше марафона.',
        limit: 'Норма новых тем на сегодня закрыта — мозгу нужно время, чтобы всё улеглось.',
        waiting: 'Новые темы откроются, когда пройденные закрепятся в повторениях. Загляните завтра.'
    }[result.reason] || '';
    const nextUp = result.next_up ? ` Дальше по пути: «${result.next_up}».` : '';
    const canExtra = result.reason === 'limit' && result.next_up;
    if (canExtra) pathRun.onDoneGo = () => pathRun.start(subject, { scope: 'topic', extra: true });
    setPathRunView({
        say: `${didSomething ? 'На сегодня всё!' : 'Сегодня всё уже сделано.'} ${reasonText}${nextUp}`,
        emo: didSomething ? 'proud' : 'sleepy',
        goLabel: canExtra ? 'Ещё тема' : 'Отлично',
        secondaryLabel: canExtra ? 'Хватит на сегодня' : null
    });
};

// Что кот показал на стартовом экране: по нажатию «Начать» запускаем именно это, без второго экрана
let starterPreview = null;
// Ключ показанной карточки шага: анимация появления нужна только при её смене
let starterStepKey = '';

function activeRunSubject() {
    return typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : currentSubject;
}

// Итог в режиме экзамена: что сказать и что предложить кнопкой
function examDoneView(step) {
    const d = step.days_left;
    const days = d >= 0 ? `До экзамена ${d} ${pathRunPlural(d, 'день', 'дня', 'дней')}.` : '';
    switch (step.reason) {
        case 'exam_quota':
            return {
                say: `${days} Норма на сегодня выполнена: ${step.lessons_today} из ${step.quota}. Дальше — «${step.next_up}», её можно взять сверх плана.`,
                goLabel: 'Ещё тема', extra: true
            };
        case 'exam_ready':
            return { say: `${days} Все нужные темы пройдены и билеты отвечены — дальше их держат повторения.`, goLabel: 'Билеты', openPlan: true };
        case 'exam_past':
            return { say: 'Экзамен уже прошёл. Режим можно выключить в «Билетах».', goLabel: 'Билеты', openPlan: true };
        case 'exam_off':
            return { say: 'Режим экзамена выключен.', goLabel: 'Отлично' };
        case 'reviews_left':
            return { say: `${days} Главное сделано. Остались повторения — можно ещё подход.`, goLabel: 'Ещё подход' };
        default:
            return { say: `${days} Следующие темы откроются, когда пройденные закрепятся в повторениях.`, goLabel: 'Билеты', openPlan: true };
    }
}

window.startPathRun = function() {
    const sub = activeRunSubject();
    const p = starterPreview;
    // Первый запуск / пустой предмет / карточки без плана тем: кнопка ведёт туда, о чём сказал кот
    const welcomeStillValid = p && !p.subject && !window.knownSubjectsCount;
    if (p && p.action && (welcomeStillValid || (p.subject && p.subject === sub))) {
        if (p.action === 'demo') openDemo(p.deck);
        else if (p.action === 'upload') openMaterialUpload();
        else if (p.action === 'learn_new' && typeof startSession === 'function') startSession('new');
        return;
    }
    const step = p && p.subject === sub && Date.now() - p.at < 5 * 60 * 1000 ? p.step : null;
    if (p && p.subject === sub && p.scope === 'exam') {
        if (step && step.type === 'done') {
            const ex = examDoneView(step);
            if (ex.extra) pathRun.start(sub, { scope: 'exam', extra: true });
            else if (ex.openPlan) openExamModal();
            else pathRun.start(sub, { scope: 'exam' });
            return;
        }
        pathRun.start(sub, { scope: 'exam', step });
        return;
    }
    if (step && step.type === 'done') {
        // День закрыт: кнопка предлагает следующее разумное действие
        if (step.reason === 'limit' && step.next_up) startTopicRun(true, sub);
        else if (step.reason === 'reviews_left') pathRun.start(sub);
        else if (typeof openKnowledgeGraphModal === 'function') openKnowledgeGraphModal(sub);
        return;
    }
    pathRun.start(sub, { step });
};

// Одна порция «урок → все его карточки» (в том числе тема сверх нормы)
window.startTopicRun = function(extra = false, subject = null) {
    const sub = subject || activeRunSubject();
    pathRun.start(sub, { scope: 'topic', extra });
};

// Строка про экзамен под главной кнопкой: приглашение загрузить билеты или прогресс подготовки
function renderStarterExam(exam) {
    const el = document.getElementById('starter-exam');
    const text = document.getElementById('starter-exam-text');
    if (!el || !text) return;
    el.classList.toggle('starter-exam-on', !!exam.active);
    if (!exam.active) {
        text.textContent = 'Есть список вопросов к экзамену?';
    } else if (exam.status === 'matching') {
        text.textContent = 'Разбираю билеты…';
    } else if (exam.status === 'failed') {
        text.textContent = 'Разбор билетов не удался — открыть';
    } else {
        const t = exam.tickets || {};
        const d = exam.days_left;
        const ready = exam.readiness ? ` · готовность ${exam.readiness.percent}%` : '';
        const today = exam.deck && (exam.deck.today_tickets || []).length && typeof examRanges === 'function'
            ? ` · сегодня билеты ${examRanges(exam.deck.today_tickets)}` : '';
        const f = typeof examMarksFilter === 'function' ? examMarksFilter(exam.subject || activeRunSubject()) : '';
        const flash = f ? ` · только ${f.split(',').map(k => (k === 'star' ? 'важное' : 'изменившееся')).join(' и ')}` : '';
        text.textContent = d < 0
            ? 'Экзамен прошёл — выключить режим'
            : `Экзамен через ${d} ${pathRunPlural(d, 'день', 'дня', 'дней')}${ready}${today || ` · закреплено ${t.strong || 0} из ${t.ok || 0}`}${flash}`;
    }
}

// Несколько предметов с экзаменом: подсказка, куда сегодня идти в первую очередь (ближе срок и ниже готовность — выше)
let starterPrioritySubject = '';
async function refreshStarterPriority(subject) {
    const el = document.getElementById('starter-priority');
    const text = document.getElementById('starter-priority-text');
    if (!el || !text) return;
    el.classList.add('hidden');
    try {
        const items = (await apiGetJson('/api/exams/priorities', { ttl: 30000 })).items || [];
        if (items.length < 2 || items[0].subject === subject) return;
        const top = items[0];
        starterPrioritySubject = top.subject;
        text.textContent = `Срочнее: «${top.title && top.title !== 'Билеты' ? top.title : top.subject}» — экзамен через ${top.days_left} ${pathRunPlural(top.days_left, 'день', 'дня', 'дней')}, готовность ${top.readiness}%`;
        el.classList.remove('hidden');
    } catch (_) { /* подсказка не критична */ }
}

window.switchToPrioritySubject = function() {
    const sel = document.getElementById('subject-selector');
    if (!sel || !starterPrioritySubject) return;
    sel.value = starterPrioritySubject;
    if (sel.onchange) sel.onchange({ target: sel });
    if (typeof refreshPathRunButton === 'function') refreshPathRunButton();
};

const STARTER_WELCOME_TEXT = 'Привет! Помогаю подготовиться к экзамену: задаю вопросы, замечаю, что вы забываете, '
    + 'и возвращаю это в нужный день.';

// Первый запуск: сначала попробовать на трёх вопросах готовой колоды; колод нет — сразу к загрузке своего
async function renderWelcome() {
    let deck = null;
    try { deck = ((await apiGetJson('/api/decks', { ttl: 60000 })).decks || [])[0] || null; } catch (_) { /* останется загрузка */ }
    if (window.knownSubjectsCount) return;          // пока ждали ответ, предмет появился
    starterPreview = { action: deck ? 'demo' : 'upload', deck, subject: '', at: Date.now() };
    renderStarter({
        say: deck ? `${STARTER_WELCOME_TEXT} Посмотрите на трёх вопросах, как это работает.` : `${STARTER_WELCOME_TEXT} Загрузите учебник, конспект или лекцию.`,
        emo: 'talk', goLabel: deck ? 'Попробовать: 3 вопроса' : 'Загрузить материал', welcome: true, alt: !!deck
    });
}

// Серия — тихая строка, а не кнопка: видна с двух дней (один пропуск в неделю сервер прощает)
function renderStarterStreak(streak) {
    const el = document.getElementById('starter-streak');
    if (!el) return;
    el.classList.toggle('hidden', !(streak >= 2));
    el.textContent = streak >= 2 ? `Серия: ${streak} ${pathRunPlural(streak, 'день', 'дня', 'дней')}` : '';
}

// Сколько карточек в колоде и сколько новых можно взять сегодня (для предметов без «Пути знаний»)
async function starterDeckState(subject) {
    try {
        const d = await apiGetJson(`/api/stats/dashboard?subject=${encodeURIComponent(subject)}`, { ttl: 10000 });
        return { total: d.total_cards || 0, newToday: d.new_remaining_today || 0 };
    } catch (_) { return null; }
}

// Загрузка материала — отдельный экран (screen_upload.html). Предметов ещё нет — выбран «Новый предмет»;
// фокус в поле не ставим: название необязательно, а клавиатура закрыла бы кнопку «Выбрать файл»
window.openMaterialUpload = function() {
    if (typeof switchTab === 'function') switchTab('upload');
    const screen = document.getElementById('screen-upload');
    if (screen) screen.scrollTop = 0;
    const sel = document.getElementById('import-target-subject');
    const input = document.getElementById('import-new-subject-input');
    if (sel && !window.knownSubjectsCount) {
        sel.value = '__new__';
        if (input) input.classList.remove('hidden');
    }
};

// Плитка не повторяет главную кнопку («Учить новое» дважды), а пустой ряд плиток не показывается
function syncStarterTiles() {
    const btnNew = document.getElementById('btn-session-new');
    const mainIsLearnNew = !!(starterPreview && starterPreview.action === 'learn_new');
    if (btnNew) btnNew.classList.toggle('starter-tile-same-as-main', mainIsLearnNew);
    // Главная кнопка уже ведёт на повторение («Разминка», «Закрепление») — таблетка «Повторы» её не дублирует
    const btnReview = document.getElementById('btn-session-review');
    const mainType = starterPreview && starterPreview.step && starterPreview.step.type;
    if (btnReview) btnReview.classList.toggle('starter-tile-same-as-main', mainType === 'review' || mainType === 'recap');
    const row = document.querySelector('#session-starter .starter-more');
    if (row) {
        const anyVisible = [...row.querySelectorAll('.starter-tile')].some(t => !t.classList.contains('hidden') && !t.classList.contains('starter-tile-same-as-main'));
        row.classList.toggle('hidden', !anyVisible);
    }
}
window.syncStarterTiles = syncStarterTiles;

function renderStarter({ say, emo, step, goLabel, goEnabled = true, welcome = false, alt = false }) {
    if (typeof setCatWidget === 'function') setCatWidget('starter-cat', 'starter-say', emo || 'idle', say);
    const panel = document.querySelector('#session-starter .starter-panel');
    if (panel) panel.classList.toggle('starter-welcome', welcome);
    const altBtn = document.getElementById('btn-starter-alt');
    if (altBtn) altBtn.classList.toggle('hidden', !alt);
    if (welcome) renderStarterStreak(0);
    if (typeof refreshStarterDuel === 'function') refreshStarterDuel(welcome);
    const cat = document.getElementById('starter-cat');
    if (cat) cat.classList.remove('intro-cat');
    const card = document.getElementById('starter-step');
    if (card) {
        card.classList.toggle('hidden', !step);
        if (step) {
            document.getElementById('starter-step-icon').textContent = step.icon;
            document.getElementById('starter-step-kind').textContent = step.kind;
            document.getElementById('starter-step-name').textContent = step.name;
            // Новая карточка шага появляется мягко; повторный рендер того же шага не мигает
            const key = `${step.kind}|${step.name}`;
            if (key !== starterStepKey) {
                starterStepKey = key;
                if (!prefersReducedMotion() && typeof window.restartCssAnimation === 'function') {
                    window.restartCssAnimation(card, 'starter-step-in');
                }
            }
        }
    }
    const btn = document.getElementById('btn-path-run');
    const text = document.getElementById('btn-path-run-text');
    if (text) text.textContent = goLabel;
    if (btn) btn.disabled = !goEnabled;
    syncStarterTiles();
}

// Стартовый экран: кот говорит, что будет первым шагом, кнопка запускает его одним нажатием
window.refreshPathRunButton = async function(attempt = 0) {
    if (!document.getElementById('btn-path-run')) return;
    const subject = activeRunSubject();
    if (!subject || subject === 'all') {
        // Список предметов мог ещё не загрузиться — пробуем чуть позже
        if (window.knownSubjectsLoaded && !window.knownSubjectsCount) {
            await renderWelcome();
            return;
        }
        // Приветствие — только когда список точно загружен и пуст: при сбое сети старому пользователю его не показываем
        if (attempt < 3) setTimeout(() => refreshPathRunButton(attempt + 1), 700);
        else renderStarter({ say: 'Выберите предмет вверху — и начнём.', emo: 'idle', goLabel: 'Начать', goEnabled: false });
        return;
    }
    try {
        const exam = typeof loadExamOverview === 'function' ? await loadExamOverview(subject) : { active: false };
        renderStarterExam(exam);
        refreshStarterPriority(subject);
        if (typeof refreshStarterGroup === 'function') refreshStarterGroup(subject);
        const scope = exam.active && exam.status === 'ready' && exam.phase !== 'past' ? 'exam' : 'day';
        const step = await apiGetJson(`/api/path/${encodeURIComponent(subject)}/next?scope=${scope}`, { ttl: 15000 });
        starterPreview = { subject, step, scope, at: Date.now() };
        renderStarterStreak(step.streak || 0);
        if (scope === 'exam' && step.type === 'done') {
            const ex = examDoneView(step);
            renderStarter({ say: ex.say, emo: 'happy', goLabel: ex.goLabel });
            return;
        }
        if (step.type === 'done' && step.plan && !step.plan.is_path && step.reason === 'waiting') {
            const deck = await starterDeckState(subject);
            if (deck && !deck.total) {
                starterPreview = { subject, step, scope, at: Date.now(), action: 'upload' };
                renderStarter({
                    say: `В предмете «${subjectLabel(subject)}» пока нет карточек. Добавьте учебник, конспект или лекцию — разложу на темы и карточки.`,
                    emo: 'talk', goLabel: 'Добавить материал'
                });
                return;
            }
            if (deck && deck.newToday > 0) {
                starterPreview = { subject, step, scope, at: Date.now(), action: 'learn_new' };
                renderStarter({
                    say: `На сегодня ${deck.newToday} ${pathRunPlural(deck.newToday, 'новая карточка', 'новые карточки', 'новых карточек')}. Начнём?`,
                    emo: 'talk', goLabel: 'Учить новое'
                });
                return;
            }
        }
        if (step.type === 'done') {
            const say = {
                limit: step.next_up
                    ? `Норма на сегодня закрыта. Дальше по пути — «${step.next_up}». Мозгу полезно дать всё уложить, но можно взять тему сверх нормы.`
                    : 'Норма на сегодня закрыта. Мозгу нужно время, чтобы всё улеглось.',
                reviews_left: 'Главное на сегодня сделано. Остались повторения — можно ещё короткий подход.'
            }[step.reason] || 'Сегодня всё сделано. Новые темы откроются, когда пройденные закрепятся в повторениях.';
            const goLabel = step.reason === 'limit' && step.next_up ? 'Ещё тема'
                : (step.reason === 'reviews_left' ? 'Ещё подход' : 'Посмотреть путь');
            renderStarter({ say, emo: step.reason === 'reviews_left' ? 'happy' : 'sleepy', goLabel });
            return;
        }
        const d = describePathStep(step, true);
        const view = PATH_RUN_STEP_VIEW[step.type];
        renderStarter({
            say: d.say,
            emo: d.emo,
            step: { icon: view.icon, kind: view.kind, name: d.name },
            goLabel: 'Начать'
        });
    } catch (_) { /* стартовый экран не критичен: кнопка всё равно запустит путь */ }
};

// ----------------------------------------------------------------------------
// Итог дня: тот же кот, что в уроках, только крупный. На отличный день прыгает
// с поднятыми лапами, на обычный машет, на трудный тихо улыбается, на «До завтра» засыпает.
// Два слоя <pre>: сзади сетка конфетти (она задаёт размер сцены), спереди кот.
// Там, где кот, конфетти не рисуются — поэтому они «выпрыгивают» из-за него.
// ----------------------------------------------------------------------------

const DAY_W = 44;
const DAY_H = 22;
// Точки вылета конфетти в клетках сетки: кот стоит по центру внизу сцены
const DAY_FACE_X = 8;
const DAY_FACE_Y = 9;
// Глаза кота по состоянию цикла (алфавит маскота из уроков)
const DAY_CAT_EYES = { open: "'w'", blink: '-w-', happy: '^w^', sparkle: '*w*', wink: '^.~', sleepy: 'u.u' };

const DAY_CONFETTI_YOUNG = ['*', '+', 'x', '^', '~', 'o'];
const DAY_CONFETTI_FADE = ['.', ',', "'", '`'];
const DAY_CONFETTI_MAX = 64;
// Три ритма волн (тики по 70 мс): дуга из-за морды, редкая пыль сверху, искры с боков
const DAY_CONFETTI_RHYTHMS = [
    { every: 20, count: 5, kind: 'arc' },
    { every: 30, count: 4, kind: 'sprinkle' },
    { every: 24, count: 4, kind: 'puff' }
];
// Кот празднует по-разному: отличный день — салют, обычный — спокойнее, трудный — тихая пыль и поддержка, а не фанфары
const DAY_RHYTHMS_BY_MOOD = {
    great: DAY_CONFETTI_RHYTHMS,
    good: [{ every: 28, count: 4, kind: 'arc' }, { every: 36, count: 3, kind: 'sprinkle' }],
    hard: [{ every: 44, count: 3, kind: 'sprinkle' }]
};
const DAY_LINES = {
    great: ['Мур! Голова сегодня в ударе.', 'Вот это день. Горжусь вами — правда.', 'Чисто сработано. Память скажет спасибо.'],
    good: ['Хороший день. Что шаталось — завтра повторим.', 'Шаг за шагом — так и учатся. Мур.', 'Норма закрыта. Теперь можно отдыхать с чистой совестью.'],
    hard: ['Трудный день — тоже день. Сегодняшние ошибки — завтрашние прочные ответы.', 'Было сложно? Значит, мозг работал. Завтра станет легче.', 'Не всё сразу. Главное — вы здесь и не бросаете.']
};

// Настроение по итогам дня: точность важнее числа карточек, но по трём ответам выводов не делаем
function dayMood(t) {
    const answered = t.answered || 0;
    const acc = typeof t.accuracy === 'number' ? t.accuracy : null;
    if (acc !== null && answered >= 5 && acc < 60) return 'hard';
    if (acc !== null && answered >= 5 && acc >= 85) return 'great';
    return 'good';
}

function daySayText(mood, t) {
    const pool = DAY_LINES[mood] || DAY_LINES.good;
    let line = pool[Math.floor(Math.random() * pool.length)];
    const streak = t.streak || 0;
    if (streak >= 2) line += ` Серия: ${streak} ${pathRunPlural(streak, 'день', 'дня', 'дней')}.`;
    return line;
}

function dayBlankGrid() {
    return Array.from({ length: DAY_H }, () => Array(DAY_W).fill(' '));
}

// Кадр кота: три строки по 9 знаков (ширина постоянная, иначе <pre> «прыгает»). up — кадр прыжка
function dayCatFrame(st) {
    let eyes = DAY_CAT_EYES[st.eyes] || DAY_CAT_EYES.open;
    if (st.mood === 'hard' && st.eyes === 'open') eyes = '^_^';
    if (st.sleeping) {
        const z = Math.floor(st.tick / 9) % 2 ? '  /\\_/\\zZ' : '  /\\_/\\ z';
        return { text: [z, ' ( u.u ) ', ' (") (") '].join('\n'), up: false };
    }
    if (st.mood === 'great' && st.tick >= 14 && st.tick % 18 >= 9) {
        return { text: ['  /\\_/\\  ', '\\( ^o^ )/', '  (")(") '].join('\n'), up: true };
    }
    const wave = st.mood === 'good' && st.tick % 60 >= 48;
    return { text: ['  /\\_/\\  ', wave ? ` ( ${eyes} )/` : ` ( ${eyes} ) `, ' (") (") '].join('\n'), up: false };
}

function dayDrawCat(faceEl, st) {
    const f = dayCatFrame(st);
    if (faceEl.textContent !== f.text) faceEl.textContent = f.text;
    faceEl.classList.toggle('day-cat-up', f.up);
}

// Маска «за котом» в клетках сетки конфетти: меряется по экрану один раз при показе
function dayMeasureMask(faceEl, confettiEl) {
    const c = confettiEl.getBoundingClientRect();
    const f = faceEl.getBoundingClientRect();
    if (!c.width || !c.height) return null;
    const cw = c.width / DAY_W, ch = c.height / DAY_H;
    const x0 = Math.floor((f.left - c.left) / cw) - 1, x1 = Math.ceil((f.right - c.left) / cw);
    const y0 = Math.floor((f.top - c.top) / ch) - 3;              // запас на прыжок
    return new Array(DAY_H).fill(null).map((_, y) => (y >= y0 ? [x0, x1] : null));
}

let dayCelebration = null;

// Глаза по кадру: сначала звёздочки (или прищур), потом открытые; изредка моргает и подмигивает.
// Трудный день: без звёздочек и подмигиваний (выглядело бы насмешкой).
function dayEyeState(tick, mood = 'great') {
    return tick < 14 ? (mood === 'great' ? 'sparkle' : 'happy')
        : (tick % 30 < 2 ? 'blink'
        : (mood !== 'hard' && tick % 104 >= 88 ? 'wink'
        : (tick % 152 >= 132 ? 'happy' : 'open')));
}

function dayConfettiParticle(kind) {
    const seed = Math.floor(Math.random() * 997);
    const p = {
        x: 0, y: 0, vx: 0, vy: 0, g: 0.05, drag: 0.995,
        age: 0, life: 80, seed,
        chA: DAY_CONFETTI_YOUNG[seed % DAY_CONFETTI_YOUNG.length],
        chB: DAY_CONFETTI_YOUNG[(seed + 3) % DAY_CONFETTI_YOUNG.length]
    };
    const cx = DAY_FACE_X + 14;
    if (kind === 'arc') {
        // дуга из-за морды: всплывает над головой, расходится в стороны и опадает
        p.x = cx + (Math.random() - 0.5) * 10;
        p.y = DAY_FACE_Y + 5 + Math.random() * 4;
        p.vx = (p.x - cx) / 12 + (Math.random() - 0.5) * 0.5;
        p.vy = -(0.65 + Math.random() * 0.5);
        p.g = 0.05;
        p.life = 72 + Math.floor(Math.random() * 30);
    } else if (kind === 'sprinkle') {
        // редкая пыль сверху: медленно осыпается и прячется за мордой
        p.x = Math.random() * DAY_W;
        p.y = -1 - Math.random() * 1.5;
        p.vx = (Math.random() - 0.5) * 0.22;
        p.vy = 0.28 + Math.random() * 0.28;
        p.g = 0.004;
        p.drag = 1;
        p.life = 110 + Math.floor(Math.random() * 40);
    } else {
        // тихие искры по бокам морды: поднимаются вдоль щёк и тают
        const fromRight = Math.random() < 0.5;
        p.x = fromRight ? DAY_FACE_X + 28 + Math.random() * 5 : DAY_FACE_X - 5 + Math.random() * 5;
        p.y = DAY_FACE_Y + 1 + Math.random() * 6;
        p.vx = (fromRight ? 1 : -1) * (0.08 + Math.random() * 0.25);
        p.vy = -(0.28 + Math.random() * 0.35);
        p.g = -0.004;
        p.drag = 0.998;
        p.life = 58 + Math.floor(Math.random() * 24);
    }
    return p;
}

// Волна не спамит: добираем частицы только до потолка DAY_CONFETTI_MAX
function dayConfettiWave(st, rhythm) {
    if (!rhythm) return;
    const room = DAY_CONFETTI_MAX - st.confetti.length;
    const count = Math.min(rhythm.count, room);
    for (let i = 0; i < count; i++) st.confetti.push(dayConfettiParticle(rhythm.kind));
}

function dayRenderConfetti(st) {
    const grid = dayBlankGrid();
    const mask = st.mask || [];
    // Старые частицы рисуем первыми: молодые перекрывают их в той же клетке
    st.confetti.slice().sort((a, b) => b.age - a.age).forEach(p => {
        const ratio = p.age / p.life;
        if (ratio > 0.9) return; // почти растаяла — глиф уже не нужен
        const x = Math.round(p.x), y = Math.round(p.y);
        if (y < 0 || y >= DAY_H || x < 0 || x >= DAY_W) return;
        const span = mask[y];
        if (span && x >= span[0] && x <= span[1]) return; // за мордочкой
        // Молодые — яркий глиф (и лёгкое мерцание), зрелые — спокойнее, старые — точка
        const twinkle = (st.tick + p.seed) % 9 < 4;
        const ch = ratio < 0.4 ? (twinkle ? p.chB : p.chA)
            : ratio < 0.68 ? p.chB
            : DAY_CONFETTI_FADE[p.seed % DAY_CONFETTI_FADE.length];
        grid[y][x] = ch;
    });
    return grid.map(row => row.join('')).join('\n');
}

// Итоги одной строкой «фишек»: число и подпись по-русски, без «Карточек: 1»
function dayStatChips(t) {
    const chips = [];
    const answered = t.answered || 0;
    if (answered) {
        const acc = typeof t.accuracy === 'number' ? ` · ${t.accuracy}%` : '';
        chips.push(`${answered} ${pathRunPlural(answered, 'карточка', 'карточки', 'карточек')}${acc}`);
    }
    if (t.lessons) chips.push(`${t.lessons} ${pathRunPlural(t.lessons, 'новая тема', 'новые темы', 'новых тем')}`);
    if (t.practice) chips.push(`практика ${t.practice.score}/${t.practice.total}`);
    return chips;
}

function showDayCelebration(result) {
    const t = result.today || {};
    const overlay = document.getElementById('day-celebration');
    const faceEl = document.getElementById('day-cat');
    const confettiEl = document.getElementById('day-confetti');
    if (!overlay || !faceEl || !confettiEl) return;

    const mood = dayMood(t);
    const title = document.getElementById('day-title');
    if (title) title.textContent = mood === 'great' ? 'День закрыт на отлично' : 'День закрыт';
    const sayEl = document.getElementById('day-say');
    if (sayEl) sayEl.textContent = daySayText(mood, t);

    const statsEl = document.getElementById('day-stats');
    if (statsEl) {
        statsEl.innerHTML = '';
        const row = document.createElement('div');
        row.className = 'day-chips';
        dayStatChips(t).forEach((text, i) => {
            const chip = document.createElement('span');
            chip.className = 'day-chip day-stat-line';
            chip.style.animationDelay = `${1.2 + i * 0.25}s`;
            chip.textContent = text;
            row.appendChild(chip);
        });
        if (row.childElementCount) statsEl.appendChild(row);
        if (result.next_up) {
            const p = document.createElement('p');
            p.className = 'day-stat-line day-next';
            p.style.animationDelay = `${1.3 + row.childElementCount * 0.25}s`;
            p.textContent = `Завтра по пути: «${result.next_up}»`;
            statsEl.appendChild(p);
        }
    }
    const closeBtn = document.getElementById('day-close');
    if (closeBtn) {
        closeBtn.style.animationDelay = '';
        closeBtn.classList.remove('day-close-in');
        void closeBtn.offsetWidth;
        closeBtn.classList.add('day-close-in');
    }

    overlay.classList.remove('hidden', 'day-out');
    triggerHaptic(mood === 'hard' ? 'soft' : 'success');
    // Заголовок появляется мягко уже на видимом оверлее (CSS); под reduced-motion — сразу
    if (title && !prefersReducedMotion() && typeof window.restartCssAnimation === 'function') {
        window.restartCssAnimation(title, 'day-title-in');
    }
    // Повторный показ (например, после смены дня) не должен оставить старый таймер
    if (dayCelebration) { clearInterval(dayCelebration.timer); dayCelebration = null; }

    if (prefersReducedMotion()) {
        // Без движения: статичный кот, конфетти нет, итоги уже читаются
        dayDrawCat(faceEl, { mood, tick: 20, eyes: mood === 'great' ? 'sparkle' : 'open', sleeping: false });
        faceEl.classList.remove('day-cat-up');
        confettiEl.textContent = dayBlankGrid().map(row => row.join('')).join('\n');
        return;
    }

    const st = {
        confetti: [],
        tick: 0,
        timer: null,
        mood,
        sleeping: false,
        eyes: dayEyeState(0, mood),
        mask: null,
        // У каждого ритма свой отсчёт: волны идут вразнобой, а не залпом
        rhythms: DAY_RHYTHMS_BY_MOOD[mood].map((r, i) => ({ ...r, next: i === 0 ? 0 : 6 + i * 9 }))
    };
    dayCelebration = st;
    // Пустая сетка задаёт размер сцены, поэтому кот и маска встают на место с первого кадра
    confettiEl.textContent = dayBlankGrid().map(row => row.join('')).join('\n');
    dayDrawCat(faceEl, st);

    st.timer = setInterval(() => {
        st.tick++;
        if (!st.mask) st.mask = dayMeasureMask(faceEl, confettiEl);
        if (!st.sleeping) {
            st.rhythms.forEach(r => {
                if (st.tick >= r.next) {
                    dayConfettiWave(st, r);
                    r.next = st.tick + r.every;
                }
            });
        }
        st.confetti.forEach(p => { p.x += p.vx; p.y += p.vy; p.vy += p.g; p.vx *= p.drag; p.age++; });
        st.confetti = st.confetti.filter(p => p.age < p.life && p.y < DAY_H + 3 && p.y > -5 && p.x > -5 && p.x < DAY_W + 5);
        confettiEl.textContent = dayRenderConfetti(st);
        st.eyes = st.sleeping ? 'sleepy' : dayEyeState(st.tick, st.mood);
        dayDrawCat(faceEl, st);
    }, 70);
}

// Тап по экрану — сразу показать итоги и кнопку
window.dayCelebrationSkip = function() {
    if (dayCelebration && dayCelebration.sleeping) return;
    document.querySelectorAll('#day-stats .day-stat-line').forEach(p => { p.style.animationDelay = '0s'; });
    const closeBtn = document.getElementById('day-close');
    if (closeBtn) closeBtn.style.animationDelay = '0s';
};

// Пока кнопка ещё прозрачна, тап по ней — это «пропустить», а не «закрыть»: итоги не должны пропасть непрочитанными
window.dayCloseTap = function(e) {
    e.stopPropagation();
    if (getComputedStyle(e.currentTarget).opacity === '0') dayCelebrationSkip();
    else closeDayCelebration();
};

function hideDayCelebration() {
    if (dayCelebration) clearInterval(dayCelebration.timer);
    dayCelebration = null;
    const overlay = document.getElementById('day-celebration');
    if (overlay) overlay.classList.add('hidden');
    if (typeof refreshPathRunButton === 'function') refreshPathRunButton();
}

// «До завтра»: кот закрывает глаза, над ухом плывут «z», экран гаснет. Повторный тап и reduced-motion — закрыть сразу
window.closeDayCelebration = function() {
    const st = dayCelebration;
    const overlay = document.getElementById('day-celebration');
    if (!st || st.sleeping || prefersReducedMotion() || !overlay) return hideDayCelebration();
    st.sleeping = true;
    st.tick = Math.ceil(st.tick / 9) * 9;               // «z» над ухом — сразу со следующего кадра
    const sayEl = document.getElementById('day-say');
    if (sayEl) sayEl.textContent = 'Мур… до завтра.';
    triggerHaptic('soft');
    setTimeout(() => overlay.classList.add('day-out'), 1400);   // успеть увидеть, как кот засыпает
    setTimeout(hideDayCelebration, 1800);
};

window.showDayCelebration = showDayCelebration;
// ============================================================================
// ВОПРОСЫ С ОТКРЫТЫМ ОТВЕТОМ: загрузка списка вопросов и панель ответа на тренировке.
// Проверка идёт на сервере по ключевым тезисам (без ИИ); оценку всегда выбирает пользователь.
// ============================================================================

// Мини-конструктор DOM: пользовательский текст попадает только через textContent (без innerHTML)
function oqEl(tag, props = {}, children = []) {
    const el = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => {
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
    });
    [].concat(children).forEach(c => { if (c) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return el;
}

function oqErrorText(data, fallback) {
    const d = data && (data.detail || data.message);
    if (!d) return fallback;
    if (typeof d === 'string') return d;
    if (Array.isArray(d)) return d.map(e => e.msg || JSON.stringify(e)).join(', ');
    return d.message || fallback;
}

// ---------------------------------------------------------------------------
// Модалка загрузки вопросов
// ---------------------------------------------------------------------------
let oqPreviewTimer = null;
let oqPreviewSeq = 0;

window.openOpenQuestionsModal = function() {
    const modal = document.getElementById('oq-modal');
    if (!modal) return;
    const list = document.getElementById('oq-subject-list');
    const subjectInput = document.getElementById('oq-subject');
    if (list) {
        list.innerHTML = '';
        const seen = new Set();
        document.querySelectorAll('#import-target-subject option').forEach(opt => {
            if (!opt.value || opt.value === '__new__' || seen.has(opt.value)) return;
            seen.add(opt.value);
            list.appendChild(oqEl('option', { value: opt.value }));
        });
    }
    if (subjectInput && !subjectInput.value) {
        const cur = (typeof currentSubject !== 'undefined' && currentSubject && currentSubject !== 'all') ? currentSubject : '';
        subjectInput.value = cur;
    }
    modal.classList.remove('hidden');
    const text = document.getElementById('oq-text');
    if (text && !text.dataset.bound) {
        text.dataset.bound = '1';
        text.addEventListener('input', () => {
            clearTimeout(oqPreviewTimer);
            oqPreviewTimer = setTimeout(previewOpenQuestions, 450);
        });
        if (subjectInput) subjectInput.addEventListener('input', updateOqImportState);
    }
    updateOqImportState();
};

window.closeOpenQuestionsModal = function() {
    const modal = document.getElementById('oq-modal');
    if (modal) modal.classList.add('hidden');
};

let oqPreviewCount = 0;

function updateOqImportState() {
    const btn = document.getElementById('oq-import-btn');
    const subject = (document.getElementById('oq-subject')?.value || '').trim();
    if (btn) btn.disabled = !(oqPreviewCount > 0 && subject);
}

async function previewOpenQuestions() {
    const text = (document.getElementById('oq-text')?.value || '').trim();
    const box = document.getElementById('oq-preview');
    if (!box) return;
    if (!text) { oqPreviewCount = 0; box.textContent = ''; updateOqImportState(); return; }
    const seq = ++oqPreviewSeq;
    try {
        const res = await apiFetch('/api/open/preview', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text })
        });
        const data = await res.json();
        if (seq !== oqPreviewSeq) return; // устаревший ответ
        if (!res.ok) { box.textContent = oqErrorText(data, 'Не удалось разобрать текст.'); oqPreviewCount = 0; updateOqImportState(); return; }
        oqPreviewCount = data.count;
        const parts = [`Найдено вопросов: ${data.count}`];
        if (data.without_answer) parts.push(`без ответа: ${data.without_answer} (их придётся оценивать самому)`);
        box.textContent = parts.join(', ') + '.';
        const shown = (data.items || []).slice(0, 5);
        if (shown.length) {
            const ul = oqEl('ul', { class: 'oq-points', style: 'margin-top:8px' });
            shown.forEach(it => ul.appendChild(oqEl('li', { class: 'oq-point' },
                `${it.question.slice(0, 80)}${it.question.length > 80 ? '…' : ''} — тезисов: ${it.points}`)));
            box.appendChild(ul);
        }
    } catch (e) {
        if (seq === oqPreviewSeq) box.textContent = 'Нет связи с сервером. Предпросмотр недоступен.';
    }
    updateOqImportState();
}

window.importOpenQuestions = async function() {
    const btn = document.getElementById('oq-import-btn');
    const subject = window.normalizeSubjectName(document.getElementById('oq-subject')?.value);
    const title = (document.getElementById('oq-title')?.value || '').trim() || 'Вопросы';
    const text = (document.getElementById('oq-text')?.value || '').trim();
    if (!subject || !text) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Добавляю…'; }
    try {
        const res = await apiFetch('/api/open/import', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subject, title, text })
        });
        const data = await res.json();
        if (!res.ok) { showToast(oqErrorText(data, 'Не удалось добавить вопросы.'), 'error'); return; }
        let msg = `Добавлено вопросов: ${data.created}.`;
        if (data.skipped_duplicates) msg += ` Уже были: ${data.skipped_duplicates}.`;
        if (data.without_answer) msg += ` Без ответа: ${data.without_answer}.`;
        showToast(msg + ' Они появятся в тренировке.', 'success');
        document.getElementById('oq-text').value = '';
        oqPreviewCount = 0;
        document.getElementById('oq-preview').textContent = '';
        closeOpenQuestionsModal();
        if (typeof loadDynamicSubjects === 'function') { try { await loadDynamicSubjects(); } catch (_) {} }
        if (typeof updateGlobalBadges === 'function') { try { updateGlobalBadges(); } catch (_) {} }
    } catch (e) {
        showToast('Нет связи с сервером. Попробуйте ещё раз.', 'error');
    } finally {
        if (btn) { btn.textContent = 'Добавить'; }
        updateOqImportState();
    }
};

// ---------------------------------------------------------------------------
// Панель ответа на тренировке
// ---------------------------------------------------------------------------
const OQ_RATINGS = [
    { r: 1, label: 'Забыл', hint: 'мимо' },
    { r: 2, label: 'Трудно', hint: 'с трудом' },
    { r: 3, label: 'Помню', hint: 'вспомнил' },
    { r: 4, label: 'Легко', hint: 'без усилий' }
];

window.teardownOpenPanel = function() {
    const panel = document.getElementById('open-answer-panel');
    if (panel) panel.remove();
    const fc = document.getElementById('flashcard');
    if (fc) fc.classList.remove('hidden');
};

function oqFinish(rating, result) {
    window.__openMeta = { answer_format: 'open', auto_score: (result && result.graded && typeof result.score === 'number') ? result.score : null };
    window.teardownOpenPanel();
    window.submitCardRating(rating);
}

window.renderOpenCard = function(card) {
    const fc = document.getElementById('flashcard');
    if (!fc) return;
    window.teardownOpenPanel();
    fc.classList.add('hidden');
    const actions = document.getElementById('action-buttons');
    if (actions) { actions.classList.add('hidden'); actions.classList.remove('flex'); }
    if (typeof cardShowTimestamp !== 'undefined') cardShowTimestamp = Date.now();

    const panel = oqEl('div', { id: 'open-answer-panel', class: 'oq-panel', role: 'group', 'aria-label': 'Вопрос с открытым ответом' });
    fc.parentNode.insertBefore(panel, fc.nextSibling);
    renderOpenAsk(panel, card);
};

function renderOpenAsk(panel, card) {
    panel.replaceChildren();
    const sub = card.subject_title || '';
    const own = card.content_type === 'open';
    const short = card.answer_kind === 'short';
    const ticket = card.reason_type === 'exam';
    const badge = ticket ? (card.secondary_text || 'Билет') : (own ? 'Свой вопрос' : (short ? 'Вспомните и впишите' : 'Вспомните и напишите'));
    panel.appendChild(oqEl('span', { class: 'oq-badge', text: sub ? `${badge} · ${sub}` : badge }));
    panel.appendChild(oqEl('div', { class: 'oq-question', text: card.text }));

    const textarea = oqEl('textarea', {
        class: 'oq-textarea', maxlength: '3000', rows: short ? '2' : '5', 'aria-label': 'Ваш ответ',
        placeholder: short ? 'Впишите ответ…' : 'Напишите ответ своими словами…'
    });
    if (short) textarea.style.minHeight = '64px';
    const checkBtn = oqEl('button', { type: 'button', class: 'oq-btn oq-btn-primary', text: 'Проверить', disabled: true });
    const showBtn = oqEl('button', { type: 'button', class: 'oq-btn', text: 'Не помню' });
    textarea.addEventListener('input', () => { checkBtn.disabled = !textarea.value.trim(); });
    textarea.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && textarea.value.trim()) checkBtn.click();
    });

    const run = async (skip) => {
        checkBtn.disabled = showBtn.disabled = true;
        checkBtn.textContent = skip ? checkBtn.textContent : 'Проверяю…';
        let result = null;
        try {
            const res = await apiFetch('/api/open/check', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ card_id: card.id, answer: skip ? '' : textarea.value })
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            result = await res.json();
        } catch (e) {
            // Нет связи: эталон уже в карточке, поэтому не блокируем занятие — разбор вручную, оценка своя
            result = { graded: false, offline: true, reference: window.stripBlurMarkup(card.translation || ''), points: [], suggested_rating: 1 };
        }
        renderOpenResult(panel, card, textarea.value, result, skip);
    };
    checkBtn.addEventListener('click', () => run(false));
    showBtn.addEventListener('click', () => run(true));

    panel.appendChild(textarea);
    panel.appendChild(oqEl('div', { class: 'oq-row' }, [showBtn, checkBtn]));
    setTimeout(() => { try { textarea.focus(); } catch (_) {} }, 50);
}

function renderOpenResult(panel, card, userAnswer, result, skipped) {
    panel.replaceChildren();
    panel.appendChild(oqEl('span', { class: 'oq-badge', text: 'Разбор ответа' }));
    panel.appendChild(oqEl('div', { class: 'oq-question', text: card.text }));

    const live = oqEl('div', { 'aria-live': 'polite' });
    panel.appendChild(live);

    let suggested = result.suggested_rating || 1;
    if (result.graded && !skipped) {
        live.appendChild(oqEl('div', { class: 'oq-note', text: `Совпало тезисов: ${result.matched} из ${result.total} (${result.percent}%)` }));
        const meter = oqEl('div', { class: 'oq-meter', role: 'img', 'aria-label': `Совпадение ${result.percent}%` }, [oqEl('span')]);
        meter.firstChild.style.width = `${result.percent}%`;
        live.appendChild(meter);

        const ul = oqEl('ul', { class: 'oq-points', style: 'margin-top:8px' });
        (result.points || []).forEach(p => {
            const cls = p.matched ? 'oq-point-ok' : (p.partial ? 'oq-point-part' : 'oq-point-miss');
            const mark = p.matched ? '✓' : (p.partial ? '≈' : '✗');
            const sr = p.matched ? 'есть' : (p.partial ? 'частично' : (p.negated ? 'сказано наоборот' : 'нет'));
            ul.appendChild(oqEl('li', { class: `oq-point ${cls}` }, [
                oqEl('span', { 'aria-hidden': 'true', text: mark }),
                oqEl('span', { text: p.text }),
                oqEl('span', { class: 'oq-note', style: 'margin-left:auto;white-space:nowrap', text: sr })
            ]));
        });
        panel.appendChild(ul);
    } else if (skipped) {
        suggested = 1;
        live.appendChild(oqEl('div', { class: 'oq-note', text: 'Ответ ниже. Прочитайте и оцените, насколько он был вам знаком.' }));
    } else if (result.offline) {
        live.appendChild(oqEl('div', { class: 'oq-note', text: 'Нет связи, автоматическая проверка недоступна. Сверьте свой ответ с эталоном и оцените сами.' }));
        if (userAnswer && userAnswer.trim()) {
            panel.appendChild(oqEl('div', { class: 'oq-note', text: 'Ваш ответ' }));
            panel.appendChild(oqEl('div', { class: 'oq-reference', text: userAnswer }));
        }
    } else {
        live.appendChild(oqEl('div', { class: 'oq-note', text: 'Для этого вопроса нет ключевых тезисов, автоматическая проверка невозможна. Оцените сами.' }));
    }

    if (result.reference) {
        panel.appendChild(oqEl('div', { class: 'oq-note', text: 'Эталонный ответ' }));
        panel.appendChild(oqEl('div', { class: 'oq-reference', text: result.reference }));
    } else {
        panel.appendChild(oqEl('div', { class: 'oq-note', text: 'Эталонного ответа нет: у этой карточки его не задали.' }));
    }

    panel.appendChild(oqEl('div', { class: 'oq-note', text: 'Оценку выбираете вы: программа сверяет слова и не понимает пересказ без общих слов.' }));
    const rate = oqEl('div', { class: 'oq-rate', role: 'group', 'aria-label': 'Оценка ответа' });
    OQ_RATINGS.forEach(({ r, label, hint }) => {
        const b = oqEl('button', { type: 'button', class: `oq-btn${r === suggested && result.graded ? ' oq-suggested' : ''}`,
            title: r === suggested && result.graded ? 'Рекомендуем' : hint }, [label]);
        b.addEventListener('click', () => oqFinish(r, result));
        rate.appendChild(b);
    });
    panel.appendChild(rate);
}

// ---------------------------------------------------------------------------
// Режим письменных вопросов (настройка): auto — изредка, exam — подготовка к экзамену, off — не предлагать
// ---------------------------------------------------------------------------
window.loadOpenMode = async function() {
    const sel = document.getElementById('open-mode-select');
    if (!sel) return;
    try {
        const res = await apiFetch('/api/open/settings');
        if (res.ok) sel.value = (await res.json()).mode || 'auto';
    } catch (_) {}
};

window.saveOpenMode = async function(mode) {
    try {
        const res = await apiFetch('/api/open/settings', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        showToast({ auto: 'Письменные вопросы: иногда.', exam: 'Подготовка к экзамену: письменных вопросов будет больше.', off: 'Письменные вопросы отключены.' }[mode] || 'Сохранено.', 'success');
    } catch (_) {
        showToast('Не удалось сохранить настройку. Проверьте связь.', 'error');
        window.loadOpenMode();
    }
};

window.addEventListener('load', () => { setTimeout(() => window.loadOpenMode && window.loadOpenMode(), 1800); });

// ============================================================================
// ПОДГОТОВКА К ЭКЗАМЕНУ ПО БИЛЕТАМ
// Список билетов + дата → сервер (ИИ один раз) находит билеты в графе книги и собирает
// эталоны из карточек → план по дням. Занятие ведёт тот же кот, scope=exam.
// ============================================================================

const examUi = { subject: '', data: null, view: '', pollTimer: null, previewTimer: null };

function examPlural(n, one, few, many) {
    return typeof pathRunPlural === 'function' ? pathRunPlural(n, one, few, many) : many;
}

// «Билет» для плана по книге и «вопрос» для плана из вопросов с ответами (data.by_questions). form: one | gen | many | pl;
// с заглавной буквы (One, Gen, Many, Pl) слово тоже с заглавной.
const EXAM_WORDS = {
    ticket:   { one: 'билет',  gen: 'билета',  many: 'билетов',  pl: 'билеты' },
    question: { one: 'вопрос', gen: 'вопроса', many: 'вопросов', pl: 'вопросы' }
};
function examWord(data, form) {
    const d = data === undefined ? examUi.data : data;
    const key = form.toLowerCase();
    const w = EXAM_WORDS[d && d.by_questions ? 'question' : 'ticket'][key];
    return key === form ? w : w[0].toUpperCase() + w.slice(1);
}
// «5 билетов» / «1 вопрос»
function examCount(data, n) {
    return `${n} ${examPlural(n, examWord(data, 'one'), examWord(data, 'gen'), examWord(data, 'many'))}`;
}

function examActiveSubject() {
    return typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : currentSubject;
}

function setExamCat(emo, text) {
    if (typeof setCatWidget === 'function') setCatWidget('exam-cat', 'exam-say', emo, text);
    const cat = document.getElementById('exam-cat');
    if (cat) cat.classList.remove('intro-cat');
}

function setExamButtons(primary, secondary, primaryEnabled = true) {
    const p = document.getElementById('exam-primary');
    const s = document.getElementById('exam-secondary');
    if (p) { p.textContent = primary; p.disabled = !primaryEnabled; }
    if (s) { s.textContent = secondary || ''; s.classList.toggle('hidden', !secondary); }
}

function showExamSection(name) {
    ['setup', 'review', 'sim', 'ticket'].forEach(v => {
        const el = document.getElementById(`exam-${v}`);
        if (el) el.classList.toggle('hidden', v !== name);
    });
}

// Состояние плана (используется и стартовым экраном)
window.loadExamOverview = async function(subject) {
    if (!subject || subject === 'all') return { active: false };
    try {
        // Короткая память: стартовый экран, окно экзамена и итоги шагов спрашивают одно и то же; при обрыве связи
        // остаётся последнее известное состояние (а не «экзамена нет»)
        const data = await apiGetJson(`/api/exam/${encodeURIComponent(subject)}`, { ttl: 20000 });
        examDeckNote(subject, data);
        return data;
    } catch (_) {
        return { active: false };
    }
};

// Что известно о пометках предмета: нужно фильтру «только отмеченные» в карточках и симуляторе
window.examDeckState = { subject: '', marks: { flash: 0, star: 0 } };
function examDeckNote(subject, data) {
    const m = (data && data.marks) || {};
    window.examDeckState = { subject, marks: { flash: m.flash || 0, star: m.star || 0 } };
}

const EXAM_MARK_SIGN = { flash: 'изменилось', star: 'важно' };

// Фильтр «только отмеченные»: '', 'flash', 'star' или 'flash,star'. Хранится на телефоне; прежний переключатель «только ⚡» читается как 'flash'
window.examMarksFilter = function(subject) {
    let v = '';
    try {
        v = localStorage.getItem('dg_marks_filter');
        if (v === null) v = localStorage.getItem('dg_only_changes') === '1' ? 'flash' : '';
    } catch (_) {}
    const st = window.examDeckState || {};
    if (!v || (subject && st.subject !== subject)) return '';
    // Если отмеченных нет вовсе, фильтр ничего не покажет: не применяем его
    return v.split(',').filter(m => EXAM_MARK_SIGN[m] && (st.marks || {})[m] > 0).join(',');
};

// Прежнее имя: включён ли какой-то фильтр
window.examOnlyChanges = function(subject) {
    return !!window.examMarksFilter(subject);
};

window.examMarksParam = function(subject) {
    const f = window.examMarksFilter(subject);
    return f ? `&marks=${encodeURIComponent(f)}` : '';
};

// Поставить или снять пометку карточки или билета: через очередь с client_id, при обрыве связи уйдёт сама
window.examSetMark = function(kind, id, mark, on) {
    return queueRequest(kind === 'ticket' ? `/api/exam/ticket/${id}/mark` : `/api/card/${id}/mark`, { mark, on });
};

window.openExamModal = async function() {
    const subject = examActiveSubject();
    // Предмета ещё нет (новый пользователь): окно открывается на настройке, предмет вводится там же
    examUi.subject = (!subject || subject === 'all') ? '' : subject;
    const modal = document.getElementById('exam-modal');
    if (modal) modal.classList.remove('hidden');
    triggerHaptic('light');
    showExamSection(null);
    if (!examUi.subject) return showExamSetup();
    setExamCat('think', 'Секунду, смотрю ваши билеты…');
    setExamButtons('…', 'Закрыть', false);
    renderExam(await loadExamOverview(examUi.subject));
};

window.closeExamModal = function() {
    clearTimeout(examUi.pollTimer);
    clearInterval(examSim.timer);
    const modal = document.getElementById('exam-modal');
    if (modal) modal.classList.add('hidden');
    if (typeof refreshPathRunButton === 'function') refreshPathRunButton();
};

function examModalOpen() {
    const modal = document.getElementById('exam-modal');
    return modal && !modal.classList.contains('hidden');
}

function renderExam(data) {
    clearTimeout(examUi.pollTimer);
    examUi.data = data;
    if (!data || !data.active) return showExamSetup();
    if (data.status === 'matching') return showExamWait(data);
    if (data.status === 'failed') return showExamFailed(data);
    return showExamReview(data);
}

// --- 1. Список билетов и дата ---
function showExamSetup(error = '') {
    examUi.view = 'setup';
    showExamSection('setup');
    const date = document.getElementById('exam-date');
    if (date) {
        const today = new Date();
        const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        date.min = iso(today);
        if (!date.value) date.value = iso(new Date(today.getTime() + 14 * 86400000));
    }
    const name = document.getElementById('exam-subject-name');
    if (name) {
        name.value = examUi.subject || name.value || '';
        if (!name._bound) {
            name._bound = true;
            name.addEventListener('input', () => {
                clearTimeout(examUi.previewTimer);
                examUi.previewTimer = setTimeout(previewExamTickets, 400);
            });
        }
    }
    const text = document.getElementById('exam-text');
    if (text && !text._bound) {
        text._bound = true;
        text.addEventListener('input', () => {
            clearTimeout(examUi.previewTimer);
            examUi.previewTimer = setTimeout(previewExamTickets, 400);
        });
    }
    showExamError(error);
    setExamCat('talk', 'Пришлите список вопросов или билетов и дату экзамена или зачёта. Если в предмете есть книга, я найду каждый вопрос в ней и соберу ответ из карточек. Если книги нет, пишите вопросы вместе с ответами: план и карточки соберу из них.');
    setExamButtons('Разобрать билеты', 'Отмена', !!(text && text.value.trim()));
}

function showExamError(message) {
    const el = document.getElementById('exam-error');
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('hidden', !message);
}

// Предмет из поля ввода (или текущий); пусто — не выбран
function examSubjectValue() {
    const el = document.getElementById('exam-subject-name');
    const v = el ? window.normalizeSubjectName(el.value) : '';
    return v || examUi.subject || '';
}

async function previewExamTickets() {
    const text = document.getElementById('exam-text');
    const out = document.getElementById('exam-count');
    const value = text ? text.value.trim() : '';
    const subject = examSubjectValue();
    setExamButtons('Разобрать билеты', 'Отмена', !!value && !!subject);
    if (!out || !value) return;
    try {
        const res = await apiFetch(`/api/exam/${encodeURIComponent(subject || 'new')}/preview`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: value })
        });
        if (!res.ok) return;
        const p = await res.json();
        let note = p.count
            ? `Вижу ${p.count} ${examPlural(p.count, 'вопрос', 'вопроса', 'вопросов')}${p.with_answers ? `, у ${p.with_answers} есть ваш ответ` : ''}.`
            : 'Пока не вижу ни одного вопроса. Пишите по вопросу на строку или вопрос и ответ под ним.';
        if (p.count && p.needs_book) note += ' Книги в этом предмете нет, а ответов под вопросами нет: загрузите конспект или учебник либо впишите ответы под вопросами.';
        else if (p.count && p.without_book) note += ' Книга не нужна: план и карточки соберу из ваших ответов.';
        else if (p.count && !p.with_answers) note += ' Ответы соберу из книги предмета.';
        out.textContent = note;
        setExamButtons('Разобрать билеты', 'Отмена', p.count > 0 && !p.needs_book && !!subject);
    } catch (_) { /* подсчёт не критичен */ }
}

async function submitExamPlan() {
    const date = document.getElementById('exam-date');
    const text = document.getElementById('exam-text');
    const subject = examSubjectValue();
    if (!subject || subject === 'all') return showExamError('Укажите предмет.');
    examUi.subject = subject;
    if (!date || !date.value) return showExamError('Укажите дату экзамена или зачёта.');
    if (!text || !text.value.trim()) return showExamError('Вставьте список вопросов или билетов.');
    setExamButtons('Отправляю…', 'Отмена', false);
    try {
        const res = await apiFetch(`/api/exam/${encodeURIComponent(examUi.subject)}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Билеты', exam_date: date.value, text: text.value })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            setExamButtons('Разобрать билеты', 'Отмена', true);
            return showExamError(body.detail || 'Не получилось сохранить билеты.');
        }
        triggerHaptic('success');
        text.value = '';
        await examSwitchToSubject(examUi.subject);
        renderExam(await loadExamOverview(examUi.subject));
    } catch (_) {
        setExamButtons('Разобрать билеты', 'Отмена', true);
        showExamError('Нет связи с сервером. Попробуйте ещё раз.');
    }
}

// Новый предмет появляется в списке и становится текущим
async function examSwitchToSubject(subject) {
    if (subject === currentSubject) return;
    try {
        if (typeof loadDynamicSubjects === 'function') await loadDynamicSubjects();
        const sel = document.getElementById('subject-selector');
        if (sel && [...sel.options].some(o => o.value === subject)) {
            sel.value = subject;
            if (sel.onchange) sel.onchange({ target: sel });
        }
    } catch (_) { /* предмет всё равно создан: его видно в списке после обновления */ }
}

// --- Разбор идёт в фоне ---
function showExamWait(data) {
    examUi.view = 'wait';
    showExamSection(null);
    const n = (data.tickets && data.tickets.total) || 0;
    setExamCat('think', `Читаю ${n} ${examPlural(n, 'билет', 'билета', 'билетов')} и ищу их в вашей книге. Обычно это меньше минуты — можно закрыть окно, я доделаю сам.`);
    setExamButtons('Разбираю…', 'Закрыть', false);
    examUi.pollTimer = setTimeout(async () => {
        if (!examModalOpen()) return;
        renderExam(await loadExamOverview(examUi.subject));
    }, 3000);
}

function showExamFailed(data) {
    examUi.view = 'failed';
    showExamSection(null);
    setExamCat('confused', `${data.error || 'Разбор не удался.'} Повторим?`);
    setExamButtons('Повторить', 'Новый список', true);
}

async function retryExamPlan() {
    setExamButtons('…', null, false);
    try {
        await apiFetch(`/api/exam/${encodeURIComponent(examUi.subject)}/retry`, { method: 'POST' });
    } catch (_) { /* покажем состояние ниже */ }
    renderExam(await loadExamOverview(examUi.subject));
}

// --- 2. Готовый план ---
const EXAM_TICKET_STATE = {
    strong:  { icon: 'verified',     cls: 'exam-st-strong',  label: 'закреплён' },
    answered:{ icon: 'edit_note',    cls: 'exam-st-answered', label: 'отвечен' },
    ready:   { icon: 'assignment',   cls: 'exam-st-ready',   label: 'готов к ответу' },
    waiting: { icon: 'schedule',     cls: 'exam-st-waiting', label: 'ждёт своих тем' },
    missing: { icon: 'help',         cls: 'exam-st-missing', label: 'нет в книге' },
    skipped: { icon: 'block',        cls: 'exam-st-skipped', label: 'пропущен' },
    postponed: { icon: 'pause_circle', cls: 'exam-st-postponed', label: 'отложен' }
};

// Подпись состояния: у вопросов без ответа нет «книги», им нужен ответ
function examStateLabel(st, data) {
    return st === EXAM_TICKET_STATE.missing && data && data.by_questions ? 'без ответа' : st.label;
}

function ticketState(t) {
    if (t.status === 'postponed') return 'postponed';
    if (t.status === 'missing') return 'missing';
    if (t.status === 'skipped') return 'skipped';
    if (t.strong) return 'strong';
    if (t.answered) return 'answered';
    return t.ready ? 'ready' : 'waiting';
}

function showExamReview(data) {
    examUi.view = 'review';
    showExamSection('review');
    const t = data.tickets || {};
    const d = data.days_left;
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set('exam-stat-days', d < 0 ? '—' : d);
    set('exam-stat-ready', `${t.strong || 0}/${t.ok || 0}`);
    set('exam-stat-today', data.today ? `${data.today.lessons}/${data.today.quota}` : '—');
    const newDate = document.getElementById('exam-new-date');
    if (newDate) newDate.value = data.exam_date;
    const fill = document.getElementById('exam-progress-fill');
    if (fill) fill.style.width = data.nodes && data.nodes.required ? `${Math.round(100 * data.nodes.done / data.nodes.required)}%` : '0%';

    let say;
    if (data.phase === 'past') {
        say = `Экзамен уже прошёл. Как всё прошло? Режим можно выключить — отвеченные ${examWord(data, 'pl')} останутся в повторениях.`;
    } else if (t.missing && data.by_questions) {
        say = `К ${t.missing} ${examPlural(t.missing, 'вопросу', 'вопросам', 'вопросам')} нет ответа — впишите его или пропустите: выдумывать ответ я не буду.`;
    } else if (t.missing) {
        say = `Нашёл в книге ${t.ok} из ${t.total}. Для ${t.missing} ${examPlural(t.missing, 'билета', 'билетов', 'билетов')} материала в книге нет — впишите свой эталон или пропустите, выдумывать ответ я не буду.`;
    } else {
        const q = data.today ? data.today.quota : 0;
        const dk = data.deck || {};
        // Есть план по дням: называем только билеты сегодняшнего дня, норму «тем в день» не добавляем (два числа расходились бы)
        const hasDay = !!(dk.today_tickets && dk.today_tickets.length);
        const lead = hasDay ? 'После' : (q ? `План: ${q} ${examPlural(q, 'тема', 'темы', 'тем')} в день, после` : 'Все нужные темы пройдены, после');
        const today = hasDay ? ` Сегодня ${examWord(data, 'pl')} ${examRanges(dk.today_tickets)} (день ${dk.day} из ${dk.days}).` : '';
        say = data.phase === 'drill'
            ? `До экзамена ${d} ${examPlural(d, 'день', 'дня', 'дней')} — время прогона: гоняем ${examWord(data, 'pl')}, начиная с самых шатких.`
            : `До экзамена ${d} ${examPlural(d, 'день', 'дня', 'дней')}. ${lead} каждой темы — её ${examWord(data, 'one')} письменно, последние 2 дня — прогон всех ${examWord(data, 'many')}.${today}`;
    }
    setExamCat(t.missing ? 'think' : 'happy', say);
    applyExamLabels(data);

    renderExamReadiness(data);
    renderExamDeck(data);
    renderExamMarks(data);
    renderExamEmergency(data);
    const simBtn = document.getElementById('exam-sim-btn');
    if (simBtn) simBtn.classList.toggle('hidden', data.phase === 'past' || !(data.tickets && data.tickets.ok));
    if (typeof refreshExamGroupButton === 'function') refreshExamGroupButton(data);
    renderExamMissing(data.items || []);
    renderExamList(data.items || []);
    setExamButtons(data.phase === 'past' ? 'Закрыть' : 'Начать подготовку', 'Выключить режим', true);
}

// Подписи плана, которые лежат в разметке: «билеты» или «вопросы», «нет в книге» или «без ответа»
function applyExamLabels(data) {
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const q = !!data.by_questions;
    set('exam-stat-ready-label', `${examWord(data, 'many')} закреплено`);
    set('exam-add-summary', `Добавить ${examWord(data, 'pl')} или сменить дату`);
    set('exam-add-btn', `Добавить ${examWord(data, 'pl')}`);
    const area = document.getElementById('exam-add-text');
    if (area) area.placeholder = q ? 'Новые вопросы с ответами: вопрос, под ним ответ; вопросы разделяйте пустой строкой' : 'Новые билеты — по одному на строку';
    set('exam-sim-btn', `Симулятор: вытянуть ${examWord(data, 'one')}`);
    set('exam-list-title', `Все ${examWord(data, 'pl')}`);
    set('exam-missing-title', q ? 'Без ответа' : 'Нет в книге');
    set('exam-missing-note', q ? 'К этим вопросам нет ответа. Впишите его под вопросом: тезисы и карточки появятся сразу. Или пропустите вопрос.'
        : 'Загрузите ещё один материал, где это есть, — недостающие билеты я найду заново. Или проверьте после загрузки вручную.');
    const re = document.getElementById('exam-rematch-btn');
    if (re) re.classList.toggle('hidden', q);
}

// --- Готовая колода: план на сегодня, «только отмеченные», что изменилось ---
function examRanges(nums) {
    const sorted = [...nums].sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < sorted.length; i++) {
        let j = i;
        while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
        parts.push(j - i >= 1 ? `${sorted[i]}–${sorted[j]}` : String(sorted[i]));
        i = j;
    }
    return parts.join(', ');
}
window.examRanges = examRanges;

// Фильтр «Только отмеченные»: один выбор на карточки, симулятор и список билетов
function renderExamMarks(data) {
    const seg = document.getElementById('exam-marks-filter');
    const m = data.marks || {};
    if (seg) {
        const cur = window.examMarksFilter(examUi.subject) || '';
        seg.querySelectorAll('button[data-value]').forEach(b => {
            const v = b.dataset.value;
            const need = v ? v.split(',') : [];
            b.disabled = need.some(k => !(m[k] > 0));
            b.classList.toggle('is-on', v === cur);
            b.setAttribute('aria-pressed', v === cur ? 'true' : 'false');
        });
    }
    const note = document.getElementById('exam-flash-note');
    if (note) {
        const r = (data.readiness || {}).marks || {};
        const parts = ['flash', 'star'].filter(k => m[k] > 0)
            .map(k => `${EXAM_MARK_SIGN[k][0].toUpperCase() + EXAM_MARK_SIGN[k].slice(1)}: ${examCount(data, m[k])}, готовность ${r[k] || 0}%`);
        note.textContent = parts.length
            ? `${parts.join('; ')}. Фильтр действует на карточки, симулятор и список ${examWord(data, 'many')}.`
            : `Отмечайте ${examWord(data, 'pl')} и карточки значками «изменилось» и «важно». Потом можно заниматься только отмеченным.`;
    }
}

function renderExamDeck(data) {
    const deck = data.deck;
    const planBox = document.getElementById('exam-deck');
    const flashBox = document.getElementById('exam-flash');
    if (planBox) planBox.classList.toggle('hidden', !deck || data.phase === 'past' || !((deck.today_tickets || []).length || deck.todo));
    if (flashBox) flashBox.classList.remove('hidden');
    const changesWrap = document.getElementById('exam-changes-wrap');
    if (changesWrap) changesWrap.classList.toggle('hidden', !(deck && (deck.changes || []).length));
    if (!deck) return;
    const byN = new Map((data.items || []).map(i => [i.n, i]));

    const day = document.getElementById('exam-deck-day');
    if (day) day.textContent = deck.day && deck.days ? `день ${deck.day} из ${deck.days}` : '';
    const todo = document.getElementById('exam-deck-todo');
    if (todo) todo.textContent = deck.todo || '';
    const chips = document.getElementById('exam-deck-today');
    if (chips) {
        chips.replaceChildren();
        (deck.today_tickets || []).forEach(n => {
            const item = byN.get(n);
            if (!item) return;
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'exam-chip' + ((item.marks || []).length ? ' flash' : '');
            b.innerHTML = `${n}${examMarkSigns(item)}`;
            b.setAttribute('aria-label', `${examWord(data, 'One')} ${n}`);
            b.onclick = () => examOpenTicket(item.id);
            chips.appendChild(b);
        });
    }

    const box = document.getElementById('exam-changes');
    if (box) {
        box.replaceChildren();
        const ticketsBy = new Map();
        (data.items || []).forEach(i => (i.changes || []).forEach(id => {
            if (!ticketsBy.has(id)) ticketsBy.set(id, []);
            ticketsBy.get(id).push(i.n);
        }));
        (deck.changes || []).forEach(ch => {
            const el = document.createElement('div');
            el.className = 'exam-change';
            const title = document.createElement('b');
            title.append(markPillEl('flash'), ' ' + ch.what);
            const before = document.createElement('div');
            before.className = 'before';
            before.textContent = 'Раньше: ' + ch.before;
            const now = document.createElement('div');
            now.textContent = 'Теперь: ' + ch.now;
            el.append(title, before, now);
            const ns = ticketsBy.get(ch.id);
            if (ns && ns.length) {
                const t = document.createElement('div');
                t.className = 'exam-note';
                t.textContent = `${examWord(data, 'Pl')}: ${examRanges(ns)}`;
                el.appendChild(t);
            }
            box.appendChild(el);
        });
    }
}

function examMarkSigns(item) {
    return ((item && item.marks) || []).map(k => markPillHTML(k)).join('');
}

window.examSetMarksFilter = function(value) {
    try { localStorage.setItem('dg_marks_filter', value || ''); } catch (_) {}
    triggerHaptic('light');
    if (examUi.data) {
        renderExamMarks(examUi.data);
        renderExamList(examUi.data.items || []);
        if (typeof refreshPathRunButton === 'function') refreshPathRunButton();
    }
};

// --- Билет по пунктам ---
async function examOpenTicket(id) {
    let d;
    try {
        d = await apiGetJson(`/api/exam/ticket/${id}`, { ttl: 60000 });
    } catch (_) {
        alert(`Нет связи: ${examWord(examUi.data, 'one')} откроется, когда сеть вернётся.`);
        return;
    }
    examUi.view = 'ticket';
    showExamSection('ticket');
    document.getElementById('exam-ticket-title').textContent = `${examWord(examUi.data, 'One')} ${d.n}. ${d.question}`;
    document.getElementById('exam-ticket-nodes').textContent = d.nodes && d.nodes.length ? `Тема: ${d.nodes.join(', ')}` : '';
    const ol = document.getElementById('exam-ticket-points');
    ol.replaceChildren();
    (d.points || []).forEach(p => {
        const li = document.createElement('li');
        li.textContent = p.text;
        ol.appendChild(li);
    });
    const box = document.getElementById('exam-ticket-changes');
    box.replaceChildren();
    (d.changes || []).forEach(ch => {
        const el = document.createElement('div');
        el.className = 'exam-change';
        const title = document.createElement('b');
        title.append(markPillEl('flash'), ' ' + ch.what);
        const before = document.createElement('div');
        before.className = 'before';
        before.textContent = 'Раньше: ' + ch.before;
        const now = document.createElement('div');
        now.textContent = 'Теперь: ' + ch.now;
        el.append(title, before, now);
        box.appendChild(el);
    });
    if (!(d.points || []).length) {
        const li = document.createElement('li');
        li.textContent = d.reference || (examUi.data && examUi.data.by_questions ? 'Тезисов пока нет: впишите ответ на этот вопрос в разделе «Без ответа».' : 'Тезисов пока нет: для этого билета нужен эталон (впишите его в списке билетов).');
        ol.appendChild(li);
    }
    renderExamTicketMarks(d);
    setExamCat(d.flash ? 'think' : 'talk', d.flash
        ? `В этом ${examUi.data && examUi.data.by_questions ? 'вопросе' : 'билете'} есть изменения: скажите на ответе, что раньше было иначе.`
        : `Ответ по пунктам: назовите каждый пункт своими словами. Отметьте ${examWord(examUi.data, 'one')}, если к нему стоит вернуться.`);
    setExamButtons('К плану', null, true);
}
window.examOpenTicket = examOpenTicket;

function renderExamTicketMarks(d) {
    const box = document.getElementById('exam-ticket-marks');
    if (!box) return;
    box.replaceChildren();
    ['flash', 'star'].forEach(k => {
        const has = (d.marks || []).includes(k);
        const b = markPillEl(k, { tag: 'button', label: true, on: has });
        b.onclick = () => {
            const on = !(d.marks || []).includes(k);
            d.marks = on ? [...(d.marks || []), k] : (d.marks || []).filter(x => x !== k);
            if (examUi.data) {
                const item = (examUi.data.items || []).find(i => i.id === d.id);
                if (item) item.marks = [...d.marks];
            }
            triggerHaptic('light');
            renderExamTicketMarks(d);
            window.examSetMark('ticket', d.id, k, on);
        };
        box.appendChild(b);
    });
}

// --- Добавить билеты и сменить дату экзамена ---
window.examAddTickets = async function() {
    const area = document.getElementById('exam-add-text');
    const note = document.getElementById('exam-add-note');
    const text = area ? area.value.trim() : '';
    if (!text) return;
    try {
        const res = await apiFetch(`/api/exam/${encodeURIComponent(examUi.subject)}/tickets`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) { if (note) note.textContent = body.detail || 'Не получилось добавить.'; return; }
        area.value = '';
        const byQ = !!(examUi.data && examUi.data.by_questions);
        if (note) note.textContent = body.added ? (byQ ? `Добавлено вопросов: ${body.added}. План по дням пересобран.` : `Добавлено билетов: ${body.added}. Разбираю их, план по дням пересоберётся.`) : `Все эти ${examWord(examUi.data, 'pl')} уже есть в списке.`;
        if (byQ) { renderExam(await loadExamOverview(examUi.subject)); return; }
        const reload = async () => { if (examModalOpen() && examUi.view === 'review') renderExam(await loadExamOverview(examUi.subject)); };
        setTimeout(reload, 5000);
        setTimeout(reload, 15000);
    } catch (_) {
        if (note) note.textContent = 'Нет связи с сервером. Попробуйте ещё раз.';
    }
};

window.examChangeDate = async function() {
    const input = document.getElementById('exam-new-date');
    const note = document.getElementById('exam-add-note');
    if (!input || !input.value) return;
    try {
        const res = await apiFetch(`/api/exam/${encodeURIComponent(examUi.subject)}/date`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ exam_date: input.value })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) { if (note) note.textContent = body.detail || 'Не получилось сменить дату.'; return; }
        renderExam(await loadExamOverview(examUi.subject));
    } catch (_) {
        if (note) note.textContent = 'Нет связи с сервером. Попробуйте ещё раз.';
    }
};

// --- Готовность и прогноз ---
function renderExamReadiness(data) {
    const box = document.getElementById('exam-readiness');
    if (!box) return;
    const r = data.readiness;
    box.classList.toggle('hidden', !r || data.phase === 'past');
    if (!r) return;
    const num = document.getElementById('exam-readiness-num');
    const note = document.getElementById('exam-forecast');
    if (num) num.textContent = `${r.percent}%`;
    if (!note) return;
    if (data.phase === 'drill') {
        note.textContent = `Идёт прогон ${examWord(data, 'many')}: закрепляйте самые шаткие, новые темы уже не успеть.`;
    } else if (r.will_make_it) {
        note.textContent = `При нынешнем темпе успеете пройти все нужные темы: все ${examCount(data, r.tickets_total)} будут закрыты до прогона.`;
    } else {
        note.textContent = `При нынешнем темпе (${r.pace} тем в день) успеете закрыть ${r.tickets_closable} из ${r.tickets_total} ${examWord(data, 'many')}. Чтобы успеть всё, нужно ${r.needed_pace} тем в день.`;
    }
}

// --- Аварийный режим: если всё не успевается, отложить билеты, которые закрываются слишком дорого ---
function renderExamEmergency(data) {
    const box = document.getElementById('exam-emergency');
    if (!box) return;
    const e = data.emergency || {};
    const show = (e.needed && e.postpone > 0) || e.postponed_now > 0;
    box.classList.toggle('hidden', !show);
    if (!show) return;
    const text = document.getElementById('exam-emergency-text');
    const apply = document.getElementById('exam-emergency-apply');
    const undo = document.getElementById('exam-emergency-undo');
    const left = data.nodes ? data.nodes.required - data.nodes.done : 0;
    if (text) {
        text.textContent = e.needed && e.postpone > 0
            ? `Новых тем ${left}, а до прогона успеть можно около ${e.capacity}. Предлагаю отложить ${examCount(data, e.postpone)}: остальные закрываются заметно меньшим числом тем.`
            : `Отложено ${examWord(data, 'many')}: ${e.postponed_now}. Они вне плана и вне расчёта готовности; вернуть можно в любой момент.`;
    }
    if (apply) apply.classList.toggle('hidden', !(e.needed && e.postpone > 0));
    if (undo) undo.classList.toggle('hidden', !(e.postponed_now > 0));
}

window.examEmergency = async function(action) {
    if (action === 'apply' && !confirm(`Отложить часть ${examWord(examUi.data, 'many')}? Их можно вернуть позже, отвеченные остаются в повторениях.`)) return;
    try {
        const res = await apiFetch(`/api/exam/${encodeURIComponent(examUi.subject)}/emergency/${action}`, { method: 'POST' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        triggerHaptic('medium');
    } catch (_) {
        alert('Не получилось. Проверьте связь и попробуйте ещё раз.');
        return;
    }
    renderExam(await loadExamOverview(examUi.subject));
};

// --- Повторный поиск билетов «нет в книге» после добавления материала ---
window.examRematch = async function() {
    try {
        const res = await apiFetch(`/api/exam/${encodeURIComponent(examUi.subject)}/rematch`, { method: 'POST' });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) { alert(body.detail || 'Не получилось.'); return; }
        setExamCat('think', 'Ищу недостающие билеты в обновлённой книге. Это меньше минуты.');
        const reload = async () => { if (examModalOpen() && examUi.view === 'review') renderExam(await loadExamOverview(examUi.subject)); };
        setTimeout(reload, 6000);
        setTimeout(reload, 15000);
    } catch (_) {
        alert('Нет связи с сервером.');
    }
};

// --- Список билетов из файла или с фото ---
function appendExamText(text) {
    const area = document.getElementById('exam-text');
    if (!area || !text) return;
    area.value = area.value.trim() ? `${area.value.trim()}\n${text}` : text;
    area.dispatchEvent(new Event('input'));
}

window.examLoadFile = async function(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    showExamError('');
    const note = document.getElementById('exam-count');
    if (note) note.textContent = 'Читаю файл…';
    try {
        const fd = new FormData();
        fd.append('file', file);
        const res = await apiFetch('/api/exam/extract', { method: 'POST', body: fd });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return showExamError(body.detail || 'Не получилось прочитать файл.');
        appendExamText(body.text);
    } catch (_) {
        showExamError('Нет связи с сервером. Попробуйте ещё раз.');
    }
};

window.examLoadPhoto = async function(event) {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    if (!files.length) return;
    showExamError('');
    const note = document.getElementById('exam-count');
    try {
        const text = await window.ocrImagesToText(files, msg => { if (note) note.textContent = msg; });
        if (!text.trim()) return showExamError('На фото не нашёлся читаемый текст. Сфотографируйте список прямо и при хорошем свете.');
        appendExamText(text);
    } catch (e) {
        showExamError(`Не получилось распознать фото: ${e.message}`);
    }
};

// --- Симулятор экзамена ---
const examSim = { ticketId: 0, timer: null, deadline: 0, seen: [], submitted: false };

function examSimTick() {
    const el = document.getElementById('exam-sim-timer');
    if (!el) return;
    const left = Math.round((examSim.deadline - Date.now()) / 1000);
    const abs = Math.abs(left);
    el.textContent = `${left < 0 ? '−' : ''}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
    el.classList.toggle('over', left < 0);
}

window.examSimStart = async function() {
    clearInterval(examSim.timer);
    let draw;
    try {
        const res = await apiFetch(`/api/exam/${encodeURIComponent(examUi.subject)}/simulator/draw?exclude=${examSim.seen.join(',')}${window.examMarksParam(examUi.subject)}`);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) { alert(body.detail || `Не вытянулся ${examWord(examUi.data, 'one')}.`); return; }
        draw = body;
    } catch (_) {
        alert('Нет сети. Симулятор откроется, когда связь вернётся.');
        return;
    }
    examUi.view = 'sim';
    showExamSection('sim');
    examSim.ticketId = draw.ticket_id;
    examSim.aiCheck = !!draw.ai_check;       // ИИ-оценка по смыслу включается на сервере (AI_CHECK_ENABLED); по умолчанию выключена
    examSim.submitted = false;
    examSim.seen.push(draw.ticket_id);
    if (examSim.seen.length >= draw.pool) examSim.seen = [draw.ticket_id];
    examSim.deadline = Date.now() + draw.seconds * 1000;
    document.getElementById('exam-sim-question').textContent = `${examWord(examUi.data, 'One')} ${draw.n}. ${draw.question}`;
    const area = document.getElementById('exam-sim-answer');
    area.value = '';
    area.disabled = false;
    document.getElementById('exam-sim-result').classList.add('hidden');
    examSimTick();
    examSim.timer = setInterval(examSimTick, 1000);
    setExamCat('think', `Как на экзамене: ${Math.round(draw.seconds / 60)} минут на ${examWord(examUi.data, 'one')}. Пишите ответ своими словами, потом я сверю его с тезисами ${examUi.data && examUi.data.by_questions ? 'из вашего ответа' : 'из вашей книги'}.`);
    setExamButtons('Сдать ответ', 'Закончить', true);
};

async function examSimSubmit() {
    const area = document.getElementById('exam-sim-answer');
    clearInterval(examSim.timer);
    setExamButtons('Проверяю…', null, false);
    try {
        const res = await apiFetch(`/api/exam/ticket/${examSim.ticketId}/simulate`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: area.value })
        });
        const r = await res.json();
        if (!res.ok) throw new Error(r.detail || `HTTP ${res.status}`);
        examSim.submitted = true;
        area.disabled = true;
        renderExamSimResult(r);
        triggerHaptic(r.percent >= 70 ? 'success' : 'light');
        setExamButtons(`Ещё ${examWord(examUi.data, 'one')}`, 'Закончить', true);
    } catch (e) {
        setExamButtons('Сдать ответ', 'Закончить', true);
        alert(`Не получилось проверить: ${e.message}`);
    }
}

function renderExamSimResult(r) {
    const box = document.getElementById('exam-sim-result');
    box.replaceChildren();
    const head = document.createElement('p');
    head.className = 'text-sm font-bold';
    head.textContent = r.graded ? `Совпало с эталоном на ${r.percent}%: названо ${r.matched} из ${r.total} тезисов.` : `У этого ${examUi.data && examUi.data.by_questions ? 'вопроса' : 'билета'} нет тезисов для проверки, сравните ответ с эталоном сами.`;
    box.appendChild(head);
    const block = (title, items, cls) => {
        if (!items || !items.length) return;
        const h = document.createElement('p');
        h.className = `exam-note ${cls}`;
        h.textContent = title;
        const ul = document.createElement('ul');
        ul.className = 'exam-sim-list';
        items.forEach(t => { const li = document.createElement('li'); li.textContent = t; ul.appendChild(li); });
        box.append(h, ul);
    };
    block('Названо:', r.hit, 'exam-sim-hit');
    block('Названо не до конца:', r.partial, '');
    block('Упущено:', r.missed, 'exam-sim-miss');
    if (examSim.aiCheck) {
        const ai = document.createElement('button');
        ai.type = 'button';
        ai.className = 'oq-btn';
        ai.textContent = 'Оценить по смыслу (ИИ)';
        ai.title = 'Платная возможность: ИИ сверит ответ с тезисами по смыслу, а не по словам';
        ai.onclick = () => examSimAiCheck(ai);
        box.appendChild(ai);
    }
    box.classList.remove('hidden');
}

// ИИ-оценка по смыслу: платный тариф, месячная квота
async function examSimAiCheck(btn) {
    btn.disabled = true;
    btn.textContent = 'Оцениваю…';
    try {
        const res = await apiFetch(`/api/exam/ticket/${examSim.ticketId}/ai-check`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ answer: document.getElementById('exam-sim-answer').value })
        });
        const r = await res.json().catch(() => ({}));
        if (!res.ok) {
            alert(typeof apiErrorText === 'function' ? apiErrorText(r, 'Не получилось оценить.') : (r.detail || 'Не получилось оценить.'));
            btn.disabled = false;
            btn.textContent = 'Оценить по смыслу (ИИ)';
            return;
        }
        const box = document.getElementById('exam-sim-result');
        btn.remove();
        const wrap = document.createElement('div');
        wrap.className = 'exam-card';
        const head = document.createElement('p');
        head.className = 'text-sm font-bold';
        head.textContent = `По смыслу: ${r.score}%`;
        wrap.appendChild(head);
        const add = (title, items, cls) => {
            if (!items || !items.length) return;
            const h = document.createElement('p');
            h.className = `exam-note ${cls}`;
            h.textContent = title;
            const ul = document.createElement('ul');
            ul.className = 'exam-sim-list';
            items.forEach(t => { const li = document.createElement('li'); li.textContent = t; ul.appendChild(li); });
            wrap.append(h, ul);
        };
        add('Сказано верно:', r.covered, 'exam-sim-hit');
        add('Сказано не до конца:', r.partial, '');
        add('Упущено:', r.missed, 'exam-sim-miss');
        add('Неверно:', r.wrong, 'exam-sim-miss');
        if (r.advice) {
            const adv = document.createElement('p');
            adv.className = 'exam-note';
            adv.textContent = r.advice;
            wrap.appendChild(adv);
        }
        if (r.checks_left !== null && r.checks_left !== undefined) {
            const left = document.createElement('p');
            left.className = 'exam-note';
            left.textContent = `ИИ-оценок осталось в этом месяце: ${r.checks_left}.`;
            wrap.appendChild(left);
        }
        box.appendChild(wrap);
    } catch (_) {
        alert('Нет связи с сервером.');
        btn.disabled = false;
        btn.textContent = 'Оценить по смыслу (ИИ)';
    }
}

function examSimClose() {
    clearInterval(examSim.timer);
    examUi.view = 'review';
    showExamSection('review');
    setExamButtons('Начать подготовку', 'Выключить режим', true);
    loadExamOverview(examUi.subject).then(renderExam);
}

function renderExamMissing(items) {
    const wrap = document.getElementById('exam-missing-wrap');
    const box = document.getElementById('exam-missing');
    if (!wrap || !box) return;
    const missing = items.filter(x => x.status === 'missing');
    wrap.classList.toggle('hidden', !missing.length);
    box.replaceChildren();
    missing.forEach(item => {
        const el = document.createElement('div');
        el.className = 'exam-missing-item';
        const q = document.createElement('p');
        q.className = 'exam-missing-q';
        q.textContent = `${item.n}. ${item.question}`;
        const area = document.createElement('textarea');
        area.className = 'oq-modal-field select-text';
        area.rows = 3;
        area.maxLength = 3000;
        area.placeholder = '- первый тезис / как ещё можно сказать\n- второй тезис';
        const row = document.createElement('div');
        row.className = 'oq-row';
        const skip = document.createElement('button');
        skip.type = 'button';
        skip.className = 'oq-btn';
        skip.textContent = 'Пропустить';
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'oq-btn oq-btn-primary';
        save.textContent = 'Сохранить';
        save.disabled = true;
        area.addEventListener('input', () => { save.disabled = !area.value.trim(); });
        skip.onclick = () => examTicketAction(item.id, 'skip', null, [skip, save]);
        save.onclick = () => examTicketAction(item.id, 'answer', area.value, [skip, save]);
        row.append(skip, save);
        el.append(q, area, row);
        box.appendChild(el);
    });
}

async function examTicketAction(id, action, answer, buttons) {
    buttons.forEach(b => { b.disabled = true; });
    try {
        const res = await apiFetch(`/api/exam/ticket/${id}/${action}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: action === 'answer' ? JSON.stringify({ answer }) : '{}'
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        triggerHaptic(action === 'answer' ? 'success' : 'light');
    } catch (_) {
        buttons.forEach(b => { b.disabled = false; });
        return;
    }
    renderExam(await loadExamOverview(examUi.subject));
}

function renderExamList(items) {
    const list = document.getElementById('exam-list');
    if (!list) return;
    list.replaceChildren();
    const only = window.examMarksFilter(examUi.subject).split(',').filter(Boolean);
    items.filter(item => !only.length || only.some(k => (item.marks || []).includes(k))).forEach(item => {
        const st = EXAM_TICKET_STATE[ticketState(item)];
        const li = document.createElement('li');
        li.className = 'exam-item' + (item.today ? ' today' : '');
        li.tabIndex = 0;
        li.setAttribute('role', 'button');
        li.onclick = () => examOpenTicket(item.id);
        li.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); examOpenTicket(item.id); } };
        const icon = document.createElement('span');
        icon.className = `material-symbols-outlined exam-item-icon ${st.cls}`;
        icon.textContent = st.icon;
        icon.title = examStateLabel(st, examUi.data);
        const body = document.createElement('div');
        body.className = 'exam-item-body';
        const q = document.createElement('span');
        q.className = 'exam-item-q';
        q.textContent = `${item.n}. ${item.question}`;
        (item.marks || []).forEach(k => {
            q.append(' ', markPillEl(k));
        });
        if (item.status === 'pending') {
            const wait = document.createElement('span');
            wait.className = 'exam-note';
            wait.textContent = ' · разбираю';
            q.appendChild(wait);
        }
        const meta = document.createElement('span');
        meta.className = 'exam-item-meta';
        const stLabel = examStateLabel(st, examUi.data);
        meta.textContent = item.nodes && item.nodes.length ? `${stLabel} · ${item.nodes.join(', ')}` : stLabel;
        body.append(q, meta);
        li.append(icon, body);
        list.appendChild(li);
    });
}

// --- Кнопки ---
window.examPrimary = function() {
    if (examUi.view === 'ticket') return examBackToReview();
    if (examUi.view === 'sim') return examSim.submitted ? window.examSimStart() : examSimSubmit();
    if (examUi.view === 'setup') return submitExamPlan();
    if (examUi.view === 'failed') return retryExamPlan();
    if (examUi.view === 'review') {
        const subject = examUi.subject;
        const past = examUi.data && examUi.data.phase === 'past';
        closeExamModal();
        if (!past) window.pathRun.start(subject, { scope: 'exam' });
    }
};

function examBackToReview() {
    if (examUi.data) renderExam(examUi.data);
    else loadExamOverview(examUi.subject).then(renderExam);
}

window.examSecondary = async function() {
    if (examUi.view === 'sim') return examSimClose();
    if (examUi.view === 'failed') return showExamSetup();
    if (examUi.view === 'review') {
        if (!confirm(`Выключить режим экзамена? Отвеченные ${examWord(examUi.data, 'pl')} останутся в повторениях.`)) return;
        try {
            await apiFetch(`/api/exam/${encodeURIComponent(examUi.subject)}/off`, { method: 'POST' });
        } catch (_) { /* закроем всё равно */ }
        triggerHaptic('medium');
    }
    closeExamModal();
};
// ============================================================================
// ГОТОВЫЕ КОЛОДЫ: список колод из data/decks/ и загрузка себе (темы, уроки, карточки, билеты) — без ИИ.
// ============================================================================

function deckCount(n, one, few, many) {
    const m10 = n % 10, m100 = n % 100;
    const w = m10 === 1 && m100 !== 11 ? one : (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many);
    return `${n} ${w}`;
}
const deckTopics = n => deckCount(n, 'тема', 'темы', 'тем');
const deckCards = n => deckCount(n, 'карточка', 'карточки', 'карточек');
const deckTickets = n => deckCount(n, 'билет', 'билета', 'билетов');

function readyDeckDefaultDate(days) {
    const d = new Date();
    d.setDate(d.getDate() + (Number(days) || 7));
    return d.toISOString().slice(0, 10);
}

window.loadReadyDecks = async function() {
    const block = document.getElementById('ready-decks-block');
    const list = document.getElementById('ready-decks-list');
    if (!block || !list) return;
    try {
        const res = await apiFetch('/api/decks');
        if (!res.ok) return;
        const decks = (await res.json()).decks || [];
        list.innerHTML = '';
        decks.forEach(d => list.appendChild(renderReadyDeck(d)));
    } catch (_) {}
    block.classList.remove('hidden');    // загрузка своей колоды доступна и без готовых
    renderDeckUpload();
};

// ---------------------------------------------------------------------------
// Своя колода: JSON, Anki (.apkg), текст (.txt/.tsv/.csv). Сначала предпросмотр, потом загрузка.
// ---------------------------------------------------------------------------
const DECK_BTN_CLASS = 'flex-1 flex items-center justify-center gap-2 border border-neutral-300 dark:border-neutral-700 rounded-xl py-2 text-[11px] font-mono font-bold uppercase tracking-wide text-primary hover:bg-neutral-100 dark:hover:bg-neutral-900 transition-colors';

function renderDeckUpload() {
    const box = document.getElementById('deck-upload-box');
    if (!box || box.dataset.ready) return;
    box.dataset.ready = '1';
    const input = oqEl('input', { type: 'file', accept: '.json,.apkg,.txt,.tsv,.csv', class: 'hidden' });
    const pick = oqEl('button', { type: 'button', class: DECK_BTN_CLASS, text: 'Загрузить свою колоду' });
    const tpl = oqEl('button', { type: 'button', class: DECK_BTN_CLASS, text: 'Скачать пример' });
    const preview = oqEl('div', { class: 'flex flex-col gap-2' });
    pick.addEventListener('click', () => input.click());
    tpl.addEventListener('click', downloadDeckTemplate);
    input.addEventListener('change', () => {
        const file = input.files && input.files[0];
        input.value = '';
        if (file) previewDeckFile(file, preview);
    });
    box.append(
        oqEl('p', { class: 'text-[10px] leading-relaxed text-neutral-500',
            text: 'Своя колода без ИИ: файл JSON, экспорт Anki (.apkg) или текст (.txt, .tsv, .csv: вопрос и ответ через табуляцию).' }),
        oqEl('div', { class: 'flex gap-2' }, [pick, tpl]), input, preview);
}

async function downloadDeckTemplate() {
    try {
        const res = await apiFetch('/api/decks/template');
        if (!res.ok) throw new Error('Не удалось получить пример.');
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = 'data_grinder_deck_template.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
        showToast(e.message || 'Не удалось скачать пример. Проверьте связь.', 'error');
    }
}

async function postDeckFile(file, query) {
    const form = new FormData();
    form.append('file', file);
    const res = await apiFetch(`/api/decks/upload?${query}`, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) });
    return { res, data: await res.json().catch(() => ({})) };
}

async function previewDeckFile(file, box) {
    box.innerHTML = '';
    box.appendChild(oqEl('div', { class: 'text-[10px] text-neutral-500', text: 'Проверяю файл…' }));
    try {
        const { res, data } = await postDeckFile(file, 'commit=false');
        if (!res.ok) throw new Error(oqErrorText(data, 'Не удалось прочитать колоду.'));
        renderDeckPreview(file, data, box);
    } catch (e) {
        box.innerHTML = '';
        box.appendChild(oqEl('div', { class: 'text-[11px] text-red-500 whitespace-pre-line', text: e.message || 'Не удалось прочитать колоду.' }));
    }
}

function renderDeckPreview(file, p, box) {
    box.innerHTML = '';
    const lines = [`${p.title}: ${deckTopics(p.topics)}, ${deckCards(p.cards)}`];
    if (p.cards_with_options < p.cards) lines.push('Без вариантов ответа карточки пойдут в режиме «показать ответ и оценить себя».');
    if (p.already_imported) lines.push('Эта колода уже загружена: повторная загрузка заменит её, а прогресс по совпадающим карточкам и пройденным урокам сохранится.');
    box.appendChild(oqEl('div', { class: 'text-[11px] text-neutral-900 dark:text-neutral-100 whitespace-pre-line', text: lines.join('\n') }));
    (p.first_cards || []).forEach(c => box.appendChild(oqEl('div', { class: 'text-[10px] text-neutral-500', text: `${c.q} → ${c.a}` })));
    if (p.problems_total) {
        box.appendChild(oqEl('div', { class: 'text-[10px] text-amber-600 whitespace-pre-line',
            text: `Пропущено: ${p.problems_total}\n` + p.problems.slice(0, 5).join('\n') }));
    }
    let dateInput = null;
    if (p.tickets > 0) {
        dateInput = oqEl('input', { type: 'date', value: readyDeckDefaultDate(7), min: new Date().toISOString().slice(0, 10),
            class: 'bg-surface-container border border-neutral-300 dark:border-neutral-700 rounded-xl py-2 px-2.5 text-xs text-neutral-900 dark:text-neutral-100',
            'aria-label': 'Дата экзамена' });
        box.appendChild(oqEl('label', { class: 'flex items-center gap-2 text-[10px] text-neutral-500' }, [`Экзамен (${p.tickets} билетов)`, dateInput]));
    }
    const ok = oqEl('button', { type: 'button', class: DECK_BTN_CLASS, text: p.already_imported ? 'Заменить' : 'Загрузить' });
    const cancel = oqEl('button', { type: 'button', class: DECK_BTN_CLASS, text: 'Отмена' });
    cancel.addEventListener('click', () => { box.innerHTML = ''; });
    ok.addEventListener('click', () => commitDeckFile(file, p, dateInput ? dateInput.value : '', ok, box));
    box.appendChild(oqEl('div', { class: 'flex gap-2' }, [ok, cancel]));
}

async function commitDeckFile(file, p, examDate, btn, box) {
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Загружаю…';
    try {
        let query = 'commit=true';
        if (p.already_imported) query += '&replace=true';
        if (examDate) query += `&exam_date=${encodeURIComponent(examDate)}`;
        const { res, data } = await postDeckFile(file, query);
        if (!res.ok) throw new Error(oqErrorText(data, 'Не удалось загрузить колоду.'));
        box.innerHTML = '';
        if (typeof apiInvalidate === 'function') apiInvalidate();
        showToast(`Колода загружена: ${deckTopics(data.nodes)}, ${deckCards(data.cards)}. Нажмите «Начать».`, 'success');
        if (typeof openReadySubject === 'function') await openReadySubject(data.subject);
        else if (typeof loadDynamicSubjects === 'function') await loadDynamicSubjects();
        if (typeof updateGlobalBadges === 'function') updateGlobalBadges();
    } catch (e) {
        showToast(e.message || 'Не удалось загрузить колоду. Проверьте связь.', 'error');
        btn.disabled = false;
        btn.textContent = label;
    }
}

function renderReadyDeck(d) {
    const dateInput = oqEl('input', {
        type: 'date', value: readyDeckDefaultDate(d.exam_days), min: new Date().toISOString().slice(0, 10),
        class: 'bg-surface-container border border-neutral-300 dark:border-neutral-700 rounded-xl py-2 px-2.5 text-xs text-neutral-900 dark:text-neutral-100',
        'aria-label': 'Дата экзамена',
    });
    const btn = oqEl('button', {
        type: 'button',
        class: 'flex-1 flex items-center justify-center gap-2 border border-neutral-300 dark:border-neutral-700 rounded-xl py-2 text-[11px] font-mono font-bold uppercase tracking-wide text-primary hover:bg-neutral-100 dark:hover:bg-neutral-900 transition-colors',
        text: 'Загрузить',
    });
    btn.addEventListener('click', () => importReadyDeck(d, dateInput.value, btn));
    return oqEl('div', { class: 'flex flex-col gap-1.5' }, [
        oqEl('div', { class: 'text-xs font-medium text-neutral-900 dark:text-neutral-100', text: d.title || d.id }),
        oqEl('div', { class: 'text-[10px] text-neutral-500', text: `${deckTopics(d.topics)} · ${deckCards(d.cards)} · ${deckTickets(d.tickets)}` }),
        oqEl('label', { class: 'flex items-center gap-2 text-[10px] text-neutral-500' }, ['Экзамен', dateInput]),
        oqEl('div', { class: 'flex gap-2' }, [btn]),
    ]);
}

// После обрыва связи: есть ли уже готовый план этой колоды (тогда предмет возвращается, иначе пусто)
async function readyDeckAlreadyLoaded(d) {
    if (!d.subject) return '';
    try {
        const plan = await apiGetJson(`/api/exam/${encodeURIComponent(d.subject)}`, { ttl: 0, stale: false });
        return plan && plan.active && plan.status === 'ready' ? d.subject.toLowerCase() : '';
    } catch (_) { return ''; }
}

async function importReadyDeck(d, examDate, btn, replace = false) {
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Загружаю…';
    try {
        // Загрузка колоды дольше обычного запроса (сотни карточек): ждём до минуты
        const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ exam_date: examDate || null, replace }) };
        if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(60000);
        let res;
        try {
            res = await apiFetch(`/api/decks/${encodeURIComponent(d.id)}/import`, opts);
        } catch (netErr) {
            // Ответ мог потеряться, когда колода уже загрузилась: повторять загрузку нельзя (она спросит о замене)
            const loaded = await readyDeckAlreadyLoaded(d);
            if (!loaded) throw netErr;
            showToast('Колода уже загружена. Нажмите «Начать».', 'success');
            if (typeof openReadySubject === 'function') await openReadySubject(loaded);
            return;
        }
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && !replace) {
            if (confirm('Эта колода уже загружена. Загрузить заново? Прогресс по совпадающим карточкам и пройденным урокам сохранится; новые карточки начнутся с нуля, убранные из колоды удалятся.')) {
                btn.disabled = false;
                btn.textContent = label;
                return importReadyDeck(d, examDate, btn, true);
            }
            return;
        }
        if (!res.ok) throw new Error(oqErrorText(data, 'Не удалось загрузить колоду.'));
        if (typeof apiInvalidate === 'function') apiInvalidate();
        showToast(`Колода загружена: ${deckTopics(data.nodes)}, ${deckCards(data.cards)}, ${deckTickets(data.tickets)}. Нажмите «Начать».`, 'success');
        // Сразу на стартовый экран предмета: дальше одна кнопка «Начать» ведёт по плану (урок, карточки, билеты)
        if (typeof openReadySubject === 'function') await openReadySubject(data.subject);
        else if (typeof loadDynamicSubjects === 'function') await loadDynamicSubjects();
        if (typeof updateGlobalBadges === 'function') updateGlobalBadges();
    } catch (e) {
        showToast(e.message || 'Не удалось загрузить колоду. Проверьте связь.', 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = label;
    }
}

window.addEventListener('load', () => { setTimeout(() => window.loadReadyDecks && window.loadReadyDecks(), 2000); });
// ============================================================================
// УЧЕБНАЯ ГРУППА: строка с местом на главном экране, таблица рейтинга, приглашение, выход.
// Очки считает сервер (app/services/study_groups.py); здесь только показ.
// ============================================================================

const groupUi = { subject: '', data: null };

function groupPlural(n, one, few, many) {
    return typeof pathRunPlural === 'function' ? pathRunPlural(n, one, few, many) : many;
}

// «3-е место», «до 2-го»
const groupPlace = n => `${n}-е место`;
const groupPlaceGen = n => `${n}-го`;

async function fetchGroup(subject, opts = {}) {
    try {
        return await apiGetJson(`/api/groups/${encodeURIComponent(subject)}`, { ttl: opts.ttl ?? 15000 });
    } catch (_) {
        return null;      // нет группы (404), нет сети или сбой: строку просто не показываем
    }
}

// --- Строка под кнопкой «Начать» ---
window.refreshStarterGroup = async function(subject) {
    const el = document.getElementById('starter-group');
    const text = document.getElementById('starter-group-text');
    if (!el || !text) return;
    el.classList.add('hidden');
    if (!subject || subject === 'all') return;
    const data = await fetchGroup(subject);
    if (!data || subject !== activeRunSubject()) return;
    groupUi.subject = subject;
    groupUi.data = data;
    const me = data.me;
    if (me.total <= 1) text.textContent = 'Вы пока один в группе · Позвать';
    else if (me.rank === 1) text.textContent = `${groupPlace(1)} из ${me.total}`;
    else text.textContent = `${groupPlace(me.rank)} из ${me.total} · до ${groupPlaceGen(me.rank - 1)} ${data.gap_to_next} ${groupPlural(data.gap_to_next, 'очко', 'очка', 'очков')}`;
    el.classList.remove('hidden');
};

// --- Таблица ---
function renderGroupModal(data) {
    document.getElementById('group-modal-title').textContent = data.group.title || 'Группа';
    const me = data.me;
    const summary = document.getElementById('group-summary');
    summary.textContent = me.total <= 1 ? 'Вы пока один в группе.'
        : (me.rank === 1 ? `${groupPlace(1)} из ${me.total}.`
            : `${groupPlace(me.rank)} из ${me.total}. До ${groupPlaceGen(me.rank - 1)} места ${data.gap_to_next} ${groupPlural(data.gap_to_next, 'очко', 'очка', 'очков')}.`);
    const list = document.getElementById('group-table');
    list.innerHTML = '';
    const hasReadiness = data.members.some(m => m.readiness != null);
    data.members.forEach(m => {
        const li = document.createElement('li');
        li.className = 'group-row' + (m.is_me ? ' group-row-me' : '');
        const cell = (cls, txt) => { const s = document.createElement('span'); s.className = cls; s.textContent = txt; li.appendChild(s); };
        cell('group-rank', String(m.rank));
        cell('group-name', m.is_me ? `${m.name} (вы)` : m.name);
        if (hasReadiness) cell('group-ready', m.readiness != null ? `${m.readiness}%` : '');
        cell('group-score', String(m.score));
        list.appendChild(li);
    });
    cancelLeaveGroup();
}

window.openGroupModal = async function() {
    const subject = activeRunSubject();
    if (!subject) return;
    const data = await fetchGroup(subject, { ttl: 0 }) || groupUi.data;
    if (!data) return;
    groupUi.subject = subject;
    groupUi.data = data;
    renderGroupModal(data);
    document.getElementById('group-modal').classList.remove('hidden');
};

window.closeGroupModal = function() {
    const m = document.getElementById('group-modal');
    if (m) m.classList.add('hidden');
};

// --- Приглашение ---
async function shareGroupInvite(group) {
    const link = group.invite_link;
    const text = group.invite_text || `Группа «${group.title}»`;
    const tg = window.Telegram && window.Telegram.WebApp;
    if (link && tg && typeof tg.openTelegramLink === 'function') {
        tg.openTelegramLink(`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(group.share_text || `Присоединяйтесь к группе «${group.title}»`)}`);
        return;
    }
    try {
        await navigator.clipboard.writeText(link || text);
        showToast('Приглашение скопировано.');
    } catch (_) {
        showToast(link || text);
    }
}

window.inviteGroup = async function() {
    if (groupUi.data) await shareGroupInvite(groupUi.data.group);
};

// Кнопка «Позвать группу» на экране экзамена: группа создаётся по предмету плана
window.inviteGroupFromExam = async function() {
    const subject = examUi.subject;
    if (!subject) return;
    try {
        const res = await apiFetch(`/api/groups/${encodeURIComponent(subject)}`, { method: 'POST' });
        if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            showToast(res.status === 429 ? 'Слишком часто. Попробуйте позже.' : (err.detail || 'Не удалось создать группу.'), 'error');
            return;
        }
        const group = await res.json();
        await shareGroupInvite(group);
        window.refreshExamGroupButton();
        if (typeof refreshStarterGroup === 'function') refreshStarterGroup(subject);
    } catch (_) {
        showToast('Нет связи. Попробуйте позже.', 'error');
    }
};

window.refreshExamGroupButton = async function(data) {
    const btn = document.getElementById('exam-group-btn');
    if (!btn) return;
    btn.classList.add('hidden');
    const d = data || examUi.data;
    if (!d || !d.active || d.status !== 'ready' || d.phase === 'past' || !examUi.subject) return;
    const subject = examUi.subject;
    try {
        await apiGetJson(`/api/groups/${encodeURIComponent(subject)}`, { ttl: 15000, stale: false });
    } catch (e) {
        if (e && e.status === 404 && subject === examUi.subject) btn.classList.remove('hidden');   // группы нет — предлагаем позвать
    }
};

// --- Выход (подтверждение в самой плашке, без confirm()) ---
window.askLeaveGroup = function() {
    document.getElementById('group-leave-btn').classList.add('hidden');
    document.getElementById('group-leave-confirm').classList.remove('hidden');
};

window.cancelLeaveGroup = function() {
    const b = document.getElementById('group-leave-btn');
    const c = document.getElementById('group-leave-confirm');
    if (b) b.classList.remove('hidden');
    if (c) c.classList.add('hidden');
};

window.leaveGroup = async function() {
    const subject = groupUi.subject;
    try {
        const res = await apiFetch(`/api/groups/${encodeURIComponent(subject)}/leave`, { method: 'POST' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (_) {
        showToast('Не удалось выйти. Проверьте связь.', 'error');
        return;
    }
    groupUi.data = null;
    closeGroupModal();
    refreshStarterGroup(subject);
};

// --- Приглашение по ссылке мини-приложения: start_param g_<код> ---
let groupJoinHandled = false;
window.joinGroupFromStartParam = async function() {
    if (groupJoinHandled) return;
    const tg = window.Telegram && window.Telegram.WebApp;
    const m = ((tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || '').match(/^g_([A-Za-z0-9_-]{4,16})$/);
    if (!m) return;
    groupJoinHandled = true;
    try {
        const res = await apiFetch('/api/groups/join', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: m[1] }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            showToast(res.status === 404 ? 'Группа не найдена: проверьте ссылку.' : (data.detail || 'Не удалось вступить в группу.'), 'error');
            return;
        }
        showToast(`Вы в группе «${data.title}».` + (data.note ? `\n${data.note}` : ''), 'success');
        if (data.imported && typeof openReadySubject === 'function') await openReadySubject(data.subject);
        else if (typeof refreshPathRunButton === 'function') refreshPathRunButton();
    } catch (_) {
        groupJoinHandled = false;     // сети не было — попробуем при следующем открытии
    }
};
// ============================================================================
// ПЕРВЫЙ ЗАПУСК: проба на трёх вопросах готовой колоды. Ничего не загружает и не пишет в прогресс;
// в конце — учить эту колоду (с датой экзамена) или загрузить своё.
// ============================================================================

const demoState = { deck: null, questions: [], idx: 0, right: 0 };

function demoButton(text, onclick, primary = true) {
    return oqEl('button', { type: 'button', class: primary ? 'starter-go' : 'starter-alt', text, onclick });
}

window.openDemo = async function(deck) {
    const modal = document.getElementById('demo-modal');
    if (!modal || !deck) return openMaterialUpload();
    try {
        const data = await apiGetJson(`/api/decks/${encodeURIComponent(deck.id)}/sample`, { ttl: 600000 });
        if (!(data.questions || []).length) return openMaterialUpload();
        Object.assign(demoState, { deck, questions: data.questions, idx: 0, right: 0 });
    } catch (_) {
        showToast('Не удалось открыть вопросы. Проверьте связь.', 'error');
        return;
    }
    modal.classList.remove('hidden');
    renderDemoQuestion();
};

window.closeDemo = function() {
    const modal = document.getElementById('demo-modal');
    if (modal) modal.classList.add('hidden');
};

function renderDemoQuestion() {
    const q = demoState.questions[demoState.idx];
    document.getElementById('demo-progress').textContent = `Вопрос ${demoState.idx + 1} из ${demoState.questions.length}`;
    setCatWidget('demo-cat', 'demo-say', 'talk', demoState.idx ? 'Следующий.' : `Тема — «${demoState.deck.subject}». Не знаете её? Просто угадывайте: после своей попытки ответ запоминается лучше.`);
    document.getElementById('demo-question').textContent = q.question;
    const box = document.getElementById('demo-options');
    box.replaceChildren(...q.options.map((text, i) => oqEl('button', {
        type: 'button', class: 'lesson-option w-full text-left rounded-xl text-sm cursor-pointer', text, onclick: () => answerDemo(i)
    })));
    document.getElementById('demo-actions').replaceChildren();
}

function answerDemo(choice) {
    const q = demoState.questions[demoState.idx];
    const ok = choice === q.answer;
    if (ok) demoState.right++;
    if (typeof triggerHaptic === 'function') triggerHaptic('light');
    document.querySelectorAll('#demo-options .lesson-option').forEach((btn, i) => {
        btn.disabled = true;
        btn.classList.add(i === q.answer ? 'lesson-option-correct' : (i === choice ? 'lesson-option-wrong' : 'lesson-option-dim'));
    });
    setCatWidget('demo-cat', 'demo-say', ok ? 'happy' : 'think', `${ok ? 'Верно.' : 'Не угадали, так и задумано.'} ${q.why}`);
    const last = demoState.idx === demoState.questions.length - 1;
    document.getElementById('demo-actions').replaceChildren(demoButton('Дальше', () => {
        if (last) return renderDemoFinish();
        demoState.idx++;
        renderDemoQuestion();
    }));
}

function renderDemoFinish() {
    const { deck, right, questions } = demoState;
    document.getElementById('demo-progress').textContent = 'Готово';
    setCatWidget('demo-cat', 'demo-say', 'happy', `Угадали ${right} из ${questions.length}. Дальше так же: короткий урок, вопросы, а забытое вернётся в тот день, когда пора повторить.`);
    document.getElementById('demo-question').textContent = 'Что будем учить?';
    const date = oqEl('input', { type: 'date', value: readyDeckDefaultDate(deck.exam_days), min: new Date().toISOString().slice(0, 10), 'aria-label': 'Дата экзамена' });
    const learn = demoButton('Учить эту колоду', async () => {
        await importReadyDeck(deck, date.value, learn);
        if (window.knownSubjectsCount) closeDemo();
    }, false);
    document.getElementById('demo-options').replaceChildren(oqEl('div', { class: 'demo-deck' }, [
        oqEl('b', { text: deck.title }),
        oqEl('span', { text: `${deckTopics(deck.topics)}, ${deckCards(deck.cards)}. Бесплатно.` }),
        oqEl('label', {}, ['Дата экзамена', date]),
        learn
    ]));
    document.getElementById('demo-actions').replaceChildren(
        demoButton('Загрузить свой материал', () => { closeDemo(); openMaterialUpload(); }));
}
// ============================================================================
// ДУЭЛЬ ПРОТИВ ЗАПИСИ: вызвавший играет первым, соперник видит его ход секунда в секунду.
// Время, очки и верность считает сервер (app/services/duels.py); верный ответ приходит только после своего.
// ============================================================================

const duelUi = { state: null, q: null, timers: [], busy: false };
const DUEL_LOW_MS = 5000;

const duelEl = id => document.getElementById(id);
const duelRival = () => (duelUi.state && duelUi.state.opponent && duelUi.state.opponent.name) || 'Соперник';
const duelSec = ms => `${(ms / 1000).toFixed(1).replace('.', ',')} с`;
const duelRight = answers => (answers || []).filter(a => a.correct).length;

function duelStopTimers() {
    duelUi.timers.forEach(t => { clearTimeout(t); clearInterval(t); });
    duelUi.timers = [];
}

async function duelPost(url, body) {
    const res = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(res.status === 429 ? 'Слишком часто. Попробуйте позже.' : oqErrorText(data, 'Не получилось. Попробуйте ещё раз.'));
    return data;
}

// Одно действие за раз: двойное нажатие не создаёт вторую дуэль и не отвечает дважды
async function duelDo(fn) {
    if (duelUi.busy) return;
    duelUi.busy = true;
    try { await fn(); } catch (e) {
        showToast(e instanceof TypeError ? 'Нет связи. Попробуйте ещё раз.' : e.message, 'error');
    } finally { duelUi.busy = false; }
}

function duelRender(title, body, actions = []) {
    // Живые коты тела уже запущены вызывающим: гасим только прежние, что ещё на экране
    duelStopCats(duelEl('duel-modal'));
    duelEl('duel-title').textContent = title;
    duelEl('duel-body').replaceChildren(...body.filter(Boolean));
    duelEl('duel-body').scrollTop = 0;
    duelEl('duel-actions').replaceChildren(...actions.filter(Boolean));
    duelEl('duel-modal').classList.remove('hidden');
}

const duelButton = (text, onclick, primary = true) => oqEl('button', { type: 'button', class: primary ? 'starter-go' : 'starter-alt', text, onclick });
// Кот с эмоцией; animate — живой, иначе первый кадр. Таймеры гасит duelStopCats
const DUEL_CAT_CLASS = 'lesson-cat duel-cat font-mono';
function duelCat(emotion, animate) {
    const el = oqEl('pre', { class: DUEL_CAT_CLASS, 'aria-hidden': true, text: (LESSON_CAT[emotion] || LESSON_CAT.happy).frames[0].join('\n') });
    if (animate) startMascot(el, emotion, { baseClass: DUEL_CAT_CLASS, reaction: 'bounce' });
    return el;
}
const duelStopCats = root => root.querySelectorAll('.lesson-cat').forEach(stopMascot);
const duelTauntBubble = (name, t) => oqEl('div', { class: 'duel-taunt', 'aria-live': 'polite' }, [
    duelCat(t.cat, true), oqEl('span', { text: `${name}: «${t.text}»` })]);

window.closeDuel = function() {
    duelStopTimers();
    duelUi.state = null;
    duelStopCats(duelEl('duel-modal'));
    duelEl('duel-modal').classList.add('hidden');
    if (typeof refreshPathRunButton === 'function') refreshPathRunButton();
};

// --- Строка на главном экране. Новичку — только если его уже вызвали ---
window.refreshStarterDuel = async function(welcome) {
    const el = duelEl('starter-duel');
    if (!el) return;
    try {
        const d = await apiGetJson('/api/duels', { ttl: 15000 });
        const turn = d.duels.find(x => x.status === 'play' && x.rival);
        el.classList.toggle('starter-exam-on', !!turn);
        duelEl('starter-duel-text').textContent = turn ? `Ваш ход в дуэли: ${turn.rival} ждёт` : 'Вызвать друга на дуэль';
        el.classList.toggle('hidden', !d.decks.length || (welcome && !d.duels.length));
    } catch (_) { el.classList.add('hidden'); }
};

// --- Список ---
function duelStatusText(d) {
    if (d.status === 'play') return d.rival ? 'Ваш ход' : 'Доиграйте вызов';
    if (d.status === 'open') return 'Отправьте ссылку';
    if (d.status === 'wait') return 'Ход соперника';
    return `${{ win: 'Победа', lose: 'Поражение', draw: 'Ничья' }[d.result]} ${d.my_correct}:${d.rival_correct}`;
}

window.openDuels = () => duelDo(async () => {
    duelStopTimers();
    const data = await apiGetJson('/api/duels', { ttl: 0, stale: false });
    const cat = oqEl('pre', { id: 'duel-cat', class: 'lesson-cat font-mono text-primary', 'aria-hidden': true });
    const say = oqEl('p', { id: 'duel-say', class: 'text-sm leading-relaxed' });
    const deck = data.decks.length > 1 ? oqEl('select', { class: 'duel-select', 'aria-label': 'Колода' }, data.decks.map(d => oqEl('option', { value: d.id, text: d.title }))) : null;
    const show = oqEl('input', { type: 'checkbox', checked: !data.taunts_off });
    show.addEventListener('change', async () => {
        try { await duelPost('/api/duels/taunts', { off: !show.checked }); } catch (_) {
            show.checked = !show.checked;
            showToast('Не удалось сохранить. Проверьте связь.', 'error');
        }
    });
    duelRender('Дуэли', [
        oqEl('div', { class: 'lesson-row' }, [oqEl('div', { class: 'lesson-cat-wrap shrink-0' }, [cat]),
            oqEl('div', { class: 'lesson-bubble relative flex-1 min-w-0 rounded-2xl px-4 py-3 bg-neutral-100 dark:bg-neutral-800/80' }, [say])]),
        deck,
        data.duels.length ? oqEl('div', { class: 'group-table' }, data.duels.map(d => oqEl('button', {
            type: 'button', class: `group-row duel-row${d.status === 'play' ? ' group-row-me' : ''}`, onclick: () => openDuel(d.id)
        }, [oqEl('span', { class: 'group-name', text: d.rival || (d.status === 'open' ? 'Ждёт соперника' : d.title) }), oqEl('span', { text: duelStatusText(d) })]))) : null,
        oqEl('label', { class: 'duel-switch' }, [oqEl('span', { text: 'Показывать дразнилки соперников' }), show]),
    ], [data.decks.length ? duelButton('Бросить вызов', () => duelDo(async () => {
        duelShow(await duelPost('/api/duels', { deck_id: deck ? deck.value : null }));
    })) : null]);
    setCatWidget('duel-cat', 'duel-say', 'talk', '7 вопросов, по 20 секунд. Сначала играете вы, потом друг — против вашей записи, когда ему удобно.');
});

window.openDuel = id => duelDo(async () => {
    duelShow(await apiGetJson(`/api/duels/${id}`, { ttl: 0, stale: false }));
});

let duelStartParamHandled = false;
window.openDuelFromLink = async function(hash) {
    const tg = window.Telegram && window.Telegram.WebApp;
    let m = (hash || '').match(/^#duel_([A-Za-z0-9_-]{4,16})/);
    if (!m && !duelStartParamHandled) m = ((tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || '').match(/^d_([A-Za-z0-9_-]{4,16})$/);
    if (!m) return false;
    duelStartParamHandled = true;
    await duelDo(async () => duelShow(await duelPost('/api/duels/join', { code: m[1] })));
    return true;
};

// --- Экран по состоянию ---
function duelShow(state) {
    duelStopTimers();
    duelUi.state = state;
    if (state.status !== 'play') return state.me.answers.length ? duelFinish() : duelWaiting();
    if (state.started) return duelDo2(duelNext);
    const h = state.head_to_head;
    const played = h.win + h.lose + h.draw;
    duelRender(`Дуэль: ${state.title}`, [
        oqEl('div', { class: 'duel-vs' }, [
            oqEl('b', { text: state.opponent ? `${state.opponent.name} бросает вам вызов` : 'Ваш ход первый' }),
            oqEl('span', { text: '7 вопросов, по 20 секунд. Верный ответ важнее скорости: она решает только при равном счёте.' }),
            played ? oqEl('span', { text: `Счёт дуэлей: вы ${h.win} : ${h.lose}` }) : null,
        ])
    ], [duelButton('Начать', () => duelCountdown())]);
}

// Ответ сервера уже внутри duelDo — запускаем следующий шаг после него
function duelDo2(fn) { setTimeout(() => duelDo(fn), 0); }

function duelWaiting() {
    duelRender('Дуэль', [oqEl('p', { class: 'demo-question', text: 'Соперник ещё играет свою часть. Загляните позже.' })], [duelButton('К дуэлям', openDuels, false)]);
}

function duelCountdown() {
    duelEl('duel-actions').replaceChildren();
    let n = prefersReducedMotion() ? 0 : 3;
    const tick = () => {
        if (!n) return duelDo(duelNext);
        duelEl('duel-body').replaceChildren(oqEl('div', { class: 'duel-count', text: String(n--) }));
        triggerHaptic('light');
        duelUi.timers.push(setTimeout(tick, 700));
    };
    tick();
}

// --- Табло: очки и точки по вопросам ---
function duelBoard() {
    const { me, opponent, total } = duelUi.state;
    const side = (name, p) => oqEl('div', { class: 'duel-side' }, [
        oqEl('span', { class: 'duel-name', text: name }), oqEl('b', { text: String(duelRight(p.answers)) }),
        oqEl('span', { class: 'duel-dots', 'aria-hidden': true }, Array.from({ length: total }, (_, i) =>
            oqEl('i', { class: p.answers[i] ? (p.answers[i].correct ? 'ok' : 'bad') : '' })))]);
    return oqEl('div', { class: 'duel-board' }, [side('Вы', me), opponent ? side(opponent.name, opponent) : null]);
}

async function duelNext() {
    duelStopTimers();
    const state = duelUi.state;
    if (!state) return;
    let q;
    try { q = await duelPost(`/api/duels/${state.id}/question`); } catch (e) {
        duelEl('duel-actions').replaceChildren(duelButton('Попробовать ещё раз', () => duelDo(duelNext)));
        throw e;
    }
    if (duelUi.state !== state) return;       // закрыли, пока ждали ответ
    duelUi.q = q;
    const deadline = Date.now() + q.limit_ms - q.elapsed_ms;
    const bar = oqEl('i', {});
    const status = oqEl('p', { id: 'duel-status', class: 'duel-status', text: state.opponent ? `${duelRival()} думает…` : 'Идёт запись вашей игры' });
    duelRender(`Вопрос ${q.index + 1} из ${state.total}`, [
        duelBoard(), oqEl('div', { class: 'duel-bar', 'aria-hidden': true }, [bar]), status,
        oqEl('p', { class: 'demo-question', text: q.question }),
        oqEl('div', { id: 'duel-options', class: 'lesson-options' }, q.options.map((text, i) => oqEl('button', {
            type: 'button', class: 'lesson-option w-full text-left rounded-xl text-sm cursor-pointer', text, onclick: () => duelAnswer(i)
        }))),
    ]);
    const tick = () => {
        const left = deadline - Date.now();
        bar.style.width = `${Math.max(0, Math.min(100, 100 * left / q.limit_ms))}%`;
        bar.classList.toggle('low', left < DUEL_LOW_MS);
        if (left <= 0) duelAnswer(null);
    };
    tick();
    duelUi.timers.push(setInterval(tick, 100));
    // Ход соперника из записи: ответил на той же секунде, что и в своей игре
    if (state.opponent && q.rival_ms !== null) {
        duelUi.timers.push(setTimeout(() => {
            status.textContent = q.rival_ms >= q.limit_ms ? `${duelRival()} не успевает` : `${duelRival()}: ответ готов. Ваш ход!`;
            status.classList.add('duel-status-hot');
            triggerHaptic('light');
        }, Math.max(0, q.rival_ms - q.elapsed_ms)));
    }
}

const duelAnswer = choice => duelDo(async () => {
    const { state, q } = duelUi;
    if (!state || q.done) return;
    duelStopTimers();
    const options = [...document.querySelectorAll('#duel-options .lesson-option')];
    options.forEach(b => { b.disabled = true; });
    let r;
    try {
        r = await duelPost(`/api/duels/${state.id}/answer`, { index: q.index, choice });
    } catch (e) {
        // Связь пропала: ответ можно отправить снова, сервер запишет его один раз
        duelEl('duel-actions').replaceChildren(duelButton('Отправить ещё раз', () => duelAnswer(choice)));
        throw e;
    }
    if (duelUi.state !== state) return;
    q.done = true;
    state.me.answers[q.index] = r.mine;
    if (state.opponent && r.rival) state.opponent.answers[q.index] = r.rival;
    options.forEach((b, i) => b.classList.add(i === r.answer ? 'lesson-option-correct' : (i === r.mine.choice ? 'lesson-option-wrong' : 'lesson-option-dim')));
    document.querySelector('.duel-board').replaceWith(duelBoard());
    document.querySelector('.duel-bar').classList.add('done');
    const status = duelEl('duel-status');
    const mine = r.mine.choice === null ? 'Время вышло' : `${r.mine.correct ? 'Верно' : 'Мимо'}, ${duelSec(r.mine.ms)}`;
    status.classList.remove('duel-status-hot');
    status.textContent = r.rival ? `${mine}. ${duelRival()}: ${r.rival.correct ? 'верно' : 'мимо'}, ${duelSec(r.rival.ms)}` : `${mine}.`;
    if (r.rival_taunt) duelEl('duel-body').append(duelTauntBubble(duelRival(), r.rival_taunt));
    if (window.Telegram?.WebApp?.HapticFeedback) window.Telegram.WebApp.HapticFeedback.notificationOccurred(r.mine.correct ? 'success' : 'error');
    duelEl('duel-actions').replaceChildren(...[
        duelTauntTray(String(q.index), r.moments),
        duelButton(r.finished ? 'Итог' : 'Дальше', () => (r.finished ? openDuel(state.id) : duelDo(duelNext)))].filter(Boolean));
});

// --- Дразнилки: только заготовленные «эмоция кота + фраза» под момент ---
function duelTauntTray(slot, moments) {
    const { state } = duelUi;
    const items = moments.flatMap(m => (state.taunts[m] || []).map((t, number) => ({ ...t, m, number })));
    if (!items.length) return null;
    const row = oqEl('div', { class: 'duel-tray-row' });
    items.forEach(t => {
        const chip = oqEl('button', { type: 'button', class: 'duel-chip', 'aria-pressed': 'false' }, [duelCat(t.cat), oqEl('span', { text: t.text })]);
        chip.addEventListener('click', async () => {
            try {
                await duelPost(`/api/duels/${state.id}/taunt`, { slot, moment: t.m, number: t.number });
                row.querySelectorAll('.duel-chip').forEach(c => { c.classList.toggle('on', c === chip); c.setAttribute('aria-pressed', String(c === chip)); });
                duelStopCats(row);
                if (chip.isConnected) startMascot(chip.querySelector('.duel-cat'), t.cat, { baseClass: DUEL_CAT_CLASS, reaction: 'bounce' });
                triggerHaptic('light');
            } catch (e) { showToast('Не отправилось. Проверьте связь.', 'error'); }
        });
        row.appendChild(chip);
    });
    return oqEl('div', { class: 'duel-tray' }, [oqEl('span', { class: 'duel-status', text: slot === 'final' ? 'Последнее слово' : 'Подразнить' }), row]);
}

// --- Итог ---
function duelFinish() {
    const s = duelUi.state;
    const mine = duelRight(s.me.answers);
    const done = s.status === 'done';
    const theirs = done ? duelRight(s.opponent.answers) : null;
    const h = s.head_to_head;
    const title = done ? { win: 'Победа!', lose: `${s.opponent.name} побеждает`, draw: 'Ничья' }[s.result] : 'Ваша запись готова';
    const misses = s.review.filter(r => !r.correct);
    const final = done && s.opponent.taunts.final;
    const speed = done && s.result !== 'draw' && mine === theirs;
    duelRender(`Дуэль: ${s.title}`, [
        oqEl('div', { class: 'duel-vs' }, [
            oqEl('b', { text: title }),
            oqEl('span', { class: 'duel-score', text: done ? `${mine} : ${theirs}` : `${mine} из ${s.total}` }),
            speed ? oqEl('span', { text: 'Ответов поровну, решила скорость.' }) : null,
            !done ? oqEl('span', { text: s.invite_link ? 'Отправьте вызов: соперник сыграет против неё, когда ему удобно.' : 'Соперник получит вызов в Telegram. Итог придёт вам туда же.' }) : null,
            done && h.win + h.lose + h.draw > 1 ? oqEl('span', { text: `Счёт дуэлей: вы ${h.win} : ${h.lose}` }) : null,
        ]),
        final ? duelTauntBubble(s.opponent.name, final) : null,
        done ? duelReplay(s) : null,
        duelTauntTray('final', [done ? s.result : 'call']),
        misses.length ? oqEl('details', { class: 'duel-review' }, [oqEl('summary', { text: `Мои ошибки: ${misses.length}` }),
            ...misses.map(m => oqEl('p', {}, [oqEl('b', { text: m.question }), ` ${m.answer}. ${m.why}`]))]) : null,
    ], [
        done ? duelButton('Реванш', () => duelDo(async () => duelShow(await duelPost('/api/duels', { rematch_of: s.id }))))
            : (s.invite_link ? duelButton('Отправить вызов', () => shareGroupInvite({
                invite_link: s.invite_link, share_text: `Вызываю на дуэль: ${s.title}, 7 вопросов. Моя запись уже ждёт — обыграешь?` })) : null),
        done && !window.knownSubjectsCount ? duelButton('Учить эту колоду', () => duelLearn(s), false) : duelButton('К дуэлям', openDuels, false),
    ]);
}

// Чужие дразнилки по ходу игры: вызвавший играл первым и увидит их только здесь
function duelReplay(s) {
    const lines = Object.entries(s.opponent.taunts).filter(([k]) => k !== 'final').sort((a, b) => a[0] - b[0]);
    if (!lines.length) return null;
    return oqEl('div', { class: 'duel-replay' }, lines.map(([k, t]) => oqEl('p', {}, [duelCat(t.cat), oqEl('span', { text: `Вопрос ${Number(k) + 1}: «${t.text}»` })])));
}

// Пришёл по вызову и предметов ещё нет: тот же финал, что у пробы (дата экзамена и загрузка колоды)
const duelLearn = s => duelDo(async () => {
    const deck = ((await apiGetJson('/api/decks', { ttl: 60000 })).decks || []).find(d => d.id === s.deck_id);
    if (!deck) return;
    Object.assign(demoState, { deck, questions: s.review, right: duelRight(s.me.answers) });
    closeDuel();
    duelEl('demo-modal').classList.remove('hidden');
    renderDemoFinish();
});
