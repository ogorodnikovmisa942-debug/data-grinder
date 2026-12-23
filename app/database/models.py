from sqlalchemy import Column, Integer, String, Float, Date, DateTime, Boolean, ForeignKey, JSON, Index, Text, UniqueConstraint, LargeBinary, func
from sqlalchemy.orm import relationship
from datetime import datetime, timezone
from app.database.session import Base

def utc_now() -> datetime:
    """Возвращает текущее время UTC в виде наивного datetime (для совместимости с SQLite)."""
    return datetime.now(timezone.utc).replace(tzinfo=None)

class Category(Base):
    __tablename__ = "categories"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, nullable=False)
    user_id = Column(String, nullable=False, index=True)
    
    # Реляционная связь с карточками
    cards = relationship("Card", back_populates="category")


class Phrase(Base):
    __tablename__ = "phrases"

    id = Column(Integer, primary_key=True, index=True)
    text = Column(String, nullable=False)  # Название темы или контекстный якорь (e.g., "ГК РФ Ст. 401")
    
    # Индексируем предмет для мгновенной Drill-Down фильтрации в статистике
    subject = Column(String, nullable=False, index=True)  # (e.g., "law_civil", "chinese_hsk3")
    user_id = Column(String, nullable=False, index=True, default="default_user")

    # Связь с карточками
    cards = relationship("Card", back_populates="phrase", cascade="all, delete-orphan")


class Card(Base):
    __tablename__ = "cards"
    __table_args__ = (
        Index("idx_card_user_subject", "user_id", "subject"),
        Index("idx_card_user_next_review", "user_id", "next_review"),
    )

    id = Column(Integer, primary_key=True, index=True)
    phrase_id = Column(Integer, ForeignKey("phrases.id"), nullable=False)
    category_id = Column(Integer, ForeignKey("categories.id"), nullable=True)
    user_id = Column(String, nullable=False, index=True, default="default_user")
    
    # Денормализация: храним предмет прямо в карте, чтобы выгребать Due-очередь без JOIN
    subject = Column(String, nullable=False, index=True)
    
    # Абстрагированные текстовые поля под любую дисциплину
    text = Column(String, nullable=False)            # Лицо (Иероглиф / Юр. термин / Название функции)
    secondary_text = Column(String, nullable=True)   # Подсказка (Пиньинь / Номер статьи / Сигнатура кода)
    translation = Column(String, nullable=False)     # Значение (Перевод / Юр. определение / Тело функции)
    
    # Метрики FSRS памяти
    difficulty = Column(Float, default=5.5)
    stability = Column(Float, default=0.0)
    state = Column(Integer, default=0)               # 0 = New, 1 = Learning, 2 = Review, 3 = Relearning
    
    # Тайминги обзоров
    last_review = Column(DateTime, nullable=True)
    next_review = Column(DateTime, nullable=False, index=True) # Индекс для быстрой сортировки по времени
    lapses = Column(Integer, default=0)
    
    # Когнитивные фичи MVP 2.0
    is_anchored = Column(Boolean, default=False)
    mnemonic = Column(JSON, nullable=True)           # Ассоциации от Gemini
    has_seen_intro = Column(Boolean, default=False)
    intro_phase = Column(Integer, default=0)
    content_type = Column(String, default="text")
    example = Column(String, nullable=True)

    # Топологический порядок изучения и структурная привязка (Curriculum-First)
    topological_rank = Column(Integer, default=0, index=True) # Порядковый номер изучения от корня к частностям
    organ_slug = Column(String, nullable=True, index=True)    # Идентификатор органа / института / школы
    layer = Column(Integer, default=1)                        # Когнитивный слой (0: скелет, 1: основы, 2: составы, 3: развилки/примеры)

    # Путь знаний: привязка к узлу графа и готовые дистракторы для практики
    node_id = Column(Integer, ForeignKey("knowledge_nodes.id", ondelete="SET NULL"), nullable=True, index=True)
    source_id = Column(Integer, ForeignKey("sources.id", ondelete="SET NULL"), nullable=True, index=True)  # из какого материала карточка
    answer_type = Column(String, nullable=True)   # term | date | number | organ | rule | criterion
    key_points = Column(JSON, nullable=True)      # открытые вопросы: [{"text", "variants": [...], "weight"}] для проверки без ИИ
    distractors = Column(JSON, nullable=True)     # 3 правдоподобных неверных ответа того же answer_type
    # Гиперкоррекция: до урока ученик уверенно ошибся в вопросе предтеста об этой карточке — первое повторение чуть раньше (app/services/pretest.py)
    hypercorrection = Column(Boolean, default=False, nullable=True)

    # Карточка из понимания: на каком экране урока человек ошибся или удивился (такие карточки идут первыми),
    # «не нужна» (отложена, не удалена) и своя аналогия с отметкой, где она ломается
    lesson_flag = Column(String(16), nullable=True)                 # erred | surprised
    is_suspended = Column(Boolean, default=False, nullable=True)    # отклонена человеком: в очередь не попадает
    user_analogy = Column(JSON, nullable=True)                      # {"text", "breaks", "checked", "at"}
    # Готовые колоды: карточка про то, что изменилось в законодательстве («⚡»); значение — id изменения из колоды
    change_id = Column(String(40), nullable=True, index=True)
    # Пометки пользователя: список кодов «flash» (⚡ изменилось), «star» (★ важно); change_id тоже считается «flash»
    marks = Column(JSON, nullable=True)

    # Реляционные связи
    phrase = relationship("Phrase", back_populates="cards")
    category = relationship("Category", back_populates="cards")
    logs = relationship("ReviewLog", back_populates="card", cascade="all, delete-orphan")


class ReviewLog(Base):
    __tablename__ = "review_logs"

    id = Column(Integer, primary_key=True, index=True)
    card_id = Column(Integer, ForeignKey("cards.id"), nullable=False)
    user_id = Column(String, nullable=False, index=True, default="default_user")
    rating = Column(Integer, nullable=False)         # 1 = Again, 2 = Hard, 3 = Good, 4 = Easy
    review_time = Column(DateTime, nullable=False)
    
    # Телеметрия FSRS для аналитики удержания знаний
    state = Column(Integer, nullable=True)           # Статус карты ДО ответа
    elapsed_days = Column(Integer, nullable=True)    # Сколько дней прошло по факту
    scheduled_days = Column(Integer, nullable=True)  # На сколько дней карточка откладывалась

    # Дополнительные метрики аналитики FSRS
    has_association = Column(Boolean, default=False)  # флаг применения кастомного веса (ассоциации)
    response_time = Column(Integer, nullable=True)    # время в миллисекундах от показа до ответа
    stability = Column(Float, nullable=True)          # стабильность FSRS после повторения
    difficulty = Column(Float, nullable=True)         # сложность FSRS после повторения
    timestamp = Column(DateTime, default=utc_now) # точное время повторения
    is_outlier = Column(Boolean, default=False, nullable=False) # фильтрация невалидных задержек / мисскликов
    is_cram = Column(Boolean, default=False, nullable=False) # флаг сессии режима штурма
    answer_format = Column(String(16), nullable=True)   # open | flip: как карточка была предъявлена (для адаптации доли открытых вопросов)
    auto_score = Column(Float, nullable=True)           # оценка локального проверяющего 0..1 (для сверки с оценкой пользователя)
    client_id = Column(String(64), nullable=True, index=True)  # идемпотентность: повторная отправка ответа не дублирует лог

    # Обратная связь
    card = relationship("Card", back_populates="logs")


class UserSession(Base):
    __tablename__ = "user_sessions"

    id = Column(Integer, primary_key=True, index=True)
    telegram_id = Column(String, unique=True, index=True, nullable=False)
    user_id = Column(String, nullable=False, index=True, default="default_user")
    is_resting = Column(Boolean, default=False)
    rest_ends_at = Column(DateTime, nullable=True)
    notified = Column(Boolean, default=False) # Флаг, чтобы не спамить пушами по кругу

    # Отметки отправки уведомлений для исключения дубликатов в многопоточном режиме
    last_morning_sent = Column(String, nullable=True)
    last_evening_sent = Column(String, nullable=True)
    last_due_notified_at = Column(DateTime, nullable=True)
    last_due_count = Column(Integer, default=0)

    # Участие в научном эксперименте (Фаза 1: изоляция, Фаза 2: свободный режим)
    is_experiment_participant = Column(Boolean, default=False, nullable=False)
    experiment_phase = Column(Integer, default=1, nullable=False)
    username = Column(String, nullable=True)
    full_name = Column(String, nullable=True)


class DailySession(Base):
    __tablename__ = "daily_sessions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True, default="default_user")
    date = Column(String, nullable=False)                # Маркер учебного дня (например, "День 1", "День 2")
    total_reviewed = Column(Integer, default=0)          # Сумма повторенных карт за сессию
    new_cards_learned = Column(Integer, default=0)       # Новых карт за день
    session_duration = Column(Integer, default=0)        # Длительность сессии в секундах
    true_retention = Column(Float, default=0.0)          # Процент вспоминаний (2,3,4 делить на общее)
    
    # Субъективные метрики опроса (шкала 1-5)
    mental_effort = Column(Integer, nullable=False)       # Нагрузка
    association_utility = Column(Integer, nullable=False) # Польза ассоциаций
    perceived_retention = Column(Integer, nullable=False) # Субъективная уверенность
    
    timestamp = Column(DateTime, default=utc_now)


class UserSetting(Base):
    __tablename__ = "user_settings"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, unique=True, index=True, nullable=False)
    daily_limit = Column(Integer, default=10)
    target_retention = Column(Float, default=0.9)
    assoc_preference = Column(String, default="acoustic")
    subject_limits = Column(JSON, nullable=True) # например {"law_civil_rb": 15, "all": 10}
    is_experiment_participant = Column(Boolean, default=False, nullable=False)
    experiment_phase = Column(Integer, default=1, nullable=False)
    open_mode = Column(String(16), default="auto", nullable=True)  # auto | exam | off: доля вопросов с письменным ответом
    timezone = Column(String(64), nullable=True)  # IANA, например Europe/Moscow: границы суток и уведомления
    notify_mode = Column(String(8), nullable=True)   # напоминания: daily | rare | off (пусто = daily), см. app/services/notifications.py
    notify_hour = Column(Integer, nullable=True)     # час по местному времени (пусто = когда человек обычно занимается)
    duel_taunts_off = Column(Boolean, nullable=True)  # не показывать дразнилки соперников в дуэлях
    plan = Column(String(12), nullable=True)      # free | paid (пусто = free); пока нет оплаты, выставляет администратор
    plan_until = Column(DateTime, nullable=True)  # платный тариф действует до этого момента (пусто = без срока)
    # Свой ключ ИИ (OpenAI-совместимый API): нарезка за счёт пользователя. Ключ хранится зашифрованным (app/services/user_ai_key.py)
    # и наружу отдаётся только замаскированным
    ai_key_enc = Column(Text, nullable=True)
    ai_base_url = Column(String(200), nullable=True)   # пусто — DeepSeek
    ai_model = Column(String(64), nullable=True)       # пусто — deepseek-flash


class GenerationJob(Base):
    """Очередь отложенных задач генерации карточек (Ночной Грайнд со скидкой 50%)."""
    __tablename__ = "generation_jobs"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    telegram_id = Column(String, nullable=True)
    subject = Column(String, nullable=False)
    theme = Column(String, nullable=False, default="Новый блок знаний")
    raw_text = Column(String, nullable=False)
    granularity_mode = Column(String, default="atomic")
    density = Column(String, default="medium")
    volume = Column(String, default="medium")
    custom_instruction = Column(String, default="")
    status = Column(String, default="pending", index=True)  # pending | processing | ready_for_review | completed | failed | cancelled
    error_message = Column(String, nullable=True)
    cards_count = Column(Integer, default=0)
    result_cards_json = Column(String, nullable=True)  # JSON массив готовых карточек для модерации в Песочнице
    is_deferred = Column(Boolean, default=False)  # True = ждать ночного окна скидок, False = обработка сейчас в фоне
    
    # Инженерная телеметрия конвейера декомпозиции
    char_count = Column(Integer, nullable=True)
    fallback_used = Column(Boolean, default=False, nullable=False)
    json_repair_applied = Column(Boolean, default=False, nullable=False)
    execution_time_ms = Column(Integer, nullable=True)
    error_trace = Column(Text, nullable=True)

    created_at = Column(DateTime, default=utc_now)
    processed_at = Column(DateTime, nullable=True)

    # Материал курса: название для списка «Материалы», отпечаток текста (повторная загрузка того же файла) и замена прежней нарезки этого же материала
    source_name = Column(String, nullable=True)
    text_hash = Column(String(64), nullable=True)
    replace_source_id = Column(Integer, nullable=True)
    # Параметры загрузки: насколько подробно (compact | standard | detailed) и тип материала, если его назвал пользователь
    depth = Column(String(12), nullable=True)
    source_kind = Column(String(16), nullable=True)
    assoc_preference = Column(String(16), nullable=True)


class AiTelemetryLog(Base):
    """Детальный аудит каждого обращения к LLM-шлюзу платформы."""
    __tablename__ = "ai_telemetry_logs"

    id = Column(Integer, primary_key=True, autoincrement=True, index=True)
    job_id = Column(String(64), nullable=True, index=True)
    user_id = Column(String(64), nullable=False, default="default_user", index=True)
    model_requested = Column(String(64), nullable=False)  # deepseek-chat, gemini-2.5-flash-lite, etc.
    model_resolved = Column(String(64), nullable=False)   # модель, вернувшая финальный ответ
    input_chars = Column(Integer, default=0, nullable=False)
    prompt_tokens = Column(Integer, default=0, nullable=False)
    completion_tokens = Column(Integer, default=0, nullable=False)
    cache_hit = Column(Boolean, default=False, nullable=False)  # попадание в Context Cache
    cache_hit_tokens = Column(Integer, default=0, nullable=False)
    cost_usd = Column(Float, default=0.0, nullable=False)       # оценка стоимости вызова по ценам из настроек
    is_truncated = Column(Boolean, default=False, nullable=False)
    repair_successful = Column(Boolean, default=False, nullable=False)
    cards_generated = Column(Integer, default=0, nullable=False)
    duration_ms = Column(Integer, default=0, nullable=False)
    status = Column(String(32), default="success", nullable=False)  # success, json_parse_error, rate_limit, fallback_cascade, failed
    error_message = Column(Text, nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    stage = Column(String(24), nullable=True)      # этап нарезки: map, cards, facts, audit, lesson… (сравнение моделей по цене)
    paid_by = Column(String(8), nullable=True)     # "user" — вызов на ключе пользователя (не расход владельца); пусто — владелец


class PathCache(Base):
    """Готовая нарезка материала: тот же текст с теми же настройками и моделями не режется повторно, карточки копируются
    в таблицы нового владельца (app/services/ai_gateway/path_cache.py)."""
    __tablename__ = "path_cache"

    id = Column(Integer, primary_key=True, autoincrement=True, index=True)
    cache_key = Column(String(64), unique=True, index=True, nullable=False)
    text_hash = Column(String(64), index=True, nullable=False)
    owner_user_id = Column(String(64), nullable=False, index=True)   # чья задача построила нарезку
    result_z = Column(LargeBinary, nullable=False)                   # результат build_learning_path, JSON в zlib
    cards_count = Column(Integer, default=0, nullable=False)
    cost_usd = Column(Float, default=0.0, nullable=False)            # сколько стоила нарезка (сэкономлено при каждом попадании)
    hits = Column(Integer, default=0, nullable=False)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    last_hit_at = Column(DateTime, nullable=True)


class InviteCode(Base):
    """Инвайт-коды для контролируемого допуска участников к эксперименту."""
    __tablename__ = "invite_codes"

    id = Column(Integer, primary_key=True, autoincrement=True, index=True)
    code = Column(String(32), unique=True, index=True, nullable=False)
    created_by = Column(String(64), nullable=True)       # telegram_id / admin
    used_by_user_id = Column(String(64), nullable=True)  # telegram_id участника
    used_by_username = Column(String(64), nullable=True) # @username участника
    is_used = Column(Boolean, default=False, nullable=False)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    used_at = Column(DateTime, nullable=True)


class PracticeItem(Base):
    """
    Интерактивные практические задания (ситуационные кейсы, разграничение контрастных пар, заполнение пропусков) (R5).
    Функционирует автономно без жесткой блокировки графом знаний.
    """
    __tablename__ = "practice_items"
    __table_args__ = (
        Index("ix_practice_items_user_subject", "user_id", "subject"),
    )

    id = Column(Integer, primary_key=True, index=True)
    item_id = Column(String, unique=True, index=True, nullable=False)
    user_id = Column(String, nullable=False, index=True, default="default_user")
    subject = Column(String, nullable=False, index=True)
    item_type = Column(String, nullable=False, default="situational")  # situational | contrast_pair | slot_filling
    node_id = Column(Integer, ForeignKey("knowledge_nodes.id", ondelete="CASCADE"), nullable=True, index=True)
    prompt = Column(Text, nullable=False)
    options = Column(JSON, nullable=False)  # list of strings
    correct_answer = Column(Text, nullable=False)
    explanation = Column(Text, nullable=True)
    gold_standard = Column(Text, nullable=True)
    created_at = Column(DateTime, default=utc_now, server_default=func.now())

    def to_dict(self, include_answer: bool = False) -> dict:
        data = {
            "id": self.item_id,
            "type": self.item_type,
            "prompt": self.prompt,
            "options": self.options,
            "subject": self.subject,
        }
        if include_answer:
            data["correct_answer"] = self.correct_answer
            data["explanation"] = self.explanation
            data["gold_standard"] = self.gold_standard
        return data


class PracticeSessionLog(Base):
    """
    Журнал прохождения интерактивных практических сессий.
    Фиксирует дату, предмет, количество решенных заданий, процент успеха и освоение материала.
    """
    __tablename__ = "practice_session_logs"
    __table_args__ = (
        Index("ix_practice_logs_user_subject", "user_id", "subject"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True, default="default_user")
    subject = Column(String, nullable=False, index=True)
    score = Column(Integer, nullable=False, default=0)
    total = Column(Integer, nullable=False, default=10)
    percentage = Column(Float, nullable=False, default=0.0)
    created_at = Column(DateTime, default=utc_now, server_default=func.now())

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "user_id": self.user_id,
            "subject": self.subject,
            "score": self.score,
            "total": self.total,
            "percentage": self.percentage,
            "created_at": self.created_at.isoformat() if self.created_at else None,
        }




class Source(Base):
    """
    Материал курса: учебник, глава, конспект. Курс предмета растёт материалами: новый материал ДОБАВЛЯЕТСЯ к имеющемуся
    и не стирает повторения. Сам текст не хранится (только название, размер и отпечаток для распознавания повторной загрузки).
    """
    __tablename__ = "sources"
    __table_args__ = (
        Index("ix_sources_user_subject", "user_id", "subject"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    subject = Column(String, nullable=False, index=True)
    name = Column(String, nullable=False)               # как показывать в списке: имя файла или первая строка
    title = Column(String, nullable=True)               # название курса из карты этого материала
    kind = Column(String(16), nullable=True)            # тип материала (учебник, конспект, лекция...): определяется на этапе 2
    role = Column(String(16), nullable=False, default="main", server_default="main")  # main | extra
    chars = Column(Integer, nullable=False, default=0)
    text_hash = Column(String(64), nullable=True, index=True)
    nodes_count = Column(Integer, nullable=False, default=0)
    cards_count = Column(Integer, nullable=False, default=0)
    cost_usd = Column(Float, nullable=False, default=0.0)
    created_at = Column(DateTime, default=utc_now, nullable=False)


class KnowledgeNode(Base):
    """
    Узел «Пути знаний»: единица теории, к которой привязаны урок, карточки и практика.
    Ярусы: 0 — базовые понятия, 1 — темы/отрасли, 2 — подтемы, 3 — кейсы на различение.
    """
    __tablename__ = "knowledge_nodes"
    __table_args__ = (
        UniqueConstraint("user_id", "subject", "node_key", name="uq_knowledge_nodes_user_subject_key"),
        Index("ix_knowledge_nodes_user_subject", "user_id", "subject"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    subject = Column(String, nullable=False, index=True)
    node_key = Column(String, nullable=False)           # slug-идентификатор узла из ответа LLM
    name = Column(String, nullable=False)
    tier = Column(Integer, nullable=False, default=0)
    parent_key = Column(String, nullable=True)
    prereq_keys = Column(JSON, nullable=False, default=list)
    order_idx = Column(Integer, nullable=False, default=0)
    summary = Column(Text, nullable=True)
    source_hint = Column(String, nullable=True)         # главы/страницы источника
    lesson = Column(JSON, nullable=True)                # {"screens": [...], "checkpoint": [...]}
    lesson_status = Column(String, nullable=False, default="pending")  # pending | ready | failed
    facts = Column(JSON, nullable=True)                 # «Конспект темы»: [строка, ...] — факты книги, которых нет в карточках (урок их не пересказывает)
    kind = Column(String(16), nullable=False, default="core", server_default="core")  # core | background (справка: история, предыстория)
    source_id = Column(Integer, ForeignKey("sources.id", ondelete="SET NULL"), nullable=True, index=True)  # NULL: общий узел курса (вводный урок)
    # Предтест темы: {"items": [вопросы], "misconceptions": [типичные ошибки новичков — кэш для перегенерации]} (pretest_builder.py)
    pretest = Column(JSON, nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "key": self.node_key,
            "kind": self.kind or "core",
            "name": self.name,
            "tier": self.tier,
            "parent_key": self.parent_key,
            "prereq_keys": self.prereq_keys or [],
            "order": self.order_idx,
            "summary": self.summary,
            "source_hint": self.source_hint,
            "lesson_status": self.lesson_status,
            "facts_count": len(self.facts or []),
        }


class KnowledgeEdge(Base):
    """Смысловая связь между узлами (для графа и вопросов практики на связи)."""
    __tablename__ = "knowledge_edges"
    __table_args__ = (
        Index("ix_knowledge_edges_user_subject", "user_id", "subject"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    subject = Column(String, nullable=False, index=True)
    source_key = Column(String, nullable=False)
    target_key = Column(String, nullable=False)
    relation = Column(String, nullable=False)
    label = Column(String, nullable=True)               # связка на русском: «обжалуется в»


class NodeProgress(Base):
    """Прогресс пользователя по узлу: урок пройден → карточки узла доступны в очереди."""
    __tablename__ = "node_progress"
    __table_args__ = (
        UniqueConstraint("user_id", "node_id", name="uq_node_progress_user_node"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    node_id = Column(Integer, ForeignKey("knowledge_nodes.id", ondelete="CASCADE"), nullable=False, index=True)
    lesson_done = Column(Boolean, default=False, nullable=False)
    checkpoint_score = Column(Integer, default=0, nullable=False)
    lesson_done_at = Column(DateTime, nullable=True)


class PretestAttempt(Base):
    """Ответ на вопрос предтеста до урока: догадка своими словами, выбранный вариант, верно ли и насколько уверен.
    По этим записям считается доля верных ответов на вопрос: слишком очевидный вопрос (> 70% верных) идёт на перегенерацию."""
    __tablename__ = "pretest_attempts"
    __table_args__ = (
        Index("ix_pretest_attempts_user_node", "user_id", "node_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    node_id = Column(Integer, ForeignKey("knowledge_nodes.id", ondelete="CASCADE"), nullable=True, index=True)
    question_id = Column(String(40), nullable=False, index=True)   # устойчивый id вопроса (хэш текста): общий у копий курса
    kind = Column(String(12), nullable=False, default="choice")    # choice | number | order
    guess = Column(Text, nullable=True)                            # догадка своими словами до вариантов (пусто — «Не знаю»)
    choice = Column(JSON, nullable=True)                           # индекс варианта | число | порядок индексов
    correct = Column(Boolean, nullable=False, default=False)
    confidence = Column(String(8), nullable=True)                  # sure | unsure | NULL (не отмечено)
    time_ms = Column(Integer, nullable=True)                       # от показа вопроса до ответа
    created_at = Column(DateTime, default=utc_now, nullable=False)


class ExamPlan(Base):
    """Подготовка к экзамену по билетам: список вопросов, дата экзамена и состояние разбора."""
    __tablename__ = "exam_plans"
    __table_args__ = (
        Index("ix_exam_plans_user_subject", "user_id", "subject"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    subject = Column(String, nullable=False)
    title = Column(String, nullable=False, default="Билеты")
    exam_date = Column(Date, nullable=False)
    status = Column(String(16), nullable=False, default="matching")  # matching | ready | failed
    active = Column(Boolean, nullable=False, default=True)            # режим включён (один активный на предмет)
    error = Column(String, nullable=True)
    cost_usd = Column(Float, nullable=False, default=0.0)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    # План из готовой колоды: {"deck_id", "plan": [{"day", "tickets", "todo"}], "changes": [{"id", "what", "before", "now"}]}
    deck_meta = Column(JSON, nullable=True)


class ExamTicket(Base):
    """Билет: вопрос, найденные в графе темы и письменная карточка с эталоном."""
    __tablename__ = "exam_tickets"

    id = Column(Integer, primary_key=True, index=True)
    plan_id = Column(Integer, ForeignKey("exam_plans.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String, nullable=False, index=True)
    order_idx = Column(Integer, nullable=False, default=0)
    question = Column(String, nullable=False)
    user_answer = Column(Text, nullable=True)            # эталон, который пользователь вписал сам
    node_ids = Column(JSON, nullable=False, default=list)  # темы графа, нужные для ответа
    status = Column(String(16), nullable=False, default="pending")  # pending | ok | missing | skipped
    card_id = Column(Integer, ForeignKey("cards.id", ondelete="SET NULL"), nullable=True)
    changes = Column(JSON, nullable=True)                # готовая колода: id изменений («⚡»), которые затрагивают билет
    marks = Column(JSON, nullable=True)                  # пометки пользователя: «flash», «star»


class ClientRequest(Base):
    """Идемпотентность записей с телефона: клиент присылает свой id запроса, повторная отправка (после обрыва связи)
    не записывается второй раз. Живёт недолго: старые записи чистятся (см. client_requests.purge_old)."""
    __tablename__ = "client_requests"
    __table_args__ = (
        UniqueConstraint("user_id", "client_id", name="uq_client_requests_user_client"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    client_id = Column(String(64), nullable=False)
    kind = Column(String(24), nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False, index=True)


class LearningEvent(Base):
    """Журнал учебных событий для аналитики: чтение экранов урока (вариант подачи текста, время, пропуски), ответы,
    «удивило», своя аналогия, переписанные и отклонённые карточки. Без внешних ключей: аналитика переживает удаление материала."""
    __tablename__ = "learning_events"
    __table_args__ = (
        Index("ix_learning_events_kind_created", "kind", "created_at"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    subject = Column(String, nullable=True)
    node_id = Column(Integer, nullable=True, index=True)
    card_id = Column(Integer, nullable=True)
    kind = Column(String(24), nullable=False)          # open | screen | skip | typing_skip | answer | surprise | analogy | close | complete | card_rewrite | card_reject | card_restore
    variant = Column(String(16), nullable=True)        # typing | instant | compressed
    screen = Column(Integer, nullable=True)
    duration_ms = Column(Integer, nullable=True)
    words = Column(Integer, nullable=True)
    payload = Column(JSON, nullable=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)


class LearnerContext(Base):
    """Зачем человек учит предмет и что уже знает: спрашивается один раз на предмет (можно пропустить) и уходит в генерацию
    примеров урока и в проверку своей аналогии."""
    __tablename__ = "learner_contexts"
    __table_args__ = (
        UniqueConstraint("user_id", "subject", name="uq_learner_contexts_user_subject"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, nullable=False, index=True)
    subject = Column(String, nullable=False)
    goal = Column(Text, nullable=True)
    known = Column(Text, nullable=True)
    skipped = Column(Boolean, default=False, nullable=False)
    created_at = Column(DateTime, default=utc_now, nullable=False)
    updated_at = Column(DateTime, default=utc_now, nullable=False)


class StudyGroup(Base):
    """Учебная группа: одноклассники готовятся к одному предмету, у группы накопительный рейтинг (app/services/study_groups.py)."""
    __tablename__ = "study_groups"

    id = Column(Integer, primary_key=True, index=True)
    code = Column(String(16), unique=True, nullable=False, index=True)   # короткий код для ссылки-приглашения
    subject = Column(String, nullable=False, index=True)                 # нормализованное название предмета
    deck_id = Column(String(64), nullable=True)                          # готовая колода (data/decks), если группа создана по ней
    title = Column(String, nullable=False)
    owner_user_id = Column(String, nullable=False, index=True)
    created_at = Column(DateTime, default=utc_now, nullable=False)

    members = relationship("StudyGroupMember", back_populates="group", cascade="all, delete-orphan")


class StudyGroupMember(Base):
    """Участник группы. Очки считаются с joined_at; left_at задан — участник вышел (строка остаётся, повторный вход начинает счёт заново)."""
    __tablename__ = "study_group_members"
    __table_args__ = (
        UniqueConstraint("group_id", "user_id", name="uq_study_group_members_group_user"),
    )

    id = Column(Integer, primary_key=True, index=True)
    group_id = Column(Integer, ForeignKey("study_groups.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String, nullable=False, index=True)
    display_name = Column(String, nullable=False)
    joined_at = Column(DateTime, default=utc_now, nullable=False)
    left_at = Column(DateTime, nullable=True)

    group = relationship("StudyGroup", back_populates="members")


class Duel(Base):
    """Дуэль: одни и те же вопросы двоим. Вызвавший играет первым, соперник — против его записи (app/services/duels.py)."""
    __tablename__ = "duels"

    id = Column(Integer, primary_key=True, index=True)
    code = Column(String(16), unique=True, nullable=False, index=True)   # код для ссылки-приглашения
    deck_id = Column(String(64), nullable=False)
    title = Column(String, nullable=False)
    questions = Column(JSON, nullable=False)                             # [{"q", "options", "answer", "why"}] — снимок колоды
    creator_id = Column(String, nullable=False, index=True)
    opponent_id = Column(String, nullable=True, index=True)              # пусто — ссылку ещё никто не открыл
    rematch_of = Column(Integer, nullable=True, unique=True)             # реванш какой дуэли (один на дуэль)
    call_notified_at = Column(DateTime, nullable=True)                   # соперник узнал о реванше
    result_notified_at = Column(DateTime, nullable=True)                 # вызвавший узнал итог
    created_at = Column(DateTime, default=utc_now, nullable=False)

    runs = relationship("DuelRun", back_populates="duel", cascade="all, delete-orphan")


class DuelRun(Base):
    """Прохождение дуэли одним игроком — оно же «запись» для второго."""
    __tablename__ = "duel_runs"
    __table_args__ = (
        UniqueConstraint("duel_id", "user_id", name="uq_duel_runs_duel_user"),
    )

    id = Column(Integer, primary_key=True, index=True)
    duel_id = Column(Integer, ForeignKey("duels.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String, nullable=False, index=True)
    display_name = Column(String, nullable=False)
    answers = Column(JSON, nullable=False, default=list)    # [{"choice": 0..3 | None, "ms", "correct", "points"}]
    taunts = Column(JSON, nullable=False, default=dict)     # {"номер вопроса" | "final": {"emoji", "text"}}
    question_started_at = Column(DateTime, nullable=True)   # время считает сервер
    finished_at = Column(DateTime, nullable=True)

    duel = relationship("Duel", back_populates="runs")
