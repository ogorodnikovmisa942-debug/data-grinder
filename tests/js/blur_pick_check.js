// Проверка выбора размытых слов определения: node tests/js/blur_pick_check.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../../app/static/js/modules/01_core.js'), 'utf8');
const a = src.indexOf('// ---------- Размытие ключевых слов определения');
const b = src.indexOf('window.toggleCardScaffold = function');
if (a < 0 || b < 0) throw new Error('блок размытия не найден');
global.window = global;
global.localStorage = { getItem: () => null };
global.escapeHTML = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
global.detectCardDomain = () => ({ key: 'law' });
(0, eval)(src.slice(a, b));

const blurred = (html) => [...html.matchAll(/<span class="blur-token-txt">(.*?)<\/span>/g)].map(m => m[1]);

// разметка снимается
assert.strictEqual(stripBlurMarkup('Это [[слово]] и **ещё** одно'), 'Это слово и ещё одно');

// авторская разметка: размыты именно помеченные слова
const r = renderDefinitionHTML({ text: 'Что делает суд?', translation: 'Суд [[разрешает]] дела и **защищает** права граждан.' });
assert.deepStrictEqual(blurred(r.html), ['разрешает', 'защищает']);
assert(!/\[\[|\*\*/.test(r.html));

// авто: детерминированно, слово из вопроса не размывается
const card = { text: 'Что такое судоустройство?', translation: 'Судоустройство — организация системы судебных органов, их структура и компетенция.' };
const r1 = renderDefinitionHTML(card);
const r2 = renderDefinitionHTML(card);
assert.strictEqual(r1.html, r2.html);
assert(r1.count >= 1 && r1.count <= 3, 'число слов ' + r1.count);
assert(!blurred(r1.html).some(w => /^судоустр/i.test(w)), 'слово из вопроса не размывается');
assert.strictEqual(r1.html.replace(/<[^>]+>/g, ''), escapeHTML(card.translation));

// длинный текст — не больше трёх; короткие служебные слова не размываются
const long = { text: 'Каковы сроки?', translation: 'Апелляционная жалоба на решение суда первой инстанции может быть подана в течение месяца со дня принятия решения в окончательной форме, если иное не предусмотрено законом, а в 2026 году сроки не менялись.' };
const rl = renderDefinitionHTML(long);
assert(rl.count >= 2 && rl.count <= 3, 'длинный: ' + rl.count);
assert(blurred(rl.html).every(w => w.length >= 4 || /\d/.test(w)));

// одно слово и размеченное целиком не размываются
assert.strictEqual(renderDefinitionHTML({ text: 'Орган?', translation: 'Прокуратура' }).count, 0);
// размечено всё — разметка игнорируется, берётся автовыбор (одно слово из двух)
assert.strictEqual(renderDefinitionHTML({ text: 'Орган?', translation: '[[Суд присяжных]]' }).count, 1);

// перечисление: маркеры «1)», числа и короткие слова не размываются, слова берутся из разных пунктов
const enumCard = { text: 'Какие признаки судебной власти?', translation: '1) специальные органы; 2) юридические меры воздействия; 3) строго в установленном законом порядке; 4) обязательность решений и госпринуждение; 5) гарантии законности (обжалование, надзор, контроль).' };
const re1 = renderDefinitionHTML(enumCard);
const bl = blurred(re1.html);
console.log('picks:', JSON.stringify(bl));
assert(re1.count >= 1 && re1.count <= 3, 'перечисление: ' + re1.count);
assert(bl.every(w => /^\p{L}{4,}/u.test(w)), 'только слова: ' + bl);
assert(!bl.some(w => /\d/.test(w)));
assert.strictEqual(re1.html.replace(/<[^>]+>/g, ''), escapeHTML(enumCard.translation));
// маркеры и пунктуация
for (const t of ['а) суд; б) прокуратура; в) адвокатура', '1. Первый этап — подготовка. 2. Второй этап — рассмотрение дела.']) {
  const rr = renderDefinitionHTML({ text: 'Что?', translation: t });
  assert(blurred(rr.html).every(w => /^\p{L}{4,}/u.test(w)), t + ' -> ' + blurred(rr.html));
}
// явная разметка сильнее автовыбора
const rm = renderDefinitionHTML({ text: 'Что?', translation: '1) суд; 2) [[прокуратура]]; 3) адвокатура' });
assert.deepStrictEqual(blurred(rm.html), ['прокуратура']);
console.log('ok');
