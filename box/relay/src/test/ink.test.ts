// The Kindle pages' rendering: everything an agent or a user wrote is escaped, Markdown is the little the pages show,
// and a chat's items are dumbed down (what was said in full; a tool call one line; results and thinking not at all).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chatRoute, itemHtml, markdown } from '../ink.js';

test('Markdown: escaped first, then bold, code, links, lists, code blocks', () => {
  assert.equal(markdown('a <b>&</b> **bold** `x<y`'), '<p>a &lt;b&gt;&amp;&lt;/b&gt; <b>bold</b> <code>x&lt;y</code></p>');
  assert.equal(markdown('- one\n- two\n\n1. first'), '<ul><li>one</li><li>two</li></ul><ol><li>first</li></ol>');
  // nested as indented, back out by any amount, a numbered list inside bullets
  assert.equal(markdown('- a\n  - b\n    - c\n  - d\n- e\n  1. f\n  2. g\n- h'),
    '<ul><li>a<ul><li>b<ul><li>c</li></ul></li><li>d</li></ul></li><li>e<ol><li>f</li><li>g</li></ol></li><li>h</li></ul>');
  assert.equal(markdown('```js\n<script>\n```'), '<pre>&lt;script&gt;</pre>');
  assert.equal(markdown('[site](https://example.com/a"b) [local](javascript:alert(1))'), '<p><a href="https://example.com/a&quot;b">site</a> <u>local</u>)</p>');
  assert.equal(markdown('## Title'), '<p data-a="title"><b>Title</b></p>');
  // anchors as GitHub makes them, repeats numbered; #links kept, other schemes not
  assert.equal(markdown('## 1. Where PII is *protected*?\n\n## Where PII is protected'), '<p data-a="1-where-pii-is-protected"><b>1. Where PII is *protected*?</b></p><p data-a="where-pii-is-protected"><b>Where PII is protected</b></p>');
  // a doc's own HTML: links kept (still only http and #), targets kept, comments gone, other tags shown as text
  assert.equal(markdown('<!-- index -->\n- <a href="#today" target="_self">Today</a>\n- <a href="javascript:x()">no</a>\n<!--\nlong\n-->\n<a id="Today"></a>\n## Today\n<b>x</b>'),
    '<ul><li><a href="#today">Today</a></li><li><u>no</u>)</li></ul><span data-a="today"></span><p data-a="today"><b>Today</b></p><p>&lt;b&gt;x&lt;/b&gt;</p>');
  assert.equal(markdown('[Go](#the-parts) [x](javascript:alert(1))'), '<p><a href="#the-parts">Go</a> <u>x</u>)</p>');
});

test('Markdown tables: a table when narrow, a card per row when wide', () => {
  assert.equal(markdown('| a | b |\n|---|---|\n| 1 | 2 |'), '<table class="md"><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>');
  assert.match(markdown('| a | b | c | d | e |\n|-|-|-|-|-|\n| 1 | 2 | 3 | 4 | 5 |'), /^<p class="rowcard"><b>1<\/b><br>b: 2<br>c: 3/);
});

test("a chat's items: said things in full, a tool call as one line, the rest left out", () => {
  assert.equal(itemHtml({ type: 'user', from: 'user', text: 'hi <there>' }), '<div class="msg me"><p>hi &lt;there&gt;</p></div>');
  assert.equal(itemHtml({ type: 'user', from: 'chat', by: 'Parser <lead>', text: 'x' }), '<div class="msg me"><p class="who">From Parser &lt;lead&gt;</p><p>x</p></div>');
  assert.equal(itemHtml({ type: 'assistant', text: 'Done.' }), '<div class="msg"><p>Done.</p></div>');
  assert.equal(itemHtml({ type: 'tool_call', name: 'mcp__otto-eyes__phone_screenshot', summary: 'Look at <it>' }), '<div class="tool">&rsaquo; phone_screenshot &middot; Look at &lt;it&gt;</div>');
  assert.equal(itemHtml({ type: 'tool_result', output: 'lots' }), null);
  assert.equal(itemHtml({ type: 'thinking', text: 'hm' }), null);
  assert.equal(itemHtml({ type: 'something-new' }), null);
});

test("a chat's address: ids with a colon (T3 Code's mcp:…), encoded as the list writes them or plain", () => {
  const id = 'mcp:de774642-b8b9-4735-86af-eff0fce30a74';
  assert.deepEqual(chatRoute(`/c/clpt2401/t3code/${encodeURIComponent(id)}`)!.slice(1, 5), ['c', 'clpt2401', 't3code', id]);
  assert.deepEqual(chatRoute(`/api/chat/clpt2401/t3code/${id}/send`)!.slice(1), ['api/chat', 'clpt2401', 't3code', id, '/send']);
  assert.equal(chatRoute('/c/lenovo/claude/session_01Wgi9NZ')![4], 'session_01Wgi9NZ');
  assert.equal(chatRoute('/c/lenovo/claude/a%2Fb'), null);
  assert.equal(chatRoute('/c/lenovo/claude/%E0%A4%A'), null);
});
