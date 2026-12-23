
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
