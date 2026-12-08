let currentKgSubject = '';
let currentKgGraphData = null;
let currentKgView = 'tree'; // 'tree' | 'graph'
let currentKgLayout = 'constellation'; // 'constellation' (облака тем) | 'radial' | 'tree' (сверху вниз) | 'horizontal' (слева направо)
let currentForceGraphInstance = null;

// Динамический асинхронный загрузчик библиотек физики графа (D3 & ForceGraph)
let graphVendorLoadingPromise = null;
function ensureGraphVendorLoaded() {
    if (window.ForceGraph && window.d3) {
        return Promise.resolve();
    }
    if (graphVendorLoadingPromise) {
        return graphVendorLoadingPromise;
    }
    graphVendorLoadingPromise = new Promise((resolve, reject) => {
        const loadScript = (src) => new Promise((res, rej) => {
            if (document.querySelector(`script[src="${src}"]`)) {
                res();
                return;
            }
            const s = document.createElement('script');
            s.src = src;
            s.async = false;
            s.onload = () => res();
            s.onerror = (e) => rej(new Error(`Failed to load ${src}`));
            document.head.appendChild(s);
        });

        loadScript('/vendor/d3.min.js')
            .then(() => loadScript('/vendor/force-graph.min.js'))
            .then(() => {
                console.log('[Graph] Библиотеки D3 и ForceGraph успешно загружены в фоновом режиме');
                resolve();
            })
            .catch(err => {
                console.error('[Graph Vendor Load Error]', err);
                graphVendorLoadingPromise = null;
                reject(err);
            });
    });
    return graphVendorLoadingPromise;
}

// Цвета категорий узлов (Neon Dark Cyber theme)
const KG_CATEGORY_COLORS = {
    'authority': '#f59e0b',     // Amber / Gold
    'instance': '#06b6d4',      // Cyan
    'condition': '#10b981',     // Emerald
    'exception': '#f43f5e',     // Rose
    'legal_status': '#a855f7',  // Violet / Purple
    // Статусы узлов «Пути знаний»
    'locked': '#94a3b8',        // Серый силуэт
    'open': '#3b82f6',          // Синий — можно начать урок
    'lesson_done': '#f59e0b',   // Янтарный — урок пройден, идут карточки
    'mastered': '#10b981',      // Изумрудный — освоено
    'default': '#3b82f6'        // Blue
};

const KG_CATEGORY_NAMES = {
    'authority': 'Орган / Компетенция',
    'instance': 'Инстанция / Звено',
    'condition': 'Условие / Основание',
    'exception': 'Исключение / Изъятие',
    'legal_status': 'Правовой статус',
    'locked': 'Закрыто',
    'open': 'Открыто',
    'lesson_done': 'Урок пройден',
    'mastered': 'Освоено'
};

const PATH_TIER_NAMES = ['Основы', 'Тема', 'Подтема', 'Кейс'];
let currentPathState = null;

// Узлы «Пути знаний» → формат графа: id = ключ узла, цвет = статус, размер = ярус.
// Линии дерева (родитель → ребёнок) строятся по тому же структурному дереву, что и раскладка
// (07a_path_layout.js), и добавляются первыми; смысловые связи ИИ — только между ещё не связанными узлами.
function pathStateToGraphData(state) {
    const nodes = (state.nodes || []).map(n => ({
        id: n.key,
        db_id: n.id,
        name: n.name,
        category: n.status,
        status: n.status,
        summary: n.summary || '',
        level: Math.min(n.tier, 2),
        tier: n.tier,
        parent_id: n.parent_key || undefined,
        prereq_keys: n.prereq_keys || [],
        lesson_status: n.lesson_status,
        facts_count: n.facts_count || 0,
        cards_total: n.cards_total || 0,
        cards_answered: n.cards_answered || 0,
        is_learned: n.status === 'mastered',
        card_state: n.status === 'mastered' ? 2 : (n.status === 'lesson_done' ? 1 : 0)
    }));
    const tree = buildPathTree(nodes);
    const edges = [];
    const linked = new Set();
    const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
    nodes.forEach(n => {
        const p = tree.parent.get(n.id);
        if (!p || p === PATH_COURSE_ID) return;
        n.path_parent = p;
        linked.add(pairKey(p, n.id));
        const isMapParent = n.parent_id === p;
        edges.push({
            source: p,
            target: n.id,
            relation: isMapParent ? 'part_of' : 'prereq',
            label: isMapParent ? 'включает' : 'открывает путь к',
            __structural: true
        });
    });
    (state.edges || []).forEach(e => {
        if (e.from === e.to || linked.has(pairKey(e.from, e.to))) return;
        linked.add(pairKey(e.from, e.to));
        edges.push({ source: e.from, target: e.to, relation: e.relation, label: e.label });
    });
    return { nodes, edges };
}

const KG_RELATION_STYLES = {
    'subject_to_jurisdiction': {
        color: '#60a5fa',        // Яркий синий (структура/институт)
        lightColor: '#2563eb',
        label: 'входит в структуру',
        icon: 'schema',
        borderClass: 'border-blue-500/30 hover:border-blue-500',
        textClass: 'text-blue-600 dark:text-blue-400',
        bgClass: 'bg-blue-50/70 dark:bg-blue-950/40'
    },
    'demarcated_from': {
        color: '#fbbf24',        // Яркий янтарный (разграничение компетенции)
        lightColor: '#d97706',
        label: 'разграничивается с',
        icon: 'compare_arrows',
        borderClass: 'border-amber-500/30 hover:border-amber-500',
        textClass: 'text-amber-600 dark:text-amber-400',
        bgClass: 'bg-amber-50/70 dark:bg-amber-950/40'
    },
    'appealed_to': {
        color: '#22d3ee',        // Яркий циан (обжалование / инстанция)
        lightColor: '#0891b2',
        label: 'обжалуется в',
        icon: 'upgrade',
        borderClass: 'border-cyan-500/30 hover:border-cyan-500',
        textClass: 'text-cyan-600 dark:text-cyan-400',
        bgClass: 'bg-cyan-50/70 dark:bg-cyan-950/40'
    },
    'excludes_application': {
        color: '#fb7185',        // Яркий кораллово-розовый (исключение нормы)
        lightColor: '#e11d48',
        label: 'исключает применение',
        icon: 'block',
        borderClass: 'border-rose-500/30 hover:border-rose-500',
        textClass: 'text-rose-600 dark:text-rose-400',
        bgClass: 'bg-rose-50/70 dark:bg-rose-950/40'
    },
    // «Путь знаний»: пререквизит — тема открывается после освоения этого узла
    'prereq': {
        color: '#a78bfa',
        lightColor: '#7c3aed',
        label: 'открывает путь к',
        icon: 'lock_open',
        borderClass: 'border-violet-300 dark:border-violet-700 hover:border-primary',
        textClass: 'text-violet-700 dark:text-violet-300',
        bgClass: 'bg-violet-50 dark:bg-violet-950/40'
    },
    'default': {
        color: '#94a3b8',        // Светло-серебристый сланец
        lightColor: '#64748b',
        label: 'связь',
        icon: 'arrow_forward',
        borderClass: 'border-neutral-300 dark:border-neutral-700 hover:border-primary',
        textClass: 'text-neutral-600 dark:text-neutral-400',
        bgClass: 'bg-neutral-50 dark:bg-neutral-800/60'
    }
};

function getKgRelationStyle(rel) {
    const key = (rel || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    return KG_RELATION_STYLES[key] || KG_RELATION_STYLES['default'];
}

function getKgRelationChipClass(rel) {
    const key = (rel || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    if (key === 'subject_to_jurisdiction') return 'chip-relation chip-relation-jurisdiction';
    if (key === 'demarcated_from') return 'chip-relation chip-relation-demarcated';
    if (key === 'appealed_to') return 'chip-relation chip-relation-appealed';
    if (key === 'excludes_application') return 'chip-relation chip-relation-excluded';
    return 'chip-relation chip-relation-default';
}

function getKgNodeColor(category) {
    return KG_CATEGORY_COLORS[category] || KG_CATEGORY_COLORS['default'];
}

function getKgRelationLinkColor(relation, isLit, isDark, softMultiplier = 1.0) {
    const key = (relation || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
    const style = getKgRelationStyle(key);

    if (isLit) {
        // Подсвеченное / активное состояние: сочные чистые цвета как в основном приложении
        return isDark ? (style.color || '#38bdf8') : (style.lightColor || style.color || '#0284c7');
    }

    // Спокойное состояние: яркие, насыщенные цвета приложения без блеклости
    if (key === 'subject_to_jurisdiction') {
        return isDark
            ? `rgba(96, 165, 250, ${Math.min(1.0, 0.52 * softMultiplier)})`
            : `rgba(37, 99, 235, ${Math.min(1.0, 0.45 * softMultiplier)})`;
    }
    if (key === 'demarcated_from') {
        return isDark
            ? `rgba(251, 191, 36, ${Math.min(1.0, 0.65 * softMultiplier)})`
            : `rgba(217, 119, 6, ${Math.min(1.0, 0.55 * softMultiplier)})`;
    }
    if (key === 'appealed_to') {
        return isDark
            ? `rgba(34, 211, 238, ${Math.min(1.0, 0.65 * softMultiplier)})`
            : `rgba(8, 145, 178, ${Math.min(1.0, 0.55 * softMultiplier)})`;
    }
    if (key === 'excludes_application') {
        return isDark
            ? `rgba(251, 113, 133, ${Math.min(1.0, 0.65 * softMultiplier)})`
            : `rgba(225, 29, 72, ${Math.min(1.0, 0.55 * softMultiplier)})`;
    }
    return isDark
        ? `rgba(148, 163, 184, ${Math.min(1.0, 0.42 * softMultiplier)})`
        : `rgba(100, 116, 139, ${Math.min(1.0, 0.38 * softMultiplier)})`;
}

function getCleanGraphData() {
    if (!currentKgGraphData || !currentKgGraphData.nodes || currentKgGraphData.nodes.length === 0) {
        return null;
    }

    // 1. Clean nodes: preserve parent_id, hierarchy levels, and real-time FSRS learning states
    const seenNodeIds = new Set();
    const nodes = [];
    for (const n of currentKgGraphData.nodes) {
        if (!n || !n.id) continue;
        const nId = String(n.id);
        if (seenNodeIds.has(nId)) continue;
        seenNodeIds.add(nId);
        const lvl = n.level !== undefined ? Number(n.level) : (n.parent_id ? 2 : 1);
        const cardState = n.card_state !== undefined ? n.card_state : (n.is_learned ? 2 : 0);
        nodes.push({
            id: nId,
            name: n.name || n.id,
            category: n.category || 'authority',
            summary: n.summary || '',
            level: lvl,
            parent_id: n.parent_id ? String(n.parent_id) : undefined,
            val: lvl === 0 ? 14 : (lvl === 1 ? 8 : 4.5),
            card_id: n.card_id,
            card_state: cardState,
            is_learned: Boolean(n.is_learned || cardState > 0),
            reps: n.reps || 0,
            learned_count: n.learned_count || 0,
            total_leaves: n.total_leaves || 0,
            mastered_count: n.mastered_count || 0,
            // Поля «Пути знаний»
            db_id: n.db_id,
            status: n.status,
            tier: n.tier,
            prereq_keys: n.prereq_keys,
            lesson_status: n.lesson_status,
            facts_count: n.facts_count,
            cards_total: n.cards_total,
            cards_answered: n.cards_answered,
            path_parent: n.path_parent
        });
    }

    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    const nodeIds = seenNodeIds;

    // 2. Clean links: D3 converts source/target to node object references.
    // We always extract the underlying ID string to prevent object-in-Set lookup failures.
    const rawEdges = (currentKgGraphData.edges || currentKgGraphData.links || []);
    const links = rawEdges
        .map(e => {
            const s = (typeof e.source === 'object' && e.source !== null) ? String(e.source.id) : String(e.source);
            const t = (typeof e.target === 'object' && e.target !== null) ? String(e.target.id) : String(e.target);
            return {
                source: s,
                target: t,
                relation: e.relation || '',
                label: e.label || '',
                __structural: Boolean(e.__structural),
                __key: getGraphLinkKey(s, t)
            };
        })
        .filter(e => nodeIds.has(e.source) && nodeIds.has(e.target) && e.source !== e.target);

    // Compute __curvature for reciprocal or parallel links
    const pairMap = new Map();
    links.forEach(l => {
        const pairKey = l.source < l.target ? `${l.source}~${l.target}` : `${l.target}~${l.source}`;
        if (!pairMap.has(pairKey)) {
            pairMap.set(pairKey, []);
        }
        pairMap.get(pairKey).push(l);
    });

    pairMap.forEach(group => {
        if (group.length === 1) {
            group[0].__curvature = 0;
        } else if (group.length === 2) {
            const [l1, l2] = group;
            if (l1.source === l2.target && l1.target === l2.source) {
                // Reciprocal edges A->B and B->A bow away from each other
                l1.__curvature = 0.2;
                l2.__curvature = 0.2;
            } else {
                // Parallel edges in the same direction A->B and A->B
                l1.__curvature = 0.2;
                l2.__curvature = -0.2;
            }
        } else {
            group.forEach((l, idx) => {
                const sign = (idx % 2 === 0) ? 1 : -1;
                const factor = Math.ceil((idx + 1) / 2);
                l.__curvature = sign * factor * 0.18;
            });
        }
    });

    // 3. Fallback: If any level 2 concept lacks parent_id, infer it from connecting edge to a level 1 institute
    links.forEach(l => {
        const sNode = nodeMap.get(l.source);
        const tNode = nodeMap.get(l.target);
        if (sNode && tNode) {
            if (sNode.level === 1 && tNode.level === 2 && !tNode.parent_id) {
                tNode.parent_id = sNode.id;
            } else if (tNode.level === 1 && sNode.level === 2 && !sNode.parent_id) {
                sNode.parent_id = tNode.id;
            }
        }
    });

    return { nodes, links };
}

window.openKnowledgeGraphModal = function(targetSubject) {
    const sub = targetSubject || getActiveDeckSubject();
    currentKgSubject = sub;

    // Фоновая предварительная загрузка библиотек физики графа
    if (!window.ForceGraph || !window.d3) {
        ensureGraphVendorLoaded().catch(() => {});
    }

    const modal = document.getElementById('knowledge-graph-modal');
    if (!modal) return;
    
    modal.classList.remove('hidden');

    const badge = document.getElementById('kg-subject-badge');
    if (badge) badge.textContent = subjectLabel(sub);

    // Preserve selected view or default to tree view initially
    switchKgView('graph');
    loadKnowledgeGraph(sub);
};

window.closeKnowledgeGraphModal = function() {
    const modal = document.getElementById('knowledge-graph-modal');
    if (modal) modal.classList.add('hidden');
    closeKgNodeDrawer();
    if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
    }
    const icon = document.getElementById('kg-fullscreen-icon');
    if (icon) icon.textContent = 'fullscreen';
    if (currentForceGraphInstance && currentForceGraphInstance.pauseAnimation) {
        currentForceGraphInstance.pauseAnimation();
    }
};

window.toggleKgFullscreen = function() {
    const modal = document.getElementById('knowledge-graph-modal');
    const icon = document.getElementById('kg-fullscreen-icon');
    if (!modal) return;

    if (!document.fullscreenElement) {
        if (modal.requestFullscreen) {
            modal.requestFullscreen().catch(() => {});
        }
        if (icon) icon.textContent = 'fullscreen_exit';
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
        }
        if (icon) icon.textContent = 'fullscreen';
    }

    setTimeout(() => {
        if (currentForceGraphInstance && currentKgView === 'graph') {
            const wrapper = document.getElementById('kg-graph-canvas-wrapper');
            if (wrapper) {
                const w = wrapper.clientWidth || window.innerWidth;
                const h = wrapper.clientHeight || (window.innerHeight - 120);
                currentForceGraphInstance.width(w).height(h);
                currentForceGraphInstance.zoomToFit(400, 30);
            }
        }
    }, 250);
};

document.addEventListener('fullscreenchange', () => {
    const icon = document.getElementById('kg-fullscreen-icon');
    if (icon) {
        icon.textContent = document.fullscreenElement ? 'fullscreen_exit' : 'fullscreen';
    }
    if (currentForceGraphInstance && currentKgView === 'graph') {
        setTimeout(() => {
            const wrapper = document.getElementById('kg-graph-canvas-wrapper');
            if (wrapper) {
                const w = wrapper.clientWidth || window.innerWidth;
                const h = wrapper.clientHeight || (window.innerHeight - 120);
                currentForceGraphInstance.width(w).height(h);
                currentForceGraphInstance.zoomToFit(400, 30);
            }
        }, 200);
    }
});

// Граф — единственный вид «Пути знаний» (вид «Дерево» удалён). Функцию вызывают и из тренировки.
window.switchKgView = function() {
    currentKgView = 'graph';
    const graphView = document.getElementById('kg-graph-view');
    if (graphView) graphView.classList.remove('hidden');
    if (currentKgGraphData) {
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                kgRenderCurrentView();
            });
        });
    }
};

window.loadKnowledgeGraph = async function(subject) {
    let sub = subject || currentKgSubject || getActiveDeckSubject();
    if (!sub || sub === 'all') {
        const sel = document.getElementById('subject-selector');
        if (sel && sel.options) {
            for (let i = 0; i < sel.options.length; i++) {
                if (sel.options[i].value && sel.options[i].value !== 'all' && !isServiceSubjectOption(sel.options[i].value)) {
                    sub = sel.options[i].value;
                    break;
                }
            }
        }
    }

    const badge = document.getElementById('kg-subject-badge');
    const loading = document.getElementById('kg-loading');
    const emptyState = document.getElementById('kg-empty-state');
    const countBadge = document.getElementById('kg-node-count-badge');

    if (!sub || sub === 'all') {
        if (loading) loading.classList.add('hidden');
        if (emptyState) {
            emptyState.classList.remove('hidden');
            const h4 = emptyState.querySelector('h4');
            if (h4) h4.textContent = 'Колоды пока отсутствуют';
            const p = emptyState.querySelector('p');
            if (p) {
                p.textContent = 'У вас пока нет колод для построения графа знаний. Загрузите или создайте учебный материал.';
            }
            const actions = emptyState.querySelector('#kg-empty-actions') || emptyState.querySelector('.flex.flex-col, .flex.gap-2') || emptyState.querySelector('div:last-child');
            if (actions) {
                actions.innerHTML = '';
            }
        }
        if (countBadge) countBadge.textContent = '0 узлов';
        if (badge) badge.textContent = '—';
        currentKgGraphData = null;
        return;
    }

    currentKgSubject = sub;
    if (badge) badge.textContent = subjectLabel(sub);

    if (loading) loading.classList.remove('hidden');
    if (emptyState) emptyState.classList.add('hidden');
    closeKgNodeDrawer();

    try {
        const res = await apiFetch(`/api/path/${encodeURIComponent(sub)}`);
        if (!res.ok) {
            // Check if 404
            if (emptyState) emptyState.classList.remove('hidden');
            if (countBadge) countBadge.textContent = '0 узлов';
            currentKgGraphData = null;
            return;
        }

        const data = await res.json();
        currentPathState = data;
        currentKgSubject = data.subject || sub;
        if (badge) badge.textContent = subjectLabel(currentKgSubject);
        currentKgGraphData = pathStateToGraphData(data);

        const nodesCount = (currentKgGraphData && currentKgGraphData.nodes) ? currentKgGraphData.nodes.length : 0;
        if (countBadge) {
            const plan = data && data.plan;
            countBadge.textContent = `${nodesCount} узлов`;
            if (plan && plan.new_cards_left > 0) {
                countBadge.textContent += ` · ещё ${plan.new_cards_left} карт ≈ ${plan.days_left} дн. по ${plan.daily_limit}/день`;
                countBadge.title = 'Оценка: новых карточек осталось / дневной лимит. Лимит меняется в настройках.';
            }
        }

        if (nodesCount === 0) {
            if (emptyState) emptyState.classList.remove('hidden');
            return;
        }

        setTimeout(() => {
            kgRenderCurrentView();
        }, 50);

    } catch (e) {
        console.error("Сбой загрузки каркаса знаний:", e);
        if (emptyState) emptyState.classList.remove('hidden');
    } finally {
        if (loading) loading.classList.add('hidden');
    }
};

function wrapNodeText(text, maxChars = 16) {
    text = String(text || '');
    if (!text || text.length <= maxChars) return [text || ''];
    const words = text.split(' ');
    const lines = [];
    let cur = '';
    for (const w of words) {
        if ((cur ? (cur + ' ' + w) : w).length <= maxChars) {
            cur = cur ? (cur + ' ' + w) : w;
        } else {
            if (cur) lines.push(cur);
            cur = w;
        }
    }
    if (cur) lines.push(cur);
    if (lines.length > 2) {
        return [lines[0], lines.slice(1).join(' ').substring(0, maxChars - 2) + '..'];
    }
    return lines;
}

let isInitialLayoutFit = true;
let isInitializingGraph = false;
let kgViewportBounds = { minX: -1e6, maxX: 1e6, minY: -1e6, maxY: 1e6 };
let searchHighlightNodes = new Set();
let searchHighlightLinkKeys = new Set();
let searchBackboneNodes = new Set();
let searchBackboneLinkKeys = new Set();
let activeSearchTargetId = null;
let activeSelectedLink = null;
let nodeClickStep = 0; // 0 = idle, 1 = node focused (drawer open), 2 = spotlight backbone & relations
let isDrawerCollapsed = false;
let lastPointerDownPos = null;
let currentLinksFilter = 'all';

let hoveredNode = null;
let hoveredLink = null;
let hoveredLinkKeys = new Set();
let hoveredNeighborNodeIds = new Set();
let kgResizeHandler = null;

function getGraphLinkKey(source, target) {
    const s = String((typeof source === 'object' && source !== null) ? source.id : source);
    const t = String((typeof target === 'object' && target !== null) ? target.id : target);
    return `${s}->${t}`;
}

function getUndirectedLinkKey(source, target) {
    const s = String((typeof source === 'object' && source !== null) ? source.id : source);
    const t = String((typeof target === 'object' && target !== null) ? target.id : target);
    return s < t ? `${s}--${t}` : `${t}--${s}`;
}

// Результат последней раскладки: круг/узел предмета и изгибы линий (рисуются в onRenderFramePre и linkCanvasObject)
let kgPathLayoutMeta = null;

// Связи между основами и темами: по умолчанию фоном (видно дерево пути), по кнопке «Связи» — все ярко.
// Связи выбранного или наведённого узла подсвечиваются всегда.
let kgShowCrossLinks = false;

window.toggleKgCrossLinks = function() {
    kgShowCrossLinks = !kgShowCrossLinks;
    const btn = document.getElementById('kg-cross-links-toggle');
    if (btn) {
        btn.setAttribute('aria-pressed', String(kgShowCrossLinks));
        btn.classList.toggle('bg-primary', kgShowCrossLinks);
        btn.classList.toggle('text-on-primary', kgShowCrossLinks);
        btn.classList.toggle('text-neutral-500', !kgShowCrossLinks);
    }
    if (currentForceGraphInstance) {
        // Движок перерисовывает кадр только при изменениях: незаметный сдвиг масштаба, физику не трогаем
        const z = currentForceGraphInstance.zoom();
        currentForceGraphInstance.zoom(z * 1.0001, 0);
    }
};

// Раскладка «Пути знаний»: координаты считает 07a_path_layout.js, здесь узлы фиксируются,
// линиям дерева передаются изгибы, связям между ветками — дуги (в круговой) или скрытие (в слоях).
function applyPathLayout(graphData, layoutType) {
    const wrap = document.getElementById('kg-graph-canvas-wrapper');
    const aspect = wrap && wrap.clientWidth ? wrap.clientHeight / wrap.clientWidth : 1;
    const meta = computePathLayout(graphData.nodes, graphData.links, layoutType, aspect);
    kgPathLayoutMeta = { layout: layoutType, ...meta };
    const nodeById = new Map(graphData.nodes.map(n => [String(n.id), n]));
    let ringLane = 0;
    graphData.nodes.forEach(n => {
        const p = meta.positions[String(n.id)];
        if (!p) return;
        n.x = n.fx = p.x;
        n.y = n.fy = p.y;
    });
    graphData.links.forEach(l => {
        const sId = String(typeof l.source === 'object' ? l.source.id : l.source);
        const tId = String(typeof l.target === 'object' ? l.target.id : l.target);
        l.__bends = null;
        l.__ring = null;
        if (l.__structural) {
            l.__curvature = 0;
            if (layoutType !== 'radial' && meta.parent[tId] === sId) l.__bends = meta.bends[tId] || null;
            return;
        }
        const a = nodeById.get(sId);
        const b = nodeById.get(tId);
        if (!a || !b) return;
        if (layoutType === 'radial') {
            // Связь идёт по «кольцевой дороге» между кругом основ и кольцом тем: не режет центр
            l.__curvature = 0;
            l.__ring = (meta.routeRadius || 0) + (ringLane++ % 7 - 3) * 6;
        } else {
            l.__curvature = 0.25;
        }
    });
}

// Предмет не является узлом графа (по нему нельзя тапнуть): рисуем его на подложке.
// Круговая — круг с названием, основы на его ободе. Слои — плашка-заголовок и линии к основам.
function drawPathCourse(ctx, globalScale) {
    const meta = kgPathLayoutMeta;
    const dark = document.documentElement.classList.contains('dark');
    if (meta && meta.clusters) {
        // «Созвездие»: мягкое облако под каждой темой — структура видна без линий
        ctx.save();
        meta.clusters.forEach(c => {
            ctx.beginPath();
            ctx.arc(c.x, c.y, c.r, 0, 2 * Math.PI, false);
            ctx.fillStyle = c.id === '_core'
                ? (dark ? 'rgba(99, 102, 241, 0.10)' : 'rgba(79, 70, 229, 0.06)')
                : (dark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.035)');
            ctx.fill();
            if (c.id === '_core' && globalScale < 1.2) {
                const fs = 13 / globalScale;
                ctx.font = `700 ${fs}px "Plus Jakarta Sans", -apple-system, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillStyle = dark ? 'rgba(165, 180, 252, 0.9)' : 'rgba(79, 70, 229, 0.85)';
                ctx.fillText('Основы', c.x, c.y - c.r - fs);
            }
        });
        ctx.restore();
        return;
    }
    if (!meta || !meta.course) return;
    const title = (currentPathState && currentPathState.title) || '';
    ctx.save();
    if (meta.layout === 'radial') {
        if (meta.hubRadius > 0) {
            ctx.beginPath();
            ctx.arc(0, 0, meta.hubRadius, 0, 2 * Math.PI, false);
            ctx.fillStyle = dark ? 'rgba(59, 130, 246, 0.06)' : 'rgba(59, 130, 246, 0.05)';
            ctx.fill();
            ctx.lineWidth = 2 / Math.max(globalScale, 0.2);
            ctx.strokeStyle = dark ? 'rgba(96, 165, 250, 0.45)' : 'rgba(37, 99, 235, 0.35)';
            ctx.stroke();
        }
        if (title) {
            const fontSize = Math.max(12, (meta.hubRadius || 120) * 0.14);
            ctx.font = `700 ${fontSize}px "Plus Jakarta Sans", -apple-system, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = dark ? 'rgba(226, 232, 240, 0.85)' : 'rgba(15, 23, 42, 0.75)';
            wrapNodeText(title, 18).slice(0, 3).forEach((line, idx, arr) => {
                ctx.fillText(line, 0, (idx - (arr.length - 1) / 2) * fontSize * 1.2);
            });
        }
        ctx.restore();
        return;
    }
    // Линии от предмета к основам (с изгибами той же «шины»)
    ctx.strokeStyle = dark ? 'rgba(148, 163, 184, 0.7)' : 'rgba(71, 85, 105, 0.6)';
    ctx.lineWidth = 1.4 / globalScale;
    Object.entries(meta.parent).forEach(([id, parentId]) => {
        if (parentId !== PATH_COURSE_ID) return;
        const target = meta.positions[id];
        if (!target) return;
        ctx.beginPath();
        ctx.moveTo(meta.course.x, meta.course.y);
        (meta.bends[id] || []).forEach(pt => ctx.lineTo(pt.x, pt.y));
        ctx.lineTo(target.x, target.y);
        ctx.stroke();
    });
    // Плашка предмета
    const fontSize = 13;
    ctx.font = `700 ${fontSize}px "Plus Jakarta Sans", -apple-system, sans-serif`;
    const lines = wrapNodeText(title || 'Предмет', 22).slice(0, 2);
    const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + 28;
    const h = lines.length * fontSize * 1.25 + 16;
    const x = meta.course.x - w / 2;
    const y = meta.course.y - h / 2;
    ctx.fillStyle = dark ? '#1e293b' : '#eff6ff';
    ctx.strokeStyle = dark ? 'rgba(96, 165, 250, 0.6)' : 'rgba(37, 99, 235, 0.5)';
    ctx.lineWidth = 1.5 / globalScale;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, 10); else ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = dark ? '#e2e8f0' : '#0f172a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    lines.forEach((line, idx) => ctx.fillText(line, meta.course.x, meta.course.y + (idx - (lines.length - 1) / 2) * fontSize * 1.25));
    ctx.restore();
}

// Связь между ветками в круговой раскладке: радиально к кольцевой дороге, по ней короткой дугой, обратно к узлу
function drawRingRoadLink(link, ctx, globalScale) {
    const s = link.source;
    const t = link.target;
    if (!s || !t || !Number.isFinite(s.x) || !Number.isFinite(t.x)) return;
    const colorFn = currentForceGraphInstance.linkColor();
    const color = typeof colorFn === 'function' ? colorFn(link) : colorFn;
    if (!color || color === 'rgba(0, 0, 0, 0)') return;
    const widthFn = currentForceGraphInstance.linkWidth();
    const r = link.__ring;
    const a1 = Math.atan2(s.y, s.x);
    const a2 = Math.atan2(t.y, t.x);
    let delta = a2 - a1;
    while (delta > Math.PI) delta -= 2 * Math.PI;
    while (delta < -Math.PI) delta += 2 * Math.PI;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.lineTo(Math.cos(a1) * r, Math.sin(a1) * r);
    ctx.arc(0, 0, r, a1, a1 + delta, delta < 0);
    ctx.lineTo(t.x, t.y);
    ctx.strokeStyle = color;
    ctx.lineWidth = (typeof widthFn === 'function' ? widthFn(link) : widthFn) / globalScale;
    ctx.stroke();
    ctx.restore();
}

function kgStructuralLinkBends(link) {
    return link && link.__bends && link.__bends.length ? link.__bends : null;
}

window.setGraphLayout = function(layoutType) {
    const allowed = ['constellation', 'radial', 'tree', 'horizontal'];
    currentKgLayout = allowed.includes(layoutType) ? layoutType : 'constellation';
    isInitialLayoutFit = true;

    const buttons = { radial: 'kg-layout-radial', tree: 'kg-layout-tree', horizontal: 'kg-layout-lr' };
    const inactiveClass = "p-1.5 sm:px-2.5 sm:py-1 rounded-lg font-bold uppercase transition-all text-neutral-500 hover:text-primary hover:bg-neutral-100 dark:hover:bg-neutral-800 flex items-center gap-1 cursor-pointer";
    const activeClass = "p-1.5 sm:px-2.5 sm:py-1 rounded-lg font-bold uppercase transition-all bg-primary text-on-primary shadow-xs flex items-center gap-1 cursor-pointer";
    Object.entries(buttons).forEach(([layout, id]) => {
        const btn = document.getElementById(id);
        if (btn) btn.className = currentKgLayout === layout ? activeClass : inactiveClass;
    });

    if (!currentForceGraphInstance) return;

    // Сбрасываем зависшие сенсорные выделения связей и узлов при смене раскладки
    hoveredNode = null;
    hoveredLink = null;
    hoveredLinkKeys.clear();
    hoveredNeighborNodeIds.clear();

    const cleanData = getCleanGraphData();
    if (!cleanData) return;
    applyPathLayout(cleanData, currentKgLayout);

    // Все узлы стоят на вычисленных местах: физика не нужна, остаётся только отрисовка
    currentForceGraphInstance.d3Force('charge', null);
    currentForceGraphInstance.d3Force('center', null);
    currentForceGraphInstance.d3Force('collide', null);
    currentForceGraphInstance.d3Force('x', null);
    currentForceGraphInstance.d3Force('y', null);
    currentForceGraphInstance.d3Force('radial', null);
    if (currentForceGraphInstance.d3Force('link')) {
        currentForceGraphInstance.d3Force('link').strength(0);
    }
    currentForceGraphInstance
        .dagMode(null)
        .onDagError(() => false)
        .graphData(cleanData);

    setTimeout(() => {
        if (currentForceGraphInstance && isInitialLayoutFit) {
            isInitialLayoutFit = false;
            currentForceGraphInstance.zoomToFit(500, 60);
        }
    }, 300);
};

/* ==========================================================================
   ПОИСК ПО ГРАФУ И ПОДСВЕТКА ЛИНИИ СВЯЗЕЙ (SPOTLIGHT SUBGRAPH)
   ========================================================================== */

window.onKgSearchKeyDown = function(e) {
    if (e.key === 'Enter') {
        e.preventDefault();
        window.submitKgSearch();
    }
};

window.submitKgSearch = function() {
    const input = document.getElementById('kg-search-input');
    if (!input) return;
    const q = (input.value || '').trim().toLowerCase();
    input.blur(); // Скрываем виртуальную клавиатуру на мобильных телефонах

    const resBox = document.getElementById('kg-search-results');
    if (resBox) resBox.classList.add('hidden');

    const cleanData = getCleanGraphData();
    if (!cleanData || !cleanData.nodes || cleanData.nodes.length === 0) return;

    if (!q) {
        clearKgSearch();
        return;
    }

    // Ищем лучшее совпадение: точное имя, затем префикс, затем вхождение в имя, затем вхождение в описание
    let match = cleanData.nodes.find(n => (n.name || '').toLowerCase() === q);
    if (!match) {
        match = cleanData.nodes.find(n => (n.name || '').toLowerCase().startsWith(q));
    }
    if (!match) {
        match = cleanData.nodes.find(n => (n.name || '').toLowerCase().includes(q));
    }
    if (!match) {
        match = cleanData.nodes.find(n => (n.summary || '').toLowerCase().includes(q));
    }

    if (match) {
        selectSearchResult(match, true);
    } else {
        if (typeof window.showNotification === 'function') {
            window.showNotification("Понятие не найдено в графе", "info");
        }
    }
};

window.onKgSearchInput = function(query) {
    highlightConceptSearch(query);
};

window.clearKgSearch = function(preserveCamera = false) {
    const input = document.getElementById('kg-search-input');
    if (input) input.value = '';
    const clearBtn = document.getElementById('kg-search-clear');
    if (clearBtn) clearBtn.classList.add('hidden');
    const resBox = document.getElementById('kg-search-results');
    if (resBox) resBox.classList.add('hidden');

    const pill = document.getElementById('kg-selection-pill');
    if (pill) pill.classList.add('hidden');

    searchHighlightNodes.clear();
    searchHighlightLinkKeys.clear();
    searchBackboneNodes.clear();
    searchBackboneLinkKeys.clear();
    activeSearchTargetId = null;
    activeSelectedLink = null;
    nodeClickStep = 0;
    isDrawerCollapsed = false;

    hoveredNode = null;
    hoveredLink = null;
    hoveredLinkKeys.clear();
    hoveredNeighborNodeIds.clear();

    closeKgNodeDrawer();

    if (currentForceGraphInstance) {
        currentForceGraphInstance.refresh();
        if (!preserveCamera) {
            currentForceGraphInstance.zoomToFit(400, 40);
        }
    }
    triggerHaptic('light');
};

window.highlightConceptSearch = function(searchTerm) {
    const clearBtn = document.getElementById('kg-search-clear');
    const resBox = document.getElementById('kg-search-results');

    if (!searchTerm || !searchTerm.trim()) {
        window.clearKgSearch();
        return;
    }

    if (clearBtn) clearBtn.classList.remove('hidden');

    const cleanData = getCleanGraphData();
    if (!cleanData || !cleanData.nodes) return;

    const q = searchTerm.toLowerCase().trim();

    // Поиск по названию узла, описанию и смысловым совпадениям
    const matches = cleanData.nodes.filter(n => {
        const name = (n.name || '').toLowerCase();
        const summary = (n.summary || '').toLowerCase();
        return name.includes(q) || summary.includes(q);
    });

    if (matches.length === 0) {
        if (resBox) {
            resBox.innerHTML = '<div class="p-2 text-neutral-400 text-center">Ничего не найдено</div>';
            resBox.classList.remove('hidden');
        }
        return;
    }

    // Рендер выпадающего списка быстрых совпадений
    if (resBox) {
        resBox.innerHTML = '';
        matches.slice(0, 8).forEach(m => {
            const item = document.createElement('div');
            item.className = 'px-2.5 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 rounded-lg cursor-pointer flex items-center justify-between gap-2 text-neutral-800 dark:text-neutral-200 transition-colors';
            item.innerHTML = `
                <div class="flex items-center gap-1.5 min-w-0">
                    <span class="w-2 h-2 rounded-full shrink-0 bg-neutral-400"></span>
                    <span class="truncate font-medium">${escapeHTML(m.name || m.id)}</span>
                </div>
                <span class="text-[9px] text-neutral-400 uppercase shrink-0 font-mono">${m.level === 0 ? 'КУРС' : (m.level === 1 ? 'ИНСТИТУТ' : 'ПОНЯТИЕ')}</span>
            `;
            item.onclick = () => {
                selectSearchResult(m, true);
            };
            resBox.appendChild(item);
        });
        resBox.classList.remove('hidden');
    }

    // Фокусируемся на первом лучшем совпадении
    selectSearchResult(matches[0], false);
};

function centerCameraOnNode(targetNode) {
    if (!currentForceGraphInstance) return;
    const cleanData = getCleanGraphData();
    const gNodes = (currentForceGraphInstance.graphData && currentForceGraphInstance.graphData().nodes) || (cleanData ? cleanData.nodes : []) || [];
    const liveTarget = gNodes.find(n => String(n.id) === String(targetNode.id)) || targetNode;
    if (typeof liveTarget.x === 'number' && !isNaN(liveTarget.x) && (liveTarget.x !== 0 || liveTarget.y !== 0)) {
        const isMobile = window.innerWidth <= 768;
        const curZoom = currentForceGraphInstance.zoom ? currentForceGraphInstance.zoom() : 1.0;
        const targetZoom = Math.max(curZoom, isMobile ? 1.30 : 1.50);
        const wrapper = document.getElementById('kg-graph-canvas-wrapper');
        const h = wrapper ? wrapper.clientHeight : (window.innerHeight - 150);
        const yOffset = isMobile ? (h * 0.16 / targetZoom) : 0;
        currentForceGraphInstance.centerAt(liveTarget.x, liveTarget.y + yOffset, 500);
        currentForceGraphInstance.zoom(targetZoom, 500);
    }
}

function focusNodeStep1(targetNode) {
    activeSearchTargetId = String(targetNode.id);
    activeSelectedLink = null;
    nodeClickStep = 1;

    searchBackboneNodes.clear();
    searchBackboneLinkKeys.clear();
    searchHighlightNodes.clear();
    searchHighlightNodes.add(activeSearchTargetId);
    searchHighlightLinkKeys.clear();

    // Шаг 1: Фокус исключительно на выбранном узле (шторка развернута, связи еще не подсвечиваются)

    centerCameraOnNode(targetNode);

    const pill = document.getElementById('kg-selection-pill');
    const pillName = document.getElementById('kg-selection-pill-name');
    if (pill && pillName) {
        pillName.textContent = targetNode.name || targetNode.id;
        pill.classList.remove('hidden');
    }

    // Открываем развернутую шторку (полный вид с описанием)
    showKgNodeDrawer(targetNode, false);
    triggerHaptic('light');

    if (currentForceGraphInstance) {
        currentForceGraphInstance.refresh();
    }
}

function focusNodeStep2(targetNode) {
    activeSearchTargetId = String(targetNode.id);
    activeSelectedLink = null;
    nodeClickStep = 2;

    searchBackboneNodes.clear();
    searchBackboneLinkKeys.clear();
    searchHighlightNodes.clear();
    searchHighlightNodes.add(activeSearchTargetId);
    searchHighlightLinkKeys.clear();

    const cleanData = getCleanGraphData();
    const allLinks = (cleanData.links && cleanData.links.length > 0)
        ? cleanData.links
        : ((currentKgGraphData && currentKgGraphData.edges) ? currentKgGraphData.edges : []);

    const nodeMap = new Map(cleanData.nodes.map(n => [String(n.id), n]));
    const rootNode = cleanData.nodes.find(n => n.level === 0);
    const rootId = rootNode ? String(rootNode.id) : null;

    // 1. Магистраль от ядра к институту и целевому узлу
    let currNode = targetNode;
    while (currNode && currNode.parent_id) {
        const pId = String(currNode.parent_id);
        const parentNode = nodeMap.get(pId);
        if (!parentNode) break;

        searchHighlightNodes.add(pId);
        searchBackboneNodes.add(pId);

        const cId = String(currNode.id);
        const pEdge = allLinks.find(e => {
            const s = String((typeof e.source === 'object' && e.source !== null) ? e.source.id : e.source);
            const t = String((typeof e.target === 'object' && e.target !== null) ? e.target.id : e.target);
            return (s === pId && t === cId) || (s === cId && t === pId);
        });

        if (pEdge) {
            const lKey = pEdge.__key || getGraphLinkKey(pEdge.source, pEdge.target);
            searchBackboneLinkKeys.add(lKey);
            searchHighlightLinkKeys.add(lKey);
        }

        currNode = parentNode;
    }

    if (rootId && !searchHighlightNodes.has(rootId)) {
        const topNodeId = currNode ? String(currNode.id) : null;
        if (topNodeId && topNodeId !== rootId) {
            const rootEdge = allLinks.find(e => {
                const s = String((typeof e.source === 'object' && e.source !== null) ? e.source.id : e.source);
                const t = String((typeof e.target === 'object' && e.target !== null) ? e.target.id : e.target);
                return (s === rootId && t === topNodeId) || (s === topNodeId && t === rootId);
            });
            if (rootEdge) {
                searchHighlightNodes.add(rootId);
                searchBackboneNodes.add(rootId);
                const lKey = rootEdge.__key || getGraphLinkKey(rootEdge.source, rootEdge.target);
                searchBackboneLinkKeys.add(lKey);
                searchHighlightLinkKeys.add(lKey);
            }
        }
    }

    // 2. Все связи целевого узла (исходящие и входящие)
    allLinks.forEach(edge => {
        const sId = String((typeof edge.source === 'object' && edge.source !== null) ? edge.source.id : edge.source);
        const tId = String((typeof edge.target === 'object' && edge.target !== null) ? edge.target.id : edge.target);
        if (sId === activeSearchTargetId || tId === activeSearchTargetId) {
            const lKey = edge.__key || getGraphLinkKey(sId, tId);
            searchHighlightLinkKeys.add(lKey);
            searchHighlightNodes.add(sId);
            searchHighlightNodes.add(tId);
        }
    });

    const pill = document.getElementById('kg-selection-pill');
    const pillName = document.getElementById('kg-selection-pill-name');
    if (pill && pillName) {
        pillName.textContent = `${targetNode.name || targetNode.id} • Магистраль и связи (${searchHighlightLinkKeys.size})`;
        pill.classList.remove('hidden');
    }

    // Сворачиваем шторку в компактную полоску (Peek), чтобы весь граф связей был открыт на холсте
    showKgNodeDrawer(targetNode, true);
    triggerHaptic('medium');

    if (currentForceGraphInstance) {
        currentForceGraphInstance.refresh();
    }
}

window.selectSearchResult = function(targetNode, closeDropdown = true) {
    if (!targetNode) return;
    const resBox = document.getElementById('kg-search-results');
    if (closeDropdown && resBox) resBox.classList.add('hidden');
    focusNodeStep1(targetNode);
};

window.focusNodeInGraph = function(nodeId) {
    const cleanData = getCleanGraphData();
    if (!cleanData || !cleanData.nodes) return;
    const target = cleanData.nodes.find(n => String(n.id) === String(nodeId));
    if (!target) return;

    const nId = String(target.id);
    if (activeSearchTargetId !== nId) {
        // Тап по новому узлу -> Шаг 1: Фокус на понятии и развернутая шторка
        focusNodeStep1(target);
    } else if (nodeClickStep === 1) {
        // Повторный тап по тому же узлу -> Шаг 2: Подсветка связей (магистраль от ядра + разграничения)
        focusNodeStep2(target);
    } else {
        // Третий тап по тому же узлу -> Шаг 3: Полный сброс выделения
        window.clearKgSearch(true);
        window.closeKgNodeDrawer();
        triggerHaptic('light');
    }
};

window.highlightSessionInGraph = function(cards) {
    if (!cards || cards.length === 0) return;
    const cleanData = getCleanGraphData();
    if (!cleanData || !cleanData.nodes || cleanData.nodes.length === 0) return;

    searchHighlightNodes.clear();
    searchHighlightLinkKeys.clear();
    searchBackboneNodes.clear();
    searchBackboneLinkKeys.clear();

    const rootNode = cleanData.nodes.find(n => n.level === 0);
    const rootId = rootNode ? String(rootNode.id) : null;
    if (rootId) {
        searchBackboneNodes.add(rootId);
        searchHighlightNodes.add(rootId);
    }

    const matchedNodes = [];
    cards.forEach(card => {
        let node = null;
        if (card.id) {
            node = cleanData.nodes.find(n => n.card_id === card.id || (n.card_ids && n.card_ids.includes(card.id)));
        }
        if (!node && card.organ_slug) {
            node = cleanData.nodes.find(n => String(n.id) === String(card.organ_slug));
        }
        if (!node && card.translation) {
            const tLower = window.stripBlurMarkup(card.translation).toLowerCase().trim();
            node = cleanData.nodes.find(n => n.name && n.name.toLowerCase().trim() === tLower);
            if (!node) {
                node = cleanData.nodes.find(n => n.name && (tLower.includes(n.name.toLowerCase()) || n.name.toLowerCase().includes(tLower)));
            }
        }
        if (!node && card.text) {
            const qLower = card.text.toLowerCase().trim();
            node = cleanData.nodes.find(n => n.name && qLower.includes(n.name.toLowerCase().trim()));
            if (!node) {
                const words = qLower.match(/[a-zа-яё0-9]{4,}/g) || [];
                for (const w of words) {
                    const stem = w.slice(0, 5);
                    node = cleanData.nodes.find(n => n.name && n.name.toLowerCase().includes(stem));
                    if (node) break;
                }
            }
        }
        if (node && !matchedNodes.some(m => String(m.id) === String(node.id))) {
            matchedNodes.push(node);
        }
    });

    matchedNodes.forEach(node => {
        const nId = String(node.id);
        searchHighlightNodes.add(nId);
        searchBackboneNodes.add(nId);
        if (node.parent_id) {
            const pId = String(node.parent_id);
            searchHighlightNodes.add(pId);
            searchBackboneNodes.add(pId);
        }
    });

    const allLinks = (cleanData.links && cleanData.links.length > 0)
        ? cleanData.links
        : ((currentKgGraphData && currentKgGraphData.edges) ? currentKgGraphData.edges : []);

    allLinks.forEach(edge => {
        const sId = String((typeof edge.source === 'object' && edge.source !== null) ? edge.source.id : edge.source);
        const tId = String((typeof edge.target === 'object' && edge.target !== null) ? edge.target.id : edge.target);
        const lKey = edge.__key || getGraphLinkKey(sId, tId);

        if (searchBackboneNodes.has(sId) && searchBackboneNodes.has(tId)) {
            searchBackboneLinkKeys.add(lKey);
            searchHighlightLinkKeys.add(lKey);
        } else if (searchHighlightNodes.has(sId) && searchHighlightNodes.has(tId)) {
            searchHighlightLinkKeys.add(lKey);
        }
    });

    if (matchedNodes.length > 0) {
        activeSearchTargetId = String(matchedNodes[matchedNodes.length - 1].id);
    }

    if (currentForceGraphInstance) {
        currentForceGraphInstance.refresh();
        setTimeout(() => {
            if (currentForceGraphInstance) {
                currentForceGraphInstance.zoomToFit(600, 50);
            }
        }, 250);
    }

    const pill = document.getElementById('kg-selection-pill');
    const pillName = document.getElementById('kg-selection-pill-name');
    if (pill && pillName) {
        pillName.textContent = `Пройдено в блоке: ${matchedNodes.length} понятий`;
        pill.classList.remove('hidden');
    }
};

window.initForceGraph = async function(graphData) {
    const wrapper = document.getElementById('kg-graph-canvas-wrapper');
    if (!wrapper) return;

    const container = wrapper.parentElement || wrapper;
    const width = wrapper.clientWidth || container.clientWidth || window.innerWidth;
    const height = wrapper.clientHeight || container.clientHeight || (window.innerHeight - 150);

    const isDark = document.documentElement.classList.contains('dark');
    const bgColor = isDark ? '#0e0e0e' : '#fbfbfb';

    // 1. Если граф уже инициализирован, только обновляем размеры и возобновляем анимацию
    if (currentForceGraphInstance) {
        currentForceGraphInstance
            .width(width)
            .height(height)
            .backgroundColor(bgColor);
        if (currentForceGraphInstance.resumeAnimation) {
            currentForceGraphInstance.resumeAnimation();
        }
        setGraphLayout(currentKgLayout || 'radial');
        return;
    }

    // 2. Защита от параллельного двойного запуска конструктора
    if (isInitializingGraph) return;
    isInitializingGraph = true;

    try {
        if (!window.ForceGraph || !window.d3) {
            wrapper.innerHTML = `
                <div class="flex flex-col items-center justify-center p-6 text-center h-full min-h-[300px] text-neutral-600 dark:text-neutral-400">
                    <span class="material-symbols-outlined text-4xl text-primary animate-spin mb-2">sync</span>
                    <p class="font-mono text-sm font-bold text-neutral-800 dark:text-neutral-200 mb-1">Загрузка 2D-движка графа...</p>
                    <p class="text-xs text-neutral-500">Инициализация физической модели D3 и холста...</p>
                </div>
            `;
            try {
                await ensureGraphVendorLoaded();
            } catch (err) {
                wrapper.innerHTML = `
                    <div class="flex flex-col items-center justify-center p-6 text-center h-full min-h-[300px] text-neutral-600 dark:text-neutral-400">
                        <span class="material-symbols-outlined text-4xl text-amber-500 mb-2">account_tree</span>
                        <p class="font-mono text-sm font-bold text-neutral-800 dark:text-neutral-200 mb-1">2D-движок графа недоступен</p>
                        <p class="text-xs mb-4 max-w-sm">Скрипт 2D-визуализации не смог загрузиться из-за сетевых ограничений.</p>
                        <button onclick="window.loadKnowledgeGraph()" class="px-4 py-2 bg-primary text-on-primary rounded-xl font-mono text-xs font-bold uppercase transition-all shadow-xs cursor-pointer flex items-center gap-1.5">
                            <span class="material-symbols-outlined text-[16px]">refresh</span>
                            <span>Повторить</span>
                        </button>
                    </div>
                `;
                return;
            }
        }

        if (!window.ForceGraph) return;
        if (currentForceGraphInstance) return;

        const cleanData = getCleanGraphData();
        if (!cleanData || !cleanData.nodes || cleanData.nodes.length === 0) return;

        wrapper.innerHTML = '';
        isInitialLayoutFit = true;
        wrapper.addEventListener('pointerdown', (e) => {
            isInitialLayoutFit = false;
            lastPointerDownPos = { x: e.clientX, y: e.clientY, time: Date.now() };
        }, { passive: true });
        wrapper.addEventListener('touchstart', (e) => {
            isInitialLayoutFit = false;
            if (e.touches && e.touches[0]) {
                lastPointerDownPos = { x: e.touches[0].clientX, y: e.touches[0].clientY, time: Date.now() };
            }
        }, { passive: true });
        wrapper.addEventListener('wheel', () => { isInitialLayoutFit = false; }, { passive: true });

    currentForceGraphInstance = ForceGraph()(wrapper)
        .width(width)
        .height(height)
        .backgroundColor(bgColor)
        .nodeId('id')
        .nodeVal('val')
        .nodeLabel(node => `${node.name} (${KG_CATEGORY_NAMES[node.category] || node.category})`)
        .linkDirectionalArrowLength(link => {
            if (kgStructuralLinkBends(link) || link.__structural || link.__ring) return 0;  // без стрелок: дерево и кольцевые связи
            const lKey = link.__key || getGraphLinkKey(link.source, link.target);
            if (nodeClickStep === 2) {
                if (searchBackboneLinkKeys.has(lKey) || searchHighlightLinkKeys.has(lKey)) return 7.5;
                return 4.0;
            }
            if (nodeClickStep === 1) {
                const sId = (typeof link.source === 'object' && link.source !== null) ? String(link.source.id) : String(link.source);
                const tId = (typeof link.target === 'object' && link.target !== null) ? String(link.target.id) : String(link.target);
                if (sId === activeSearchTargetId || tId === activeSearchTargetId) return 7.0;
                return 5.0;
            }
            return 5.5;
        })
        .linkDirectionalArrowRelPos(0.88)
        .linkCurvature(link => link.__curvature || 0)
        .linkLineDash(link => (link.relation === 'prereq' ? [5, 4] : null))
        .linkColor(link => {
            const lKey = link.__key || getGraphLinkKey(link.source, link.target);
            const isHovered = hoveredLink === link || hoveredLinkKeys.has(lKey);
            if (isHovered) {
                return getKgRelationLinkColor(link.relation, true, isDark);
            }
            if (nodeClickStep === 2) {
                if (searchBackboneLinkKeys.has(lKey)) {
                    // Магистраль от истока к понятию (Sky Blue)
                    return isDark ? '#38bdf8' : '#0284c7';
                }
                if (searchHighlightLinkKeys.has(lKey)) {
                    // Исходящая или входящая связь/разграничение: яркий сочный цвет из приложения!
                    return getKgRelationLinkColor(link.relation, true, isDark);
                }
                return isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.05)';
            }
            if (nodeClickStep === 1) {
                // Шаг 1: Фокус на выбранном понятии. Прямые связи подсвечиваются ярче!
                const sId = (typeof link.source === 'object' && link.source !== null) ? String(link.source.id) : String(link.source);
                const tId = (typeof link.target === 'object' && link.target !== null) ? String(link.target.id) : String(link.target);
                if (sId === activeSearchTargetId || tId === activeSearchTargetId) {
                    return getKgRelationLinkColor(link.relation, true, isDark);
                }
                // Фоновые связи сохраняют читаемый цвет с комфортным смягчением
                return getKgRelationLinkColor(link.relation, false, isDark, 0.45);
            }
            if (searchHighlightNodes.size > 0 || activeSelectedLink) {
                if (searchBackboneLinkKeys.has(lKey)) {
                    return isDark ? '#38bdf8' : '#0284c7';
                }
                if (searchHighlightLinkKeys.has(lKey)) {
                    return getKgRelationLinkColor(link.relation, true, isDark);
                }
                return isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.05)';
            }
            if (hoveredNode || hoveredLink) {
                return isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)';
            }
            // Обычное состояние: дерево пути — ярко; связи между ветками — по кнопке «Связи»
            // (в круговой — едва заметными дугами, в слоях — скрыты, чтобы не перечёркивать слои)
            if (!link.__structural) {
                if (kgShowCrossLinks) return getKgRelationLinkColor(link.relation, false, isDark, 0.9);
                if (currentKgLayout === 'radial') return isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.05)';
                return 'rgba(0, 0, 0, 0)';
            }
            // «Созвездие»: линии от основ к облакам тем — фоном, иначе центр снова превращается в «ежа»
            if (currentKgLayout === 'constellation' && link.source && link.source.tier === 0 && link.target && link.target.tier >= 1) {
                return isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)';
            }
            return getKgRelationLinkColor(link.relation, false, isDark);
        })
        .linkWidth(link => {
            const lKey = link.__key || getGraphLinkKey(link.source, link.target);
            const isHovered = hoveredLink === link || hoveredLinkKeys.has(lKey);
            if (isHovered) return 3.0;
            if (nodeClickStep === 2) {
                if (searchBackboneLinkKeys.has(lKey)) return 3.2; // Магистраль от истока
                if (searchHighlightLinkKeys.has(lKey)) return 2.8; // Связи и разграничения
                return 0.5;
            }
            if (nodeClickStep === 1) {
                const sId = (typeof link.source === 'object' && link.source !== null) ? String(link.source.id) : String(link.source);
                const tId = (typeof link.target === 'object' && link.target !== null) ? String(link.target.id) : String(link.target);
                if (sId === activeSearchTargetId || tId === activeSearchTargetId) {
                    return 2.4; // Прямые связи выбранного понятия выделены заметно
                }
                return 0.8;
            }
            if (searchHighlightNodes.size > 0 || activeSelectedLink) {
                if (searchBackboneLinkKeys.has(lKey)) return 3.0;
                if (searchHighlightLinkKeys.has(lKey)) return 2.8;
                return 0.5;
            }
            // Обычное состояние: 1.2px для структурных связей, 1.6px для разграничений и исключений
            const rel = (link.relation || '').toLowerCase();
            if (rel === 'demarcated_from' || rel === 'excludes_application' || rel === 'appealed_to') {
                return 1.6;
            }
            return 1.2;
        })
        .linkDirectionalParticles(() => 0) // Без вырвиглазных бегущих частиц!
        .onRenderFramePre((ctx, globalScale) => {
            drawPathCourse(ctx, globalScale);
            try {
                if (currentForceGraphInstance && typeof currentForceGraphInstance.screen2GraphCoords === 'function') {
                    const pad = 120;
                    const w = currentForceGraphInstance.width ? currentForceGraphInstance.width() : ctx.canvas.width;
                    const h = currentForceGraphInstance.height ? currentForceGraphInstance.height() : ctx.canvas.height;
                    const tl = currentForceGraphInstance.screen2GraphCoords(-pad, -pad);
                    const br = currentForceGraphInstance.screen2GraphCoords(w + pad, h + pad);
                    if (tl && br && Number.isFinite(tl.x) && Number.isFinite(br.x)) {
                        kgViewportBounds.minX = Math.min(tl.x, br.x);
                        kgViewportBounds.maxX = Math.max(tl.x, br.x);
                        kgViewportBounds.minY = Math.min(tl.y, br.y);
                        kgViewportBounds.maxY = Math.max(tl.y, br.y);
                        return;
                    }
                }
                kgViewportBounds.minX = -1e6;
                kgViewportBounds.maxX = 1e6;
                kgViewportBounds.minY = -1e6;
                kgViewportBounds.maxY = 1e6;
            } catch (_) {
                kgViewportBounds.minX = -1e6;
                kgViewportBounds.maxX = 1e6;
                kgViewportBounds.minY = -1e6;
                kgViewportBounds.maxY = 1e6;
            }
        })
        .linkCanvasObjectMode(link => (kgStructuralLinkBends(link) || link.__ring ? 'replace' : 'after'))
        .linkCanvasObject((link, ctx, globalScale) => {
            if (link.__ring) {
                drawRingRoadLink(link, ctx, globalScale);
                return;
            }
            // Линия дерева в слоистых раскладках — ломаная «оргчарта» через изгибы из раскладки
            const bends = kgStructuralLinkBends(link);
            if (bends) {
                if (!link.source || !link.target || !Number.isFinite(link.source.x) || !Number.isFinite(link.target.x)) return;
                const colorFn = currentForceGraphInstance.linkColor();
                const widthFn = currentForceGraphInstance.linkWidth();
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(link.source.x, link.source.y);
                bends.forEach(pt => ctx.lineTo(pt.x, pt.y));
                ctx.lineTo(link.target.x, link.target.y);
                ctx.strokeStyle = typeof colorFn === 'function' ? colorFn(link) : colorFn;
                ctx.lineWidth = (typeof widthFn === 'function' ? widthFn(link) : widthFn) / globalScale;
                if (link.relation === 'prereq') ctx.setLineDash([5 / globalScale, 4 / globalScale]);
                ctx.stroke();
                ctx.restore();
                return;
            }
            try {
                if (!link.source || !link.target) return;
                const sx = Number.isFinite(link.source.x) ? link.source.x : null;
                const sy = Number.isFinite(link.source.y) ? link.source.y : null;
                const tx = Number.isFinite(link.target.x) ? link.target.x : null;
                const ty = Number.isFinite(link.target.y) ? link.target.y : null;
                if (sx === null || sy === null || tx === null || ty === null) return;

                const lKey = link.__key || getGraphLinkKey(link.source, link.target);
                const isHovered = hoveredLink === link || hoveredLinkKeys.has(lKey);
                const isBackbone = searchBackboneLinkKeys.has(lKey);
                const isHighlightEdge = searchHighlightLinkKeys.has(lKey);

                // Подписи отображаются ТОЛЬКО на шаге 2 (подсветка связей и магистрали) или при наведении на ПК
                const shouldShowEdgeLabel = (nodeClickStep === 2 && (isBackbone || isHighlightEdge)) || isHovered;
                if (!shouldShowEdgeLabel) return;

                const relStyle = getKgRelationStyle(link.relation);
                const label = link.label || relStyle.label;
                if (!label) return;

                let midX = (sx + tx) / 2;
                let midY = (sy + ty) / 2;

                const curvature = link.__curvature || 0;
                if (curvature !== 0) {
                    const dx = tx - sx;
                    const dy = ty - sy;
                    midX += -dy * curvature * 0.5;
                    midY += dx * curvature * 0.5;
                }
                if (!Number.isFinite(midX) || !Number.isFinite(midY)) return;

                // Viewport Culling для подписи связи без вызова getTransform()
                if (midX < kgViewportBounds.minX || midX > kgViewportBounds.maxX ||
                    midY < kgViewportBounds.minY || midY > kgViewportBounds.maxY) {
                    return;
                }

                ctx.save();
                if (!isHovered && globalScale < 1.40) {
                    ctx.globalAlpha = Math.min(1.0, Math.max(0.1, (globalScale - 1.25) / 0.15));
                }
                if (searchHighlightNodes.size > 0 && !searchHighlightLinkKeys.has(lKey)) {
                    ctx.globalAlpha = 0.05;
                } else if ((hoveredNode || hoveredLink) && !isHovered) {
                    ctx.globalAlpha = 0.15;
                }

                const fontSize = 9;
                ctx.font = `500 ${fontSize}px Inter, "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';

                // Кэширование измерений текста на ребре для ликвидации просадок FPS (0 повторных measureText в кадре)
                if (link.__cachedLabel !== label || !link.__pillW) {
                    link.__cachedLabel = label;
                    const textWidth = ctx.measureText(label).width;
                    link.__textWidth = textWidth;
                    link.__pillW = textWidth + 9.0;
                    link.__pillH = fontSize + 5.0;
                }
                const pillW = link.__pillW;
                const pillH = link.__pillH;

                // Background chip
                ctx.beginPath();
                const pillR = 3.5;
                if (ctx.roundRect) {
                    ctx.roundRect(midX - pillW / 2, midY - pillH / 2, pillW, pillH, pillR);
                } else {
                    ctx.rect(midX - pillW / 2, midY - pillH / 2, pillW, pillH);
                }
                ctx.fillStyle = isDark ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.94)';
                ctx.fill();

                // Chip border
                const isEdgeLit = (nodeClickStep === 2 && (isBackbone || isHighlightEdge)) || isHovered;
                ctx.strokeStyle = isEdgeLit
                    ? (isBackbone ? (isDark ? '#38bdf8' : '#0284c7') : (isDark ? (relStyle.color || '#38bdf8') : (relStyle.lightColor || '#0284c7')))
                    : (isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.15)');
                ctx.lineWidth = isEdgeLit ? 1.6 : 0.8;
                ctx.stroke();

                // Text
                ctx.fillStyle = isDark ? '#f1f5f9' : '#0f172a';
                ctx.fillText(label, midX, midY);

                ctx.restore();
            } catch (_) {
                // Предотвращаем падение всего цикла анимации при специфичных сбоях холста
            }
        })
        .onNodeHover(node => {
            const isTouch = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0) || (window.Telegram && window.Telegram.WebApp);
            if (isTouch) return; // На смартфонах узлы выбираются по клику (onNodeClick), чтобы жесты зума не вызывали ложных срабатываний
            if ((!node && !hoveredNode) || (node && hoveredNode && node.id === hoveredNode.id)) return;
            hoveredNode = node || null;
            hoveredLinkKeys.clear();
            hoveredNeighborNodeIds.clear();

            if (node) {
                wrapper.style.cursor = 'pointer';
                const nId = String(node.id);
                hoveredNeighborNodeIds.add(nId);
                const gData = currentForceGraphInstance.graphData ? currentForceGraphInstance.graphData() : getCleanGraphData();
                if (gData && gData.links) {
                    gData.links.forEach(l => {
                        const sId = String((typeof l.source === 'object' && l.source !== null) ? l.source.id : l.source);
                        const tId = String((typeof l.target === 'object' && l.target !== null) ? l.target.id : l.target);
                        if (sId === nId || tId === nId) {
                            hoveredLinkKeys.add(l.__key || getGraphLinkKey(sId, tId));
                            hoveredNeighborNodeIds.add(sId);
                            hoveredNeighborNodeIds.add(tId);
                        }
                    });
                }
            } else {
                wrapper.style.cursor = null;
            }
            if (currentForceGraphInstance) {
                currentForceGraphInstance.refresh();
            }
        })
        .warmupTicks(0)
        .cooldownTicks(45)
        .d3VelocityDecay(0.45) // Быстрый и плавный разогрев на мобильных устройствах без блокировки UI-потока
        .onDagError(() => false)
        .onEngineStop(() => {
            if (isInitialLayoutFit && currentForceGraphInstance && currentKgView === 'graph') {
                isInitialLayoutFit = false;
                currentForceGraphInstance.zoomToFit(400, 35);
            }
        })
        .onNodeDrag(() => {
            isInitialLayoutFit = false;
        })
        .onNodeDragEnd(() => {
            isInitialLayoutFit = false;
        })
        .nodeCanvasObject((node, ctx, globalScale) => {
            try {
                if (!node || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return;

                // 0. Viewport Culling: мгновенно отсекаем узлы за пределами видимого экрана (0 DOMMatrix allocations)
                if (node.x < kgViewportBounds.minX || node.x > kgViewportBounds.maxX ||
                    node.y < kgViewportBounds.minY || node.y > kgViewportBounds.maxY) {
                    return;
                }

                const hasActiveSelection = searchHighlightNodes.size > 0;
                const isHighlighted = !hasActiveSelection || searchHighlightNodes.has(String(node.id));
                const isTarget = activeSearchTargetId === String(node.id);
                const isBackboneNode = searchBackboneNodes.has(String(node.id));
                const label = node.name || node.id;
                const baseR = Math.max(3.0, (node.val || 4) * 0.75);
                const radius = baseR * (isTarget ? 1.4 : (isBackboneNode ? 1.15 : 1.0));
                const currentDark = isDark;

                ctx.save();
            const isHoverActive = Boolean(hoveredNode || hoveredLink);
            const isHovered = (hoveredNode && String(hoveredNode.id) === String(node.id));
            const isHoverNeighbor = hoveredNeighborNodeIds.has(String(node.id));

            if (nodeClickStep === 2) {
                if (!isHighlighted) {
                    ctx.globalAlpha = 0.08;
                } else if (isHoverActive && !isHoverNeighbor) {
                    ctx.globalAlpha = 0.25;
                }
            } else if (nodeClickStep === 1) {
                if (!isTarget) {
                    ctx.globalAlpha = 0.65;
                }
            } else if (hasActiveSelection) {
                if (!isHighlighted) {
                    ctx.globalAlpha = 0.08;
                } else if (isHoverActive && !isHoverNeighbor) {
                    ctx.globalAlpha = 0.25;
                }
            } else if (isHoverActive && !isHoverNeighbor) {
                ctx.globalAlpha = 0.20;
            }

            // 1. Цвет узлов в зависимости от роли, фокуса и FSRS-статуса изучения
            let nodeFill;
            let nodeStroke;
            let strokeWidth = 1.0;
            const cardState = node.card_state !== undefined ? node.card_state : (node.is_learned ? 2 : 0);

            if (isTarget) {
                // Целевой узел: чистый высокий контраст с акцентным фокусом
                nodeFill = currentDark ? '#ffffff' : '#0f172a';
                nodeStroke = currentDark ? '#38bdf8' : '#0284c7';
                strokeWidth = 2.4;

                // Акцентный ореол активного фокуса
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + 4.5, 0, 2 * Math.PI, false);
                ctx.strokeStyle = currentDark ? '#38bdf8' : '#0284c7';
                ctx.lineWidth = 2.0;
                ctx.stroke();

            } else if (isBackboneNode) {
                // Узлы магистрали (Корень и Родительский институт)
                nodeFill = currentDark ? '#e2e8f0' : '#334155';
                nodeStroke = currentDark ? 'rgba(56, 189, 248, 0.6)' : 'rgba(2, 132, 199, 0.6)';
                strokeWidth = 1.6;

            } else if (hasActiveSelection && isHighlighted) {
                // Соседние понятия ветви
                const catColor = getKgNodeColor(node.category);
                if (cardState === 2) {
                    nodeFill = currentDark ? '#059669' : '#10b981';
                    nodeStroke = currentDark ? '#34d399' : '#047857';
                } else if (cardState === 1 || cardState === 3) {
                    nodeFill = currentDark ? '#1d4ed8' : '#3b82f6';
                    nodeStroke = currentDark ? '#60a5fa' : '#1d4ed8';
                } else {
                    nodeFill = currentDark ? '#181e29' : '#f8fafc';
                    nodeStroke = catColor;
                }
                strokeWidth = 1.5;

            } else {
                // ОБЫЧНОЕ СОСТОЯНИЕ
                if (node.level === 0) {
                    nodeFill = currentDark ? '#ffffff' : '#0f172a';
                    nodeStroke = currentDark ? '#38bdf8' : '#0284c7';
                    strokeWidth = 2.4;
                } else if (node.level === 1) {
                    if (cardState === 2) {
                        nodeFill = currentDark ? '#065f46' : '#059669';
                        nodeStroke = '#10b981';
                        strokeWidth = 2.0;
                    } else if (cardState === 1 || cardState === 3) {
                        nodeFill = currentDark ? '#1e3a8a' : '#2563eb';
                        nodeStroke = '#3b82f6';
                        strokeWidth = 2.0;
                    } else {
                        // Неизученный институт: золотисто-янтарный цвет категории authority (как в приложении)
                        nodeFill = currentDark ? '#292524' : '#fef3c7';
                        nodeStroke = currentDark ? '#fbbf24' : '#d97706';
                        strokeWidth = 1.8;
                    }
                } else {
                    const catColor = getKgNodeColor(node.category);
                    if (cardState === 2) {
                        // Изучено (Mastered): выразительный изумрудный цвет
                        nodeFill = currentDark ? '#059669' : '#10b981';
                        nodeStroke = currentDark ? '#34d399' : '#047857';
                        strokeWidth = 1.4;
                    } else if (cardState === 1 || cardState === 3) {
                        // В процессе изучения: выразительный синий цвет
                        nodeFill = currentDark ? '#1d4ed8' : '#3b82f6';
                        nodeStroke = currentDark ? '#60a5fa' : '#1d4ed8';
                        strokeWidth = 1.4;
                    } else {
                        // Новое понятие: темная сердцевина и окантовка цвета категории из приложения!
                        nodeFill = currentDark ? '#181e29' : '#f8fafc';
                        nodeStroke = catColor;
                        strokeWidth = 1.4;
                    }
                }
            }

            // «Путь знаний»: цвет узла определяется его статусом, закрытые узлы — бледные силуэты
            if (node.status && !isTarget) {
                const statusColor = getKgNodeColor(node.status);
                if (node.status === 'locked') {
                    nodeFill = currentDark ? '#1e293b' : '#f1f5f9';
                    nodeStroke = currentDark ? 'rgba(148, 163, 184, 0.45)' : 'rgba(100, 116, 139, 0.45)';
                    strokeWidth = 1.0;
                } else {
                    nodeFill = statusColor;
                    nodeStroke = currentDark ? '#ffffff' : '#0f172a';
                    strokeWidth = node.status === 'open' ? 2.2 : 1.4;
                }
            }

            // 2. Тело узла
            ctx.beginPath();
            ctx.arc(node.x, node.y, radius, 0, 2 * Math.PI, false);
            ctx.fillStyle = nodeFill;
            ctx.fill();

            // 3. Окантовка узла
            ctx.lineWidth = strokeWidth;
            ctx.strokeStyle = nodeStroke;
            ctx.stroke();

            // 3.1. Индикация изученности карточки (Learning Status Ring & Glow)
            if (cardState === 2) {
                // Изучено / Mastered: Изумрудное кольцо статуса
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + (node.level <= 1 ? 3.2 : 2.2), 0, 2 * Math.PI, false);
                ctx.strokeStyle = '#10b981';
                ctx.lineWidth = node.level <= 1 ? 2.2 : 1.8;
                ctx.stroke();
            } else if (cardState === 1 || cardState === 3) {
                // В процессе изучения: Синее кольцо статуса
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + (node.level <= 1 ? 3.2 : 2.2), 0, 2 * Math.PI, false);
                ctx.strokeStyle = '#3b82f6';
                ctx.lineWidth = node.level <= 1 ? 2.2 : 1.8;
                ctx.stroke();
            }

            // 3.2. Акцентный ореол наведенного узла
            if (!isTarget && isHovered) {
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + 3.8, 0, 2 * Math.PI, false);
                ctx.strokeStyle = currentDark ? '#38bdf8' : '#0284c7';
                ctx.lineWidth = 1.8;
                ctx.stroke();
            }

            // 3.3. Акцентный ореол ядра курса (корень графа)
            if (node.level === 0 && !isTarget) {
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius + 4.2, 0, 2 * Math.PI, false);
                ctx.strokeStyle = currentDark ? 'rgba(56, 189, 248, 0.40)' : 'rgba(2, 132, 199, 0.35)';
                ctx.lineWidth = 1.6;
                ctx.stroke();
            }

            // 3.4. Карточки узла — спутники по кругу (без физики и линий); закрашены уже отвеченные
            if (node.cards_total && globalScale >= 0.45) {
                const total = Math.min(node.cards_total, 16);
                const answered = Math.round((node.cards_answered || 0) * total / node.cards_total);
                const orbit = radius + 4.5;
                const dotR = Math.max(0.9, Math.min(1.6, radius * 0.22));
                for (let i = 0; i < total; i++) {
                    const a = (2 * Math.PI * i) / total - Math.PI / 2;
                    ctx.beginPath();
                    ctx.arc(node.x + Math.cos(a) * orbit, node.y + Math.sin(a) * orbit, dotR, 0, 2 * Math.PI, false);
                    ctx.fillStyle = i < answered
                        ? '#10b981'
                        : (node.status === 'locked'
                            ? (currentDark ? 'rgba(148, 163, 184, 0.35)' : 'rgba(100, 116, 139, 0.35)')
                            : (currentDark ? 'rgba(148, 163, 184, 0.8)' : 'rgba(71, 85, 105, 0.75)'));
                    ctx.fill();
                }
            }

            // 4. Текстовая плашка-метка узла (Obsidian-Style Semantic Zoom LOD)
            let shouldShowLabel = false;
            let labelAlpha = 1.0;
            if (isTarget) {
                // Выделенный целевой узел виден всегда
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else if (nodeClickStep === 2 && (isBackboneNode || (hasActiveSelection && isHighlighted))) {
                // На шаге 2 магистраль и связанные понятия видны всегда
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else if (isHovered || isHoverNeighbor) {
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else if (hasActiveSelection && isHighlighted && nodeClickStep !== 1) {
                // Соседние понятия активной ветки показываются при комфортном масштабе
                shouldShowLabel = globalScale >= 0.70;
                labelAlpha = Math.min(1.0, Math.max(0.0, (globalScale - 0.65) / 0.15));
            } else if (node.level === 0) {
                // Заголовок курса (корень) виден всегда
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else if (node.level === 1) {
                // Темы подписаны всегда: вместе с основами это скелет предмета
                shouldShowLabel = true;
                labelAlpha = 1.0;
            } else {
                // Понятия появляются при глубоком приближении с плавным переходом 1.80 - 2.10
                shouldShowLabel = globalScale >= 1.80;
                labelAlpha = Math.min(1.0, Math.max(0.0, (globalScale - 1.80) / 0.30));
            }

            if (isHighlighted && shouldShowLabel && labelAlpha > 0.02) {
                const prevLabelAlpha = ctx.globalAlpha;
                ctx.globalAlpha = prevLabelAlpha * labelAlpha;

                // Фиксированный размер шрифта в мировых координатах (без раздувания при отдалении!)
                // В «Созвездии» подписи тем держат размер на экране при отдалении: обзор читается без приближения (основы подписаны облаком «Основы»)
                const keepSize = currentKgLayout === 'constellation' && node.level === 1 ? Math.max(1, 0.9 / globalScale) : 1;
                const baseFontSize = (isTarget ? 11 : (node.level === 0 ? 12 : (isBackboneNode || node.level === 1 ? 9.5 : 8))) * keepSize;
                ctx.font = `${isTarget || isBackboneNode || node.level <= 1 ? '700' : '500'} ${baseFontSize}px "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';

                // Кэширование разбиения строк и измерений ширины для предотвращения просадки FPS
                if (!node.__lines || node.__lastLabel !== label) {
                    node.__lines = wrapNodeText(label, node.level === 0 ? 22 : 16);
                    node.__lastLabel = label;
                    node.__lineMetrics = null;
                }

                const lineHeight = baseFontSize + 3.0;
                const startY = node.y + radius + 4.5 + (lineHeight / 2);

                if (!node.__lineMetrics || node.__lineMetricsSize !== baseFontSize) {
                    const padX = 4.0;
                    const padY = 2.5;
                    node.__lineMetricsSize = baseFontSize;
                    node.__lineMetrics = node.__lines.map(line => {
                        const textW = ctx.measureText(line).width;
                        return {
                            pillW: textW + (padX * 2),
                            pillH: baseFontSize + (padY * 2)
                        };
                    });
                }

                node.__lines.forEach((line, i) => {
                    const lineY = startY + (i * lineHeight);
                    const metrics = node.__lineMetrics[i] || { pillW: 40, pillH: baseFontSize + 5.0 };
                    const pillW = metrics.pillW;
                    const pillH = metrics.pillH;

                    // Фон плашки
                    if (isTarget) {
                        ctx.fillStyle = currentDark ? '#ffffff' : '#0f172a';
                    } else if (isBackboneNode) {
                        ctx.fillStyle = currentDark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(15, 23, 42, 0.16)';
                    } else {
                        ctx.fillStyle = currentDark ? 'rgba(18, 18, 18, 0.88)' : 'rgba(255, 255, 255, 0.94)';
                    }

                    ctx.beginPath();
                    const pillRadius = 3.0;
                    if (ctx.roundRect) {
                        ctx.roundRect(node.x - pillW / 2, lineY - pillH / 2, pillW, pillH, pillRadius);
                    } else {
                        ctx.rect(node.x - pillW / 2, lineY - pillH / 2, pillW, pillH);
                    }
                    ctx.fill();

                    // Рамка плашки
                    if (isTarget) {
                        ctx.strokeStyle = currentDark ? '#e2e8f0' : '#1e293b';
                        ctx.lineWidth = 1.0;
                    } else if (isBackboneNode) {
                        ctx.strokeStyle = currentDark ? 'rgba(255, 255, 255, 0.35)' : 'rgba(15, 23, 42, 0.25)';
                        ctx.lineWidth = 0.8;
                    } else {
                        ctx.strokeStyle = currentDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)';
                        ctx.lineWidth = 0.6;
                    }
                    ctx.stroke();

                    // Текст плашки
                    if (isTarget) {
                        ctx.fillStyle = currentDark ? '#000000' : '#ffffff';
                    } else if (isBackboneNode) {
                        ctx.fillStyle = currentDark ? '#ffffff' : '#0f172a';
                    } else {
                        ctx.fillStyle = currentDark ? '#f8fafc' : '#0f172a';
                    }
                    ctx.fillText(line, node.x, lineY);
                });

                ctx.globalAlpha = prevLabelAlpha;
            }

            ctx.restore();
            } catch (_) {
                // Предотвращаем срыв отрисовки холста
            }
        })
        .nodePointerAreaPaint((node, color, ctx) => {
            try {
                if (!node || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return;
                if (node.x < kgViewportBounds.minX || node.x > kgViewportBounds.maxX ||
                    node.y < kgViewportBounds.minY || node.y > kgViewportBounds.maxY) {
                    return;
                }

                const baseR = Math.max(3.0, (node.val || 4) * 0.75);
                const radius = Math.max(26, baseR + 10);
                ctx.fillStyle = color;
                ctx.beginPath();
                ctx.arc(node.x, node.y, radius, 0, 2 * Math.PI, false);
                ctx.fill();
            } catch (_) {
                // Предотвращаем падение при сбоях сенсорного хит-теста
            }
        })
        .onNodeClick(node => {
            if (!node || !node.id) return;
            const now = Date.now();
            if (now - (window.__lastKgNodeClickTime || 0) < 250) return;
            window.__lastKgNodeClickTime = now;
            focusNodeInGraph(node.id);
        })
        .onBackgroundClick(event => {
            const resBox = document.getElementById('kg-search-results');
            if (resBox) resBox.classList.add('hidden');

            hoveredNode = null;
            hoveredLink = null;
            hoveredLinkKeys.clear();
            hoveredNeighborNodeIds.clear();

            // Защита от случайного сброса при перетаскивании (pan/drag) холста
            if (lastPointerDownPos && event) {
                const dx = Math.abs(event.clientX - lastPointerDownPos.x);
                const dy = Math.abs(event.clientY - lastPointerDownPos.y);
                const dt = Date.now() - (lastPointerDownPos.time || 0);
                if (dx > 7 || dy > 7 || dt > 650) {
                    return; // Пользователь панорамировал или зумил карту, не сбрасываем!
                }
            }

            // Закрываем шторку узла при клике на свободный фон
            const drawer = document.getElementById('kg-node-drawer');
            const isDrawerOpen = drawer && !drawer.classList.contains('hidden');
            if (isDrawerOpen) {
                closeKgNodeDrawer();
            }

            // Сброс выделения с сохранением зума и координат камеры (preserveCamera: true)
            if (activeSearchTargetId || activeSelectedLink || searchHighlightNodes.size > 0 || nodeClickStep > 0) {
                window.clearKgSearch(true);
            } else if (currentForceGraphInstance) {
                currentForceGraphInstance.refresh();
            }
        });

    setGraphLayout(currentKgLayout || 'radial');

    // Resize on window resize (remove previous listener to prevent memory leak and duplicate events)
    if (kgResizeHandler) {
        window.removeEventListener('resize', kgResizeHandler);
    }
    kgResizeHandler = () => {
        if (currentForceGraphInstance && currentKgView === 'graph') {
            const w = wrapper.clientWidth || (wrapper.parentElement ? wrapper.parentElement.clientWidth : 0) || window.innerWidth;
            const h = wrapper.clientHeight || (wrapper.parentElement ? wrapper.parentElement.clientHeight : 0) || (window.innerHeight - 150);
            currentForceGraphInstance.width(w).height(h);
        }
    };
    window.addEventListener('resize', kgResizeHandler);
    } finally {
        isInitializingGraph = false;
    }
};

window.zoomGraph = function(factor) {
    if (!currentForceGraphInstance) return;
    const currentZoom = currentForceGraphInstance.zoom();
    currentForceGraphInstance.zoom(currentZoom * factor, 300);
};

window.resetGraphZoom = function() {
    if (!currentForceGraphInstance) return;
    currentForceGraphInstance.zoomToFit(400, 40);
    triggerHaptic('light');
};

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const modal = document.getElementById('knowledge-graph-modal');
        if (modal && !modal.classList.contains('hidden') && currentKgView === 'graph') {
            if (activeSearchTargetId || activeSelectedLink || searchHighlightNodes.size > 0) {
                window.clearKgSearch(true);
            }
        }
    }
});

window.collapseKgNodeDrawer = function() {
    isDrawerCollapsed = true;
    const body = document.getElementById('kg-drawer-body');
    const toggleIcon = document.getElementById('kg-drawer-toggle-icon');
    if (body) {
        body.classList.add('hidden');
    }
    if (toggleIcon) {
        toggleIcon.textContent = 'expand_less';
    }
};

window.expandKgNodeDrawer = function() {
    isDrawerCollapsed = false;
    const body = document.getElementById('kg-drawer-body');
    const toggleIcon = document.getElementById('kg-drawer-toggle-icon');
    if (body) {
        body.classList.remove('hidden');
    }
    if (toggleIcon) {
        toggleIcon.textContent = 'expand_more';
    }
};

window.toggleKgNodeDrawerCollapse = function() {
    if (isDrawerCollapsed) {
        window.expandKgNodeDrawer();
    } else {
        window.collapseKgNodeDrawer();
    }
    triggerHaptic('light');
};

let kgDrawerGesturesInitialized = false;

function initKgDrawerGestures() {
    if (kgDrawerGesturesInitialized) return;
    kgDrawerGesturesInitialized = true;

    const drawer = document.getElementById('kg-node-drawer');
    const handle = document.getElementById('kg-drawer-handle');
    const header = document.getElementById('kg-drawer-header');
    if (!drawer) return;

    if (header) {
        header.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            window.toggleKgNodeDrawerCollapse();
        });
    }

    let startY = 0;
    let startX = 0;
    let startTime = 0;

    const onTouchStart = (e) => {
        if (!e.touches || e.touches.length === 0) return;
        startY = e.touches[0].clientY;
        startX = e.touches[0].clientX;
        startTime = Date.now();
    };

    const onTouchEnd = (e) => {
        if (!e.changedTouches || e.changedTouches.length === 0) return;
        const endY = e.changedTouches[0].clientY;
        const endX = e.changedTouches[0].clientX;
        const deltaY = endY - startY;
        const deltaX = Math.abs(endX - startX);
        const dt = Date.now() - startTime;

        if (deltaX > Math.abs(deltaY) || dt > 800) return;

        if (deltaY > 35) {
            // Свайп вниз
            if (!isDrawerCollapsed) {
                window.collapseKgNodeDrawer();
                triggerHaptic('light');
            } else {
                window.clearKgSearch(true);
                window.closeKgNodeDrawer();
                triggerHaptic('medium');
            }
        } else if (deltaY < -35) {
            // Свайп вверх
            if (isDrawerCollapsed) {
                window.expandKgNodeDrawer();
                triggerHaptic('light');
            }
        }
    };

    if (handle) {
        handle.addEventListener('touchstart', onTouchStart, { passive: true });
        handle.addEventListener('touchend', onTouchEnd, { passive: true });
    }
    if (header) {
        header.addEventListener('touchstart', onTouchStart, { passive: true });
        header.addEventListener('touchend', onTouchEnd, { passive: true });
    }
}

window.showKgNodeDrawer = function(node, startCollapsed = false) {
    const drawer = document.getElementById('kg-node-drawer');
    const badge = document.getElementById('kg-drawer-badge');
    const statusBadge = document.getElementById('kg-drawer-status-badge');
    const title = document.getElementById('kg-drawer-title');
    const summary = document.getElementById('kg-drawer-summary');
    const linksContainer = document.getElementById('kg-drawer-links');
    const linksSection = document.getElementById('kg-drawer-links-section');
    const linksCountEl = document.getElementById('kg-drawer-links-count');
    const linksFilterEl = document.getElementById('kg-drawer-links-filter');
    const cardBtn = document.getElementById('kg-drawer-btn-card');

    if (!drawer) return;
    currentKgDrawerNode = node;

    const cat = node.category || 'authority';
    if (badge) {
        badge.className = `px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 badge-${cat}`;
        badge.textContent = KG_CATEGORY_NAMES[cat] || cat.toUpperCase();
    }

    if (statusBadge) {
        const cardState = node.card_state !== undefined ? node.card_state : (node.is_learned ? 2 : 0);
        if (cardState === 2) {
            statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20';
            statusBadge.textContent = 'Изучено';
            statusBadge.classList.remove('hidden');
        } else if (cardState === 1 || cardState === 3) {
            statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20';
            statusBadge.textContent = 'В процессе';
            statusBadge.classList.remove('hidden');
        } else if (node.total_leaves) {
            statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/20';
            statusBadge.textContent = `Прогресс ${node.learned_count || 0}/${node.total_leaves}`;
            statusBadge.classList.remove('hidden');
        } else if (node.level > 0) {
            statusBadge.className = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 bg-neutral-500/10 text-neutral-500 border border-neutral-500/20';
            statusBadge.textContent = 'Новое';
            statusBadge.classList.remove('hidden');
        } else {
            statusBadge.classList.add('hidden');
        }
    }

    renderPathDrawerState(node);

    if (cardBtn) {
        if (node.card_id) {
            cardBtn.classList.remove('hidden');
        } else {
            cardBtn.classList.add('hidden');
        }
    }

    if (title) title.textContent = node.name || node.id;
    if (summary) summary.textContent = node.summary || 'Детальное описание пока отсутствует.';

    // Рендер связей и разграничений
    if (linksContainer && currentKgGraphData) {
        linksContainer.innerHTML = '';
        const allEdges = currentKgGraphData ? (currentKgGraphData.edges || currentKgGraphData.links || []) : [];
        const connectedEdges = allEdges.filter(e => {
            const s = (typeof e.source === 'object' && e.source !== null) ? String(e.source.id) : String(e.source);
            const t = (typeof e.target === 'object' && e.target !== null) ? String(e.target.id) : String(e.target);
            return s === String(node.id) || t === String(node.id);
        });

        if (linksCountEl) linksCountEl.textContent = connectedEdges.length;

        if (connectedEdges.length > 0) {
            if (linksSection) linksSection.classList.remove('hidden');

            // Подсчет связей по группам
            const groups = {
                'all': connectedEdges.length,
                'subject_to_jurisdiction': connectedEdges.filter(e => (e.relation || 'subject_to_jurisdiction') === 'subject_to_jurisdiction').length,
                'demarcated_from': connectedEdges.filter(e => e.relation === 'demarcated_from').length,
                'other': connectedEdges.filter(e => e.relation !== 'subject_to_jurisdiction' && e.relation !== 'demarcated_from').length
            };

            // Если связей больше 8 (как у корня, где их 50+), отображаем табы фильтрации
            if (linksFilterEl) {
                if (connectedEdges.length > 8) {
                    linksFilterEl.innerHTML = '';
                    const tabDefs = [
                        { key: 'all', label: `Все (${groups.all})` },
                        { key: 'subject_to_jurisdiction', label: `Ветви (${groups.subject_to_jurisdiction})` }
                    ];
                    if (groups.demarcated_from > 0) tabDefs.push({ key: 'demarcated_from', label: `Разграничения (${groups.demarcated_from})` });
                    if (groups.other > 0) tabDefs.push({ key: 'other', label: `Иные (${groups.other})` });

                    tabDefs.forEach(td => {
                        const btn = document.createElement('button');
                        const isActive = currentLinksFilter === td.key;
                        btn.className = `px-1.5 py-0.5 rounded text-[9px] font-bold uppercase transition-all cursor-pointer ${
                            isActive ? 'bg-primary text-on-primary' : 'text-neutral-500 hover:text-primary bg-neutral-100 dark:bg-neutral-800'
                        }`;
                        btn.textContent = td.label;
                        btn.onclick = (ev) => {
                            ev.stopPropagation();
                            currentLinksFilter = td.key;
                            showKgNodeDrawer(node, isDrawerCollapsed);
                        };
                        linksFilterEl.appendChild(btn);
                    });
                    linksFilterEl.classList.remove('hidden');
                } else {
                    linksFilterEl.innerHTML = '';
                    linksFilterEl.classList.add('hidden');
                    currentLinksFilter = 'all';
                }
            }

            // Фильтрация связей в соответствии с выбранным табом
            const displayedEdges = connectedEdges.filter(e => {
                if (currentLinksFilter === 'all') return true;
                const rel = e.relation || 'subject_to_jurisdiction';
                if (currentLinksFilter === 'other') return rel !== 'subject_to_jurisdiction' && rel !== 'demarcated_from';
                return rel === currentLinksFilter;
            });

            displayedEdges.forEach(e => {
                const s = (typeof e.source === 'object' && e.source !== null) ? String(e.source.id) : String(e.source);
                const t = (typeof e.target === 'object' && e.target !== null) ? String(e.target.id) : String(e.target);
                const isOut = s === String(node.id);
                const otherId = isOut ? t : s;
                const otherNode = (currentKgGraphData.nodes || []).find(n => String(n.id) === String(otherId));
                const otherName = otherNode ? (otherNode.name || otherNode.id) : otherId;
                const otherCat = otherNode ? (otherNode.category || 'default') : 'default';
                const otherCatColor = getKgNodeColor(otherCat);
                const relationType = e.relation || 'subject_to_jurisdiction';
                const relStyle = getKgRelationStyle(relationType);
                const relationLabel = e.label || relStyle.label;

                const chip = document.createElement('div');
                chip.className = getKgRelationChipClass(relationType);
                chip.innerHTML = `
                    <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${otherCatColor};" title="${KG_CATEGORY_NAMES[otherCat] || otherCat}"></span>
                    <span class="rel-label font-bold inline-flex items-center gap-0.5">
                        <span class="material-symbols-outlined text-[13px]">${relStyle.icon}</span> ${escapeHTML(relationLabel)}:
                    </span>
                    <span class="font-medium text-neutral-900 dark:text-neutral-100 truncate max-w-[200px]">${escapeHTML(otherName)}</span>
                `;
                chip.onclick = () => {
                    if (!otherNode) return;
                    // В видах «Тропа / Фокус / Круги» связь ведёт в этот вид, а не в холст графа
                    if (typeof window.kgAltNavigate === 'function' && window.kgAltNavigate(otherNode.id)) return;
                    focusNodeInGraph(otherNode.id);
                };
                linksContainer.appendChild(chip);
            });
        } else {
            if (linksSection) linksSection.classList.add('hidden');
        }
    }

    initKgDrawerGestures();

    if (startCollapsed) {
        window.collapseKgNodeDrawer();
    } else {
        window.expandKgNodeDrawer();
    }

    if (drawer && !drawer.__touchIsolated) {
        drawer.__touchIsolated = true;
        drawer.addEventListener('touchstart', e => e.stopPropagation(), { passive: true });
        drawer.addEventListener('touchmove', e => e.stopPropagation(), { passive: true });
        drawer.addEventListener('pointerdown', e => e.stopPropagation(), { passive: true });
    }

    drawer.classList.remove('hidden');
};

let currentKgDrawerNode = null;

function renderPathDrawerState(node) {
    const lessonBtn = document.getElementById('kg-drawer-btn-lesson');
    const lessonLabel = document.getElementById('kg-drawer-btn-lesson-label');
    const hint = document.getElementById('kg-drawer-path-hint');
    const statusBadge = document.getElementById('kg-drawer-status-badge');
    if (!node.status) {
        if (lessonBtn) lessonBtn.classList.add('hidden');
        if (hint) hint.classList.add('hidden');
        return;
    }
    const tierName = PATH_TIER_NAMES[node.tier] || '';
    if (statusBadge) {
        statusBadge.classList.remove('hidden');
        statusBadge.className = `px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase shrink-0 badge-${node.status}`;
        statusBadge.textContent = node.cards_total
            ? `${tierName} · ${node.cards_answered}/${node.cards_total}`
            : tierName;
    }
    if (hint) {
        if (node.status === 'locked') {
            const byKey = new Map((currentKgGraphData.nodes || []).map(n => [n.id, n]));
            const missing = (node.prereq_keys || [])
                .map(k => byKey.get(k))
                .filter(n => n && n.status !== 'mastered')
                .map(n => `«${n.name}»`);
            hint.textContent = missing.length ? `Откроется после: ${missing.join(', ')}` : 'Пока закрыто';
            hint.classList.remove('hidden');
        } else if (node.status === 'lesson_done') {
            hint.textContent = 'Урок пройден. Карточки темы уже в тренировке.';
            hint.classList.remove('hidden');
        } else {
            hint.classList.add('hidden');
        }
    }
    const factsBtn = document.getElementById('kg-drawer-btn-facts');
    if (factsBtn) factsBtn.classList.toggle('hidden', !(node.status !== 'locked' && (node.facts_count || 0) > 0));
    if (lessonBtn) {
        const available = node.status !== 'locked' && node.lesson_status === 'ready';
        lessonBtn.classList.toggle('hidden', !available);
        if (lessonLabel) lessonLabel.textContent = node.status === 'open' ? 'Начать урок' : 'Повторить урок';
    }
}

window.openLessonForKgNode = function() {
    if (!currentKgDrawerNode || !currentKgDrawerNode.db_id) return;
    if (window.openLesson) {
        window.openLesson(currentKgDrawerNode.db_id);
    }
};

window.openFactsForKgNode = function() {
    if (!currentKgDrawerNode || !currentKgDrawerNode.db_id) return;
    if (window.openFactSheet) {
        window.openFactSheet(currentKgDrawerNode.db_id);
    }
};

window.closeKgNodeDrawer = function() {
    const drawer = document.getElementById('kg-node-drawer');
    if (drawer) drawer.classList.add('hidden');
    isDrawerCollapsed = false;
    currentKgDrawerNode = null;
};

window.openPracticeForKgNode = function() {
    const sub = currentKgSubject || (typeof getActiveDeckSubject === 'function' ? getActiveDeckSubject() : 'all');
    if (window.openPracticeModal) {
        window.openPracticeModal(sub);
    }
};

window.openCardForKgNode = function() {
    if (!currentKgDrawerNode || !currentKgDrawerNode.card_id) return;
    if (window.requestEditCard) {
        window.requestEditCard(currentKgDrawerNode.card_id);
    }
};



