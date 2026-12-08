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
