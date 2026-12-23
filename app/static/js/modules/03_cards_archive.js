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
