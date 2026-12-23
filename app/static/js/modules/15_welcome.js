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
