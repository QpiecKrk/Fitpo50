'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { firstTagAttribute } = require('../scripts/lib/article-head-contract');

test('O mnie: ProfilePage, tożsamość autora, meta oraz mirror są zgodne', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'o-mnie.html'), 'utf8');
  assert.equal(html, fs.readFileSync(path.join(root, '_site/o-mnie.html'), 'utf8'));
  const nodes = [...html.matchAll(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)]
    .flatMap((match) => JSON.parse(match[1]));
  const profile = nodes.find((node) => node['@type'] === 'ProfilePage');
  assert.ok(profile);
  const person = profile.mainEntity;
  assert.equal(person['@type'], 'Person');
  assert.equal(person['@id'], 'https://fitpo50.pl/o-mnie.html#grzegorz-kupiec');
  assert.equal(person.url, 'https://fitpo50.pl/o-mnie.html');
  assert.equal(person.name, 'Grzegorz Kupiec');
  assert.match(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<[^>]*>/g, ''), /Serwis prowadzę ja, Grzegorz Kupiec\./);
  assert.deepEqual(person.sameAs, ['https://www.instagram.com/fitpo50']);
  const title = 'O mnie i jak powstają artykuły | FitPo50';
  const description = 'Poznaj Grzegorza, autora FitPo50, i zobacz, jak powstają artykuły: źródła, sprawdzenie faktów i jasne zastrzeżenie, że teksty nie zastępują lekarza.';
  assert.equal(html.match(/<title>([^<]+)<\/title>/)[1], title);
  assert.equal(profile.name, title);
  for (const [attr, key] of [['name', 'description'], ['property', 'og:description'], ['name', 'twitter:description']]) {
    assert.equal(firstTagAttribute(html, 'meta', attr, key, 'content'), description);
  }
  for (const [attr, key] of [['property', 'og:title'], ['name', 'twitter:title']]) {
    assert.equal(firstTagAttribute(html, 'meta', attr, key, 'content'), title);
  }
  assert.match(html, /<h2>Jak powstają artykuły na FitPo50<\/h2>/);
  assert.equal((html.match(/<li><strong>/g) || []).length, 6);
  assert.match(html, /Pierwszą wersję tekstu przygotowuję z pomocą narzędzi sztucznej inteligencji\./);
  assert.equal((html.match(/Ważna informacja: nie jestem lekarzem/g) || []).length, 0);
  assert.equal((html.match(/Teksty przygotowujemy z pomocą narzędzi AI\./g) || []).length, 1);
  assert.match(html, /href="o-mnie\.html#jak-powstaja-artykuly"/);
  assert.match(html, /id="jak-powstaja-artykuly"/);
  assert.ok(!html.includes('<h3>Ważne zastrzeżenie</h3>'));
  assert.match(html, /href="https:\/\/www.instagram.com\/_athletic_body__"/);
});
