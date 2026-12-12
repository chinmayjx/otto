#!/usr/bin/env python3
"""Builds the site's documentation from site-docs/*.md: one HTML page per file, llms.txt and llms-full.txt.
Run from the repo root: python3 tools/site-docs.py"""
import html, pathlib, re, markdown
from urllib.parse import urljoin

ROOT = pathlib.Path(__file__).resolve().parent.parent / 'site'
DOCS = ROOT / 'docs'
DOCS.mkdir(exist_ok=True)
SRC = ROOT.parent / 'site-docs'
DIAGRAM = re.compile(r'!\[(.*?)\]\(diagram:(\w+)\)')

def diagram(m):
    alt, name = m.group(1), m.group(2)
    svg = (SRC / 'diagrams' / f'{name}.svg').read_text().replace('\n', '').replace('aria-label="ALT"', f'aria-label="{html.escape(alt)}"')
    return f'<figure class="fig {name}">{svg}</figure>'
BASE = 'https://getotto.sh/'
PAGES = [  # slug, nav title, description
    ('index', 'Overview', 'Use your coding agents from Android and find out which features require extra services.'),
    ('setup', 'Set it up', 'Run the hub, pair Android, install a Linux or macOS package and verify the connection.'),
    ('cli', 'The otto command', 'Work with chats, files, terminals, agent memory, the Android browser and scheduled jobs.'),
    ('design', 'Design decisions', 'Why Otto uses a self-hosted hub, a CLI and native Android overlays.'),
    ('architecture', 'Architecture', 'Follow a command through the relay and the devices connected to it.'),
    ('security', 'Security model', 'Understand enrollment, permissions, provider access and what the hub can read.'),
]

def url(slug): return 'docs/' if slug == 'index' else f'docs/{slug}/'

def page(slug, title, desc, body, md_name):
    up = '../' if slug == 'index' else '../../'
    current = ' aria-current="page"'
    nav = ''.join(f'<a href="{up}{url(s)}"{current if s == slug else ""}>{html.escape(t)}</a>' for s, t, _ in PAGES)
    i = [s for s, _, _ in PAGES].index(slug)
    nxt = PAGES[i + 1] if i + 1 < len(PAGES) else None
    foot = f'<p class="next">Next → <a href="{up}{url(nxt[0])}">{html.escape(nxt[1])}</a></p>' if nxt else ''
    full = f'{title} · Otto docs' if slug != 'index' else 'Otto documentation'
    return f'''<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>{html.escape(full)}</title>
    <meta name="description" content="{html.escape(desc)}" />
    <link rel="icon" href="{up}assets/otto.svg" />
    <meta property="og:title" content="{html.escape(full)}" />
    <meta property="og:description" content="{html.escape(desc)}" />
    <link rel="canonical" href="{BASE}{url(slug)}" />
    <link rel="alternate" type="text/markdown" href="{BASE}docs/{md_name}" title="This page as Markdown" />
    <link rel="alternate" type="text/plain" href="{BASE}llms-full.txt" title="All of Otto's documentation as one text file" />
    <link rel="stylesheet" href="{up}style.css?v=13" />
  </head>
  <body class="reading">
    <a class="skip" href="#main">Skip to content</a>
    <header class="site-header">
      <div class="bar wrap">
        <a class="mark" href="{up}"><img src="{up}assets/otto.svg" width="37" height="37" alt="">Otto</a>
        <nav aria-label="Main">
          <a href="{up}docs/">Docs</a>
          <a href="{up}docs/setup/">Set it up</a>
          <a href="https://github.com/chinmayjx/otto">GitHub ↗</a>
        </nav>
      </div>
    </header>
    <div class="docs">
      <nav class="docs-nav" aria-label="Documentation">{nav}</nav>
      <main class="doc" id="main">
{body}
{foot}
        <p class="fine">This page as <a href="{up}docs/{md_name}">Markdown</a> · all the docs as <a href="{up}llms-full.txt">one text file</a> · the source on <a href="https://github.com/chinmayjx/otto">GitHub</a></p>
      </main>
    </div>
    <footer class="wrap">
      <p>Made by <a href="https://chinmayjain.me">Chinmay Jain</a> · MIT licensed</p>
    </footer>
  </body>
</html>
'''

def absolute(md, slug):
    """Relative links in a page's Markdown, as absolute URLs (for the text files)."""
    here = BASE + url(slug)
    def fix(m):
        return f'{m.group(1)}({urljoin(here, m.group(2))})'
    return re.sub(r'(\[[^\]]+\])\(([^)]+)\)', fix, md)

summary = ('Otto connects Android 12+ to coding agents on Linux and macOS through a hub you host. '
           'The app and machines connect out to the relay. The hub can read relayed data. '
           'Otto is open source under MIT, built by Chinmay Jain.')
full = [f'# Otto documentation\n\n> {summary}\n\n[Website]({BASE}) · [Source](https://github.com/chinmayjx/otto)\n']
index = [f'# Otto\n\n> {summary}\n\n'
         'Claude Code, Codex and Antigravity have built-in chat adapters. Other agents can supply a chat provider. '
         'Shell-capable agents can use the otto CLI to reach the phone and other machines.\n\n## Docs\n']
for slug, title, desc in PAGES:
    raw = (SRC / f'{slug}.md').read_text()
    src = DIAGRAM.sub(lambda m: f'*Diagram: {m.group(1)}*', raw)
    # The downloadable Markdown lives one level above its rendered page.
    text = absolute(src, slug)
    (DOCS / f'{slug}.md').write_text(text)
    renderer = markdown.Markdown(extensions=['tables', 'fenced_code', 'sane_lists', 'toc'])
    body = renderer.convert(DIAGRAM.sub(diagram, raw))
    sections = renderer.toc_tokens[0]['children']
    if len(sections) > 3:
        links = ''.join(f'<a href="#{item["id"]}">{item["name"]}</a>' for item in sections)
        toc = f'<details class="contents"><summary>On this page</summary>{links}</details>'
        body = body.replace('<h2 ', toc + '\n<h2 ', 1)
    body = body.replace('\\|', '|')  # a pipe escaped inside a table's code
    body = body.replace('<table>', '<div class="table"><table>').replace('</table>', '</table></div>')
    out = DOCS / 'index.html' if slug == 'index' else DOCS / slug / 'index.html'
    out.parent.mkdir(exist_ok=True)
    out.write_text(page(slug, title, desc, body, f'{slug}.md'))
    full.append(text)
    index.append(f'- [{title}]({BASE}docs/{slug}.md): {desc}')
index += ['\n## Also\n', f'- [The landing page]({BASE}): the product in pictures.',
          f'- [All the docs as one file]({BASE}llms-full.txt)', '- [Source code](https://github.com/chinmayjx/otto): the public repository on GitHub.',
          '- [The author](https://chinmayjain.me)']
(ROOT / 'llms.txt').write_text('\n'.join(index) + '\n')
(ROOT / 'llms-full.txt').write_text('\n\n---\n\n'.join(full) + '\n')
print('built', len(PAGES), 'pages')
