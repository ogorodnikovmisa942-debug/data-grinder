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

