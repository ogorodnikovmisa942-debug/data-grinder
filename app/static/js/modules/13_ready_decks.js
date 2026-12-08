// ============================================================================
// ГОТОВЫЕ КОЛОДЫ: список колод из data/decks/ и загрузка себе (темы, уроки, карточки, билеты) — без ИИ.
// ============================================================================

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
        block.classList.toggle('hidden', decks.length === 0);
    } catch (_) {}
};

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
        oqEl('div', { class: 'text-[10px] text-neutral-500', text: `${d.topics} тем · ${d.cards} карточек · ${d.tickets} билетов` }),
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
            // Ответ мог потеряться, когда колода уже загрузилась: повторять загрузку нельзя (она спросит о замене и обнулит прогресс)
            const loaded = await readyDeckAlreadyLoaded(d);
            if (!loaded) throw netErr;
            showToast('Колода уже загружена. Нажмите «Начать».', 'success');
            if (typeof openReadySubject === 'function') await openReadySubject(loaded);
            return;
        }
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && !replace) {
            if (confirm('Эта колода уже загружена. Загрузить заново? Прогресс по её карточкам обнулится.')) {
                btn.disabled = false;
                btn.textContent = label;
                return importReadyDeck(d, examDate, btn, true);
            }
            return;
        }
        if (!res.ok) throw new Error(oqErrorText(data, 'Не удалось загрузить колоду.'));
        if (typeof apiInvalidate === 'function') apiInvalidate();
        showToast(`Колода загружена: ${data.nodes} тем, ${data.cards} карточек, ${data.tickets} билетов. Нажмите «Начать».`, 'success');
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
