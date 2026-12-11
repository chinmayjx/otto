#!/usr/bin/env python3
"""Builds the site's documentation from site-docs/*.md: one HTML page per file, llms.txt and llms-full.txt.
Run from the repo root: python3 tools/site-docs.py"""
import html, pathlib, re, markdown

ROOT = pathlib.Path(__file__).resolve().parent.parent / 'site'
DOCS = ROOT / 'docs'
DOCS.mkdir(exist_ok=True)
SRC = ROOT.parent / 'site-docs'
GLOW = re.search(r'<svg class="defs".*?</svg>', (ROOT / 'index.html').read_text(), re.S).group(0)
DIAGRAM = re.compile(r'!\[(.*?)\]\(diagram:(\w+)\)')

def diagram(m):
    alt, name = m.group(1), m.group(2)
    if name == 'arch':
        svg = re.search(r'<svg class="neon arch".*?</svg>', (ROOT / 'index.html').read_text(), re.S).group(0)
        svg = re.sub(r'\n\s*', '', svg)
    else:
        svg = (SRC / 'diagrams' / f'{name}.svg').read_text().replace('\n', '').replace('aria-label="ALT"', f'aria-label="{html.escape(alt)}"')
    return f'<figure class="fig {name}">{svg}</figure>'
BASE = 'https://getotto.sh/'
PAGES = [  # slug, nav title, description
    ('index', 'Overview', 'What Otto is, in one minute: the control centre for the AI coding agents on your machines, on your phone.'),
    ('design', 'Design decisions', 'The eight choices that shape Otto, each made against an easier alternative, with the reasoning.'),
    ('architecture', 'Architecture', 'The hub, the machines, the phone, the tunnel between them, and what happens when an agent runs a command.'),
    ('security', 'Security model', 'What Otto protects against, how machines and the phone prove who they are, who may do what, and what is not solved yet.'),
    ('setup', 'Set it up', 'Setting up the hub, each machine and the phone.'),
    ('cli', 'The otto command', 'Every command an agent or a person can run.'),
]

def url(slug): return 'docs/' if slug == 'index' else f'docs/{slug}/'

def page(slug, title, desc, body, md_name):
    up = '../' if slug == 'index' else '../../'
    nav = ''.join(f'<a href="{up}{url(s)}"{" aria-current=\"page\"" if s == slug else ""}>{html.escape(t)}</a>' for s, t, _ in PAGES)
    i = [s for s, _, _ in PAGES].index(slug)
    nxt = PAGES[i + 1] if i + 1 < len(PAGES) else None
    foot = f'<p class="next">Next: <a href="{up}{url(nxt[0])}">{html.escape(nxt[1])}</a></p>' if nxt else ''
    full = f'{title} · Otto docs' if slug != 'index' else 'Otto documentation'
    return f'''<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>{html.escape(full)}</title>
    <meta name="description" content="{html.escape(desc)}" />
    <meta name="color-scheme" content="dark light" />
    <meta property="og:title" content="{html.escape(full)}" />
    <meta property="og:description" content="{html.escape(desc)}" />
    <link rel="canonical" href="{BASE}{url(slug)}" />
    <link rel="alternate" type="text/markdown" href="{BASE}docs/{md_name}" title="This page as Markdown" />
    <link rel="alternate" type="text/plain" href="{BASE}llms-full.txt" title="All of Otto's documentation as one text file" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@500;600&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="{up}style.css?v=10" />
  </head>
  <body>
    {GLOW}
    <header class="bar">
      <a class="mark" href="{up}"><span class="mark-handle" aria-hidden="true"></span>Otto</a>
      <nav>
        <a href="{up}docs/">Docs</a>
        <a href="{up}#install">Set it up</a>
        <a href="https://github.com/chinmayjx/otto">GitHub</a>
      </nav>
    </header>
    <div class="docs">
      <nav class="docs-nav" aria-label="Documentation">{nav}</nav>
      <main class="doc">
{body}
        {foot}
        <p class="fine">This page as <a href="{up}docs/{md_name}">Markdown</a> · all the docs as <a href="{up}llms-full.txt">one text file</a> · the source on <a href="https://github.com/chinmayjx/otto">GitHub</a></p>
      </main>
    </div>
    <footer>
      <p>Made by <a href="https://chinmayjain.me">Chinmay Jain</a> · MIT licensed</p>
    </footer>
  </body>
</html>
'''

def absolute(md, slug):
    """Relative links in a page's Markdown, as absolute URLs (for the text files)."""
    here = BASE + url(slug)
    def fix(m):
        t, frag = (m.group(2).split('#', 1) + [''])[:2] if '#' in m.group(2)[1:] else (m.group(2), '')
        if re.match(r'https?:|#|mailto:', t): return m.group(0)
        parts = [p for p in here[len('https://'):].rstrip('/').split('/')]
        for seg in t.rstrip('/').split('/'):
            if seg == '..': parts.pop()
            elif seg and seg != '.': parts.append(seg)
        return f'{m.group(1)}(https://{"/".join(parts)}/{"#" + frag if frag else ""})'
    return re.sub(r'(\[[^\]]+\])\(([^)]+)\)', fix, md)

full = ['# Otto: the full documentation\n\n> Otto is the control centre for the AI coding agents on your machines, on your phone. Open source (MIT), '
        'no agent of its own, running on machines you own. Site: ' + BASE + ' · Source: https://github.com/chinmayjx/otto\n']
index = ['# Otto\n\n> Otto is the control centre for the AI coding agents (Claude Code, Codex, Antigravity, OpenCode, anything that can run a command) '
         'on your laptops and cloud boxes, on your phone. It has no agent of its own, never holds provider credentials, and runs on machines you own. '
         'Open source under MIT, built by Chinmay Jain.\n\n'
         'Machines and the phone dial out to a small always-on hub you run; nothing listens on them and no VPN is needed. '
         'Each machine has its own Ed25519 key and joins only when the owner approves it on the phone. '
         'Agents use one command, `otto`, to reach the phone\'s screen and browser, the second screen, and the other machines.\n\n'
         'The app lists every agent\'s chats on every machine (any agent can add its own with a small command), opens links agents hand you '
         'at a file, a terminal window, a desktop or a chat, and shows each machine\'s files, terminal, desktop and status. '
         '`otto expose` gives a port on any machine its own https address on your domain, behind your hub\'s login.\n\n## Docs\n']
for slug, title, desc in PAGES:
    raw = (SRC / f'{slug}.md').read_text()
    src = DIAGRAM.sub(lambda m: f'*Diagram: {m.group(1)}*', raw)
    (DOCS / f'{slug}.md').write_text(src)
    body = markdown.markdown(DIAGRAM.sub(diagram, raw), extensions=['tables', 'fenced_code', 'sane_lists', 'toc'])
    body = body.replace('\\|', '|')  # a pipe escaped inside a table's code
    body = body.replace('<table>', '<div class="table"><table>').replace('</table>', '</table></div>')
    out = DOCS / 'index.html' if slug == 'index' else DOCS / slug / 'index.html'
    out.parent.mkdir(exist_ok=True)
    out.write_text(page(slug, title, desc, body, f'{slug}.md'))
    full.append(absolute(src, slug).replace('\n# ', '\n## ') if False else absolute(src, slug))
    index.append(f'- [{title}]({BASE}docs/{slug}.md): {desc}')
index += ['\n## Also\n', f'- [The landing page]({BASE}): the product in pictures.',
          f'- [All the docs as one file]({BASE}llms-full.txt)', '- [Source code](https://github.com/chinmayjx/otto): the README repeats the design decisions and the security model.',
          '- [The author](https://chinmayjain.me)']
(ROOT / 'llms.txt').write_text('\n'.join(index) + '\n')
(ROOT / 'llms-full.txt').write_text('\n\n---\n\n'.join(full) + '\n')
print('built', len(PAGES), 'pages')
