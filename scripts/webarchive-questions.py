"""Offline extraction of the question cards only. No browser or remote resources."""
import base64
import json
import plistlib
import re
import sys
from html.parser import HTMLParser
from urllib.parse import urljoin

FIELDS = {'question-difficulty':'difficulty','question-source-out':'source',
          'question-knwos-out':'knowledge','question-num':'number',
          'question-structure':'format','stem':'stem','option-info':'option',
          'question-type':'format','stem-info':'stem','single-answer':'answer','analysis-content':'analysis'}
VOID = set('img br hr input link meta source path area base col embed param track wbr'.split())
IGNORE = set('script style noscript template iframe button'.split())

class Cards(HTMLParser):
    def __init__(self, lookup):
        super().__init__()
        self.stack = []
        self.cards = []
        self.lookup = lookup
        self.size = 0

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        cl = attrs.get('class') or ''
        classes = cl.split()
        field, hidden, card = self.stack[-1][1:] if self.stack else (None,False,None)
        hidden = hidden or tag in IGNORE
        if not hidden and ('animated-element' in classes or 'question-wrapper-container' in classes):
            if len(self.cards)>=200:
                raise ValueError()
            card = {'options':[], 'images':[], 'issues':['核对网页题面','MISSING_ANSWER']}
            if 'question-wrapper-container' in classes:
                card['editor']=True
                card['order']=attrs.get('data-number-index','')
            field=None
            self.cards.append(card)
        if not hidden and card is not None:
            if 'options-item' in classes:
                card['columns']=4 if 'four' in classes else 2 if 'two' in classes else 1
            if 'answer-row' in classes:
                card['lines']=card.get('lines',0)+1
            if 'answer-block' in classes or 'label-container' in classes or 'id-container' in classes:
                field=None
            for name in classes:
                if name in FIELDS:
                    field = FIELDS[name]
                    if field=='option':
                        card['options'].append('')
            if field and tag in ['img','svg','canvas']:
                data = self.lookup(attrs.get('src') or '') if tag=='img' else None
                if data and len(data)<4000000 and self.size+len(data)<12000000:
                    card['images'].append(base64.b64encode(data).decode('ascii'))
                    self.size+=len(data)
                    self.emit(card,field,('![](图%d)' if card.get('editor') else '〔图%d〕')%len(card['images']))
                else:
                    self.emit(card,field,'[缺图]')
                    card['issues'].append('缺图待补')
            if field and tag=='mjx-container':
                card['issues'].append('公式待核')
            if field and tag=='mjx-c':
                m=re.search(r'mjx-c([0-9a-fA-F]+)',cl)
                char=chr(int(m[1],16)) if m else '[FORMULA]'
                stack=[s[0] for s in self.stack]
                if 'mjx-script' in stack:
                    if 'mjx-msub' in stack:
                        char=char.translate(str.maketrans('0123456789+-','₀₁₂₃₄₅₆₇₈₉₊₋'))
                    elif 'mjx-msup' in stack:
                        char=char.translate(str.maketrans('0123456789+-−','⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻'))
                self.emit(card,field,char)
            if field and tag in ['br','p','td','th','tr']:
                if card.get("editor"):
                    inside=any(row[0] in ('td','th') for row in self.stack)
                    if tag in ('td','th'):
                        self.emit(card,field,' | ')
                    elif not inside:
                        self.emit(card,field,'\n')
                    else:
                        self.emit(card,field,' ')
                else:
                    self.emit(card,field,' ')
        if tag not in VOID:
            self.stack.append((tag,field,hidden,card))
            if len(self.stack)>512: raise ValueError()

    def handle_endtag(self,tag):
        if tag in VOID: return
        for i in range(len(self.stack)-1,-1,-1):
            if self.stack[i][0]==tag:
                if tag=='tr':
                    _,field,hidden,card=self.stack[i]
                    if field and not hidden and card and card.get('editor'):
                        self.emit(card,field,' |\n')
                del self.stack[i:]
                break

    def handle_data(self,data):
        if self.stack:
            _,field,hidden,card=self.stack[-1]
            if field and card is not None and not hidden:
                if card.get('editor'):
                    tags=[p[0] for p in self.stack]
                    if 'table' in tags or 'tr' in tags:
                        data=' '.join(data.splitlines())
                    if 'sub' in tags:
                        data=data.translate(str.maketrans('0123456789+-','₀₁₂₃₄₅₆₇₈₉₊₋'))
                    elif 'sup' in tags:
                        data=data.translate(str.maketrans('0123456789+-−','⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻'))
                self.emit(card,field,data)

    def emit(self,card,field,data):
        if field=='option':
            card['options'][-1]+=data
        else:
            card[field]=card.get(field,'')+data

def extract(raw):
    archive=plistlib.loads(raw)
    page=archive['WebMainResource']
    base=page.get('WebResourceURL','')
    resources={r.get('WebResourceURL'):r.get('WebResourceData') for r in archive.get('WebSubresources',[])}
    def lookup(url):
        if not url:return None
        if re.match('data:image/(png|jpeg|webp);base64,',url):
            return base64.b64decode(url.split(',',1)[1],validate=True)
        return resources.get(urljoin(base,url))
    parser=Cards(lookup)
    parser.feed(page['WebResourceData'].decode('utf-8'))
    parser.close()
    for card in parser.cards:
        for k,v in card.items():
            if isinstance(v,str):
                if card.get('editor'):
                    lines=[' '.join(l.split()) for l in v.splitlines() if l.strip()]
                    result=[]
                    for j,line in enumerate(lines):
                        result.append(line)
                        if (line.startswith('|') and line.endswith('|') and
                            (j==0 or not lines[j-1].startswith('|')) and j+1<len(lines)
                            and lines[j+1].startswith('|') and lines[j+1].count('|')==line.count('|')):
                            result.append('|'+' --- |'*(line.count('|')-1))
                    card[k]='\n'.join(result)
                else:card[k]=' '.join(v.split())
        card['options']=[' '.join(t.split()) for t in card['options']]
        if card.get('editor'):
            card['number']=card.pop('order','') or card.get('number','')
            if card.get('answer'):
                card['issues'].remove('MISSING_ANSWER')
            if not card.get('analysis'):
                card['issues'].append('解析待核')
        card['issues']=list(dict.fromkeys(card['issues']))
        if not card.get('stem'):card['issues'].append('缺题干')
    if not parser.cards or not any(r.get('stem') for r in parser.cards):
        raise ValueError()
    return parser.cards

if __name__=='__main__':
    try:
        print(json.dumps(extract(sys.stdin.buffer.read()),ensure_ascii=False))
    except Exception:
        sys.exit(2)
