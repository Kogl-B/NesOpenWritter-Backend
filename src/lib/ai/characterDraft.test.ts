import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCharacterDraft } from './characterDraft.js';
const life = [{ title: 'Событие', when: '', text: 'Повлияло на выбор профессии' }];
const draft = {
 givenName: 'Нина', patronymic: '', surname: 'Мирова', shortName: 'Искра', gender: 'female', status: 'alive',
 dateOfBirth: '04:05:1990', dateOfDeath: '04:05:2020', titleId: '', statusId: '', postName: 'Врач', faction: null, lineage: null, fatherId: null, motherId: null,
 summary: 'Врач, который ищет сестру.', biography: 'Нина выросла в приграничном городе. '.repeat(8), traits: ['смелая', 'бережливая', 'честная'], abilities: ['Медицина'],
 abilityUse: { Медицина: { rank: 'Мастер', note: 'Лечит людей', mastered: true } },
 dossier: { achievements: life, peculiarities: life, turns: life, secrets: life, bonds: life },
};
test('full character draft preserves every dossier and never invents death for a living character', () => {
 const actual = parseCharacterDraft('```json\n'+JSON.stringify({ ...draft, portraitPath: 'https://bad.example/avatar' })+'\n```');
 assert.equal(actual.dateOfDeath, null); assert.equal(actual.givenName, draft.givenName);
 assert.equal(actual.dossier.secrets.length, 1); assert.equal('portraitPath' in actual, false);
});
test('rejects the previous name-only card, malformed or incomplete model output before charging', () => {
 assert.throws(() => parseCharacterDraft('Название: Нина\nТекст: Врач'));
 assert.throws(() => parseCharacterDraft(JSON.stringify({ givenName: 'Нина' })));
 assert.throws(() => parseCharacterDraft(JSON.stringify({ ...draft, dossier: { ...draft.dossier, secrets: [] } })));
 assert.throws(() => parseCharacterDraft(JSON.stringify({ ...draft, dateOfBirth: '88:88:1234' })));
});
