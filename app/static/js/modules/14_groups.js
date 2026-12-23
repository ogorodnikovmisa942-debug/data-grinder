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
