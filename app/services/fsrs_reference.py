# app/services/fsrs_reference.py
"""
Эталонные («ванильные») версии FSRS для сравнения с доработанным ядром app/services/fsrs_core.py.

Модуль самодостаточный (только math), в расписании приложения не участвует — его использует
scripts/fsrs_benchmark.py. Формулы — по открытой спецификации FSRS (open-spaced-repetition):
  FSRS-4    R = (1 + t/(9S))^-1,                 параметры по умолчанию fsrs4anki v4;
  FSRS-4.5  R = (1 + 19/81 · t/S)^-0.5,          параметры по умолчанию ts-fsrs 3.x / fsrs4anki v4.5;
  FSRS-5    кривая 4.5 + краткосрочная стабильность (повторы в тот же день) и затухание сложности;
  FSRS-6    кривая с обучаемым показателем w20, краткосрочная стабильность зависит от S (w19).
FSRS-6 сверяется с пакетом `fsrs` (py-fsrs 6.x) в tests/test_fsrs_benchmark.py, если пакет установлен.

Соглашения (как в py-fsrs): прошедшее время для долгосрочной памяти — целые сутки (floor от 24 ч);
повтор раньше чем через сутки — «внутридневной»: FSRS-4/4.5 его не моделируют (состояние не меняется),
FSRS-5/6 применяют краткосрочную стабильность.
"""
import math
from dataclasses import dataclass

FSRS4_DEFAULT = (0.4, 0.6, 2.4, 5.8, 4.93, 0.94, 0.86, 0.01, 1.49, 0.14, 0.94, 2.18, 0.05, 0.34, 1.26, 0.29, 2.61)
FSRS45_DEFAULT = (0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461,
                  2.1072, 0.0793, 0.3246, 1.587, 0.2272, 2.8755)
FSRS5_DEFAULT = (0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192, 1.01925,
                 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621)
FSRS6_DEFAULT = (0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796,
                 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542)

# Границы параметров FSRS-6 (как в py-fsrs) — для подбора параметров по журналу
FSRS6_LOWER = (0.001, 0.001, 0.001, 0.001, 1.0, 0.001, 0.001, 0.001, 0.0, 0.0, 0.001,
               0.001, 0.001, 0.001, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.1)
FSRS6_UPPER = (100.0, 100.0, 100.0, 100.0, 10.0, 4.0, 4.0, 0.75, 4.5, 0.8, 3.5,
               5.0, 0.25, 0.9, 4.0, 1.0, 6.0, 2.0, 2.0, 0.8, 0.8)

DEFAULTS = {"fsrs4": FSRS4_DEFAULT, "fsrs4.5": FSRS45_DEFAULT, "fsrs5": FSRS5_DEFAULT, "fsrs6": FSRS6_DEFAULT}


@dataclass
class MemoryState:
    stability: float
    difficulty: float


class FSRS:
    """Минимальная модель памяти FSRS заданной версии: начальное состояние, прогноз R, обновление после ответа."""

    def __init__(self, version: str = "fsrs6", params=None):
        if version not in DEFAULTS:
            raise ValueError(f"Неизвестная версия FSRS: {version}")
        self.version = version
        self.w = tuple(float(x) for x in (params if params is not None else DEFAULTS[version]))
        if len(self.w) != len(DEFAULTS[version]):
            raise ValueError(f"{version}: ожидается {len(DEFAULTS[version])} параметров, получено {len(self.w)}")
        if version == "fsrs4":
            self.decay, self.factor = -1.0, 1.0 / 9.0
        elif version == "fsrs6":
            self.decay = -self.w[20]
            self.factor = 0.9 ** (1.0 / self.decay) - 1.0
        else:
            self.decay, self.factor = -0.5, 19.0 / 81.0
        self.s_min = 0.001 if version == "fsrs6" else 0.01

    # --- кривая забывания ---
    def retrievability(self, stability: float, elapsed_days: float) -> float:
        if elapsed_days <= 0:
            return 1.0
        return (1.0 + self.factor * elapsed_days / max(stability, self.s_min)) ** self.decay

    # --- сложность ---
    def _d0(self, rating: int) -> float:
        w = self.w
        if self.version in ("fsrs4", "fsrs4.5"):
            return w[4] - w[5] * (rating - 3)
        return w[4] - math.exp(w[5] * (rating - 1)) + 1.0

    @staticmethod
    def _clamp_d(d: float) -> float:
        return min(10.0, max(1.0, d))

    def _next_d(self, d: float, rating: int) -> float:
        w = self.w
        delta = -w[6] * (rating - 3)
        if self.version in ("fsrs4", "fsrs4.5"):
            return self._clamp_d(w[7] * w[4] + (1.0 - w[7]) * (d + delta))
        return self._clamp_d(w[7] * self._d0(4) + (1.0 - w[7]) * (d + delta * (10.0 - d) / 9.0))

    # --- стабильность ---
    def init_state(self, rating: int) -> MemoryState:
        return MemoryState(max(self.w[rating - 1], self.s_min), self._clamp_d(self._d0(rating)))

    def _recall_s(self, s: float, d: float, r: float, rating: int) -> float:
        w = self.w
        hard = w[15] if rating == 2 else 1.0
        easy = w[16] if rating == 4 else 1.0
        return s * (1.0 + math.exp(w[8]) * (11.0 - d) * s ** (-w[9]) * (math.exp((1.0 - r) * w[10]) - 1.0) * hard * easy)

    def _forget_s(self, s: float, d: float, r: float) -> float:
        w = self.w
        long_term = w[11] * d ** (-w[12]) * ((s + 1.0) ** w[13] - 1.0) * math.exp((1.0 - r) * w[14])
        if self.version == "fsrs4":
            return long_term
        if self.version == "fsrs4.5":
            return min(long_term, s)
        return min(long_term, s / math.exp(w[17] * w[18]))

    def _short_term_s(self, s: float, rating: int) -> float:
        w = self.w
        if self.version == "fsrs5":
            return s * math.exp(w[17] * (rating - 3 + w[18]))
        inc = math.exp(w[17] * (rating - 3 + w[18])) * s ** (-w[19])
        if rating >= 2:
            inc = max(inc, 1.0)
        return s * inc

    def next_state(self, state: MemoryState, elapsed_days: int, rating: int) -> MemoryState:
        """Состояние после ответа rating через elapsed_days целых суток после прошлого учтённого повторения."""
        s, d = state.stability, state.difficulty
        if elapsed_days < 1:
            if self.version in ("fsrs4", "fsrs4.5"):
                return MemoryState(s, d)  # внутридневные повторы эти версии не моделируют
            new_s = self._short_term_s(s, rating)
        else:
            r = self.retrievability(s, elapsed_days)
            new_s = self._forget_s(s, d, r) if rating == 1 else self._recall_s(s, d, r, rating)
        return MemoryState(max(new_s, self.s_min), self._next_d(d, rating))
