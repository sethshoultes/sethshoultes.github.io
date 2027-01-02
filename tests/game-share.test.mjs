// sethshoultes/arcade#421: a texted link to a game shows a picture, the game's name and one plain line. A message app
// reads the page as it is sent, before any script runs, and takes the picture only by a full https address. Held here
// for the two arcade games this repo ships to their own addresses with scripts/deploy-game.sh.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url));
const GAMES = [
  { name: 'Joust 1980', page: 'html5/Joust 1980 Version/index.html', picture: 'html5/Joust 1980 Version/public/share.jpg', url: 'https://joust-1980.adventurebuildr.com/share.jpg' },
  { name: 'TypeRunner', page: 'typing-games/typerunner.html', picture: 'typing-games/typerunner.share.jpg', url: 'https://typerunner.adventurebuildr.com/share.jpg' },
];

for (const g of GAMES) {
  test(`${g.name}: a shared link names the game, says one plain line, and points at a 1200 by 630 JPG by its full address`, () => {
    const html = read(g.page).toString('utf8');
    const tag = (key) => html.match(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`))?.[1];
    assert.equal(tag('og:title'), g.name);
    assert.ok(tag('og:description').length > 20 && tag('og:description').length <= 120);
    assert.equal(tag('og:image'), g.url);
    assert.equal(tag('twitter:card'), 'summary_large_image');
    assert.equal(tag('twitter:image'), g.url);
    assert.ok(html.indexOf('og:image') < html.indexOf('<script'), 'ahead of every script');
    assert.equal(tag('og:url'), undefined, 'no og:url: some apps share that address in place of the link that was sent');
    const jpg = read(g.picture);
    assert.deepEqual([...jpg.subarray(0, 3)], [0xff, 0xd8, 0xff], 'a JPG');
    // its size, from the first start-of-frame marker
    let i = 2, size = null;
    while (i < jpg.length && !size) { const m = jpg[i + 1], len = jpg.readUInt16BE(i + 2); if (m >= 0xc0 && m <= 0xc2) size = [jpg.readUInt16BE(i + 7), jpg.readUInt16BE(i + 5)]; i += 2 + len; }
    assert.deepEqual(size, [1200, 630]);
    assert.deepEqual([tag('og:image:width'), tag('og:image:height')], ['1200', '630']);
    assert.ok(jpg.length < 500_000, 'light enough for a phone\'s preview');
  });
}

test('deploy-game.sh ships a one-file game\'s picture: <page>.share.jpg beside the page goes out as share.jpg', () => {
  const sh = read('scripts/deploy-game.sh').toString('utf8');
  assert.match(sh, /SHARE="\$\{SOURCE%\.html\}\.share\.jpg"/);
  assert.match(sh, /cp "\$SHARE" "\$BUILD_DIR\/share\.jpg"/);
});
