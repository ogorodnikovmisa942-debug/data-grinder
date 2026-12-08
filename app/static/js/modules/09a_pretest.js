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
