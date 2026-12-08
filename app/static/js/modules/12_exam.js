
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
