#!/usr/bin/python3
"""English vocabulary helper shared by Raycast and the Obsidian "english" plugin.

  vocab.py lookup TERM [--json] [--source raycast]
  vocab.py translate TEXT [--json] [--source raycast]

`lookup` asks ydict (Youdao, Chinese) and dictionaryapi.dev (English) at the
same time. `translate` asks Claude Haiku for an English-first explanation of a
sentence or phrase (Chinese input is turned into English). Every result is
appended to data/inbox.jsonl; the Obsidian plugin files it into the group notes.

Standard library only, so it runs on the system python3 (3.9) that Raycast uses.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(HERE, 'data')
INBOX = os.path.join(DATA_DIR, 'inbox.jsonl')
PLUGIN_DATA = os.path.join(HERE, 'data.json')
VAULT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
GROUP_DIR = os.path.join(VAULT, '1 学习', 'English', '词群')

ANSI = re.compile(r'\x1b\[[0-9;?]*[A-Za-z]|[\x08\x7f]')
CJK = re.compile(r'[㐀-鿿]')


def which(name, extra):
    for p in extra:
        if os.path.exists(p):
            return p
    return shutil.which(name)


# ---------- dictionary ----------

def parse_ydict(raw):
    """Turn ydict's terminal output into {phonetic, zh: [(pos, text)], examples: [(en, zh)]}."""
    lines = [ANSI.sub('', l).rstrip() for l in raw.splitlines()]
    lines = [l for l in lines if 'Querying' not in l]
    out = {'phonetic': '', 'zh': [], 'examples': []}
    i = 0
    while i < len(lines):
        s = lines[i].strip()
        if not s:
            i += 1
            continue
        if re.match(r'^(英|美)\s*:', s):
            m = re.search(r'美:\s*\[([^\]]*)\]', s) or re.search(r'\[([^\]]*)\]', s)
            if m and not out['phonetic']:
                out['phonetic'] = m.group(1).strip()
        elif re.match(r'^\d+\.', s):
            en = re.sub(r'^\d+\.', '', s).strip()
            zh = ''
            if i + 1 < len(lines) and CJK.search(lines[i + 1]) and not re.match(r'^\s*\d+\.', lines[i + 1]):
                zh = lines[i + 1].strip()
                i += 1
            if en:
                out['examples'].append([re.sub(r'^(["“])\s+', r'\1', re.sub(r'\s+([,.!?;:])', r'\1', en)), zh])
        else:
            m = re.match(r'^([a-z]+\.(?:\s*&\s*[a-z]+\.)?)\s+(.*)$', s)
            if m:
                out['zh'].append([m.group(1), m.group(2)])
            elif CJK.search(s) and len(out['zh']) < 6 and not out['examples']:
                out['zh'].append(['', s])
        i += 1
    return out


def ydict(term):
    bin_ = which('ydict', ['/opt/homebrew/bin/ydict', '/usr/local/bin/ydict'])
    if not bin_:
        return None
    try:
        r = subprocess.run([bin_, term], capture_output=True, timeout=12)
        raw = r.stdout.decode('utf-8', 'replace')
    except Exception:
        return None
    res = parse_ydict(raw)
    return res if (res['zh'] or res['examples']) else None


def english_dict(term):
    url = 'https://api.dictionaryapi.dev/api/v2/entries/en/' + urllib.parse.quote(term)
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'vocab-notes'}), timeout=6) as f:
            data = json.loads(f.read().decode('utf-8'))
    except Exception:
        return None
    if not isinstance(data, list) or not data:
        return None
    phon = ''
    senses = []
    for entry in data:
        phon = phon or entry.get('phonetic') or next((p.get('text') for p in entry.get('phonetics', []) if p.get('text')), '')
        for m in entry.get('meanings', []):
            pos = m.get('partOfSpeech', '')
            for d in m.get('definitions', [])[:2]:
                senses.append({'pos': pos, 'def': d.get('definition', ''), 'ex': d.get('example', '')})
    # keep at most 2 senses per part of speech, 5 in all
    seen = {}
    keep = []
    for s in senses:
        if seen.get(s['pos'], 0) < 2 and len(keep) < 5:
            keep.append(s)
            seen[s['pos']] = seen.get(s['pos'], 0) + 1
    return {'phonetic': phon.strip('/'), 'senses': keep} if keep else None


POS_ABBR = {'noun': 'n.', 'verb': 'v.', 'adjective': 'adj.', 'adverb': 'adv.', 'preposition': 'prep.',
            'conjunction': 'conj.', 'pronoun': 'pron.', 'interjection': 'int.', 'determiner': 'det.'}


def lookup(term):
    term = ' '.join(term.split())
    res = {}
    threads = [threading.Thread(target=lambda: res.__setitem__('yd', ydict(term))),
               threading.Thread(target=lambda: res.__setitem__('en', english_dict(term.lower())))]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    yd, en = res.get('yd'), res.get('en')
    if not yd and not en:
        return None
    pos = []
    for s in (en or {}).get('senses', []):
        a = POS_ABBR.get(s['pos'], s['pos'])
        if a and a not in pos:
            pos.append(a)
    for p, _ in (yd or {}).get('zh', []):
        if p and p not in pos:
            pos.append(p)
    examples = [{'en': s['ex'], 'zh': ''} for s in (en or {}).get('senses', []) if s['ex']][:1]
    examples = [{'en': e, 'zh': z} for e, z in (yd or {}).get('examples', [])][:2] + examples
    return {
        'term': term,
        'kind': 'word' if ' ' not in term else 'phrase',
        'phonetic': (yd or {}).get('phonetic') or (en or {}).get('phonetic', ''),
        'pos': pos[:3],
        'en': [{'pos': POS_ABBR.get(s['pos'], s['pos']), 'def': s['def']} for s in (en or {}).get('senses', [])],
        'zh': [{'pos': p, 'text': t} for p, t in (yd or {}).get('zh', [])],
        'examples': examples[:3],
    }


# ---------- AI translation ----------

def groups():
    try:
        return sorted(f[:-3] for f in os.listdir(GROUP_DIR) if f.endswith('.md') and f != 'Inbox.md')
    except OSError:
        return []


TRANSLATE_SYSTEM = """You are an English tutor for a Chinese learner who writes notes in English.
The user gives you an English word, phrase or sentence, or a Chinese text to express in English.
Reply with ONE JSON object and nothing else:
{
 "term": the English expression to save (for Chinese input: the most natural English rendering; for a long English sentence: the sentence itself),
 "kind": "word" | "phrase" | "pattern" | "sentence",
 "meaning": plain-English explanation, 1-2 short sentences,
 "zh": concise Chinese translation,
 "pattern": for sentences, the reusable structure with slots, e.g. "The more ..., the more ...", else "",
 "key": up to 4 key words/phrases from it, each {"en": "...", "note": "short English gloss"},
 "examples": 1-2 extra natural example sentences, each {"en": "...", "zh": "..."},
 "alt": up to 2 alternative ways to say it (English), may be empty,
 "group": the best group from the list given, or a new short "X & Y" group name if none fits
}
English first; Chinese only in "zh" fields."""


def parse_json(text):
    """The JSON object in a model reply. Models sometimes drop a comma between items or leave a trailing
    one; those are repaired. Raises ValueError when it still isn't JSON."""
    m = re.search(r'\{.*\}', text, re.S)
    if not m:
        raise ValueError('no JSON in reply: ' + text[:120])
    raw = m.group(0)
    try:
        return json.loads(raw)
    except ValueError as e:
        first = e
    fixed = re.sub(r',(\s*[}\]])', r'\1', raw)                       # trailing commas
    fixed = re.sub(r'([}\]"])(\s*\n\s*)(["{\[])', r'\1,\2\3', fixed)  # missing comma at a line break
    fixed = re.sub(r'\}(\s*)\{', r'},\1{', fixed)                      # }{ inside an array
    try:
        return json.loads(fixed)
    except ValueError:
        raise first


def claude(prompt, system, model='haiku'):
    bin_ = which('claude', [os.path.expanduser('~/.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'])
    if not bin_:
        raise RuntimeError('claude CLI not found')
    env = dict(os.environ)
    env['PATH'] = ':'.join([os.path.dirname(bin_), '/opt/homebrew/bin', '/usr/local/bin', env.get('PATH', '/usr/bin:/bin')])
    args = [bin_, '-p', '--output-format', 'json', '--model', model, '--tools', '', '--system-prompt', system,
            '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']
    r = subprocess.run(args, input=prompt.encode('utf-8'), capture_output=True, timeout=120, cwd='/tmp', env=env)
    try:
        outer = json.loads(r.stdout.decode('utf-8'))
    except ValueError:
        raise RuntimeError((r.stderr or r.stdout).decode('utf-8', 'replace')[:200] or 'claude returned nothing')
    if outer.get('is_error'):
        raise RuntimeError(str(outer.get('result'))[:200])
    text = str(outer.get('result', ''))
    return parse_json(text)


def gemini(prompt, system, key, model=None):
    model = model or os.environ.get('GEMINI_MODEL') or 'gemini-flash-lite-latest'
    body = json.dumps({'systemInstruction': {'parts': [{'text': system}]},
                       'contents': [{'role': 'user', 'parts': [{'text': prompt}]}],
                       'generationConfig': {'temperature': 0.2, 'responseMimeType': 'application/json'}}).encode('utf-8')
    url = 'https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent' % urllib.parse.quote(model)
    for attempt in range(3):
        req = urllib.request.Request(url, data=body, headers={'Content-Type': 'application/json', 'x-goog-api-key': key})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                data = json.loads(r.read().decode('utf-8'))
            break
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read().decode('utf-8')).get('error', {}).get('message', '')
            except ValueError:
                msg = ''
            if e.code in (429, 500, 503) and attempt < 2:
                time.sleep(2 * (attempt + 1))
                continue
            if e.code in (400, 401, 403) and re.search(r'api key|permission|unauthori', msg, re.I):
                raise RuntimeError('Gemini key rejected (%d): %s' % (e.code, msg[:160]))
            raise RuntimeError('Gemini %s error %d%s' % (model, e.code, ': ' + msg[:160] if msg else ''))
        except (urllib.error.URLError, TimeoutError) as e:
            raise RuntimeError('Gemini unreachable: %s' % getattr(e, 'reason', e))
    try:
        text = ''.join(p.get('text', '') for p in data['candidates'][0]['content']['parts'])
    except (KeyError, IndexError):
        raise RuntimeError('Gemini returned nothing')
    return parse_json(text)


def ai(prompt, system):
    # Raycast passes GEMINI_API_KEY; Obsidian has none and keeps using the claude CLI.
    key = os.environ.get('GEMINI_API_KEY', '').strip()
    ask = (lambda p: gemini(p, system, key)) if key else (lambda p: claude(p, system))
    try:
        return ask(prompt)
    except ValueError as e:  # the reply wasn't valid JSON: ask once more, saying what was wrong
        return ask(prompt + '\n\nYour last reply was not valid JSON (%s). Reply with the JSON object only, '
                   'with commas between all fields and items and every quote inside a string escaped.' % e)


def translate(text):
    text = text.strip()
    prompt = 'Groups: ' + '; '.join(groups()) + '\n\nInput:\n' + text
    r = ai(prompt, TRANSLATE_SYSTEM)
    r['input'] = text
    r.setdefault('term', text)
    r['term'] = ' '.join(str(r['term']).split())
    return r


# ---------- storage ----------

def record(kind, data, source):
    os.makedirs(DATA_DIR, exist_ok=True)
    rec = {'ts': int(time.time() * 1000), 'source': source, 'type': kind, 'data': data}
    with open(INBOX, 'a', encoding='utf-8') as f:
        f.write(json.dumps(rec, ensure_ascii=False) + '\n')


def history(term):
    """How often the plugin has seen this term (read-only peek at its data.json)."""
    try:
        with open(PLUGIN_DATA, encoding='utf-8') as f:
            entries = json.load(f).get('entries', {})
        return entries.get(term.lower().strip())
    except Exception:
        return None


# ---------- text output (Raycast) ----------

def show_lookup(r, seen):
    out = [r['term'] + ('   /' + r['phonetic'] + '/' if r['phonetic'] else '')]
    if seen:
        out.append('★ looked up %d× before — marked as a key word' % seen.get('lookups', 1))
    out.append('')
    for s in r['en']:
        out.append('  %-5s %s' % (s['pos'], s['def']))
    if r['zh']:
        out.append('')
        for z in r['zh']:
            out.append('  %-5s %s' % (z['pos'], z['text']))
    if r['examples']:
        out.append('')
        for e in r['examples']:
            out.append('  • ' + e['en'])
            if e['zh']:
                out.append('    ' + e['zh'])
    return '\n'.join(out)


def show_translate(r, seen):
    out = [r['term'], '']
    if seen:
        out += ['★ looked up %d× before — marked as a key word' % seen.get('lookups', 1), '']
    out.append(r.get('meaning', ''))
    if r.get('zh'):
        out.append(r['zh'])
    if r.get('pattern'):
        out += ['', 'Pattern: ' + r['pattern']]
    if r.get('key'):
        out.append('')
        for k in r['key']:
            out.append('  %s — %s' % (k.get('en', ''), k.get('note', '')))
    if r.get('examples'):
        out.append('')
        for e in r['examples']:
            out.append('  • ' + e.get('en', ''))
            if e.get('zh'):
                out.append('    ' + e['zh'])
    if r.get('alt'):
        out += ['', 'Also: ' + ' / '.join(r['alt'])]
    out += ['', '→ ' + r.get('group', 'Inbox')]
    return '\n'.join(out)


def main(argv):
    if len(argv) < 2 or argv[0] not in ('lookup', 'translate'):
        print(__doc__)
        return 2
    as_json = '--json' in argv
    source = 'obsidian'
    if '--source' in argv:
        source = argv[argv.index('--source') + 1]
    words = [a for i, a in enumerate(argv[1:], 1)
             if not a.startswith('--') and not (i > 0 and argv[i - 1] == '--source')]
    text = ' '.join(words).strip()
    if not text:
        print('Nothing to look up.')
        return 2
    cmd = argv[0]
    try:
        if cmd == 'lookup' and CJK.search(text):
            cmd = 'translate'  # Chinese input: let the AI find the English
        r = lookup(text) if cmd == 'lookup' else translate(text)
    except Exception as e:
        r, err = None, str(e)
    else:
        err = ''
    if r is None:
        msg = err or 'Not found in the dictionary. Try AI translation.'
        print(json.dumps({'ok': False, 'error': msg}) if as_json else msg)
        return 1
    seen = history(r['term'])
    record(cmd, r, source)
    if as_json:
        print(json.dumps({'ok': True, 'type': cmd, 'data': r, 'seen': seen}, ensure_ascii=False))
    else:
        print(show_lookup(r, seen) if cmd == 'lookup' else show_translate(r, seen))
        print('\n✓ saved to Obsidian English notes')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
