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
